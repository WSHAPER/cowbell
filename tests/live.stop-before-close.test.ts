import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import {
  existsSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
} from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";

/**
 * LIVE END-TO-END, OPT-IN — CLOSING STOPS WHAT IT LEAVES BEHIND
 * (docs/stop-before-close.md, "The end-to-end test"). Plain `npm test`
 * skips it: it needs a real herdr and writes outside the repository (a
 * scratch session and a scratch git worktree). Opt in with
 * `npm run e2e:session`, which builds first and sets
 * COWBELL_E2E_SESSION_TRANSPORT=1.
 *
 * The chain under test is the whole one: a client, the built
 * `node dist/bin/stdio.js`, `herdr --session <name> …`, that session's
 * own server, and the three tools that close: `workspace_close`,
 * `worktree_remove`, `session_stop`. No agent and no model turn: the
 * processes a close leaves behind are plain `sleep` processes, MARKERS,
 * each named by a unique argv[0] (`exec -a`), so `/proc/<pid>/cmdline`
 * finds it afterwards.
 *
 * - A TREE marker: `(trap '' HUP; exec -a <name> sleep 900) &` typed in
 *   a pane: in the pane's process tree, and immune to the hangup herdr
 *   sends. The sweep stops it through the pane's shell.
 * - A DETACHED marker: `setsid -f bash -c 'exec -a <name> sleep 900' &`
 *   with the pane's cwd under the checkout: reparented outside the
 *   pane's tree; its working directory is the only thing that ties it
 *   to the checkout (the shape of the MCP servers an agent session
 *   leaves). Two departures from the design's command, both verified
 *   live: `sh` is dash here, which has no `exec -a`, so the marker says
 *   bash; and `-f`, so the reparenting never depends on the pane's
 *   shell running job control.
 *
 * Isolation. The session is `cowbell-e2e-close-<pid of this harness>`:
 * never the default one. The preflight REFUSES to start while any
 * `cowbell-e2e-close-*` session is listed or a path of the run exists,
 * having created nothing. The session, its worktree checkouts, the
 * scratch repository and the plain directory belong to the run;
 * afterAll removes them in every outcome, with a BELT (every process
 * whose working directory is under a scratch directory of the run:
 * SIGTERM, a named bound, SIGKILL), then ASSERTS that nothing is left.
 *
 * Four scenarios, numbered as the design does; 4 runs before 3 because
 * `session_stop` ends the session. Every assertion that needs the tools
 * is soft: one run reports all of them.
 */

const OPT_IN = process.env.COWBELL_E2E_SESSION_TRANSPORT === "1";

const SESSION = `cowbell-e2e-close-${process.pid}`;
const ROOT = fileURLToPath(new URL("../", import.meta.url));
const SERVER_JS = fileURLToPath(
  new URL("../dist/bin/stdio.js", import.meta.url),
);
const REPO_NAME = `cowbell-e2e-close-scratch-${process.pid}`;
const REPO = path.join(ROOT, "tmp", REPO_NAME);
const PLAIN_NAME = `cowbell-e2e-close-plain-${process.pid}`;
const PLAIN = path.join(ROOT, "tmp", PLAIN_NAME);

/** herdr's own layout (0.9.5): a named session's directory and socket, and where it files a worktree. */
const SESSION_DIR = path.join(
  homedir(),
  ".config",
  "herdr",
  "sessions",
  SESSION,
);
const SOCKET = path.join(SESSION_DIR, "herdr.sock");
const WORKTREES_DIR = path.join(homedir(), ".herdr", "worktrees");
const CHECKOUT_PARENT = path.join(WORKTREES_DIR, REPO_NAME);

/** The scratch directories of the run: the belt's and the proof's roots. */
const SCRATCH_ROOTS = [CHECKOUT_PARENT, REPO, PLAIN] as const;

/** Every marker's argv[0]: the session's name, a dash, the scenario, the kind. */
const MARKER_PREFIX = `cowbell-e2e-close-${process.pid}-`;
const SESSION_PREFIX = "cowbell-e2e-close-";

/** The line a closing tool appends: `stopped 17 processes (0 by SIGKILL)`. */
const SUMMARY = /stopped (\d+) processes \((\d+) by SIGKILL\)/;
const PANE_ID = /w\d+:p\d+/;
const BRANCH = "e2e";

const TEST_TIMEOUT_MS = 180_000;
const HOOK_TIMEOUT_MS = 120_000;
const CLI_TIMEOUT_MS = 30_000;
const TOOL_TIMEOUT_MS = 60_000;

const BUDGET_MS = {
  socket: 15_000,
  listed: 5_000,
  exit: 15_000,
  /** Herdr to report the shell of a new pane, and the prompt to be ready for typed text. */
  shell: 10_000,
  prompt: 1_000,
  /** A typed marker to appear in /proc. */
  marker: 10_000,
  /** After a closing call, for the markers to be gone. */
  gone: 5_000,
  /** The belt and the harness: after SIGTERM, then after SIGKILL, to be gone. */
  term: 5_000,
  kill: 3_000,
} as const;

// -- output ------------------------------------------------------------------

function abridge(text: string, max = 900): string {
  return text.length <= max
    ? text
    : `${text.slice(0, max)}… (+${text.length - max} chars)`;
}

/** The run's narrative, call by call: it IS the e2e report. */
function log(step: string, text: string): void {
  console.log(`[e2e:close ${SESSION}] ${step}: ${text}`);
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Poll until the probe holds, or say what was waited for. */
async function until(
  probe: () => boolean | Promise<boolean>,
  timeoutMs: number,
  what: string,
): Promise<void> {
  const t0 = Date.now();
  while (!(await probe())) {
    if (Date.now() - t0 >= timeoutMs)
      throw new Error(`gave up after ${timeoutMs}ms waiting for ${what}`);
    await sleep(100);
  }
}

// -- the command line --------------------------------------------------------

interface CommandLine {
  status: number | null;
  stdout: string;
  stderr: string;
}

/** One bounded command; a non-zero exit throws unless told it may fail. Quiet ones are polls. */
function run(
  cmd: string,
  args: string[],
  opts: { timeoutMs?: number; mayFail?: boolean; quiet?: boolean } = {},
): CommandLine {
  const r = spawnSync(cmd, args, {
    encoding: "utf8",
    timeout: opts.timeoutMs ?? CLI_TIMEOUT_MS,
  });
  if (r.error) throw r.error;
  if (!opts.quiet)
    log(
      "cli",
      r.status === 0
        ? `$ ${cmd} ${args.join(" ")} → exit ${r.status}`
        : `$ ${cmd} ${args.join(" ")} → exit ${r.status}\n    ${abridge(r.stderr.trim(), 400)}`,
    );
  if (r.status !== 0 && !opts.mayFail)
    throw new Error(
      `${cmd} ${args.join(" ")} failed (exit ${r.status}): ${r.stderr.trim()}`,
    );
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

/** herdr itself — only ever the session under test (read-only), or session management. */
function herdr(
  args: string[],
  opts: { mayFail?: boolean; quiet?: boolean } = {},
): CommandLine {
  return run("herdr", args, opts);
}

const json = (text: string): unknown => JSON.parse(text) as unknown;

const sessionList = z.object({
  sessions: z
    .object({
      name: z.string(),
      running: z.boolean(),
      socket_path: z.string(),
    })
    .passthrough()
    .array(),
});

/** Every `cowbell-e2e-close-*` session herdr lists: before the run there must be none, after it none again. */
function closeSessions(): z.output<typeof sessionList>["sessions"] {
  return sessionList
    .parse(json(herdr(["session", "list", "--json"], { quiet: true }).stdout))
    .sessions.filter((s) => s.name.startsWith(SESSION_PREFIX));
}

/** herdr's own record of the session under test, undefined while it is not listed. */
function listedSession():
  z.output<typeof sessionList>["sessions"][number] | undefined {
  return closeSessions().find((s) => s.name === SESSION);
}

// -- the MCP client ----------------------------------------------------------

/** The built server, spoken to exactly as an MCP client would. */
async function connectBuiltServer(): Promise<Client> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER_JS],
    cwd: ROOT,
    // The harness's REAL environment, on purpose: the pane's HERDR_SOCKET_PATH among it.
    env: { ...process.env } as Record<string, string>,
    stderr: "pipe",
  });
  transport.stderr?.on("data", (chunk: Buffer) =>
    log("server stderr", abridge(chunk.toString("utf8").trim(), 400)),
  );
  const client = new Client({
    name: "cowbell-e2e-stop-before-close",
    version: "0.0.0",
  });
  await client.connect(transport);
  return client;
}

let client: Client | undefined;

function mcp(): Client {
  if (!client) throw new Error("the built server is not connected");
  return client;
}

/** What a tool call returns, as far as this test reads it (text parts only). */
const toolResult = z
  .object({
    content: z.array(
      z.union([
        z.object({ type: z.literal("text"), text: z.string() }).passthrough(),
        z.object({ type: z.string().min(1) }).passthrough(),
      ]),
    ),
    isError: z.boolean().optional(),
  })
  .passthrough();

/** One tool call, logged with its arguments and what it returned; an error result throws. A quiet one is a poll. */
async function tool(
  name: string,
  args: Record<string, unknown>,
  timeoutMs = TOOL_TIMEOUT_MS,
  quiet = false,
): Promise<string> {
  const t0 = Date.now();
  const res = toolResult.parse(
    await mcp().callTool({ name, arguments: args }, CallToolResultSchema, {
      timeout: timeoutMs,
    }),
  );
  const text = res.content
    .map((c) => (c.type === "text" ? c.text : ""))
    .join("\n");
  if (!quiet)
    log(
      name,
      `(${Date.now() - t0} ms) ${JSON.stringify(args)}\n    ${res.isError ? "ERROR — " : ""}${abridge(text)}`,
    );
  if (res.isError) throw new Error(`${name} returned an error: ${text}`);
  return text;
}

// -- herdr output contracts (what this test reads, nothing more) --------------

const envelope = z
  .object({ id: z.string(), result: z.unknown() })
  .passthrough();
const id = z.string().min(1);

const workspaceList = z
  .object({
    type: z.literal("workspace_list"),
    workspaces: z
      .object({
        workspace_id: id,
        worktree: z
          .object({ checkout_path: z.string().min(1).nullish() })
          .passthrough()
          .nullish(),
      })
      .passthrough()
      .array(),
  })
  .passthrough();

const agentList = z
  .object({ type: z.literal("agent_list"), agents: z.unknown().array() })
  .passthrough();

const worktreeCreated = z
  .object({
    type: z.literal("worktree_created"),
    workspace: z
      .object({
        workspace_id: id,
        worktree: z.object({ checkout_path: z.string().min(1) }).passthrough(),
      })
      .passthrough(),
    root_pane: z.object({ pane_id: id, workspace_id: id }).passthrough(),
  })
  .passthrough();

/** `herdr pane process-info`: the shell pid a closing tool reads as the root of the pane's tree. */
const processInfo = z
  .object({
    result: z
      .object({
        process_info: z
          .object({ shell_pid: z.number().int().positive() })
          .passthrough(),
      })
      .passthrough(),
  })
  .passthrough();

/** The workspace ids of the session under test. A quiet one is a poll. */
async function listedWorkspaceIds(quiet = false): Promise<string[]> {
  return workspaceList
    .parse(
      envelope.parse(
        json(
          await tool(
            "workspace_list",
            { session: SESSION },
            TOOL_TIMEOUT_MS,
            quiet,
          ),
        ),
      ).result,
    )
    .workspaces.map((w) => w.workspace_id);
}

/** Read-only: the shell pid herdr reports for a pane, undefined while it reports none. */
function shellPidOf(pane: string): number | undefined {
  const r = herdr(
    ["--session", SESSION, "pane", "process-info", "--pane", pane],
    { quiet: true, mayFail: true },
  );
  if (r.status !== 0) return undefined;
  try {
    return processInfo.parse(json(r.stdout)).result.process_info.shell_pid;
  } catch {
    return undefined;
  }
}

// -- procfs: the markers, read by what names them ----------------------------

/** argv[0] of a pid (what `exec -a` gave it): empty for a zombie, undefined when it cannot be read. */
function argv0(pid: number): string | undefined {
  try {
    return readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0")[0];
  } catch {
    return undefined;
  }
}

/** The working directory, the " (deleted)" suffix stripped; undefined when unreadable. */
function cwdOf(pid: number): string | undefined {
  try {
    return readlinkSync(`/proc/${pid}/cwd`).replace(/ \(deleted\)$/, "");
  } catch {
    return undefined;
  }
}

function ppidOf(pid: number): number | undefined {
  try {
    // The comm (field 2) may hold spaces and parentheses: the fields are read after the last one.
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return Number(
      stat
        .slice(stat.lastIndexOf(")") + 1)
        .trim()
        .split(/\s+/)[1],
    );
  } catch {
    return undefined;
  }
}

/** The parent chain of a pid, its parent first, up to pid 1 (not included). */
function ancestry(pid: number): number[] {
  const chain: number[] = [];
  for (
    let p = ppidOf(pid);
    p !== undefined && p > 1 && chain.length < 64;
    p = ppidOf(p)
  )
    chain.push(p);
  return chain;
}

/** Every pid, this harness excluded: undefined when /proc cannot be read. */
function pids(): number[] | undefined {
  try {
    return readdirSync("/proc")
      .filter((e) => /^\d+$/.test(e) && e !== String(process.pid))
      .map(Number);
  } catch {
    return undefined;
  }
}

const underScratch = (dir: string | undefined): boolean =>
  dir !== undefined &&
  SCRATCH_ROOTS.some(
    (root) => dir === root || dir.startsWith(`${root}${path.sep}`),
  );

/** The processes whose working directory is at or under one of the roots; undefined when /proc cannot be read. */
function processesUnder(roots: readonly string[]): number[] | undefined {
  const all = pids();
  if (!all) return undefined;
  const at = (dir: string | undefined) =>
    dir !== undefined &&
    roots.some((root) => dir === root || dir.startsWith(`${root}${path.sep}`));
  return all.filter((pid) => at(cwdOf(pid)));
}

/** The pids whose argv[0] is exactly the name; a prefix when told so. */
function markersNamed(name: string, prefix = false): number[] {
  return (pids() ?? []).filter((pid) => {
    const a = argv0(pid);
    return a !== undefined && (prefix ? a.startsWith(name) : a === name);
  });
}

function signal(pidsToSignal: number[], sig: NodeJS.Signals): void {
  for (const pid of pidsToSignal) {
    try {
      process.kill(pid, sig);
    } catch {
      // gone between the scan and the signal
    }
  }
}

// -- the markers -------------------------------------------------------------

type Kind = "tree" | "detached";

interface Marker {
  kind: Kind;
  name: string;
  pid: number;
}

/** Alive: the pid exists, is no zombie (its cmdline would be empty), and still carries its name. */
const alive = (m: Marker): boolean => argv0(m.pid) === m.name;

/** The one process the name was given to, or the pane's own text as the evidence of why none was. */
async function markerPid(
  kind: Kind,
  name: string,
  pane: string,
): Promise<number> {
  const t0 = Date.now();
  let found: number[] = [];
  for (;;) {
    found = markersNamed(name);
    if (found.length === 1 || found.length > 1) break;
    if (Date.now() - t0 >= BUDGET_MS.marker) break;
    await sleep(100);
  }
  if (found.length !== 1) {
    const shown = await tool("pane_read", {
      pane,
      lines: 20,
      session: SESSION,
    }).catch((err: unknown) => `unreadable: ${message(err)}`);
    throw new Error(
      `the ${kind} marker ${name} was started ${found.length} times; the pane:\n${shown}`,
    );
  }
  const [pid] = found as [number];
  log(
    "marker",
    `${kind} ${name}: pid ${pid}, parent ${ppidOf(pid)}, cwd ${cwdOf(pid)}`,
  );
  return pid;
}

/** A marker typed into a pane: in its tree, or detached from it. */
async function startMarker(
  pane: string,
  kind: Kind,
  name: string,
): Promise<Marker> {
  const command =
    kind === "tree"
      ? `(trap '' HUP; exec -a ${name} sleep 900) &`
      : `setsid -f bash -c 'exec -a ${name} sleep 900' &`;
  await tool("pane_run", { pane, command, session: SESSION });
  return { kind, name, pid: await markerPid(kind, name, pane) };
}

/**
 * SIGTERM, a named bound, SIGKILL, a named bound. Only a recorded marker
 * that is alive and still has its working directory under a directory
 * of the run is signalled; returns how many were.
 */
async function stopMarkers(markers: Marker[]): Promise<number> {
  const ours = markers.filter((m) => alive(m) && underScratch(cwdOf(m.pid)));
  if (ours.length === 0) return 0;
  const named = ours.map((m) => `${m.kind} ${m.pid}`).join(", ");
  signal(
    ours.map((m) => m.pid),
    "SIGTERM",
  );
  await until(
    () => ours.every((m) => !alive(m)),
    BUDGET_MS.term,
    "the markers to go on SIGTERM",
  ).catch(() => undefined);
  const stubborn = ours.filter(alive);
  signal(
    stubborn.map((m) => m.pid),
    "SIGKILL",
  );
  if (stubborn.length > 0)
    await until(
      () => stubborn.every((m) => !alive(m)),
      BUDGET_MS.kill,
      "the markers to go on SIGKILL",
    ).catch(() => undefined);
  log(
    "markers",
    `the harness stopped ${ours.length}: ${named} (${stubborn.length} by SIGKILL)`,
  );
  return ours.length;
}

// -- the sites: a worktree workspace, a plain one ----------------------------

interface Site {
  workspaceId: string;
  pane: string;
  /** The pane's working directory: the checkout, or the plain directory. */
  dir: string;
  checkout?: string;
}

interface Armed {
  site: Site;
  markers: [Marker, Marker];
}

/** A worktree of the scratch repository, through the session: the workspace to close, its pane to arm. */
async function openWorktree(branch: string): Promise<Site> {
  const created = worktreeCreated.parse(
    envelope.parse(
      json(
        await tool("worktree_create", { cwd: REPO, branch, session: SESSION }),
      ),
    ).result,
  );
  const checkout = created.workspace.worktree.checkout_path;
  expect(
    checkout.startsWith(`${CHECKOUT_PARENT}${path.sep}`),
    "herdr files the checkout under the run's own directory",
  ).toBe(true);
  await tool("workspace_focus", {
    id: created.workspace.workspace_id,
    session: SESSION,
  });
  return {
    workspaceId: created.workspace.workspace_id,
    pane: created.root_pane.pane_id,
    dir: checkout,
    checkout,
  };
}

/** A PLAIN workspace: a directory of the run that is no checkout. Its id is its pane's prefix. */
async function openPlain(): Promise<Site> {
  const made = await tool("workspace_create", { cwd: PLAIN, session: SESSION });
  const pane = PANE_ID.exec(made)?.[0];
  if (!pane)
    throw new Error(`workspace_create named no pane: ${abridge(made)}`);
  const workspaceId = pane.split(":")[0] ?? "";
  await tool("workspace_focus", { id: workspaceId, session: SESSION });
  expect(
    await listedWorkspaceIds(),
    "the plain workspace is the session's",
  ).toContain(workspaceId);
  return { workspaceId, pane, dir: PLAIN };
}

/** Both markers in the pane, then the proof that each has the shape its kind claims. */
async function arm(site: Site, tag: string): Promise<Armed> {
  await until(
    () => shellPidOf(site.pane) !== undefined,
    BUDGET_MS.shell,
    `herdr to report the shell of pane ${site.pane}`,
  );
  await sleep(BUDGET_MS.prompt);
  const tree = await startMarker(
    site.pane,
    "tree",
    `${MARKER_PREFIX}${tag}-tree`,
  );
  const detached = await startMarker(
    site.pane,
    "detached",
    `${MARKER_PREFIX}${tag}-detached`,
  );
  const armed: Armed = { site, markers: [tree, detached] };
  await proveTheShape(armed);
  return armed;
}

async function proveTheShape({
  site,
  markers: [tree, detached],
}: Armed): Promise<void> {
  const shell = shellPidOf(site.pane);
  expect(shell, `herdr reports the shell of pane ${site.pane}`).toBeDefined();
  expect(
    ancestry(tree.pid),
    `the tree marker ${tree.pid} is in the shell's tree`,
  ).toContain(shell);
  expect(
    ancestry(detached.pid),
    `the detached marker ${detached.pid} is outside the shell's tree`,
  ).not.toContain(shell);
  expect(
    cwdOf(detached.pid),
    "the detached marker's working directory is the pane's",
  ).toBe(realpathSync(site.dir));
  log(
    "markers",
    `pane ${site.pane}, shell ${shell}, dir ${site.dir}: tree ${tree.pid} under ${ancestry(tree.pid).join(" > ")}; ` +
      `detached ${detached.pid}, parent ${ppidOf(detached.pid)}`,
  );
}

/** Between two scenarios: what the tools of this tree did not stop or remove, so the next one starts clean. */
async function clear({ site, markers }: Armed): Promise<number> {
  const stopped = await stopMarkers(markers);
  const { checkout } = site;
  if (checkout && existsSync(checkout)) {
    if (!checkout.startsWith(`${CHECKOUT_PARENT}${path.sep}`))
      throw new Error(
        `refusing to delete ${checkout}: not under ${CHECKOUT_PARENT}`,
      );
    await rm(checkout, { recursive: true, force: true });
    log("cleanup", `removed the checkout ${checkout}`);
  }
  return stopped;
}

// -- the closing calls and what they must say --------------------------------

interface Sweep {
  stopped?: number;
  killed?: number;
}

function readSummary(text: string): Sweep {
  const m = SUMMARY.exec(text);
  return m ? { stopped: Number(m[1]), killed: Number(m[2]) } : {};
}

/** A bounded wait for the markers to be gone; those still alive are returned. */
async function stillAlive(markers: Marker[]): Promise<Marker[]> {
  await until(
    () => markers.every((m) => !alive(m)),
    BUDGET_MS.gone,
    "the markers to be gone",
  ).catch(() => undefined);
  return markers.filter(alive);
}

const named = (markers: Marker[]) => markers.map((m) => `${m.kind} ${m.pid}`);

/** Both assertions that need the tools, soft: both markers gone, and the line that counts them (at least 2). */
async function expectSwept(
  { markers }: Armed,
  text: string,
  what: string,
): Promise<void> {
  const { stopped, killed } = readSummary(text);
  log(
    "line",
    `${what}: ${stopped === undefined ? "no count" : `stopped ${stopped} processes (${killed} by SIGKILL)`}`,
  );
  expect
    .soft(named(await stillAlive(markers)), `${what}: both markers are gone`)
    .toEqual([]);
  expect
    .soft(
      text,
      `${what}: its result carries "stopped N processes (K by SIGKILL)"`,
    )
    .toMatch(SUMMARY);
  if (stopped !== undefined)
    expect
      .soft(stopped, `${what}: at least the two markers are counted`)
      .toBeGreaterThanOrEqual(2);
}

async function expectWorkspaceGone(workspaceId: string): Promise<void> {
  await until(
    async () => !(await listedWorkspaceIds(true)).includes(workspaceId),
    BUDGET_MS.listed,
    `workspace ${workspaceId} to be gone from the session's list`,
  );
  log(
    "session",
    `workspace ${workspaceId} is gone; the session lists ${JSON.stringify(await listedWorkspaceIds())}`,
  );
}

const aliveBefore = ({ markers }: Armed, what: string) =>
  expect(markers.every(alive), `both markers are alive before ${what}`).toBe(
    true,
  );

// -- the scratch repository --------------------------------------------------

function git(args: string[], opts: { mayFail?: boolean } = {}): string {
  return run("git", ["-C", REPO, ...args], opts).stdout;
}

/** A commit needs an author: any scope when set, else set LOCALLY, never globally. */
function ensureIdentity(): void {
  const pairs = [
    ["user.name", "cowbell-e2e"],
    ["user.email", "cowbell-e2e@localhost"],
  ] as const;
  for (const [key, value] of pairs)
    if (git(["config", "--get", key], { mayFail: true }).trim() === "")
      git(["config", "--local", key, value]);
}

async function createScratchRepo(): Promise<void> {
  await mkdir(path.dirname(REPO), { recursive: true });
  await mkdir(REPO);
  repoCreated = true;
  git(["init", "-q", "-b", "main"]);
  await writeFile(
    path.join(REPO, "README.md"),
    "The scratch repository of cowbell's stop-before-close e2e.\n",
  );
  git(["add", "README.md"]);
  ensureIdentity();
  git([
    "-c",
    "commit.gpgsign=false",
    "-c",
    "core.hooksPath=/dev/null",
    "commit",
    "-q",
    "-m",
    "chore: one commit for the e2e scratch repository",
  ]);
}

// -- what THIS run created: the teardown removes exactly this -----------------

let server: ChildProcess | undefined;
let repoCreated = false;
let plainCreated = false;

function exited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

/** The pid is still our server's, never a pid another process reused. */
function ourServer(child: ChildProcess): boolean {
  try {
    return readFileSync(`/proc/${child.pid}/cmdline`, "utf8")
      .split("\0")
      .includes(SESSION);
  } catch {
    return false;
  }
}

/** The session's own headless server, detached; then herdr's own word that it runs. */
async function startSession(): Promise<void> {
  server = spawn("herdr", ["--session", SESSION, "server"], {
    detached: true,
    stdio: "ignore",
  });
  server.on("error", (err) => log("session server", message(err)));
  server.unref();
  await until(
    () => existsSync(SOCKET),
    BUDGET_MS.socket,
    `the socket ${SOCKET}`,
  );
  await until(
    () => listedSession()?.running === true,
    BUDGET_MS.listed,
    "`herdr session list` to show the session running",
  );
  expect(
    listedSession()?.socket_path,
    "herdr files the socket where we waited",
  ).toBe(SOCKET);
}

/** Read-only, before the first write: the `session` transport lands in the named session, which is fresh. */
async function proveWhereSessionLands(): Promise<void> {
  const list = async (toolName: string) =>
    envelope.parse(json(await tool(toolName, { session: SESSION }))).result;
  expect(
    workspaceList.parse(await list("workspace_list")).workspaces,
    "the named session lists no workspace",
  ).toEqual([]);
  expect(
    agentList.parse(await list("agent_list")).agents,
    "the named session lists no agent",
  ).toEqual([]);
}

/** herdr's way first; a session the run already stopped has nothing left to stop. */
async function stopSessionServer(): Promise<void> {
  if (!server) return;
  herdr(["session", "stop", SESSION], { mayFail: true, quiet: true });
  try {
    await until(
      () => exited(server!),
      BUDGET_MS.exit,
      "the session server to exit",
    );
    return;
  } catch (err) {
    log("teardown", `${message(err)}: signalling it`);
  }
  if (ourServer(server)) server.kill("SIGTERM");
  await until(
    () => exited(server!),
    BUDGET_MS.listed,
    "the exit after SIGTERM",
  ).catch(() => undefined);
  if (!exited(server) && ourServer(server)) server.kill("SIGKILL");
  await until(
    () => exited(server!),
    BUDGET_MS.listed,
    "the exit after SIGKILL",
  );
}

/** The whole directory herdr filed the run's worktrees under: created by the run, removed with them. */
async function removeCheckouts(): Promise<void> {
  if (
    path.dirname(CHECKOUT_PARENT) !== WORKTREES_DIR ||
    path.basename(CHECKOUT_PARENT) !== REPO_NAME
  )
    throw new Error(
      `refusing to delete ${CHECKOUT_PARENT}: not a directory of this run`,
    );
  if (existsSync(CHECKOUT_PARENT)) {
    await rm(CHECKOUT_PARENT, { recursive: true, force: true });
    log("teardown", `removed ${CHECKOUT_PARENT}`);
  }
}

/**
 * THE BELT. Every process whose working directory is at or under a
 * scratch directory of the run: SIGTERM, a named bound, SIGKILL, a
 * named bound. Never a process whose working directory is anywhere
 * else. Without a readable /proc: said in the log, and nothing fails.
 */
async function belt(): Promise<void> {
  const roots: readonly string[] = SCRATCH_ROOTS;
  const found = processesUnder(roots);
  if (!found) return log("teardown", "the belt: skipped, /proc cannot be read");
  if (found.length === 0)
    return log(
      "teardown",
      "the belt: no process has its working directory under the scratch directories",
    );
  signal(found, "SIGTERM");
  await until(
    () => (processesUnder(roots) ?? []).length === 0,
    BUDGET_MS.term,
    "the processes to go on SIGTERM",
  ).catch(() => undefined);
  const stubborn = processesUnder(roots) ?? [];
  signal(stubborn, "SIGKILL");
  if (stubborn.length > 0)
    await until(
      () => (processesUnder(roots) ?? []).length === 0,
      BUDGET_MS.kill,
      "the processes to go on SIGKILL",
    ).catch(() => undefined);
  log(
    "teardown",
    `the belt: stopped ${found.length} processes with a working directory under the scratch directories, ${stubborn.length} by SIGKILL`,
  );
}

/** Everything the run claims to have left, each item observed, not inferred. */
function leftovers(): string[] {
  const left: string[] = [];
  const note = (cond: boolean, what: string) => {
    if (cond) left.push(what);
  };
  try {
    const namedSessions = closeSessions().map((s) => s.name);
    note(
      namedSessions.length > 0,
      `\`herdr session list\` still names ${namedSessions.join(", ")}`,
    );
  } catch (err) {
    left.push(`\`herdr session list\` could not be read: ${message(err)}`);
  }
  note(
    existsSync(SESSION_DIR),
    `the session directory still exists: ${SESSION_DIR}`,
  );
  note(
    existsSync(CHECKOUT_PARENT),
    `a directory of the scratch repository's name still exists: ${CHECKOUT_PARENT}`,
  );
  note(
    repoCreated && existsSync(REPO),
    `the scratch repository still exists: ${REPO}`,
  );
  note(
    plainCreated && existsSync(PLAIN),
    `the plain directory still exists: ${PLAIN}`,
  );
  note(
    server !== undefined && !exited(server),
    "the session server is still running",
  );
  const under = processesUnder(SCRATCH_ROOTS);
  note(
    under === undefined,
    "/proc cannot be read: no process could be checked",
  );
  note(
    (under ?? []).length > 0,
    `a process still has its working directory under the scratch directories: ${JSON.stringify(under)}`,
  );
  const stray = markersNamed(MARKER_PREFIX, true);
  note(stray.length > 0, `a marker is still alive: ${JSON.stringify(stray)}`);
  return left;
}

/** In every outcome: remove what the run created, then ASSERT that nothing is left. */
async function teardown(): Promise<void> {
  const problems: string[] = [];
  const attempt = async (what: string, action: () => Promise<void> | void) => {
    try {
      await action();
    } catch (err) {
      problems.push(`${what}: ${message(err)}`);
    }
  };
  await attempt("close the client", () => client?.close());
  // First, while the checkouts still exist: what a scenario left is named by its cwd.
  await attempt("the belt", belt);
  await attempt("remove the checkouts", removeCheckouts);
  await attempt("stop the session server", stopSessionServer);
  // Allowed to fail: a server that never registered its session leaves nothing to delete.
  await attempt("delete the session", () => {
    if (server)
      herdr(["session", "delete", SESSION], { mayFail: true, quiet: true });
  });
  await attempt("remove the scratch directories", async () => {
    if (repoCreated) await rm(REPO, { recursive: true, force: true });
    if (plainCreated) await rm(PLAIN, { recursive: true, force: true });
  });
  const left = leftovers();
  log(
    "teardown",
    problems.length === 0 && left.length === 0
      ? "nothing is left"
      : `problems ${JSON.stringify(problems)}; left ${JSON.stringify(left)}`,
  );
  expect(problems, "every teardown step succeeded").toEqual([]);
  expect(left, "nothing is left behind").toEqual([]);
}

// -- the hooks ---------------------------------------------------------------

/** Read-only, so a refusal here has nothing to undo. */
async function preflight(): Promise<void> {
  expect(
    existsSync(SERVER_JS),
    "dist/bin/stdio.js is missing: run `npm run build` (or `npm run e2e:session`)",
  ).toBe(true);
  const version = herdr(["--version"]).stdout.trim();
  expect(
    closeSessions().map((s) => s.name),
    "a `cowbell-e2e-close-*` session is already listed: refusing to start; stop and delete it by hand if it is a leftover",
  ).toEqual([]);
  const claimed = [
    ["the session directory", SESSION_DIR],
    ["the worktree directory", CHECKOUT_PARENT],
    ["the scratch repository", REPO],
    ["the plain directory", PLAIN],
  ] as const;
  for (const [what, where] of claimed)
    expect(existsSync(where), `${what} already exists: ${where}`).toBe(false);
  expect(pids(), "/proc can be read").toBeDefined();
  log(
    "preflight",
    `${version}; ${SESSION} is free; harness HERDR_SOCKET_PATH=${process.env.HERDR_SOCKET_PATH ?? "unset"}, HERDR_SESSION=${process.env.HERDR_SESSION ?? "unset"}`,
  );
}

/** The session, the client, proof of where `session` lands, then the scratch of the scenarios. */
async function setup(): Promise<void> {
  await startSession();
  client = await connectBuiltServer();
  await proveWhereSessionLands();
  await createScratchRepo();
  await mkdir(PLAIN, { recursive: true });
  plainCreated = true;
}

// -- the scenarios -----------------------------------------------------------

/** 1. A worktree workspace: `workspace_close` stops the tree and the checkout's processes first. */
async function scenarioClose(): Promise<void> {
  const armed = await arm(await openWorktree(BRANCH), "close");
  try {
    aliveBefore(armed, "workspace_close");
    const text = await tool("workspace_close", {
      id: armed.site.workspaceId,
      session: SESSION,
    });
    await expectSwept(armed, text, "workspace_close");
    await expectWorkspaceGone(armed.site.workspaceId);
  } finally {
    await clear(armed);
  }
}

/** 2. The same through `worktree_remove`: and the checkout is gone. */
async function scenarioRemove(): Promise<void> {
  const armed = await arm(await openWorktree(`${BRANCH}-remove`), "remove");
  try {
    aliveBefore(armed, "worktree_remove");
    const text = await tool("worktree_remove", {
      id: armed.site.workspaceId,
      force: true,
      session: SESSION,
    });
    await expectSwept(armed, text, "worktree_remove");
    await until(
      () => !existsSync(armed.site.checkout!),
      BUDGET_MS.listed,
      "the checkout directory to be gone",
    );
    await expectWorkspaceGone(armed.site.workspaceId);
  } finally {
    await clear(armed);
  }
}

/** 4. THE SAFETY RULE (runs third): a plain directory is never a root. */
async function scenarioPlain(): Promise<void> {
  const armed = await arm(await openPlain(), "plain");
  const [tree, detached] = armed.markers;
  try {
    aliveBefore(armed, "workspace_close on a plain workspace");
    const text = await tool("workspace_close", {
      id: armed.site.workspaceId,
      session: SESSION,
    });
    const { stopped, killed } = readSummary(text);
    log(
      "line",
      `workspace_close on the plain workspace: ${stopped === undefined ? "no count" : `stopped ${stopped} processes (${killed} by SIGKILL)`}`,
    );
    expect
      .soft(
        named(await stillAlive([tree])),
        "the TREE marker of the pane is gone: it is in the tree",
      )
      .toEqual([]);
    expect
      .soft(
        alive(detached),
        "the DETACHED marker SURVIVES: a plain directory is never a root",
      )
      .toBe(true);
    // The count names the tree's marker alone: the shell is left to herdr, and the detached one is never a root.
    expect
      .soft(text, "workspace_close on a plain workspace carries the line too")
      .toMatch(SUMMARY);
    if (stopped !== undefined) {
      expect
        .soft(stopped, "the count names at least the tree marker")
        .toBeGreaterThanOrEqual(1);
      expect
        .soft(stopped, "the count does not name the detached marker")
        .toBeLessThanOrEqual(2);
    }
    await expectWorkspaceGone(armed.site.workspaceId);
  } finally {
    const stopped = await clear(armed);
    log(
      "plain",
      `the harness stopped ${stopped} marker(s) itself: the detached one, and the tree one if it was left`,
    );
  }
}

/** 3. `session_stop`, LAST (it ends the session): every workspace's processes are stopped first. */
async function scenarioStop(): Promise<void> {
  const armed = await arm(await openWorktree(`${BRANCH}-stop`), "stop");
  try {
    aliveBefore(armed, "session_stop");
    // No transport: the call manages the named session, it does not run in it.
    const text = await tool("session_stop", { name: SESSION });
    await expectSwept(armed, text, "session_stop");
    await until(
      () => listedSession()?.running !== true,
      BUDGET_MS.listed,
      "`herdr session list` to show the session stopped",
    );
    log("session", `stopped: ${JSON.stringify(listedSession())}`);
  } finally {
    await clear(armed);
  }
}

describe.skipIf(!OPT_IN)(
  `e2e: stop before close: closing stops what it leaves behind (${SESSION})`,
  () => {
    beforeAll(preflight, HOOK_TIMEOUT_MS);
    beforeAll(setup, HOOK_TIMEOUT_MS);

    afterAll(teardown, HOOK_TIMEOUT_MS);

    it(
      "1. workspace_close: the pane's tree and the checkout's processes are stopped first, the line says so",
      { timeout: TEST_TIMEOUT_MS },
      scenarioClose,
    );
    it(
      "2. worktree_remove: the same, and the checkout is gone",
      { timeout: TEST_TIMEOUT_MS },
      scenarioRemove,
    );
    it(
      "4. THE SAFETY RULE: a plain workspace's directory is never a root: the tree marker is stopped, the detached one survives",
      { timeout: TEST_TIMEOUT_MS },
      scenarioPlain,
    );
    it(
      "3. session_stop (last, it ends the session): both markers are gone and the session is stopped",
      { timeout: TEST_TIMEOUT_MS },
      scenarioStop,
    );
  },
);
