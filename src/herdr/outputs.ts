import { z } from "zod";
import { parseJsonOrThrow, parseOrThrow } from "../parse.js";

/**
 * OUTPUT contracts for the herdr commands whose stdout cowbell parses
 * (the counterpart to schemas.ts, which guards inputs).
 *
 * herdr prints one JSON object per command on stdout:
 *
 *   {"id":"cli:agent:get","result":{"agent":{...},"type":"agent_info"}}
 *   {"id":"cli:agent:list","result":{"agents":[...],"type":"agent_list"}}
 *
 * These envelopes are EXTERNAL surfaces, so the schemas validate the
 * fields cowbell relies on and `.passthrough()` the rest — a new
 * herdr field must not break transcript reads. A renamed/removed
 * contract field fails loud right here.
 */

/** The native session reference herdr attaches to recognized agents. */
const agentSessionSchema = z
  .object({
    /** Agent kind that owns the session, e.g. "opencode". */
    agent: z.string().min(1),
    /** Reference kind; "id" means `value` is the native session id. */
    kind: z.string().min(1),
    /** Where herdr learned it, e.g. "herdr:opencode". */
    source: z.string().min(1),
    /** The native session id, e.g. an opencode "ses_..." id. */
    value: z.string().min(1),
  })
  .passthrough();
export type AgentSession = z.output<typeof agentSessionSchema>;

/** One agent entry as printed by `agent get` / `agent list`. */
const agentEntrySchema = z
  .object({
    agent: z.string().min(1),
    agent_session: agentSessionSchema.optional(),
    agent_status: z.string().optional(),
    pane_id: z.string().optional(),
    workspace_id: z.string().optional(),
    cwd: z.string().optional(),
    name: z.string().optional(),
  })
  .passthrough();
export type AgentEntry = z.output<typeof agentEntrySchema>;

const agentInfoEnvelope = z
  .object({
    id: z.string(),
    result: z
      .object({
        agent: agentEntrySchema,
        type: z.literal("agent_info"),
      })
      .passthrough(),
  })
  .passthrough();

const agentListEnvelope = z
  .object({
    id: z.string(),
    result: z
      .object({
        agents: z.array(agentEntrySchema),
        type: z.literal("agent_list"),
      })
      .passthrough(),
  })
  .passthrough();

const agentListResult = z
  .object({
    agents: z.array(agentEntrySchema),
    type: z.literal("agent_list"),
  })
  .passthrough();

const DRIFT = "herdr output drifted from the expected shape";

/** Parse `herdr agent get <target>` stdout. Throws on contract drift. */
export function parseAgentInfo(stdout: string): AgentEntry {
  return parseJsonOrThrow("parseAgentInfo", agentInfoEnvelope, stdout, DRIFT)
    .result.agent;
}

/** Parse `herdr agent list` stdout. Throws on contract drift. */
export function parseAgentList(stdout: string): AgentEntry[] {
  return parseJsonOrThrow("parseAgentList", agentListEnvelope, stdout, DRIFT)
    .result.agents;
}

/**
 * Parse an `agent.list` RESULT (the `result` half of the envelope) —
 * the socket API returns the same body the CLI wraps, and the wait
 * registry reads it straight off the socket.
 */
export function parseAgentListResult(result: unknown): AgentEntry[] {
  return parseOrThrow("parseAgentListResult", agentListResult, result, DRIFT)
    .agents;
}

// -- the closing operations (design: docs/stop-before-close.md) --------------
//
// What the three closing tools read before they stop anything. Shapes
// captured from the CLI on 2026-12-28 (herdr 0.9.5):
//
//   {"id":"cli:workspace:list","result":{"type":"workspace_list","workspaces":[
//     {"workspace_id":"wB2",...},                          (a plain workspace)
//     {"workspace_id":"wG1","worktree":{"checkout_path":"/repo",
//      "is_linked_worktree":false,...}}]}                  (the main checkout)
//   {"id":"cli:pane:list","result":{"panes":[{"pane_id":"w36:p1",...}],"type":"pane_list"}}
//   {"id":"cli:pane:process_info","result":{"process_info":{"pane_id":"w36:p1",
//     "shell_pid":123,"foreground_processes":[{"pid":456,"argv":[...],
//     "cmdline":"...","cwd":"/dir","name":"..."}]},"type":"pane_process_info"}}

/** The `worktree` half of a listed workspace. Absent on a plain workspace. */
const listedWorktreeSchema = z
  .object({
    /** The checkout herdr created and owns; a root only when the worktree is linked. */
    checkout_path: z.string().min(1).nullish(),
    /** The one flag that makes `checkout_path` a root: false is the main checkout. */
    is_linked_worktree: z.boolean(),
  })
  .passthrough();

/** One entry of `workspace list`, as far as a closing operation reads it. */
const listedWorkspaceSchema = z
  .object({
    workspace_id: z.string().min(1),
    worktree: listedWorktreeSchema.nullish(),
  })
  .passthrough();
export type ListedWorkspace = z.output<typeof listedWorkspaceSchema>;

const workspaceListEnvelope = z
  .object({
    id: z.string(),
    result: z
      .object({
        type: z.literal("workspace_list"),
        workspaces: z.array(listedWorkspaceSchema),
      })
      .passthrough(),
  })
  .passthrough();

const paneListEnvelope = z
  .object({
    id: z.string(),
    result: z
      .object({
        type: z.literal("pane_list"),
        panes: z.array(z.object({ pane_id: z.string().min(1) }).passthrough()),
      })
      .passthrough(),
  })
  .passthrough();

/**
 * One foreground process of `pane process-info`. Descriptive only: the
 * stop is rooted at `shell_pid`, so a null `cwd` or `cmdline` here must
 * never make the pane unreadable and keep its tree running.
 */
const foregroundProcessSchema = z
  .object({
    pid: z.number().int().positive(),
    argv: z.array(z.string()),
    cmdline: z.string().nullish(),
    cwd: z.string().nullish(),
    name: z.string().nullish(),
  })
  .passthrough();

const processInfoSchema = z
  .object({
    pane_id: z.string().min(1),
    /** The root of the pane's process tree: the one field a closing operation relies on. */
    shell_pid: z.number().int().positive(),
    foreground_processes: z.array(foregroundProcessSchema),
  })
  .passthrough();
export type PaneProcessInfo = z.output<typeof processInfoSchema>;

const paneProcessInfoEnvelope = z
  .object({
    id: z.string(),
    result: z
      .object({
        type: z.literal("pane_process_info"),
        process_info: processInfoSchema,
      })
      .passthrough(),
  })
  .passthrough();

/** Parse `herdr workspace list` stdout. Throws on contract drift. */
export function parseWorkspaceList(stdout: string): ListedWorkspace[] {
  return parseJsonOrThrow(
    "parseWorkspaceList",
    workspaceListEnvelope,
    stdout,
    DRIFT,
  ).result.workspaces;
}

/** Parse `herdr pane list --workspace <id>` stdout into the pane ids. Throws on contract drift. */
export function parsePaneList(stdout: string): string[] {
  return parseJsonOrThrow(
    "parsePaneList",
    paneListEnvelope,
    stdout,
    DRIFT,
  ).result.panes.map((pane) => pane.pane_id);
}

/** Parse `herdr pane process-info --pane <id>` stdout. Throws on contract drift. */
export function parsePaneProcessInfo(stdout: string): PaneProcessInfo {
  return parseJsonOrThrow(
    "parsePaneProcessInfo",
    paneProcessInfoEnvelope,
    stdout,
    DRIFT,
  ).result.process_info;
}
