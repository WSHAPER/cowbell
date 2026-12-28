import { readdirSync, readFileSync, readlinkSync } from "node:fs";
import { sep } from "node:path";

/**
 * Stop what a closing operation leaves behind, BEFORE herdr closes the pane.
 *
 * Two kinds of process survive a close (design: docs/stop-before-close.md):
 * the pane's own process tree, collected through the parent-pid chain from
 * the shell pid herdr reports; and the MCP servers an agent session started,
 * which are children of the shared opencode service and are tied to the
 * session only by their working directory.
 *
 * PRE-REGISTERED on the pass branch: the signatures are the contract the
 * closing tools code against. Everything is read and signalled through
 * `ProcView`, so the tests run on an in-memory fake and none of them
 * signals a real process.
 */

/** The seam every function reads and signals through: tests pass a fake. */
export interface ProcView {
  /** Every pid visible right now. */
  pids(): number[];
  /** The parent pid, or undefined when it cannot be read. */
  ppid(pid: number): number | undefined;
  /** The working directory, the " (deleted)" suffix stripped; undefined when unreadable. */
  cwd(pid: number): string | undefined;
  /** The command line, abridged, for the report. */
  cmdline(pid: number): string;
  alive(pid: number): boolean;
  kill(pid: number, signal: "TERM" | "KILL"): void;
  sleep(ms: number): Promise<void>;
}

export interface StopOptions {
  /** Roots of pane trees: every descendant is collected, children first. */
  shellPids: number[];
  /** Directories whose processes a service started: every process with a cwd under one. */
  cwdRoots: string[];
  /** Never signalled: the caller and its ancestors. pid 1 always is. */
  exclude?: number[];
  /** How long SIGTERM gets, in ms (default 3000). */
  termWaitMs?: number;
  /** How long SIGKILL gets, in ms (default 1000). */
  killWaitMs?: number;
}

export interface StoppedProcess {
  pid: number;
  cmd: string;
  by: "TERM" | "KILL" | "left";
}

export interface StopReport {
  matched: number;
  terminated: number;
  killed: number;
  left: number;
  /** Set when nothing could be done, with the reason. */
  skipped?: string;
  processes: StoppedProcess[];
}

/** How long SIGTERM gets by default (design: 3 s). */
const TERM_WAIT_MS = 3_000;
/** How long SIGKILL gets by default (design: a second named wait). */
const KILL_WAIT_MS = 1_000;
/** The command line of the report is abridged to this many characters. */
const CMDLINE_MAX = 120;

/** A procfs file as text, undefined when it cannot be read (the process is gone, or another user's). */
function readText(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

/** The code of a system error thrown as `unknown`. */
function errorCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error
    ? String(error.code)
    : undefined;
}

/** A deleted directory reads with this suffix, which is stripped before the match. */
const DELETED = / \(deleted\)$/;

/**
 * Whether a `/proc/<pid>/status` says the process is a ZOMBIE: dead
 * but not reaped by its parent, so still listed, and signal 0 still
 * succeeds on it. Not alive, whatever signal 0 says.
 */
function zombie(status: string | undefined): boolean {
  return status !== undefined && /^State:\s+Z/m.test(status);
}

/** What an error says: the `skipped` reason of a report. */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The Linux procfs, as `ProcView`. */
export const linuxProc: ProcView = {
  /** The numeric entries of /proc; throws when /proc cannot be read. */
  pids: () =>
    readdirSync("/proc").flatMap((entry) =>
      /^\d+$/.test(entry) ? [Number(entry)] : [],
    ),
  ppid: (pid) => {
    const status = readText(`/proc/${pid}/status`);
    const field = status && /^PPid:\s+(\d+)$/m.exec(status);
    return field ? Number(field[1]) : undefined;
  },
  cwd: (pid) => {
    try {
      return readlinkSync(`/proc/${pid}/cwd`).replace(DELETED, "");
    } catch {
      return undefined;
    }
  },
  cmdline: (pid) =>
    (readText(`/proc/${pid}/cmdline`) ?? "")
      .split("\0")
      .join(" ")
      .trim()
      .slice(0, CMDLINE_MAX),
  alive: (pid) => {
    // The state first: a zombie takes signal 0 like a living process.
    if (zombie(readText(`/proc/${pid}/status`))) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      return errorCode(error) === "EPERM";
    }
  },
  kill: (pid, signal) => {
    try {
      process.kill(pid, signal === "KILL" ? "SIGKILL" : "SIGTERM");
    } catch (error) {
      if (errorCode(error) !== "ESRCH") throw error;
    }
  },
  sleep: (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
};

/** The children of every pid, built once from one listing of the process table. */
function childrenMap(pids: number[], proc: ProcView): Map<number, number[]> {
  const children = new Map<number, number[]>();
  for (const pid of pids) {
    const ppid = proc.ppid(pid);
    if (ppid === undefined) continue;
    const siblings = children.get(ppid);
    if (siblings) siblings.push(pid);
    else children.set(ppid, [pid]);
  }
  return children;
}

/**
 * Every descendant of `root`, deepest first: met level by level, and the
 * levels are then read from the deepest, so a parent is never met before its
 * children. The root itself is not among them. Each pid is met once, so a
 * cycle cannot loop.
 */
function descendants(root: number, children: Map<number, number[]>): number[] {
  // `levels` grows while it is walked: every level met adds the one below it.
  const levels: number[][] = [[root]];
  const met = new Set<number>([root]);
  for (const level of levels) {
    const below: number[] = [];
    for (const child of level.flatMap((pid) => children.get(pid) ?? [])) {
      if (!met.has(child)) {
        met.add(child);
        below.push(child);
      }
    }
    if (below.length > 0) levels.push(below);
  }
  return levels.slice(1).reverse().flat();
}

/** Whether a working directory is `root` or lies under it: `/a/b` does not match `/a/bc`. */
function isUnder(cwd: string | undefined, root: string): boolean {
  const where = cwd?.replace(DELETED, "");
  return where === root || where?.startsWith(root + sep) === true;
}

/** The pids whose working directory is `root` or lies under it. */
function under(pids: number[], root: string, proc: ProcView): number[] {
  return pids.filter((pid) => isUnder(proc.cwd(pid), root));
}

/** Every descendant of a pane's shell, deepest first; the shell itself is not among them. */
export function paneTree(
  shellPid: number,
  proc: ProcView = linuxProc,
): number[] {
  return descendants(shellPid, childrenMap(proc.pids(), proc));
}

/** Every process whose working directory is under `root`. */
export function underCwd(root: string, proc: ProcView = linuxProc): number[] {
  return under(proc.pids(), root, proc);
}

/** pid 1, every shell root, `exclude`, and the caller's own process with its ancestors. */
function neverSignalled(opts: StopOptions, proc: ProcView): Set<number> {
  const never = new Set<number>([
    1,
    ...opts.shellPids,
    ...(opts.exclude ?? []),
  ]);
  const met = new Set<number>();
  let pid: number | undefined = process.pid;
  while (pid !== undefined && !met.has(pid)) {
    met.add(pid);
    never.add(pid);
    pid = proc.ppid(pid);
  }
  return never;
}

/** The union of the trees and the cwd matches, without what is never signalled. Throws when the table cannot be read. */
function collect(opts: StopOptions, proc: ProcView): number[] {
  const pids = proc.pids();
  const children = childrenMap(pids, proc);
  const found = new Set<number>();
  for (const shell of opts.shellPids) {
    for (const pid of descendants(shell, children)) found.add(pid);
  }
  for (const root of opts.cwdRoots) {
    for (const pid of under(pids, root, proc)) found.add(pid);
  }
  const never = neverSignalled(opts, proc);
  return [...found].filter((pid) => !never.has(pid));
}

/** One signal to one process: a failure does not stop the sweep; the process is `left` if it survives. */
function signal(pid: number, signal: "TERM" | "KILL", proc: ProcView): void {
  try {
    proc.kill(pid, signal);
  } catch {
    // judged by `alive` after the wait, like every other process
  }
}

/**
 * Signals `pending`, waits the named wait, and returns those still alive.
 * The others are recorded as gone `by` the signal.
 */
async function stopPending(
  pending: StoppedProcess[],
  by: "TERM" | "KILL",
  waitMs: number,
  proc: ProcView,
): Promise<StoppedProcess[]> {
  if (pending.length === 0) return pending;
  for (const { pid } of pending) signal(pid, by, proc);
  await proc.sleep(waitMs);
  const alive = new Set(pending.filter(({ pid }) => proc.alive(pid)));
  for (const stopped of pending) {
    if (!alive.has(stopped)) stopped.by = by;
  }
  return [...alive];
}

/** Stop everything the roots name: SIGTERM, a named wait, SIGKILL, a named wait. */
export async function stopBeforeClose(
  opts: StopOptions,
  proc: ProcView = linuxProc,
): Promise<StopReport> {
  let processes: StoppedProcess[];
  try {
    // Nothing is signalled before the scan is complete: a scan that throws skips everything.
    processes = collect(opts, proc).map((pid) => ({
      pid,
      cmd: proc.cmdline(pid),
      by: "left",
    }));
  } catch (error) {
    return {
      matched: 0,
      terminated: 0,
      killed: 0,
      left: 0,
      skipped: messageOf(error),
      processes: [],
    };
  }
  // Nothing waits that was not signalled: `stopPending` returns at once on an empty list.
  const afterTerm = await stopPending(
    processes,
    "TERM",
    opts.termWaitMs ?? TERM_WAIT_MS,
    proc,
  );
  await stopPending(afterTerm, "KILL", opts.killWaitMs ?? KILL_WAIT_MS, proc);
  const count = (by: StoppedProcess["by"]) =>
    processes.filter((p) => p.by === by).length;
  return {
    matched: processes.length,
    terminated: count("TERM"),
    killed: count("KILL"),
    left: count("left"),
    processes,
  };
}

/** The one line a closing tool appends to its result. */
export function summaryLine(r: StopReport): string {
  if (r.skipped !== undefined) return `processes: not stopped (${r.skipped})`;
  if (r.matched === 0) return "no process to stop";
  const stopped = r.terminated + r.killed;
  return (
    `stopped ${stopped} processes (${r.killed} by SIGKILL)` +
    (r.left > 0 ? `, ${r.left} left running` : "")
  );
}
