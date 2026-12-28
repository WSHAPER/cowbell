# Stop before close

Status: design, pre-registered before the fleet builds it. Verified against herdr 0.9.5 and opencode 2.2.4 on
2026-12-28.

## The gap

Closing a workspace whose pane runs an agent session, removing its worktree, or stopping the session that holds it
left processes running on the machine: sixteen per opencode session with the configuration of this machine. Two
kinds survive, for two reasons (both measured live):

- The pane's own process tree (its shell, the agent, what the agent started inside the tree) is not stopped by
  `herdr workspace close` or `herdr session stop` in a way that reaches every descendant.
- The MCP servers of an agent's opencode session are not in the pane's tree at all. Their parent is the shared
  `opencode serve --service` daemon; the only thing that ties them to the session from outside is their working
  directory, the session's directory. A graceful SIGTERM to the agent ends the agent in two seconds and leaves all
  sixteen running; `opencode api session.remove` leaves them too.

## The change

### 1. What is stopped, and how

A new module, `src/herdr/proctree.ts`, pure and testable against a fake procfs, does the work in one function:

```ts
stopBeforeClose({ shellPids, cwdRoots, exclude? }, proc = linuxProc): Promise<StopReport>
```

- `shellPids`: the roots of pane trees. Every descendant is collected through the parent-pid chain, children first,
  so a parent cannot re-spawn what was just stopped.
- `cwdRoots`: directories whose processes a service started. Every process whose working directory is under one of
  them is collected (a deleted directory reads with the suffix " (deleted)", which is stripped before the match).
- Never signalled: the caller's own process and its ancestors (`exclude`), pid 1, and anything whose working
  directory is elsewhere. A plain workspace's directory is never a `cwdRoot`.
- SIGTERM to everything collected, a named wait (3 s by default), then SIGKILL to what is left, a second named
  wait. The report counts what was matched, terminated, killed and left, and names each process.
- Linux only, by `/proc`: where `/proc` cannot be read, nothing is signalled and the report says why. The close
  still happens.

### 2. The roots of a closing operation

`src/herdr/close-roots.ts` reads them from herdr, through the spec layer as every command does:

- A workspace: `herdr pane list --workspace <id>` gives its panes; `herdr pane process-info --pane <id>` gives each
  pane's `shell_pid` (herdr 0.9.5, verified live). Its `checkout_path` is a `cwdRoot` only when it is a linked
  worktree (`is_linked_worktree: true`): a checkout herdr created and owns. The main checkout and a plain
  workspace's directory are never roots.
- A named session: every workspace of that session, read with `herdr --session <name> workspace list`, both halves.

Two new spec builders (`paneList`, `paneProcessInfo`) and two parsers (`parsePaneList`, `parsePaneProcessInfo`),
validated against the CLI on this machine as the rest of the suite is.

### 3. The three tools

`workspace_close`, `worktree_remove` and `session_stop` stop first, then run their command. Their result is two
text blocks: the CLI's output, unchanged, then a second block with one line more: `stopped 17 processes
(0 by SIGKILL)`, or `no process to stop`, or `processes: not stopped (<reason>)`. When the roots cannot be read
(a workspace already gone, a session already stopped), the command is run all the same: when it runs, the second
block says, before that line, what was not read, and when it fails (gone for herdr too) the tool returns herdr's
error alone, one block, as before. The descriptions say what is stopped and what is not. Over `machine` or
`remote` the pane is on another machine: nothing is read, nothing is signalled here, the command runs as before,
and the line says `processes: not stopped (the workspace is on another machine)`.

### 4. The smaller follow-ups, in the same pass

- `agent_health` weighs `done` as it weighs `idle`: a full TUI on an unfocused pane rests on `done`, and an agent in
  that state with a recent error, or without its transcript, derived `healthy`.
- `sessionSocketPath("default")` is the default session's socket: herdr resolves `--session default` to it
  (verified live), and `wait_start` with `session: "default"` looked for a socket that does not exist.
- The README says "verified live on v2.0.27" where the machine runs 2.2.4: both are named.

## The end-to-end test

`tests/live.stop-before-close.test.ts`, opt-in by the same variable as the first e2e, run by the same script. In a
scratch named session: a worktree workspace; in its pane, a marker process that ignores SIGHUP and is detached;
then `workspace_close` through the tool: the marker is gone and the line says so. The same through `worktree_remove`
and through `session_stop`. A plain workspace's directory is proven never to be a root: a marker started in a plain
workspace whose directory is NOT a checkout is left alone by the sweep when the pane's tree alone is stopped. At the
end, nothing is left on the machine.

## Ownership

| Unit          | Owns                                                                                                                                                                             |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| proctree      | `src/herdr/proctree.ts`, `tests/proctree.test.ts`                                                                                                                                |
| closing tools | `src/herdr/close-roots.ts`, `src/herdr/spec-pane.ts`, `src/herdr/outputs.ts`, `src/mcp/tools/workspace.ts`, `src/mcp/tools/worktree.ts`, `src/mcp/tools/session.ts`, their tests |
| follow-ups    | `src/herdr/health.ts`, `src/herdr/socket.ts`, `README.md`, their tests                                                                                                           |
| e2e           | `tests/live.stop-before-close.test.ts`, `package.json` (the one script), this document                                                                                           |

`src/herdr/proctree.ts` and `src/herdr/close-roots.ts` are pre-registered on the pass branch with their signatures
and stub bodies: the closing tools unit codes against them while proctree is built.

## As run

Run on 2026-12-28 against herdr 0.9.5, on the pass branch with `tests/live.stop-before-close.test.ts`: three green
runs of `npm run e2e:session`, which runs both e2e files (`Tests 6 passed (6)` each: the four scenarios of this
test, about 17.8 s, and the two legs of the first e2e), at 18:37:49 (30.3 s), at 18:38:58 (24.4 s) and at
18:39:39 (23.9 s). Every one ended with `teardown: nothing is left`, once per file. The proof by hand after each
run: no `cowbell-e2e-*` session, no directory under `~/.herdr/worktrees/` of a scratch repository, no process
with a working directory under the scratch directories, no marker alive. The same lines in all three runs.

- `workspace_close` on a linked worktree's workspace: `stopped 2 processes (0 by SIGKILL)`. The tree marker and the
  detached one, both gone; the workspace gone from the session's list.
- `worktree_remove`: `stopped 2 processes (0 by SIGKILL)`. Both gone; the checkout gone.
- `session_stop`, called on the default session for the named one: `stopped 2 processes (0 by SIGKILL)`. Both
  gone; `herdr session list` shows the session stopped.
- The plain workspace, the safety rule: `stopped 1 processes (0 by SIGKILL)`. The tree marker is gone; the DETACHED
  marker is still alive after the close, as designed, and the test stops it itself. The count names the tree
  alone: the pane's shell is left to herdr, and a plain directory is never a root.
- Every closing call took about 3 s: the sweep's SIGTERM wait is a fixed one, and a `sleep` marker dies at once.
- The first e2e, on a real agent session: its `worktree_remove` reads the CLI's JSON in the first text block and
  `stopped 18 processes (0 by SIGKILL)` in the second; its own belt then finds nothing left to stop.
