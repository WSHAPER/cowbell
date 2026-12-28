import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import { mkdir, readFile, rm, rmdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";

/**
 * LIVE END-TO-END, OPT-IN — a NAMED LOCAL herdr session driven through
 * the BUILT server (docs/named-session-transport.md, "The end-to-end
 * test"). Plain `npm test` skips it: it costs one model turn, needs a
 * real herdr, and writes outside the repository (a scratch session and
 * a scratch git worktree). Opt in with `npm run e2e:session`, which
 * builds first and sets COWBELL_E2E_SESSION_TRANSPORT=1.
 *
 * What no unit test can show, this does: the transport under test is
 * not a mock but the whole chain — a client, the built
 * `node dist/bin/stdio.js`, `herdr --session <name> …`, that session's
 * own server, and a real agent doing real work in a worktree the
 * session itself created.
 *
 * Isolation. The session is `cowbell-e2e-<pid of this harness>`: never
 * the default one, never one `herdr session list` showed before the
 * run — beforeAll REFUSES to start otherwise, having created nothing.
 * The session's server, its worktree checkout and the scratch
 * repository belong to the run; afterAll removes them in every outcome
 * and then ASSERTS that nothing is left.
 *
 * BEFORE ITS FIRST WRITE the test proves read-only where `session`
 * lands: the named session must list no workspace and no agent. So a
 * transport that silently ran elsewhere fails before touching anything
 * — which matters because the harness pane inherits HERDR_SOCKET_PATH,
 * the default session's socket (`--session` outranks it, verified).
 *
 * The report file is the agent's to create. file_wait_start fails fast
 * on a missing path (its contract), and an empty placeholder would
 * defeat the test: so the harness polls, bounded, for the path and arms
 * the file wait only once it exists.
 *
 * THE SECOND LEG, THE FULL TUI. Every agent the first leg may start is
 * a minimal-interface one (a `model` makes opencode run `mini`), and
 * herdr links a native session to the full TUI only: so `agent_messages`
 * falls back to the pane and a status wait never leaves idle. The second
 * probe IS the full TUI (`agent_start` with NO model), in a second tab
 * of the same workspace: a status wait armed before the prompt fires on
 * `working` by an event of the session's own socket, then on the end
 * of the turn: `idle` on a focused pane, `done` on an unfocused one
 * (this probe's), so the leg waits for either; `agent_messages` is
 * structured and `agent_health` reads the tail. The TUI takes no model:
 * it runs opencode's default one, which the preflight reads, read-only
 * (`opencode api model.default`): a GLM of `zai` (the provider AND the
 * id), or the second test is skipped, and the log says why.
 */

const OPT_IN = process.env.COWBELL_E2E_SESSION_TRANSPORT === "1";

const SESSION = `cowbell-e2e-${process.pid}`;
const ROOT = fileURLToPath(new URL("../", import.meta.url));
const SERVER_JS = fileURLToPath(
  new URL("../dist/bin/stdio.js", import.meta.url),
);
const REPO_NAME = `cowbell-e2e-scratch-${process.pid}`;
const REPO = path.join(ROOT, "tmp", REPO_NAME);

/**
 * herdr's own layout (0.9.5), which the test cross-checks against
 * `herdr session list --json` instead of trusting: a named session's
 * directory and socket, and where it files a worktree of a repository.
 */
const SESSION_DIR = path.join(
  homedir(),
  ".config",
  "herdr",
  "sessions",
  SESSION,
);
const SOCKET = path.join(SESSION_DIR, "herdr.sock");
const CHECKOUT_PARENT = path.join(homedir(), ".herdr", "worktrees", REPO_NAME);

const PROBE = "st-e2e-probe";
const BRANCH = "e2e";

/** vitest's global timeout is 10 s; this one run gets five minutes. */
const TEST_TIMEOUT_MS = 300_000;

/** One command line call (herdr, git, opencode): spawnSync's bound, so a hung binary cannot hold the run. */
const CLI_TIMEOUT_MS = 30_000;

/** The default bound of one call to a tool of the built server. */
const TOOL_TIMEOUT_MS = 60_000;

/**
 * Every bound the run puts on a wait is one of these, or one of the
 * named timeouts beside the table: TEST_TIMEOUT_MS (the one test),
 * HOOK_TIMEOUT_MS (the hooks), CLI_TIMEOUT_MS (one command) and
 * TOOL_TIMEOUT_MS (one tool call).
 */
const BUDGET_MS = {
  socket: 15_000,
  listed: 5_000,
  exit: 15_000,
  /** The trap window: about two minutes for the agent to create REPORT.md. */
  report: 120_000,
  quiet: 1_000,
  fileWait: 180_000,
  /** Less than the file wait's own timeout, so the harness reports first. */
  fileLoop: 90_000,
  statusWait: 30_000,
  /** One wait_next park; re-parked until the wait's own deadline. */
  park: 15_000,
  /** Added to a park: the client outlives the server's own park, so the server answers first. */
  parkSlack: 10_000,
  /** Between two opencode api attempts. */
  retry: 3_000,
  /** The full TUI's first screen to paint (the second leg). */
  tuiScreen: 15_000,
  /** The turn of the TUI probe: the end-of-turn wait's own bound (`idle` or `done`), and its drain. */
  turn: 60_000,
  /** The probes' left processes: after SIGTERM, then after SIGKILL, to be gone. */
  term: 5_000,
  kill: 3_000,
} as const;

/**
 * The hooks: a preflight runs three commands, each under CLI_TIMEOUT_MS; a
 * teardown may wait for a server to exit, signal it, and wait again, and
 * waits twice on the probes' processes (term, kill).
 */
const HOOK_TIMEOUT_MS = 120_000;

// -- output ------------------------------------------------------------------

function abridge(text: string, max = 900): string {
  return text.length <= max
    ? text
    : `${text.slice(0, max)}… (+${text.length - max} chars)`;
}

/** The run's narrative, tool call by tool call — it IS the e2e report. */
function log(step: string, text: string): void {
  console.log(`[e2e:session ${SESSION}] ${step}: ${text}`);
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

/** opencode's answer to one call, retried: a session can still be busy right after its client died. */
async function opencode(args: string[], what: string): Promise<CommandLine> {
  for (let attempt = 1; ; attempt++) {
    const r = run("opencode", args, { mayFail: true });
    if (r.status === 0) return r;
    if (attempt >= 3)
      throw new Error(
        `${what} failed three times (exit ${r.status}): ${r.stderr.trim()}`,
      );
    await sleep(BUDGET_MS.retry);
  }
}

/** herdr itself — only ever the session under test, or session management. */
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

/** herdr's own record of the session under test, read from `session list --json`. */
function listedSession():
  z.output<typeof sessionList>["sessions"][number] | undefined {
  return sessionList
    .parse(json(herdr(["session", "list", "--json"], { quiet: true }).stdout))
    .sessions.find((s) => s.name === SESSION);
}

// -- the MCP client ----------------------------------------------------------

/** The built server, spoken to exactly as an MCP client would. */
async function connectBuiltServer(): Promise<Client> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER_JS],
    cwd: ROOT,
    // The harness's REAL environment, on purpose. Left unset, the SDK
    // passes a safe subset; an opencode inside a herdr pane hands its
    // MCP servers everything, HERDR_SOCKET_PATH included.
    env: { ...process.env } as Record<string, string>,
    stderr: "pipe",
  });
  transport.stderr?.on("data", (chunk: Buffer) =>
    log("server stderr", abridge(chunk.toString("utf8").trim(), 400)),
  );
  const client = new Client({
    name: "cowbell-e2e-session-transport",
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

/**
 * What a tool call returns, as far as this test reads it. The SDK's
 * result is a union whose other member carries no `content`, so the
 * text is read through this narrowing — never off an `unknown`.
 */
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
  firstBlockOnly = false,
): Promise<string> {
  const t0 = Date.now();
  const res = toolResult.parse(
    await mcp().callTool({ name, arguments: args }, CallToolResultSchema, {
      timeout: timeoutMs,
    }),
  );
  const texts = res.content.map((c): string =>
    c.type === "text" && typeof c.text === "string" ? c.text : "",
  );
  const text = texts.join("\n");
  if (!quiet)
    log(
      name,
      `(${Date.now() - t0} ms) ${JSON.stringify(args)}\n    ${
        res.isError ? "ERROR — " : ""
      }${abridge(text, name === "agent_read" ? 4_000 : 900)}`,
    );
  if (res.isError) throw new Error(`${name} returned an error: ${text}`);
  return firstBlockOnly ? (texts[0] ?? "") : text;
}

// -- herdr output contracts (what this test reads, nothing more) --------------

const envelope = z
  .object({ id: z.string(), result: z.unknown() })
  .passthrough();
const checkoutPath = z.string().min(1);
const id = z.string().min(1);

const listedWorkspace = z
  .object({
    workspace_id: id,
    // nullish on purpose: another session's plain workspaces are not this test's to judge.
    worktree: z
      .object({ checkout_path: checkoutPath.nullish() })
      .passthrough()
      .nullish(),
  })
  .passthrough();

const workspaceList = z
  .object({
    type: z.literal("workspace_list"),
    workspaces: listedWorkspace.array(),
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
        worktree: z.object({ checkout_path: checkoutPath }).passthrough(),
      })
      .passthrough(),
    root_pane: z.object({ pane_id: id, workspace_id: id }).passthrough(),
  })
  .passthrough();

const worktreeRemoved = z
  .object({
    type: z.literal("worktree_removed"),
    workspace_id: id,
    path: checkoutPath,
  })
  .passthrough();

const agentStarted = z
  .object({
    type: z.literal("agent_started"),
    agent: z.object({ name: id, pane_id: id }).passthrough(),
  })
  .passthrough();

/** A wait as wait_start / file_wait_start return it: a snapshot. */
const waitSnapshot = z.object({ wait_id: id }).passthrough();
const terminal = z.enum(["fired", "timed_out", "failed"]);

const fileEvent = z
  .object({
    wait_id: id,
    state: terminal,
    result: z
      .object({ line: z.string(), mtime_ms: z.number() })
      .passthrough()
      .optional(),
    reason: z.string().optional(),
  })
  .passthrough();

const statusEvent = z
  .object({ wait_id: id, state: terminal, result: z.string().optional() })
  .passthrough();

const waitNext = z
  .object({
    events: z.object({ wait_id: id }).passthrough().array(),
    pending: z.number(),
    timed_out: z.boolean(),
  })
  .passthrough();

const opencodeSessions = z
  .object({
    data: z
      .object({
        id: z.string().regex(/^ses_[A-Za-z0-9]+$/),
        location: z.object({ directory: z.string() }),
      })
      .passthrough()
      .array(),
  })
  .passthrough();

// -- what THIS run created — the teardown removes exactly this ----------------

interface Scratch {
  server?: ChildProcess;
  repoCreated?: boolean;
  workspaceId?: string;
  pane?: string;
  checkout?: string;
}

let scratch: Scratch | undefined;

// -- the steps ---------------------------------------------------------------

/** The session's own headless server, detached; then herdr's own word that it runs. */
async function startSession(s: Scratch): Promise<void> {
  s.server = spawn("herdr", ["--session", SESSION, "server"], {
    detached: true,
    stdio: "ignore",
  });
  s.server.on("error", (err) => log("session server", message(err)));
  s.server.unref();
  await until(
    () => existsSync(SOCKET),
    BUDGET_MS.socket,
    `the socket ${SOCKET}`,
  );
  await until(
    async () => listedSession()?.running === true,
    BUDGET_MS.listed,
    "`herdr session list` to show the session running",
  );
  const listed = listedSession();
  log(
    "session",
    `herdr session list: running=${listed?.running} socket=${listed?.socket_path}`,
  );
  expect(listed?.socket_path, "herdr files the socket where we waited").toBe(
    SOCKET,
  );
}

/**
 * Read-only, before the first write: the `session` transport lands in
 * the named session, which is fresh. Were it to land elsewhere, the
 * default session holds workspaces and agents — and the test stops
 * here, having touched nothing.
 */
async function proveWhereSessionLands(): Promise<void> {
  const list = async (toolName: string) =>
    envelope.parse(json(await tool(toolName, { session: SESSION }))).result;
  const workspaces = workspaceList.parse(
    await list("workspace_list"),
  ).workspaces;
  expect(workspaces, "the named session lists no workspace").toEqual([]);
  const agents = agentList.parse(await list("agent_list")).agents;
  expect(agents, "the named session lists no agent").toEqual([]);
}

function git(args: string[], opts: { mayFail?: boolean } = {}): string {
  return run("git", ["-C", REPO, ...args], opts).stdout;
}

/** A commit needs an author: any scope when set, else set LOCALLY — never globally. */
function ensureIdentity(): void {
  const pairs = [
    ["user.name", "cowbell-e2e"],
    ["user.email", "cowbell-e2e@localhost"],
  ] as const;
  for (const [key, value] of pairs)
    if (git(["config", "--get", key], { mayFail: true }).trim() === "")
      git(["config", "--local", key, value]);
}

async function createScratchRepo(s: Scratch): Promise<void> {
  await mkdir(path.dirname(REPO), { recursive: true });
  await mkdir(REPO);
  s.repoCreated = true;
  git(["init", "-q", "-b", "main"]);
  await writeFile(
    path.join(REPO, "README.md"),
    "The scratch repository of cowbell's session-transport e2e.\n",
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

/** The worktree, through the session — and one focus, since an unfocused workspace may have no pane. */
async function createWorktree(s: Scratch): Promise<void> {
  const out = tool("worktree_create", {
    cwd: REPO,
    branch: BRANCH,
    session: SESSION,
  });
  const created = worktreeCreated.parse(envelope.parse(json(await out)).result);
  s.workspaceId = created.workspace.workspace_id;
  s.checkout = created.workspace.worktree.checkout_path;
  s.pane = created.root_pane.pane_id;
  expect(created.root_pane.workspace_id).toBe(s.workspaceId);
  expect(
    s.checkout.startsWith(`${CHECKOUT_PARENT}${path.sep}`),
    "herdr files the checkout under the run's own directory",
  ).toBe(true);
  expect(existsSync(path.join(s.checkout, "README.md"))).toBe(true);
  await tool("workspace_focus", { id: s.workspaceId, session: SESSION });
}

/**
 * The same server WITHOUT `session` sees none of it. Workspace ids are
 * scoped to one server — another session may legally own the same bare
 * id — so THIS workspace is the id together with this checkout.
 */
async function proveDefaultSessionSeesNone(s: Scratch): Promise<void> {
  const list = async (args: Record<string, unknown>) =>
    workspaceList.parse(
      envelope.parse(json(await tool("workspace_list", args))).result,
    ).workspaces;
  const elsewhere = await list({});
  const sameId = elsewhere.filter((w) => w.workspace_id === s.workspaceId);
  expect(
    sameId.map((w) => w.worktree?.checkout_path),
    "the default session holds no workspace of this checkout",
  ).not.toContain(s.checkout);
  expect(
    (await list({ session: SESSION })).map((w) => w.workspace_id),
  ).toContain(s.workspaceId);
  log(
    "isolation",
    `the default session lists ${elsewhere.length} workspaces; ${sameId.length} carry the bare id ${s.workspaceId} (ids are per-server), none this checkout; the named session lists it`,
  );
}

async function startProbe(s: Scratch): Promise<void> {
  const started = agentStarted.parse(
    envelope.parse(
      json(
        await tool("agent_start", {
          name: PROBE,
          kind: "opencode",
          pane: s.pane,
          model: "zai/glm-5.4",
          session: SESSION,
        }),
      ),
    ).result,
  );
  expect(started.agent).toMatchObject({ name: PROBE, pane_id: s.pane });
}

function promptFor(marker: string): string {
  return (
    `Write a file named REPORT.md in your current directory. Its whole content ` +
    `must be exactly this one line followed by a newline, and nothing else: ` +
    `${marker} — do not create or change any other file. Then reply with just: done`
  );
}

/**
 * Re-park wait_next until the wait's own terminal record is drained,
 * within a bound shorter than the wait's own timeout. A record is
 * delivered exactly once, so the id — not the batch — is what counts.
 */
async function drain(waitId: string, boundMs: number): Promise<unknown> {
  const t0 = Date.now();
  for (;;) {
    const left = boundMs - (Date.now() - t0);
    if (left <= 0) {
      await tool("wait_cancel", { wait_id: waitId });
      throw new Error(
        `wait ${waitId} reached nothing terminal within ${boundMs}ms`,
      );
    }
    const park = Math.max(1, Math.min(BUDGET_MS.park, left));
    const out = waitNext.parse(
      json(
        await tool(
          "wait_next",
          { timeout_ms: park },
          park + BUDGET_MS.parkSlack,
        ),
      ),
    );
    const hit = out.events.find((e) => e.wait_id === waitId);
    if (hit) return hit;
    if (out.pending === 0)
      throw new Error(
        `wait ${waitId} is neither terminal nor pending: it is gone`,
      );
  }
}

/** The agent's report: the path first (bounded), then the file wait on the session's own file. */
async function awaitReport(s: Scratch, marker: string): Promise<void> {
  const report = path.join(s.checkout!, "REPORT.md");
  try {
    await until(
      () => existsSync(report),
      BUDGET_MS.report,
      "the agent to create REPORT.md",
    );
  } catch (err) {
    // The trap: a trust or permission dialog holds the agent. Show the pane — and never let its failure hide the timeout.
    const pane = await tool("agent_read", {
      target: PROBE,
      session: SESSION,
    }).catch(
      (readErr: unknown) =>
        `the pane could not be read either: ${message(readErr)}`,
    );
    throw new Error(
      `${message(err)} — the probe's pane, where a trust or permission dialog traps it:\n${pane}`,
      { cause: err },
    );
  }
  const armed = waitSnapshot.parse(
    json(
      await tool("file_wait_start", {
        path: report,
        marker: `^${marker}$`,
        stability_ms: BUDGET_MS.quiet,
        timeout_ms: BUDGET_MS.fileWait,
      }),
    ),
  );
  const event = fileEvent.parse(await drain(armed.wait_id, BUDGET_MS.fileLoop));
  expect(event.state, event.reason).toBe("fired");
  expect(event.result?.line).toBe(marker);
  expect(
    (await readFile(report, "utf8")).trimEnd(),
    "REPORT.md holds the marker line and nothing else",
  ).toBe(marker);
}

async function readProbe(): Promise<void> {
  const pane = await tool("agent_read", {
    target: PROBE,
    lines: 80,
    session: SESSION,
  });
  expect(pane.trim().length, "the pane text is not empty").toBeGreaterThan(0);
}

/**
 * A status wait ON THE SESSION'S OWN SOCKET. It must not error: the
 * target was resolved on that session's agent list — an agent only the
 * named session knows. Fired or timed out both prove the read; a
 * minimal-interface agent reports idle at once, so fired is the norm.
 */
async function waitOnTheSessionSocket(): Promise<void> {
  const started = waitSnapshot.parse(
    json(
      await tool("wait_start", {
        target: PROBE,
        until: ["idle"],
        timeout_ms: BUDGET_MS.statusWait,
        session: SESSION,
      }),
    ),
  );
  const event = statusEvent.parse(
    await drain(started.wait_id, BUDGET_MS.statusWait + BUDGET_MS.park),
  );
  if (event.state === "fired") expect(event.result).toBe("idle");
  else
    expect(event.state, "a status wait ends fired or timed_out").toBe(
      "timed_out",
    );
}

async function removeWorktree(s: Scratch): Promise<void> {
  // The first text block only: a closing tool returns the CLI's output first and its process count beside it.
  const removed = worktreeRemoved.parse(
    envelope.parse(
      json(
        await tool(
          "worktree_remove",
          { id: s.workspaceId, force: true, session: SESSION },
          TOOL_TIMEOUT_MS,
          false,
          true,
        ),
      ),
    ).result,
  );
  expect(removed.workspace_id).toBe(s.workspaceId);
  await until(
    () => !existsSync(s.checkout!),
    BUDGET_MS.listed,
    "the checkout directory to be gone",
  );
}

// -- teardown ----------------------------------------------------------------

function exited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

/** The pid is still our server's — never signal a pid another process reused. */
function ourServer(child: ChildProcess): boolean {
  try {
    return readFileSync(`/proc/${child.pid}/cmdline`, "utf8")
      .split("\0")
      .includes(SESSION);
  } catch {
    return false;
  }
}

async function stopSessionServer(): Promise<void> {
  const server = scratch?.server;
  if (!server) return;
  herdr(["session", "stop", SESSION], { mayFail: true });
  try {
    await until(
      () => exited(server),
      BUDGET_MS.exit,
      "the session server to exit",
    );
    return;
  } catch (err) {
    log("teardown", `${message(err)} — signalling it`);
  }
  if (ourServer(server)) server.kill("SIGTERM");
  await until(
    () => exited(server),
    BUDGET_MS.listed,
    "the exit after SIGTERM",
  ).catch(() => undefined);
  if (!exited(server) && ourServer(server)) server.kill("SIGKILL");
  await until(() => exited(server), BUDGET_MS.listed, "the exit after SIGKILL");
}

/** herdr's way first, while the session still runs; what remains is this run's by its path. */
async function removeCheckout(): Promise<void> {
  const checkout = scratch?.checkout ?? path.join(CHECKOUT_PARENT, BRANCH);
  if (scratch?.workspaceId && existsSync(checkout))
    herdr(
      [
        "--session",
        SESSION,
        "worktree",
        "remove",
        "--workspace",
        scratch.workspaceId,
        "--force",
      ],
      { mayFail: true },
    );
  if (existsSync(checkout)) {
    if (!checkout.startsWith(`${CHECKOUT_PARENT}${path.sep}`))
      throw new Error(
        `refusing to delete ${checkout}: not under ${CHECKOUT_PARENT}`,
      );
    await rm(checkout, { recursive: true, force: true });
  }
  // herdr leaves the empty parent behind. rmdir, not rm: anything but empty is not ours.
  if (existsSync(CHECKOUT_PARENT)) await rmdir(CHECKOUT_PARENT);
}

/**
 * The processes the probes left. Each probe's opencode session starts the
 * MCP servers of the user's configuration, and they outlive the checkout
 * their working directory names. Every process whose cwd is under a
 * directory of this run is read from `/proc/<pid>/cwd`: a symlink, which
 * still names a deleted directory, with a " (deleted)" suffix (stripped).
 * SIGTERM, a named bound, SIGKILL, then the scan once more: an assertion
 * that none remains. Never a process whose cwd is anywhere else. Without
 * a readable /proc (not Linux): said in the log, and nothing fails.
 */
async function stopProbeProcesses(): Promise<void> {
  const roots = [CHECKOUT_PARENT, REPO];
  const scan = (): number[] | undefined => {
    let entries: string[];
    try {
      entries = readdirSync("/proc");
    } catch (err) {
      log("teardown", `scan skipped: /proc cannot be read (${message(err)})`);
      return undefined;
    }
    const pids: number[] = [];
    for (const entry of entries) {
      // The harness itself is no candidate; a pid's directory is a number.
      if (!/^\d+$/.test(entry) || entry === String(process.pid)) continue;
      let cwd: string;
      try {
        cwd = readlinkSync(`/proc/${entry}/cwd`);
      } catch {
        continue; // gone, a zombie, or another user's
      }
      const dir = cwd.replace(/ \(deleted\)$/, "");
      if (roots.some((root) => dir.startsWith(`${root}${path.sep}`)))
        pids.push(Number(entry));
    }
    return pids;
  };
  const signal = (pids: number[], sig: NodeJS.Signals) => {
    for (const pid of pids) {
      try {
        process.kill(pid, sig);
      } catch {
        // gone between the scan and the signal
      }
    }
  };
  const none = async () => (scan() ?? []).length === 0;
  const found = scan();
  if (!found) return;
  signal(found, "SIGTERM");
  await until(none, BUDGET_MS.term, "the processes to go on SIGTERM").catch(
    () => undefined,
  );
  const stubborn = scan() ?? [];
  signal(stubborn, "SIGKILL");
  if (stubborn.length > 0)
    await until(none, BUDGET_MS.kill, "the processes to go on SIGKILL").catch(
      () => undefined,
    );
  const rest = scan() ?? [];
  const count = `${found.length} processes the probes left, ${stubborn.length} by SIGKILL`;
  log("teardown", `stopped ${count}`);
  expect(
    rest,
    `a process still has its cwd under ${roots.join(" or ")}`,
  ).toEqual([]);
}

/**
 * The probe's conversation outlives it in the shared opencode service.
 * Forget it by ITS directory — an exact match on a path unique to the
 * run — never by title or age.
 */
async function forgetProbeSession(): Promise<void> {
  const checkout = scratch?.checkout;
  if (!checkout) return;
  const version = spawnSync("opencode", ["--version"], {
    stdio: "ignore",
    timeout: CLI_TIMEOUT_MS,
  });
  // status is null on a timeout; error is set when opencode is not on PATH.
  if (version.error || version.status !== 0) {
    log(
      "teardown",
      `opencode --version gave no exit 0 (${version.error?.message ?? `exit ${version.status}`}): the probe's conversation is left in its service`,
    );
    return;
  }
  const sessions = opencodeSessions.parse(
    json(
      (
        await opencode(
          ["api", "session.list", "--param", `directory=${checkout}`],
          "listing the probe's opencode session",
        )
      ).stdout,
    ),
  ).data;
  const ids = sessions
    .filter((x) => x.location.directory === checkout)
    .map((x) => x.id);
  for (const sessionId of ids)
    await opencode(
      ["api", "session.remove", "--param", `sessionID=${sessionId}`],
      `forgetting the probe's opencode session ${sessionId}`,
    );
  if (ids.length > 0)
    log("teardown", `forgot the probe's opencode session ${ids.join(", ")}`);
}

/** Everything the run claims to have left, each item observed — not inferred. */
function leftovers(): string[] {
  const left: string[] = [];
  const note = (cond: boolean, what: string) => {
    if (cond) left.push(what);
  };
  try {
    note(
      listedSession() !== undefined,
      `\`herdr session list\` still names ${SESSION}`,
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
    scratch?.repoCreated === true && existsSync(REPO),
    `the scratch repository still exists: ${REPO}`,
  );
  const server = scratch?.server;
  note(
    server !== undefined && !exited(server),
    "the session server is still running",
  );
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
  // First, while the checkout still exists: the probes' processes are named by their cwd.
  await attempt("stop the processes the probes left", stopProbeProcesses);
  await attempt("remove the checkout", removeCheckout);
  await attempt("stop the session server", stopSessionServer);
  // Allowed to fail: a server that never registered its session leaves nothing to delete,
  // and leftovers() is what says whether the directory is still there.
  await attempt("delete the session", () => {
    if (scratch?.server)
      herdr(["session", "delete", SESSION], { mayFail: true });
  });
  await attempt("forget the probe's opencode session", forgetProbeSession);
  await attempt("delete the scratch repository", async () => {
    if (scratch?.repoCreated) await rm(REPO, { recursive: true, force: true });
  });
  const left = leftovers();
  // "Nothing is left" is claimed here, after both tests, where it is observed.
  log(
    "teardown",
    problems.length === 0 && left.length === 0
      ? "nothing is left"
      : `problems ${JSON.stringify(problems)}; left ${JSON.stringify(left)}`,
  );
  expect(problems, "every teardown step succeeded").toEqual([]);
  expect(left, "nothing is left behind").toEqual([]);
}

// -- the test ----------------------------------------------------------------

/**
 * Read-only, so a refusal here has nothing to undo. Nothing outside the
 * hooks below runs at all when the suite is skipped.
 */
async function preflight(): Promise<void> {
  expect(
    existsSync(SERVER_JS),
    "dist/bin/stdio.js is missing — run `npm run build` (or `npm run e2e:session`)",
  ).toBe(true);
  const version = herdr(["--version"]).stdout.trim();
  expect(
    listedSession(),
    `session ${SESSION} already exists — refusing to start; stop and delete it by hand if it is a leftover`,
  ).toBeUndefined();
  const claimed = [
    ["the session directory", SESSION_DIR],
    ["the worktree directory", CHECKOUT_PARENT],
    ["the scratch repository", REPO],
  ] as const;
  for (const [what, where] of claimed)
    expect(existsSync(where), `${what} already exists: ${where}`).toBe(false);
  log(
    "preflight",
    `${version}; ${SESSION} is free; harness HERDR_SOCKET_PATH=${
      process.env.HERDR_SOCKET_PATH ?? "unset"
    }, HERDR_SESSION=${process.env.HERDR_SESSION ?? "unset"}`,
  );
  tuiLegSkipped = readDefaultModel();
}

/** What `opencode api model.default` answers, as far as the guard reads it. */
const defaultModelBody = z
  .object({
    data: z
      .object({ providerID: z.string(), modelID: z.string() })
      .passthrough(),
  })
  .passthrough();

/**
 * Why the second test does not run (`undefined`: it runs). The full TUI
 * takes no model: it runs opencode's default one, and spends a turn of
 * it, so only a GLM of `zai` may be spent.
 */
let tuiLegSkipped: string | undefined;

/**
 * Read-only and bounded: the preflight reads the default model the full
 * TUI would run. Never a refusal of the first leg: unreadable, or not a
 * GLM of `zai` (the provider AND the id), is the reason the second test
 * is skipped, and the log says it.
 */
function readDefaultModel(): string | undefined {
  let model: z.output<typeof defaultModelBody>["data"];
  try {
    const r = spawnSync("opencode", ["api", "model.default"], {
      encoding: "utf8",
      timeout: CLI_TIMEOUT_MS,
    });
    if (r.error || r.status !== 0)
      throw new Error(r.error?.message ?? `exit ${r.status}`);
    model = defaultModelBody.parse(json(r.stdout)).data;
  } catch (err) {
    log(
      "preflight",
      `opencode's default model could not be read (${message(err)}): the second test is skipped`,
    );
    return `the default model could not be read: ${message(err)}`;
  }
  const glm = model.providerID === "zai" && /glm/i.test(model.modelID);
  log(
    "preflight",
    `opencode's default model: ${model.providerID}/${model.modelID}; the second test ${glm ? "runs" : "is skipped"}`,
  );
  return glm
    ? undefined
    : `the default model is ${model.providerID}/${model.modelID}, not a GLM of zai`;
}

/** The flow, in the order of docs/named-session-transport.md; every tool call carries `session`. */
async function flow(): Promise<void> {
  scratch = {};
  const s = scratch;
  const t0 = Date.now();
  const marker = `COWBELL-E2E-${randomBytes(8).toString("hex")}`;
  await startSession(s);
  client = await connectBuiltServer();
  await proveWhereSessionLands();
  await createScratchRepo(s);
  await createWorktree(s);
  await proveDefaultSessionSeesNone(s);
  await startProbe(s);
  await tool("agent_prompt", {
    target: PROBE,
    text: promptFor(marker),
    session: SESSION,
  });
  await awaitReport(s, marker);
  await readProbe();
  await waitOnTheSessionSocket();
  // The worktree stays: the second leg shares this workspace, and removes it.
  log("flow", `every step held; ${Date.now() - t0} ms`);
}

// -- the second leg: the FULL TUI, a native opencode session in the named session --

const TUI_PROBE = "st-e2e-tui";
const PANE_ID = /^w\d+:p\d+$/;
const TAB_ID = /^w\d+:t\d+$/;

const structuredMessages = z
  .object({
    channel: z.literal("structured"),
    session: z.object({ id: id, source: id }).passthrough(),
    messages: z
      .object({
        role: z.string(),
        text: z.string().optional(),
        model: z.unknown().optional(),
        parts: z
          .object({ type: z.string(), text: z.string().optional() })
          .passthrough()
          .array()
          .optional(),
      })
      .passthrough()
      .array(),
  })
  .passthrough();

const healthBody = z
  .object({
    verdict: z.string(),
    state: z
      .object({ status: z.string(), reliable: z.boolean() })
      .passthrough(),
    transcript: z.discriminatedUnion("available", [
      z
        .object({ available: z.literal(true), scanned: z.number() })
        .passthrough(),
      z
        .object({ available: z.literal(false), reason: z.string() })
        .passthrough(),
    ]),
    notes: z.array(z.string()),
  })
  .passthrough();

/** The model an assistant's reply says it ran: the provider AND the id are pinned. */
const replyModel = z
  .object({ providerID: z.string(), id: z.string() })
  .passthrough();

const waitRecord = z
  .object({ wait_id: id, state: z.string(), result: z.string().optional() })
  .passthrough();

/** A tool's JSON: herdr's envelope (`result`) where there is one, the contract itself otherwise. */
function body(text: string): unknown {
  const out = json(text) as Record<string, unknown>;
  return out.result ?? out;
}

/** The first string of a shape anywhere in a herdr record, whatever its field is called. */
function firstId(value: unknown, shape: RegExp): string | undefined {
  if (typeof value === "string") return shape.test(value) ? value : undefined;
  if (value && typeof value === "object")
    for (const inner of Object.values(value)) {
      const hit = firstId(inner, shape);
      if (hit) return hit;
    }
  return undefined;
}

/** A second tab of the shared workspace: a free pane for the TUI probe, in the same checkout. */
async function openTab(s: Scratch): Promise<string> {
  const made = body(
    await tool("tab_create", {
      workspace: s.workspaceId,
      cwd: s.checkout,
      session: SESSION,
    }),
  );
  const pane = firstId(made, PANE_ID);
  if (pane) return pane;
  // The record named no pane: the tab's own record does.
  const tab = firstId(made, TAB_ID);
  expect(
    tab,
    `tab_created names its tab: ${JSON.stringify(made)}`,
  ).toBeDefined();
  return firstId(
    body(await tool("tab_get", { id: tab, session: SESSION })),
    PANE_ID,
  )!;
}

/** The TUI probe: the FULL TUI, so NO model (it takes none) — it runs opencode's default model. */
async function startTuiProbe(pane: string): Promise<void> {
  const started = agentStarted.parse(
    body(
      await tool("agent_start", {
        name: TUI_PROBE,
        kind: "opencode",
        pane,
        session: SESSION,
      }),
    ),
  );
  expect(started.agent).toMatchObject({ name: TUI_PROBE, pane_id: pane });
}

const readTui = (quiet = false) =>
  tool(
    "agent_read",
    { target: TUI_PROBE, lines: 60, session: SESSION },
    TOOL_TIMEOUT_MS,
    quiet,
  );

/**
 * What the TUI shows first, answered with keys, and said which. Its
 * screen is read once it painted; a trust prompt gets `enter` (its
 * default, to proceed); anything else is reported, not guessed at.
 */
async function answerFirstScreen(pane: string): Promise<string> {
  await until(
    async () => (await readTui(true)).trim().length > 0,
    BUDGET_MS.tuiScreen,
    "the TUI to paint",
  );
  await sleep(BUDGET_MS.retry);
  const screen = await readTui();
  if (!/trust/i.test(screen)) return "nothing to answer";
  await tool("pane_send_keys", { pane, keys: ["enter"], session: SESSION });
  return "a trust prompt: answered with enter";
}

/**
 * A status wait armed on the session's own socket, BEFORE the transition:
 * pending when armed, so its fire can only be an event. Checked at once.
 */
async function armPending(status: string, boundMs: number): Promise<string> {
  const armed = waitSnapshot.parse(
    json(
      await tool("wait_start", {
        target: TUI_PROBE,
        until: [status],
        timeout_ms: boundMs,
        session: SESSION,
      }),
    ),
  );
  const now = waitRecord.parse(
    json(await tool("wait_status", { wait_id: armed.wait_id })),
  );
  expect(now.state, `armed for ${status}: ${JSON.stringify(now)}`).toBe(
    "pending",
  );
  return armed.wait_id;
}

/**
 * Drain the wait; the record must be fired, with one of these statuses.
 * Nothing fired: the pane is shown first, as the evidence of what holds.
 */
async function firedStatus(
  waitId: string,
  boundMs: number,
  statuses: string[],
) {
  const event = statusEvent.parse(await drain(waitId, boundMs));
  if (event.state !== "fired") await readTui();
  expect(event.state, JSON.stringify(event)).toBe("fired");
  expect(statuses, JSON.stringify(event)).toContain(event.result);
  return event;
}

/** agent_messages on the named session's TUI agent: the structured channel, with the turn in it. */
async function proveStructuredChannel(): Promise<void> {
  const out = structuredMessages.parse(
    body(await tool("agent_messages", { target: TUI_PROBE, session: SESSION })),
  );
  const [first, second] = out.messages;
  log(
    "tui",
    `agent_messages: structured, session ${out.session.id} (source ${out.session.source}); the first two entries: ${abridge(JSON.stringify([first, second]), 1_500)}`,
  );
  const reply = out.messages.find((m) => m.role === "assistant");
  const said = reply?.text ?? reply?.parts?.map((p) => p.text ?? "").join("");
  expect(said, "the assistant's answer is in the transcript").toMatch(/done/i);
  const model = replyModel.parse(reply?.model);
  expect(model.providerID, "the TUI ran the provider zai").toBe("zai");
  expect(model.id, "and a GLM model").toMatch(/glm/i);
}

/** agent_health on the same agent: the transcript tail IS read, the verdict IS there. */
async function proveHealthTail(): Promise<void> {
  const out = healthBody.parse(
    body(await tool("agent_health", { target: TUI_PROBE, session: SESSION })),
  );
  const tail = out.transcript;
  log(
    "tui",
    `agent_health: verdict ${out.verdict}; state ${out.state.status} (reliable: ${out.state.reliable}); transcript ${
      tail.available
        ? `available, ${tail.scanned} events scanned`
        : `unavailable, reason: ${tail.reason}`
    }; notes ${JSON.stringify(out.notes)}`,
  );
  expect(
    tail.available,
    `the transcript tail is read on the session transport${tail.available ? "" : `: unavailable, ${tail.reason}`}`,
  ).toBe(true);
  if (!tail.available) return;
  expect(tail.scanned, "events of the tail were scanned").toBeGreaterThan(0);
  expect(out.verdict.trim(), "a verdict is present").not.toBe("");
}

/** The second leg: one real turn of the FULL TUI, watched through the named session's own socket. */
async function tuiFlow(): Promise<void> {
  const s = scratch;
  if (!s?.workspaceId || !s.checkout)
    throw new Error("the first leg left no workspace to share");
  const pane = await openTab(s);
  await startTuiProbe(pane);
  log("tui", `first screen: ${await answerFirstScreen(pane)}`);
  const working = await armPending("working", BUDGET_MS.statusWait);
  const promptAt = Date.now();
  await tool("agent_prompt", {
    target: TUI_PROBE,
    text: "Reply with the single word: done.",
    session: SESSION,
  });
  const event = await firedStatus(
    working,
    BUDGET_MS.statusWait + BUDGET_MS.park,
    ["working"],
  );
  log(
    "tui",
    `working fired ${Date.now() - promptAt} ms after the prompt, by an event of the session's own socket: ${JSON.stringify(event)}`,
  );
  // The turn's end reads `idle` on a FOCUSED pane and `done` on an
  // unfocused one (seen live on 0.9.5, one variable changed: the focus).
  // This probe's pane is unfocused, so every run saw `done`. Either rests.
  const rest = waitSnapshot.parse(
    json(
      await tool("wait_start", {
        target: TUI_PROBE,
        until: ["idle", "done"],
        timeout_ms: BUDGET_MS.turn,
        session: SESSION,
      }),
    ),
  );
  const settled = await firedStatus(
    rest.wait_id,
    BUDGET_MS.turn + BUDGET_MS.park,
    ["idle", "done"],
  );
  log(
    "tui",
    `${settled.result} fired ${Date.now() - promptAt} ms after the prompt: the turn is over`,
  );
  await proveStructuredChannel();
  await proveHealthTail();
  await removeWorktree(s);
}

describe.skipIf(!OPT_IN)(
  `e2e: the session transport — a named session driven through the built server (${SESSION})`,
  () => {
    beforeAll(preflight, HOOK_TIMEOUT_MS);

    afterAll(async () => {
      if (!scratch)
        return log("teardown", "nothing was created: nothing to remove");
      await teardown();
    }, HOOK_TIMEOUT_MS);

    it(
      "drives a named session through the built server and hands its scratch to the second test",
      { timeout: TEST_TIMEOUT_MS },
      flow,
    );
    it(
      "a FULL-TUI agent of that session: a status wait fires on a real transition; its transcript is structured, its tail read",
      { timeout: TEST_TIMEOUT_MS },
      async (t) => {
        // The guard of the header: one turn of the default model is spent only if it is a GLM of zai.
        if (tuiLegSkipped) {
          log("tui", `skipped: ${tuiLegSkipped}`);
          t.skip(); // throws: nothing below runs
        }
        await tuiFlow();
      },
    );
  },
);
