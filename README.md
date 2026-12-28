<div align="center">

# cowbell

**Drive [herdr](https://github.com/herdrdev/herdr) fleets from any AI agent.**

Properly typed MCP tools for terminal workspace, pane, and agent control.

[![CI](https://github.com/WSHAPER/cowbell/actions/workflows/ci.yml/badge.svg)](https://github.com/WSHAPER/cowbell/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%E2%89%A522-green.svg)](#requirements)
[![herdr](https://img.shields.io/badge/herdr-0.9.5-orange.svg)](#requirements)

</div>

---

## Why

AI agents don't stick to prose protocols. You can write a detailed playbook for driving a terminal multiplexer, but the agent will improvise. Reviewing shell calls in agent output is error-prone: the agent's native language is tool calls, not command strings.

cowbell exposes [herdr](https://github.com/herdrdev/herdr)'s workspace, pane, and agent operations as typed MCP tools with schemas the agent can discover and self-check against. Instead of hoping the agent constructs the right `herdr agent prompt --until idle --timeout 90000 target "text"` invocation, it calls a tool with named parameters, validated before execution.

When the CLI underneath changes, the drift tripwire names the exact break instead of your fleet silently dying.

## Quick start

```bash
git clone https://github.com/WSHAPER/cowbell.git
cd cowbell
npm install
npm test
```

Add to your MCP client config:

```json
{
  "mcpServers": {
    "cowbell": {
      "command": "npx",
      "args": ["tsx", "src/bin/stdio.ts"],
      "cwd": "/path/to/cowbell"
    }
  }
}
```

## Tools

### Workspaces

| Tool               | Description                               |
| ------------------ | ----------------------------------------- |
| `workspace_list`   | List herdr workspaces                     |
| `workspace_get`    | Show one workspace                        |
| `workspace_create` | Create a workspace, returns the root pane |
| `workspace_close`  | Close a workspace                         |
| `workspace_focus`  | Focus a workspace                         |

### Panes

| Tool             | Description                    |
| ---------------- | ------------------------------ |
| `pane_get`       | Get pane details               |
| `pane_read`      | Read terminal output           |
| `pane_send_text` | Type text without Enter        |
| `pane_send_keys` | Send key presses               |
| `pane_run`       | Type a command and press Enter |

### Agents

| Tool             | Description                                                                         |
| ---------------- | ----------------------------------------------------------------------------------- |
| `agent_list`     | List recognized agents                                                              |
| `agent_get`      | Show one agent                                                                      |
| `agent_read`     | Read agent terminal output (pane view)                                              |
| `agent_messages` | Read an agent's structured transcript (channel-labeled)                             |
| `agent_health`   | One verdict: process liveness + state (blind spots flagged) + transcript error tail |
| `agent_prompt`   | Submit a prompt (types + Enter; `deliver_when: now \| idle`)                        |
| `agent_wait`     | Block until a status                                                                |
| `agent_start`    | Start an agent in an existing pane (`model` or `args`)                              |
| `agent_focus`    | Focus an agent pane                                                                 |
| `agent_rename`   | Rename an agent                                                                     |
| `models_list`    | List local opencode models, default marked (discovery)                              |

### Waits & reminders (session-owned)

| Tool              | Description                                                                         |
| ----------------- | ----------------------------------------------------------------------------------- |
| `wait_start`      | Non-blocking wait until a status; returns `{wait_id}` (timeout REQUIRED)            |
| `file_wait_start` | Non-blocking report-marker watch: file matches a regex AND is quiet `stability_ms`  |
| `wait_next`       | BLOCK until any owned wait terminates; the drained batch is the completion notice   |
| `wait_status`     | One (`wait_id`) or all waits owned by THIS cowbell process                          |
| `wait_cancel`     | Cancel one (`wait_id`) or all owned waits                                           |
| `reminder_start`  | Arm a scheduled self-reminder: at fire time cowbell injects `text` into the session |

Every herdr-backed tool accepts optional `machine`, `remote` or `session` parameters (mutually exclusive); an empty string is refused for any of the three, never read as not given. Without them, commands run against the default local herdr session. Remote workspaces and agents are invisible in the local UI, so callers opt in per call. Exceptions: `models_list` (local opencode API) and the process-local wait/reminder tools (watched files, this cowbell process, or the local opencode service) take no transport params, `wait_start` (a local herdr events socket) never takes `machine`/`remote`, and neither do the machine tools; the saved SSH-machine registry lives in the local herdr client by construction.

`session` is THIS machine: a named local herdr session has its own socket (`~/.config/herdr/sessions/<name>/herdr.sock`), its own workspaces and agents, but the same opencode service and the same filesystem as the default session — so whatever is local by nature applies to it unchanged, and only `machine` and `remote` degrade anything. The opencode API — `models_list`, the structured channel of `agent_messages`, the transcript tail of `agent_health`, the injection of `reminder_start` — is one service per machine, and a named session's agents reach it: on `machine`/`remote`, `agent_messages` falls back to the pane and `agent_health` reports its tail unavailable, each with the reason it publishes; on `session` both stay. `file_wait_start`, `wait_next`, `wait_status` and `wait_cancel` read THIS cowbell process and THIS filesystem: no transport parameter, for any transport. `models_list`, `reminder_start` and the machine tools take none either — there is nothing to route.

`workspace_close`, `worktree_remove` and `session_stop` stop first, then run their command: every pane's process tree, collected from the shell pid herdr reports (the shell itself is left to herdr), and, for a linked worktree, every process whose working directory is under its checkout, which is how the MCP servers of an agent session are found. A plain workspace's directory is never a root. Where `/proc` cannot be read nothing is stopped and the result says so; when a root cannot be read the command runs all the same, and the result names it. `session_stop` reads the workspaces of the session named, on this machine, whoever runs the command.

### Tabs

| Tool         | Description                                             |
| ------------ | ------------------------------------------------------- |
| `tab_list`   | List tabs (active workspace by default)                 |
| `tab_create` | Create a tab (active workspace by default)              |
| `tab_get`    | Show one tab                                            |
| `tab_focus`  | Focus a tab                                             |
| `tab_rename` | Rename a tab (label keeps spaces verbatim, never split) |
| `tab_close`  | Close a tab                                             |

### Sessions

| Tool             | Description                                      |
| ---------------- | ------------------------------------------------ |
| `session_list`   | List named persistent sessions                   |
| `session_stop`   | Stop a named persistent session                  |
| `session_delete` | Delete a stopped session by name (stop it first) |

### Machines

| Tool              | Description                                                             |
| ----------------- | ----------------------------------------------------------------------- |
| `machine_list`    | List machines saved in the local SSH registry                           |
| `machine_status`  | Check saved machines without auth prompting (all when label/id omitted) |
| `machine_rename`  | Rename a saved SSH machine (sets the sidebar label)                     |
| `machine_remove`  | Remove a saved SSH machine from the local registry                      |
| `machine_enable`  | Enable a saved SSH machine in the local registry                        |
| `machine_disable` | Disable a saved SSH machine in the local registry                       |

The saved-SSH-machine registry lives in the LOCAL herdr client, so these tools take no `machine`/`remote` transport params. `machine add` and `machine reconnect` are deliberately not wrapped: interactive SSH authentication flows.

## Transcript view vs pane view

Two ways to read an agent, two different questions:

- **`agent_messages`, the transcript view.** Resolves the target through `herdr agent get`; recognized agents carry an `agent_session{source, agent, kind, value}` reference (native opencode `ses_...` ids). For opencode sessions it queries the local opencode background-service HTTP API (`opencode api` handles discovery + auth) and returns a validated, normalized transcript: user/assistant turns with texts, reasoning, tool name + status, plus event entries (`system`, `synthetic`, `idle`, `agent-switched`, ...). Every result carries an explicit `channel` field:
  - `channel: "structured"`: read from the native session API.
  - `channel: "pane_fallback"`: no native session available (pane-level agent), a non-opencode session, a `machine`/`remote` transport, or the API was unreachable; the result says why in `reason` and carries the pane text instead. Pane scraping here is a deliberate keep, not an accident.
- **`agent_read`, the pane view.** The raw terminal: spinner frames, blocked-state prompts, exactly what is on screen right now. This is what you want for UI-state questions ("is it showing a permission prompt?"); the transcript is what you want for "what has it said/done?"

## Queue-of-one prompt delivery

`agent_prompt` accepts `deliver_when`:

- `"now"` (default): submit immediately; `wait`/`until`/`timeout_ms` behave as one `herdr agent prompt` call.
- `"idle"`: first blocks on `herdr agent wait --until idle` (event-driven; `timeout_ms` guards that wait), then submits, so the text lands as the agent's next input. Exactly two calls, no general queue, no persisted state, no daemon; cowbell stays a stateless validated wrapper. Combining `"idle"` with `wait`/`until` is a validation error (the flow already owns the waiting).

## Model selection: typed at start, discovered read-only

`agent_start` accepts `model`, a non-empty selector like `zai/glm-5.3` (optional `#variant` suffix), compiled per kind after `--` in the herdr argv: opencode spawns run `mini -m <model>` (opencode's full TUI takes no model flag at all, verified live on v2.0.27 and v2.2.4; `mini` is its interactive surface that does), every other kind gets the common `-m <model>`. herdr's argv stays authoritative; cowbell never invents flags. `model` and `args` are mutually exclusive (a validation error, no silent precedence): use `model` for the common case, `args` when you need full control of the agent binary's argv. The value is NOT checked against a live model list at start time; spawn stays offline-safe, and an unknown selector still spawns (the failure surfaces only when the model is first used), so discover selectors first. One trade-off: opencode model spawns run the minimal interface, and herdr links a native agent_session only for the full TUI, so `agent_messages` on such agents degrades to its documented pane_fallback channel.

Discovery is the separate, read-only tool: `models_list` queries the local opencode background service (`GET /api/model` + `GET /api/model/default` via the `opencode api` CLI, which handles discovery + auth) and returns

```json
{
  "models": [
    {
      "model": "zai/glm-5.3",
      "provider": "zai",
      "name": "GLM-5.3",
      "variants": ["low", "high", "max"],
      "default": true
    }
  ],
  "default": "zai/glm-5.3"
}
```

The `model` field is exactly the string `agent_start` wants (and `opencode mini -m` / `opencode run -m` accept); the default is returned at the top level and flagged on its entry (null when nothing is configured). No routing, no pool economy; just typed selection plus honest discovery.

## Session-owned waits

`wait_start` / `wait_status` / `wait_cancel` fix the collateral/leak/hang class of blocking waits **by construction**: a wait is a resource owned by the cowbell process that created it.

- **In-memory, per-process, nothing else.** All wait state lives inside one cowbell instance: no files, no daemon, no durability. When the process dies, its waits die with it: an orchestrator's `pkill` can never touch another session's waits, and stale waits can never accumulate anywhere. Cross-session invisibility is the point: `wait_status` reports exactly what THIS process owns.
- **Non-blocking by design.** `wait_start` returns `{wait_id}` immediately; poll `wait_status` (states: `pending | fired | timed_out`, `result` carries the status that fired). It is not a queue: no ordering, no priority, no delivery semantics; just owned status observation.
- `timeout_ms` is **required** and enforced client-side; no wait can outlive its deadline, no matter what the transport does.

### `wait_next`: the completion notification

MCP servers cannot push into an opencode session — the client drops every server→client notification except logging (which only reaches the logger) and list-changed ([anomalyco/opencode#48855](https://github.com/anomalyco/opencode/issues/48855); progress notifications fare no better, [#24965](https://github.com/anomalyco/opencode/issues/24965)). So the tool result is the notification: `wait_next` **blocks the calling tool call** until at least one owned wait (any kind) reaches a terminal state (`fired`/`timed_out`/`failed`), then returns the whole drained batch of terminal records. The orchestrator parks **one** call instead of polling `wait_status` or spawning background `herdr agent wait` shells — no flaky CLI primitive in the loop, no silent notification loss, and the wake-up is protocol-guaranteed because the agent loop suspends on the in-flight tool call (opencode holds MCP tool calls open for up to 12h by default). Parking is event-driven (zero wake-ups between transitions); `timeout_ms` bounds only the call and expires with `{events: [], pending: N, timed_out: true}` — the cue to call again. Events are drained exactly once; `wait_status` remains the full-state view; `wait_cancel` emits nothing.

- **Direct socket subscription.** Waits subscribe to the local herdr socket's `pane.agent_status_changed` events (newline-delimited JSON over `~/.config/herdr/herdr.sock`, or `HERDR_SOCKET_PATH`) rather than shelling out to `herdr agent wait`; that CLI primitive hangs intermittently, so cowbell routes around it. The current status is checked first via an authoritative `agent.list` read (already-matched targets fire immediately, no subscription at all).
- **`events_lost` handling.** Per herdr socket semantics, when a subscriber falls behind retained history the server sends an `events_lost` error and closes the connection. cowbell then resubscribes and reconciles from a fresh authoritative read; buffered events are never replayed, and the read is the truth after a gap. The same recovery covers plain stream death, and the deadline timer is never cleared during recovery (clearing it would resurrect the hang class).

```json
// wait_status -> { "waits": [ ... ] } or one record:
{
  "wait_id": "wait_1f0c…",
  "target": "w4C:p1",
  "pane_id": "w4C:p1",
  "until": ["idle"],
  "state": "fired",
  "result": "idle",
  "started_ms": 1792177611227
}
```

## Scheduled self-reminders

`reminder_start` arms the registry's third wait kind, whose terminal act is a mutation: at the fire time cowbell injects `text` into the target session via the opencode `session.prompt` API (`delivery: "steer"` by default — it starts a turn on an idle session and steers a busy one's in-flight turn). **The injected prompt IS the wakeup**: no MCP push channel reaches an opencode session (the [#48855](https://github.com/anomalyco/opencode/issues/48855) verdict behind `wait_next`), so a reminder routes around the protocol by becoming an ordinary user turn. This tool **mutates the target conversation on a timer — that is the feature**, not a side effect: it is the one wait whose completion lands inside a session instead of a tool result.

- **Target: the calling session by default.** cowbell resolves the caller from the request's `ai.opencode/sessionID` meta (opencode's documented per-request identity channel — MCP-spawned cowbell processes get no session env); pass `session_id` explicitly to remind another session. Neither present fails the start with an honest error: a reminder that cannot resolve its target would only ever fail at fire time.
- **Scheduling.** Exactly one of `in_ms` (relative) or `at_ms` (absolute epoch ms, strictly future — a past fire time is never silently immediate). Recurring `every_ms` (1-minute floor) re-arms after each fire; `until_ms` is the hard end bound, defaulting to started + 7 days — the Claude Code session-scoped scheduled-task expiry precedent.
- **Same ownership doctrine as every wait.** The reminder lives in-memory in THIS cowbell process and dies with it: an opencode server restart or config reload drops pending reminders silently. A durability tier (opencode automations, v2.3.1+) is a deliberate follow-up, not a property of this tool — treat armed reminders as process-local intentions, not appointments.
- **Fire failures are terminal, not silent.** A failed injection (e.g. the background service down at fire time) is retried on a bounded ladder, then records state `failed` + `reason` — visible in `wait_status`, drained by `wait_next` like any terminal event.

Reminder records flow through the same registry as every wait — `kind: "reminder"`, `target` = the `ses_...` session id, listed intermixed by `wait_status`, disarmed by `wait_cancel`, terminals drained by `wait_next`. `timed_out` is unreachable for reminders: their bound is `until_ms`, and reaching it is a normal completion, not a timeout.

```json
// wait_status -> one reminder record:
{
  "wait_id": "wait_9d3a…",
  "kind": "reminder",
  "target": "ses_e09a1f975ffe3LgorEkqo5YRrZ",
  "text": "reminder: check wait_status and evaluate finished deliverables",
  "delivery": "steer",
  "fire_at_ms": 1792178511227,
  "until_ms": 1792782411227,
  "state": "fired",
  "fired_count": 1,
  "last_fired_ms": 1792178511310,
  "started_ms": 1792177611227
}
```

The fleet pattern: arm `reminder_start`, then park `wait_next` — the drain returns when anything terminates, while the injected prompt is what wakes an idle orchestrator at the scheduled time.

## Drift detection

```
src/herdr/spec*.ts              every herdr command, single source (split by domain)
tests/fixtures/herdr-surface.txt     captured --help output
tests/upstream.drift.test.ts         cross-checks spec vs fixture

src/herdr/socket.ts             raw herdr events-socket client (waits)
tests/fixtures/herdr-events-surface.json   captured events.subscribe contract
tests/herdr-events.drift.test.ts  cross-checks socket tokens vs fixture

src/opencode/spec.ts            every opencode api call, single source
tests/fixtures/opencode-session-message.json   captured operation
tests/fixtures/opencode-models.json            captured model.list + model.default
tests/fixtures/opencode-session-prompt.json    captured session.prompt POST (the fire action)
tests/opencode.drift.test.ts             cross-checks spec vs fixture
tests/opencode.models.drift.test.ts      cross-checks model surface vs fixture
tests/opencode.reminder.drift.test.ts    cross-checks prompt params/body vs fixture
```

When herdr renames a flag or subcommand:

```bash
npm run reference:update    # pull upstream source
npm run reference:surface   # re-capture --help tree
npm test                    # names the exact broken builder
```

When herdr renames the events socket surface (`events.subscribe`, the
`pane.agent_status_changed` subscription variant, or the pushed event
contract the wait registry reads):

```bash
npm run reference:herdr-events   # re-capture the events contract
npm test                         # names the exact token
```

When opencode renames the message operation, its parameters, or the
message/part type unions:

```bash
bash scripts/dump-opencode-surface.sh   # re-capture the operation
npm test                                # names the exact token
```

When opencode renames the model operations (`model.list`,
`model.default`) or drops a `Model.Info` key the models view pins:

```bash
npm run reference:opencode-models       # re-capture both operations
npm test                                # names the exact token
```

## Requirements

- Node.js >= 22
- [herdr](https://github.com/herdrdev/herdr) >= 0.9.5 on PATH (for local tools) or reachable via SSH (for remote tools)

## Development

```bash
npm run build          # compile to dist/
npm run typecheck      # tsc --noEmit
npm run lint           # eslint (typechecked)
npm run test           # vitest
npm run e2e            # full loop against live herdr
npm run e2e:wait-own-pane -- /tmp/evidence.json   # own-pane wait-until-idle live e2e
npm run e2e:session            # opt-in e2e: a named session driven through the built server (COWBELL_E2E_SESSION_TRANSPORT=1)
npm run bench          # e2e + hyperfine
```

## Deploy: the terminal-config submodule chain

The live cowbell MCP server runs from the `dist/` build inside the terminal-config checkout (`terminal-config/cowbell/dist/bin/stdio.js`), pinned by a submodule gitlink — and `dist/` is gitignored, so the pointer alone deploys nothing. Landing a tool-surface commit on `main` therefore chains to that deploy copy: the `.githooks/post-commit` hook runs `scripts/deploy.sh`, which pushes dev `main`, fast-forwards the `terminal-config/cowbell` submodule to `origin/main`, rebuilds `dist/` with the same incantation agent-config's installer uses, and records a single-purpose `bump cowbell (<sha>: <subject>, +N)` gitlink commit in terminal-config, then pushes the parent.

One-time activation per clone: `npm run hooks:install` (sets `core.hooksPath` to the tracked `.githooks/`; the relative path means linked worktrees resolve their own copy whenever their branch carries it). Opt out with `COWBELL_DEPLOY=off` in the environment. The hook fires only for commits on `main` that touch the built surface (`src/**`, `package.json`, `package-lock.json`); fleet-worktree commits stay quiet until they land on `main`. `npm run deploy` runs the same chain on demand, and `scripts/deploy.sh --dry-run` prints the resolved plan without touching anything.

`npm run deploy:reload` reconnects the cowbell MCP server in every open opencode location (a single `experimental.mcp.connect` is a stop+start under the server lock — the fresh process re-fetches the tool list, and running sessions re-read tools on their next step). It is deliberately NOT part of the commit hook: a reconnect kills any in-flight cowbell tool call, which mid-fleet-wave is exactly the wrong moment.

## License

[MIT](LICENSE)
