# Named local sessions as a transport

Status: the design, pre-registered before the fleet built it, and built since
(same day): the transport, the session-scoped `wait_start`, the local-only truth,
the end-to-end test. Verified against herdr 0.9.5 (socket protocol 22) on
2026-12-28. The unit ownership table at the end is how the work was split, kept
as the record of who owns what.

## The gap

cowbell's transport knew two kinds — `machine` (a saved SSH machine, `--machine
<label>`) and `remote` (an SSH target, `--remote <target>`) — so no tool could
address a NAMED LOCAL session of this machine (`herdr --session <name> ...`):
the sessions could be listed, stopped and deleted, but nothing could run in one.

What was verified live (herdr 0.9.5):

- `herdr --session <name> workspace list` is the API-command form for a named
  session. With no server for that name it answers `server_not_running` and
  names the socket; it does not create the session.
- `herdr --session <name> server` runs the headless server of that session;
  `herdr session list` then shows it `running`.
- The socket of a named session is
  `~/.config/herdr/sessions/<name>/herdr.sock` (`herdr session list` prints it;
  `herdr --session <name> status server` repeats it). The default session's
  socket stays `~/.config/herdr/herdr.sock`.
- `HERDR_SOCKET_PATH=<socket>` and `HERDR_SESSION=<name>` are both read by the
  herdr CLI and by cowbell's socket layer, in ONE order: `HERDR_SOCKET_PATH`,
  then `HERDR_SESSION`, then the default session. A command and a wait in one
  environment therefore resolve the same socket, always.
- A second cowbell server pointed at one named session by either variable is a
  per-process route (one MCP server entry per session), not a per-call
  transport. Before this change, the orchestrator of the default session could
  not address a named session with its tools. A pane of herdr always carries
  `HERDR_SOCKET_PATH`, which masks `HERDR_SESSION` for commands and waits alike.

## The change

### 1. The transport `session`

Spec layer (`src/herdr/schemas.ts`, `src/herdr/transport-args.ts`):

```ts
type Transport =
  | { kind: "machine"; label: string }
  | { kind: "remote"; sshTarget: string }
  | { kind: "session"; name: string };
```

`withTransport` prefixes `--session <name>` exactly as it prefixes the other
two. The name is a non-empty string, like `label` and `sshTarget`.

MCP layer (`src/mcp/transport.ts`, `src/mcp/glue.ts`): every tool wrapped in
`withT` gains an optional `session` parameter through the shared schema — no
tool registration changes. `machine`, `remote` and `session` are mutually
exclusive, validated with a message that says so; at most one is passed.

### 2. The status waits of a named session

`wait_start` gains the same optional `session` parameter (no `machine`/`remote`:
their sockets are not local). A wait carries its own socket path:

- `sessionSocketPath(name)` in `src/herdr/socket.ts` is the single source of the
  path above; `herdrSocketPath` keeps its order (`HERDR_SOCKET_PATH`, then
  `HERDR_SESSION`, then the default) and calls it for the `HERDR_SESSION` branch.
- The registry resolves and subscribes on the wait's own path — the
  authoritative `agent.list` read, the `events.subscribe` stream, and every
  resubscription after `events_lost` or a dead stream.
- A named session that is not running fails the wait honestly, with the
  connection error naming the socket path; nothing is armed.

### 3. What stays local, and what says so

The `session` transport is THIS machine. Everything that is local by nature
therefore applies to it unchanged, and must say the truth in its description:

- The opencode API — `models_list`, the structured channel of `agent_messages`,
  the transcript tail of `agent_health`, the injection of `reminder_start` — is
  one service per machine. A named session's agents reach it. Only `machine`
  and `remote` degrade (pane fallback, tail unavailable), with the reasons they
  already publish.
- `file_wait_start`, `wait_next`, `wait_status`, `wait_cancel` read THIS
  process and THIS filesystem: no transport parameter, for any transport.
- `models_list`, `reminder_start` and the machine tools take no transport
  parameter either; their descriptions name the `session` transport as sharing
  this machine, instead of staying silent about it.

## The end-to-end test

`tests/live.session-transport.test.ts`, opt-in by
`COWBELL_E2E_SESSION_TRANSPORT=1` (`npm run e2e:session` builds, then runs it).

1. A scratch git repository with one commit, under the worktree's gitignored
   `tmp/`.
2. A scratch session `cowbell-e2e-<pid of the harness>`, started headlessly with
   `herdr --session <name> server`; the test waits for its socket.
3. The BUILT server of this worktree, `node dist/bin/stdio.js`, spoken to as an
   MCP client over stdio — every call below passes `session`.
4. `worktree_create` (the scratch repository, a branch `e2e`), `agent_start`
   (opencode, a model that needs no allowance), `agent_prompt` (one line: write
   a report file), `file_wait_start` + `wait_next` on that file, `agent_read`,
   a `wait_start` on the agent (the session's own socket).
5. A second test, the proof no minimal-interface probe can make: a second probe
   as the FULL TUI (`agent_start` with no model, in a second tab of the same
   workspace), which herdr links to a native opencode session. A status wait
   armed before the prompt fires on `working` by an event of the session's own
   socket, and a second one on the end of the turn: `idle` on a focused pane,
   `done` on an unfocused one (the probe's is unfocused), so the wait takes
   either; `agent_messages` returns its structured channel and
   `agent_health` reads the transcript tail. The TUI runs opencode's default
   model. This test removes the worktree.
6. Teardown in every outcome: the session stopped AND deleted (so `herdr
session list` no longer names it), the scratch repository deleted, and the
   opencode sessions of both probes forgotten. The test asserts that nothing is
   left.

The session is never the default one, and never one that `herdr session list`
showed before the test began. Three details the test adds to the list above: it
reads the named session first (`workspace_list`, `agent_list`: empty) before the
first write; it focuses the new workspace once before `agent_start` (an unfocused
worktree workspace may have no pane yet); and `file_wait_start` fails fast on a
missing path, so the test polls briefly for the report file before arming the
file wait on it. One isolation check rides along: `workspace_list` without
`session` (the default session) must not show the worktree.

## The end-to-end test, as run

`npm run e2e:session` passed on 2026-12-28 at `herdr` 0.9.5: three times in the
unit that wrote it (12.96 s and 14.41 s wall-clock for the two on the committed
file) and once by the orchestrator on the landed tip (37.7 s wall-clock with the
build, 35.3 s of flow). Its checks saw nothing left behind after any run; what
they could not see is at the end of this section.

The second test, the full TUI, is green seven times the same day: twice in the
cure that wrote it (9.6 s and 11.0 s for the test), three times in the second
regression wave (9.5 s for the test; 20.5 s and 25 s for the file), and twice in
the cure that followed (9.7 s and 9.6 s). Each of its probes sat on an unfocused
pane, and each turn ended on `done`: the turn's end is `idle` on a focused pane
and `done` on an unfocused one (the wave changed that one variable in one
session), and the test waits for either. The wave also found what no run could
see: seven runs had left 16 processes each behind, the MCP servers the probes'
opencode sessions start (112 in all), which the teardown now stops by their
working directory, 16 in each run of the last cure; the count under the
checkouts is 0 after each.

## What it costs

`npm run fallow:health` printed 98 A at `d484ee4`, the tip the pass landed
on, against 99 A at `e132623`: the whole difference in the coupling part
(-0.8 to -1.5), from one edge the design requires (`src/mcp/tools/wait.ts`
imports `src/herdr/socket.ts`) and the fan-in of the new tests to the modules
they test. Grade A on both sides, and the three baselines byte-identical. It
prints 99 A again at this tip: the two agent test files no longer import
`src/herdr/schemas.ts` for a guard the landed order made needless, so that
part of the fan-in is gone; the edge and the rest of the fan-in remain.

## Ownership

| Unit                                   | Owns                                                                                                                                                                                                                                                                                     |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| spec + MCP plumbing                    | `src/herdr/schemas.ts`, `src/herdr/transport-args.ts`, `src/herdr/socket.ts`, `src/mcp/transport.ts`, `src/mcp/glue.ts`, `tests/herdr.validation.test.ts`, `tests/transport.test.ts`, `tests/mcp.schema.test.ts`                                                                         |
| session-scoped waits                   | `src/herdr/waits.ts`, `src/mcp/shared.ts`, `src/mcp/tools/wait.ts`, `tests/herdr.waits.test.ts`, `tests/wait-start.session.test.ts`                                                                                                                                                      |
| local-only truth + README              | `src/herdr/messages.ts`, `src/herdr/health.ts`, `src/mcp/tools/agent-health.ts`, `src/mcp/tools/agent-transcript.ts`, `src/mcp/tools/models.ts`, `src/mcp/tools/reminder.ts`, `src/mcp/tools/machine.ts`, `README.md`, `tests/agent.health.spec.test.ts`, `tests/agent.messages.test.ts` |
| the sentences that name the third kind | `src/mcp/server.ts`, `src/mcp/tools/tab.ts`, `src/mcp/tools/wait.ts`, `src/mcp/tools/session.ts` (descriptions and headers only; the behaviour of the waits is the waits row's)                                                                                                          |
| end-to-end test                        | `tests/live.session-transport.test.ts`, `package.json` (the one script)                                                                                                                                                                                                                  |
| the design and this record             | `docs/named-session-transport.md`                                                                                                                                                                                                                                                        |
