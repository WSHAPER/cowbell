import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Spec } from "../src/herdr/spec.js";
import { paneList, paneProcessInfo } from "../src/herdr/spec-pane.js";
import {
  parsePaneList,
  parsePaneProcessInfo,
  parseWorkspaceList,
} from "../src/herdr/outputs.js";
import {
  sessionCloseRoots,
  workspaceCloseRoots,
} from "../src/herdr/close-roots.js";

/**
 * The roots of a closing operation (design: docs/stop-before-close.md),
 * read through the spec layer and faked at the ONE process boundary:
 * runHerdr. Nothing here runs herdr, and nothing is signalled: the roots
 * only read.
 *
 * An answer is scripted per EXACT argv, so every test also pins the argv
 * the roots build (any other argv fails loud as "no scripted answer").
 * An answer prefixed with "!" is a failure, carrying HerdrError's message.
 */
const herdr = vi.hoisted<{
  /** The argv of every run, in order. */
  calls: string[][];
  answers: Record<string, string>;
}>(() => ({ calls: [], answers: {} }));

vi.mock("../src/herdr/exec.js", () => ({
  runHerdr: async (spec: Spec): Promise<string> => {
    herdr.calls.push(spec.argv);
    const key = spec.argv.join(" ");
    const out = herdr.answers[key];
    if (out === undefined) throw new Error(`no scripted answer for: ${key}`);
    if (out.startsWith("!")) throw new Error(out.slice(1));
    return out;
  },
}));

// -- the CLI's real shapes (captured from herdr 0.9.5 on 2026-12-28) ---------

const envelope = (id: string, result: unknown) =>
  JSON.stringify({ id, result });
const listed = (...workspaces: unknown[]) =>
  envelope("cli:workspace:list", { type: "workspace_list", workspaces });
const plain = (workspace_id: string) => ({
  workspace_id,
  label: "app",
  pane_count: 1,
  focused: false,
});
const checkout = (
  workspace_id: string,
  checkout_path: string,
  is_linked_worktree: boolean,
) => ({
  ...plain(workspace_id),
  worktree: { checkout_path, is_linked_worktree, repo_name: "cowbell" },
});
const paneListOut = (...pane_ids: string[]) =>
  envelope("cli:pane:list", {
    panes: pane_ids.map((pane_id) => ({ pane_id, cwd: "/dir" })),
    type: "pane_list",
  });
const processInfoOut = (pane_id: string, shell_pid: number) =>
  envelope("cli:pane:process_info", {
    process_info: { pane_id, shell_pid, foreground_processes: [] },
    type: "pane_process_info",
  });

const NOT_READ = "!herdr (pane process-info) failed: pane not found";

beforeEach(() => {
  herdr.calls.length = 0;
  herdr.answers = {};
});

describe("argv pins: the two readers of a closing operation", () => {
  it("paneList takes a REQUIRED workspace, as --workspace <id>", () => {
    const s = paneList({ workspace: "w36" });
    expect(s.argv).toEqual(["herdr", "pane", "list", "--workspace", "w36"]);
    expect(s.surface).toBe("pane list");
  });

  it("paneProcessInfo takes the pane as --pane <id>", () => {
    const s = paneProcessInfo("w36:p1");
    expect(s.argv).toEqual([
      "herdr",
      "pane",
      "process-info",
      "--pane",
      "w36:p1",
    ]);
    expect(s.surface).toBe("pane process-info");
  });
});

describe("validation: the two readers", () => {
  it("paneList refuses an omitted, empty, malformed or foreign workspace", () => {
    // parseOrThrow names the builder, then the offending path.
    expect(() => paneList({} as { workspace: string })).toThrow(
      /^paneList\.workspace: Required/,
    );
    expect(() => paneList({ workspace: "" })).toThrow(/^paneList\.workspace:/);
    expect(() => paneList({ workspace: "36" })).toThrow(
      /^paneList\.workspace:.*workspace id/,
    );
    expect(() => paneList({ workspace: "w1", x: 1 } as never)).toThrow(
      /^paneList/,
    );
  });

  it("paneProcessInfo refuses a pane id that does not look like w3B:p1", () => {
    expect(() => paneProcessInfo("w36")).toThrow(/^paneProcessInfo:/);
    expect(() => paneProcessInfo("")).toThrow(/^paneProcessInfo:/);
  });
});

describe("parseWorkspaceList: the CLI's real shape", () => {
  it("keeps each workspace's id and its worktree half; the rest passes through", () => {
    const ws = parseWorkspaceList(
      listed(
        plain("wB2"),
        checkout("wG1", "/repo", false),
        checkout("wXN", "/wt/x", true),
      ),
    );
    expect(ws.map((w) => w.workspace_id)).toEqual(["wB2", "wG1", "wXN"]);
    expect(ws[0]!.worktree).toBeUndefined();
    expect(ws[1]!.worktree).toMatchObject({
      checkout_path: "/repo",
      is_linked_worktree: false,
    });
    expect(ws[2]!.worktree).toMatchObject({
      checkout_path: "/wt/x",
      is_linked_worktree: true,
    });
    expect(ws[0]!.label).toBe("app");
  });

  it("a renamed contract field, and non-JSON, fail loud with the parser named", () => {
    expect(() =>
      parseWorkspaceList(
        envelope("cli:workspace:list", { type: "workspace_list" }),
      ),
    ).toThrow(/^parseWorkspaceList.*drifted/);
    expect(() => parseWorkspaceList("not json")).toThrow(/^parseWorkspaceList/);
    expect(() =>
      parseWorkspaceList(envelope("x", { type: "tab_list", workspaces: [] })),
    ).toThrow(/drifted/);
  });
});

describe("parsePaneList: the CLI's real shape", () => {
  it("gives the pane ids, and nothing else", () => {
    expect(parsePaneList(paneListOut("w36:p1", "w36:p2"))).toEqual([
      "w36:p1",
      "w36:p2",
    ]);
    expect(parsePaneList(paneListOut())).toEqual([]);
  });

  it("drift fails loud: no panes key, or a pane without an id", () => {
    expect(() => parsePaneList(envelope("x", { type: "pane_list" }))).toThrow(
      /drifted/,
    );
    expect(() =>
      parsePaneList(
        envelope("x", { panes: [{ workspace_id: "w36" }], type: "pane_list" }),
      ),
    ).toThrow(/drifted/);
  });
});

describe("parsePaneProcessInfo: the CLI's real shape", () => {
  const full = envelope("cli:pane:process_info", {
    process_info: {
      foreground_process_group_id: 456,
      foreground_processes: [
        {
          pid: 456,
          argv: ["opencode", "mini"],
          cmdline: "opencode mini",
          cwd: "/wt/x",
          name: "opencode",
        },
      ],
      pane_id: "w36:p1",
      shell_pid: 123,
    },
    type: "pane_process_info",
  });

  it("gives shell_pid and the foreground processes", () => {
    const info = parsePaneProcessInfo(full);
    expect(info.shell_pid).toBe(123);
    expect(info.pane_id).toBe("w36:p1");
    expect(info.foreground_processes).toHaveLength(1);
    expect(info.foreground_processes[0]).toMatchObject({
      pid: 456,
      name: "opencode",
    });
  });

  it("a null cwd or cmdline on a foreground process never makes the pane unreadable", () => {
    const lenient = full
      .replace('"cwd":"/wt/x"', '"cwd":null')
      .replace('"cmdline":"opencode mini"', '"cmdline":null');
    expect(parsePaneProcessInfo(lenient).shell_pid).toBe(123);
  });

  it("drift fails loud: no shell_pid, or a null one", () => {
    expect(() =>
      parsePaneProcessInfo(full.replace('"shell_pid":123', '"shell_pid":null')),
    ).toThrow(/drifted/);
    expect(() =>
      parsePaneProcessInfo(
        full.replace('"shell_pid":123', '"shell_pid_x":123'),
      ),
    ).toThrow(/^parsePaneProcessInfo/);
  });
});

describe("workspaceCloseRoots: a linked worktree", () => {
  it("gives its checkout as a cwdRoot and every pane's shell_pid, read on the transport", async () => {
    herdr.answers = {
      "herdr --session fleet workspace list": listed(
        checkout("w36", "/wt/x", true),
      ),
      "herdr --session fleet pane list --workspace w36": paneListOut(
        "w36:p1",
        "w36:p2",
      ),
      "herdr --session fleet pane process-info --pane w36:p1": processInfoOut(
        "w36:p1",
        111,
      ),
      "herdr --session fleet pane process-info --pane w36:p2": processInfoOut(
        "w36:p2",
        222,
      ),
    };
    const r = await workspaceCloseRoots("w36", {
      kind: "session",
      name: "fleet",
    });
    expect(r).toEqual({ shellPids: [111, 222], cwdRoots: ["/wt/x"] });
    expect(herdr.calls).toHaveLength(4);
  });
});

describe("workspaceCloseRoots: the main checkout and a plain workspace", () => {
  it.each([
    ["the main checkout", checkout("wG1", "/repo", false)],
    ["a plain workspace", plain("wB2")],
  ])("%s gives its shell pids and NO cwdRoot", async (_kind, ws) => {
    const id = ws.workspace_id;
    herdr.answers = {
      "herdr workspace list": listed(ws),
      [`herdr pane list --workspace ${id}`]: paneListOut(`${id}:p1`),
      [`herdr pane process-info --pane ${id}:p1`]: processInfoOut(
        `${id}:p1`,
        111,
      ),
    };
    expect(await workspaceCloseRoots(id)).toEqual({
      shellPids: [111],
      cwdRoots: [],
    });
  });
});

describe("workspaceCloseRoots: what cannot be read", () => {
  it("a workspace that is not there is unreadable, with no roots and no further command", async () => {
    herdr.answers = { "herdr workspace list": listed(plain("wB2")) };
    expect(await workspaceCloseRoots("wNOPE")).toEqual({
      shellPids: [],
      cwdRoots: [],
      unreadable: "workspace wNOPE not found",
    });
    expect(herdr.calls).toHaveLength(1);
  });

  it("a workspace list that fails is unreadable", async () => {
    herdr.answers = {
      "herdr workspace list": "!herdr (workspace list) failed: no socket",
    };
    const r = await workspaceCloseRoots("w36");
    expect(r).toEqual({
      shellPids: [],
      cwdRoots: [],
      unreadable: "workspace list: herdr (workspace list) failed: no socket",
    });
  });

  it("a pane that cannot be read is named; the others are still collected", async () => {
    herdr.answers = {
      "herdr workspace list": listed(plain("w36")),
      "herdr pane list --workspace w36": paneListOut("w36:p1", "w36:p2"),
      "herdr pane process-info --pane w36:p1": processInfoOut("w36:p1", 111),
      "herdr pane process-info --pane w36:p2": NOT_READ,
    };
    const r = await workspaceCloseRoots("w36");
    expect(r.shellPids).toEqual([111]);
    expect(r.unreadable).toBe(
      "pane w36:p2: herdr (pane process-info) failed: pane not found",
    );
  });

  it("a pane list that fails keeps the linked checkout a root and names the panes", async () => {
    herdr.answers = {
      "herdr workspace list": listed(checkout("w36", "/wt/x", true)),
      "herdr pane list --workspace w36": "!herdr (pane list) failed: gone",
    };
    expect(await workspaceCloseRoots("w36")).toEqual({
      shellPids: [],
      cwdRoots: ["/wt/x"],
      unreadable: "panes of w36: herdr (pane list) failed: gone",
    });
  });
});

describe("sessionCloseRoots: every workspace of the named session", () => {
  it("reads both halves of each, always with --session <name>", async () => {
    herdr.answers = {
      "herdr --session fleet workspace list": listed(
        plain("wB2"),
        checkout("wG1", "/repo", false),
        checkout("wXN", "/wt/x", true),
      ),
      "herdr --session fleet pane list --workspace wB2": paneListOut("wB2:p1"),
      "herdr --session fleet pane process-info --pane wB2:p1": processInfoOut(
        "wB2:p1",
        111,
      ),
      "herdr --session fleet pane list --workspace wG1": paneListOut("wG1:p1"),
      "herdr --session fleet pane process-info --pane wG1:p1": processInfoOut(
        "wG1:p1",
        222,
      ),
      "herdr --session fleet pane list --workspace wXN": paneListOut("wXN:p1"),
      "herdr --session fleet pane process-info --pane wXN:p1": processInfoOut(
        "wXN:p1",
        333,
      ),
    };
    expect(await sessionCloseRoots("fleet")).toEqual({
      shellPids: [111, 222, 333],
      cwdRoots: ["/wt/x"],
    });
    expect(herdr.calls).toHaveLength(7);
    expect(
      herdr.calls.every(
        (a) => a.slice(0, 3).join(" ") === "herdr --session fleet",
      ),
    ).toBe(true);
  });

  it("an empty session is no roots, and nothing is unreadable", async () => {
    herdr.answers = { "herdr --session fleet workspace list": listed() };
    expect(await sessionCloseRoots("fleet")).toEqual({
      shellPids: [],
      cwdRoots: [],
    });
    expect(herdr.calls).toHaveLength(1);
  });
});

describe("sessionCloseRoots: what cannot be read", () => {
  it("a session that cannot be listed is unreadable, with no roots", async () => {
    herdr.answers = {
      "herdr --session fleet workspace list": "!no such session",
    };
    expect(await sessionCloseRoots("fleet")).toEqual({
      shellPids: [],
      cwdRoots: [],
      unreadable: "workspaces of session fleet: no such session",
    });
  });

  it("an empty name is refused by the spec layer, and said", async () => {
    const r = await sessionCloseRoots("");
    expect(r).toMatchObject({ shellPids: [], cwdRoots: [] });
    expect(r.unreadable).toMatch(/^workspaces of session : withTransport/);
  });

  it("every unreadable pane is named, joined, while the others are collected", async () => {
    herdr.answers = {
      "herdr --session fleet workspace list": listed(
        plain("wB2"),
        plain("wG1"),
      ),
      "herdr --session fleet pane list --workspace wB2": paneListOut("wB2:p1"),
      "herdr --session fleet pane process-info --pane wB2:p1": NOT_READ,
      "herdr --session fleet pane list --workspace wG1": paneListOut("wG1:p1"),
      "herdr --session fleet pane process-info --pane wG1:p1": processInfoOut(
        "wG1:p1",
        222,
      ),
    };
    const r = await sessionCloseRoots("fleet");
    expect(r.shellPids).toEqual([222]);
    expect(r.unreadable).toBe(
      "pane wB2:p1: herdr (pane process-info) failed: pane not found",
    );
  });
});
