import { runHerdr } from "./exec.js";
import { isOffThisMachine } from "./messages.js";
import {
  parsePaneList,
  parsePaneProcessInfo,
  parseWorkspaceList,
  type ListedWorkspace,
} from "./outputs.js";
import {
  stopBeforeClose,
  summaryLine,
  type StopOptions,
  type StopReport,
} from "./proctree.js";
import { paneList, paneProcessInfo } from "./spec-pane.js";
import { workspaceList } from "./spec-workspace.js";
import { withTransport, type Transport } from "./transport-args.js";

/**
 * The roots a closing operation must stop first (design: docs/stop-before-close.md):
 * the shells of the panes it closes, and, for a linked worktree only, the
 * checkout herdr owns, whose processes a service may have started.
 *
 * Read from herdr through the spec layer, as every command is. Nothing
 * here throws: a root that cannot be read is named in `unreadable`, and
 * the close still happens (the tool says what was not read).
 */

export interface CloseRoots {
  /** The `shell_pid` herdr reports for every pane of the operation. */
  shellPids: number[];
  /** The checkout of every linked worktree the operation removes. Never a plain directory. */
  cwdRoots: string[];
  /** Set when a root could not be read, with the reason: the close still happens. */
  unreadable?: string;
  /**
   * Set when the operation runs on ANOTHER machine (the transport
   * `machine` or `remote`): nothing was read, a shell pid read over
   * there being an innocent process HERE, and `stopFirst` stops
   * nothing. The command runs all the same.
   */
  onAnotherMachine?: true;
}

/** Why nothing is stopped over `machine` or `remote`, as the second block says it. */
const ON_ANOTHER_MACHINE = "the workspace is on another machine";

/** The two halves of a closing tool; the tests inject fakes, so no test reaches herdr or procfs. */
export interface CloseDeps {
  /** Reads the roots. The real one runs read-only herdr commands. */
  roots: (id: string, t?: Transport) => Promise<CloseRoots>;
  /** Stops them. The real one is stopBeforeClose (Linux procfs). */
  stop: (opts: StopOptions) => Promise<StopReport>;
}

function why(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** The report of a stop that did not run: nothing matched, nothing done, `skipped` says why. */
function notStopped(reason: string): StopReport {
  return {
    matched: 0,
    terminated: 0,
    killed: 0,
    left: 0,
    skipped: reason,
    processes: [],
  };
}

/**
 * The roots of a closing operation that runs on ANOTHER machine (the
 * transport `machine` or `remote`): nothing is read and nothing is
 * signalled HERE, where the stop runs against the local `/proc`. Null
 * otherwise: the roots are read as they always were, over the
 * transport `session` (a named session of this machine) included.
 */
export function rootsOnAnotherMachine(t?: Transport): CloseRoots | null {
  return isOffThisMachine(t)
    ? { shellPids: [], cwdRoots: [], onAnotherMachine: true }
    : null;
}

async function listWorkspaces(t?: Transport): Promise<ListedWorkspace[]> {
  return parseWorkspaceList(await runHerdr(withTransport(workspaceList(), t)));
}

/** `[checkout_path]` ONLY for a linked worktree: never the main checkout, never a plain workspace's directory. */
function linkedCheckout(ws: ListedWorkspace): string[] {
  const wt = ws.worktree;
  return wt?.is_linked_worktree === true && wt.checkout_path
    ? [wt.checkout_path]
    : [];
}

/**
 * Every pane's `shell_pid`. A pane that cannot be read (gone already,
 * a shape cowbell does not know) is named; the others are still collected.
 */
async function shellPidsOf(
  panes: string[],
  t?: Transport,
): Promise<Pick<CloseRoots, "shellPids" | "unreadable">> {
  const shellPids: number[] = [];
  const unreadable: string[] = [];
  for (const pane of panes) {
    try {
      const out = await runHerdr(withTransport(paneProcessInfo(pane), t));
      shellPids.push(parsePaneProcessInfo(out).shell_pid);
    } catch (err) {
      unreadable.push(`pane ${pane}: ${why(err)}`);
    }
  }
  return unreadable.length
    ? { shellPids, unreadable: unreadable.join("; ") }
    : { shellPids };
}

/** The roots of ONE listed workspace: its panes' shell pids, and its checkout when it is a linked worktree. */
async function rootsOfWorkspace(
  ws: ListedWorkspace,
  t?: Transport,
): Promise<CloseRoots> {
  const cwdRoots = linkedCheckout(ws);
  let panes: string[];
  try {
    const out = await runHerdr(
      withTransport(paneList({ workspace: ws.workspace_id }), t),
    );
    panes = parsePaneList(out);
  } catch (err) {
    // The checkout is still a known root: collected, with the panes named as not read.
    return {
      shellPids: [],
      cwdRoots,
      unreadable: `panes of ${ws.workspace_id}: ${why(err)}`,
    };
  }
  return { cwdRoots, ...(await shellPidsOf(panes, t)) };
}

/** Many workspaces' roots as one: duplicates dropped, every reason kept. */
function mergeRoots(parts: CloseRoots[]): CloseRoots {
  const unreadable = parts.flatMap((p) => (p.unreadable ? [p.unreadable] : []));
  return {
    shellPids: [...new Set(parts.flatMap((p) => p.shellPids))],
    cwdRoots: [...new Set(parts.flatMap((p) => p.cwdRoots))],
    ...(unreadable.length ? { unreadable: unreadable.join("; ") } : {}),
  };
}

/** The roots of one workspace, read on the given transport (the default session when none). */
export async function workspaceCloseRoots(
  id: string,
  t?: Transport,
): Promise<CloseRoots> {
  let listed: ListedWorkspace[];
  try {
    listed = await listWorkspaces(t);
  } catch (err) {
    return {
      shellPids: [],
      cwdRoots: [],
      unreadable: `workspace list: ${why(err)}`,
    };
  }
  const ws = listed.find((w) => w.workspace_id === id);
  if (!ws) {
    return {
      shellPids: [],
      cwdRoots: [],
      unreadable: `workspace ${id} not found`,
    };
  }
  return rootsOfWorkspace(ws, t);
}

/**
 * The roots of every workspace of the NAMED local session, both halves.
 * A session of THIS machine is the one being stopped, whoever runs the
 * command, so its workspaces are listed here; over `machine` or
 * `remote` the tool reads nothing (rootsOnAnotherMachine).
 */
export async function sessionCloseRoots(name: string): Promise<CloseRoots> {
  const t: Transport = { kind: "session", name };
  let listed: ListedWorkspace[];
  try {
    listed = await listWorkspaces(t);
  } catch (err) {
    return {
      shellPids: [],
      cwdRoots: [],
      unreadable: `workspaces of session ${name}: ${why(err)}`,
    };
  }
  const parts: CloseRoots[] = [];
  for (const ws of listed) parts.push(await rootsOfWorkspace(ws, t));
  return mergeRoots(parts);
}

/** The deps of a closing tool: the given ones over the real ones. */
export function closeDeps(deps: Partial<CloseDeps> = {}): CloseDeps {
  return {
    roots: deps.roots ?? workspaceCloseRoots,
    stop: deps.stop ?? stopBeforeClose,
  };
}

/**
 * Stop the roots first. Roots on another machine are not stopped, and
 * the stop is not even called: the report says why. A stop that throws
 * (it should not) is reported as a report with its reason, never
 * allowed to keep the close from running.
 */
export async function stopFirst(
  roots: CloseRoots,
  stop: CloseDeps["stop"] = stopBeforeClose,
): Promise<StopReport> {
  if (roots.onAnotherMachine) return notStopped(ON_ANOTHER_MACHINE);
  try {
    return await stop({ shellPids: roots.shellPids, cwdRoots: roots.cwdRoots });
  } catch (err) {
    return notStopped(why(err));
  }
}

/**
 * The result of a closing tool, as TWO text blocks. The first is the
 * CLI's text BYTE FOR BYTE (nothing appended, no separator added): a
 * consumer that parses the CLI's JSON reads that block alone. The
 * second is beside it: `roots not read: ...` (only when something was
 * not read) and the one line of summaryLine(report).
 */
export function closingBlocks(
  cliText: string,
  roots: CloseRoots,
  report: StopReport,
): { type: "text"; text: string }[] {
  const notRead = roots.unreadable
    ? `roots not read: ${roots.unreadable}\n`
    : "";
  return [
    { type: "text", text: cliText },
    { type: "text", text: `${notRead}${summaryLine(report)}` },
  ];
}

/**
 * What every closing tool does first, said the same way three times: the
 * description is the model's only warning that processes are signalled.
 */
export const STOP_FIRST =
  "Stops first, then runs the command: every pane's process tree, collected from the " +
  "shell pid herdr reports (the shell itself is left to herdr), and, for a linked " +
  "worktree, every process whose working directory is under its checkout, which is how " +
  "the MCP servers of an agent session are found. A plain workspace's directory is never " +
  "a root. Where /proc cannot be read nothing is stopped and the result says so; when a " +
  "root cannot be read the command runs all the same and the result names it. Over " +
  "`machine` or `remote` the workspace is on another machine: nothing is read and " +
  "nothing is stopped on this machine.";
