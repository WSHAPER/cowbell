import type * as fs from "node:fs";
import { describe, expect, it, vi } from "vitest";
import {
  linuxProc,
  type ProcView,
  paneTree,
  type StopReport,
  stopBeforeClose,
  summaryLine,
  underCwd,
} from "../src/herdr/proctree.js";

/**
 * Unit tests of the stop-before-close sweep, on an in-memory fake of the
 * procfs. No test signals a real process: every signal lands in the fake's
 * record. The one live check at the end reads /proc and signals nothing.
 */

/**
 * The seam of `/proc/<pid>/status`: the pids the tests fake, and their
 * status text. Every other read of a procfs file is the real one.
 */
const fakedStatus = vi.hoisted((): Map<number, string> => new Map());

vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof fs>();
  const read = real.readFileSync as unknown as (
    path: unknown,
    options: unknown,
  ) => string;
  return {
    ...real,
    readFileSync: (path: unknown, options: unknown): string => {
      const pid =
        typeof path === "string"
          ? /^\/proc\/(\d+)\/status$/.exec(path)?.[1]
          : undefined;
      const faked =
        pid === undefined ? undefined : fakedStatus.get(Number(pid));
      return faked ?? read(path, options);
    },
  };
});

/** One process of the fake table. */
interface Fake {
  ppid: number;
  cwd?: string;
  cmd?: string;
  /** Ignores SIGTERM; it goes on SIGKILL. */
  stubborn?: boolean;
  /** Survives even SIGKILL. */
  immortal?: boolean;
  /** Listed at the scan but gone already: it vanished between the scan and the signal. */
  gone?: boolean;
}

interface FakeProcfs {
  proc: ProcView;
  /** Every signal, in the order they were sent. */
  signals: Array<[pid: number, signal: "TERM" | "KILL"]>;
  /** Every wait, in ms, in order. */
  sleeps: number[];
  /** How many times the process table was listed. */
  listings: number;
}

/** A process table and the record of what the sweep did through it. */
function fakeProcfs(
  table: Record<number, Fake>,
  unreadable?: Error,
): FakeProcfs {
  const alive = new Set(
    Object.entries(table)
      .filter(([, p]) => !p.gone)
      .map(([pid]) => Number(pid)),
  );
  const signals: FakeProcfs["signals"] = [];
  const sleeps: number[] = [];
  const proc: ProcView = {
    pids: () => {
      if (unreadable) throw unreadable;
      return Object.keys(table).map(Number);
    },
    ppid: (pid) => table[pid]?.ppid,
    cwd: (pid) => table[pid]?.cwd,
    cmdline: (pid) => table[pid]?.cmd ?? "",
    alive: (pid) => alive.has(pid),
    kill: (pid, signal) => {
      signals.push([pid, signal]);
      const p = table[pid];
      if (p?.immortal || (p?.stubborn && signal === "TERM")) return;
      alive.delete(pid);
    },
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  };
  return { proc, signals, sleeps, listings: 0 };
}

/** pid 1, under everything. */
const INIT: Fake = { ppid: 0, cwd: "/" };

/** The pids that received a signal, in order. */
const signalled = (f: FakeProcfs): number[] => f.signals.map(([pid]) => pid);

const ascending = (pids: number[]): number[] => [...pids].sort((a, b) => a - b);

describe("paneTree: the descendants of a pane's shell", () => {
  it("collects a child and a grandchild, deepest first, and not the shell", () => {
    const { proc } = fakeProcfs({
      1: INIT,
      300: { ppid: 200 }, // the grandchild, listed before its parent: the table has no order
      100: { ppid: 1 }, // the shell
      200: { ppid: 100 }, // the child
    });
    expect(paneTree(100, proc)).toEqual([300, 200]);
  });

  it("puts every child before its parent across a wider tree", () => {
    //        100
    //      /     \
    //   200      210
    //   |
    //  300
    //   |
    //  400
    const { proc } = fakeProcfs({
      1: INIT,
      100: { ppid: 1 },
      200: { ppid: 100 },
      210: { ppid: 100 },
      300: { ppid: 200 },
      400: { ppid: 300 },
    });
    const tree = paneTree(100, proc);
    expect(tree).toEqual([400, 300, 200, 210]);
    const position = tree.indexOf.bind(tree);
    expect(tree).not.toContain(100);
    expect(position(400)).toBeLessThan(position(300));
    expect(position(300)).toBeLessThan(position(200));
  });

  it("is empty for a shell without children; a cycle cannot loop", () => {
    expect(
      paneTree(100, fakeProcfs({ 1: INIT, 100: { ppid: 1 } }).proc),
    ).toEqual([]);
    // 200 -> 300 -> 200 loops, and 300 names the shell as its parent again.
    const { proc } = fakeProcfs({
      1: INIT,
      100: { ppid: 1 },
      200: { ppid: 100 },
      300: { ppid: 200 },
    });
    expect(paneTree(100, proc)).toEqual([300, 200]);
  });
});

describe("underCwd: what a service started, tied to the session by its working directory", () => {
  const table = {
    1: INIT,
    10: { ppid: 1, cwd: "/a/b" }, // in the root itself
    11: { ppid: 1, cwd: "/a/b/c" }, // under it
    12: { ppid: 1, cwd: "/a/b (deleted)" }, // a deleted directory: the link reads with the suffix
    13: { ppid: 1, cwd: "/a/bc" }, // a sibling that starts with the root: NOT under it
    14: { ppid: 1, cwd: "/a" }, // above the root
    15: { ppid: 1 }, // another user's process: its cwd cannot be read
  };

  it('collects the root, what lies under it, and a cwd read with " (deleted)"', () => {
    const { proc } = fakeProcfs(table);
    expect(ascending(underCwd("/a/b", proc))).toEqual([10, 11, 12]);
  });

  it("does not collect /a/bc for the root /a/b", () => {
    const { proc } = fakeProcfs(table);
    expect(underCwd("/a/b", proc)).not.toContain(13);
    expect(underCwd("/a/b", proc)).not.toContain(14);
    expect(underCwd("/a/b", proc)).not.toContain(15);
  });

  it("the sweep collects a process reparented outside the pane's tree by its cwd", async () => {
    const f = fakeProcfs({
      1: INIT,
      100: { ppid: 1 }, // the shell
      200: { ppid: 100, cwd: "/elsewhere" }, // in the tree: collected wherever it runs
      300: { ppid: 1, cwd: "/wt/sub", cmd: "node mcp.js" }, // reparented to init, under the checkout
      900: { ppid: 1, cwd: "/", cmd: "opencode serve" }, // the shared service: elsewhere
      901: { ppid: 900, cwd: "/wt", cmd: "node server.js" }, // its child, under the checkout
      902: { ppid: 900, cwd: "/other/checkout" }, // another session's server
    });
    expect(paneTree(100, f.proc)).toEqual([200]);
    const r = await stopBeforeClose(
      { shellPids: [100], cwdRoots: ["/wt"] },
      f.proc,
    );
    expect(signalled(f)).toEqual([200, 300, 901]);
    expect(ascending(r.processes.map((p) => p.pid))).toEqual([200, 300, 901]);
    expect(r.processes.find((p) => p.pid === 901)?.cmd).toBe("node server.js");
  });
});

describe("what is never signalled", () => {
  it("the caller's own ancestors, even with a cwd under the root", async () => {
    // cowbell itself may run inside the checkout it removes.
    const f = fakeProcfs({
      1: { ppid: 0, cwd: "/wt" }, // even pid 1, under the root here
      900000: { ppid: 1, cwd: "/wt" }, // an ancestor of the caller
      900001: { ppid: 900000, cwd: "/wt" }, // the caller's agent
      [process.pid]: { ppid: 900001, cwd: "/wt" }, // cowbell itself
      700: { ppid: 1, cwd: "/wt", cmd: "node mcp.js" }, // no ancestor of the caller
    });
    const r = await stopBeforeClose(
      { shellPids: [], cwdRoots: ["/wt"] },
      f.proc,
    );
    expect(signalled(f)).toEqual([700]);
    expect(r.processes.map((p) => p.pid)).toEqual([700]);
  });

  it("the walk up from the caller ends on a cycle of parents", async () => {
    const f = fakeProcfs({
      900000: { ppid: 900001, cwd: "/wt" },
      900001: { ppid: 900000, cwd: "/wt" },
      [process.pid]: { ppid: 900000, cwd: "/wt" },
      700: { ppid: 900001, cwd: "/wt" },
    });
    const r = await stopBeforeClose(
      { shellPids: [], cwdRoots: ["/wt"] },
      f.proc,
    );
    expect(signalled(f)).toEqual([700]);
    expect(r.matched).toBe(1);
  });

  it("an excluded pid, a shell root and pid 1", async () => {
    const f = fakeProcfs({
      1: { ppid: 0, cwd: "/wt" },
      100: { ppid: 1, cwd: "/wt" }, // a shell root
      110: { ppid: 1, cwd: "/wt" }, // the other shell root
      200: { ppid: 100, cwd: "/wt" }, // excluded by the caller
      210: { ppid: 110, cwd: "/wt" },
      300: { ppid: 200, cwd: "/wt" }, // the excluded process's own child
    });
    const r = await stopBeforeClose(
      { shellPids: [100, 110], cwdRoots: ["/wt"], exclude: [200] },
      f.proc,
    );
    expect(signalled(f)).toEqual([300, 210]);
    expect(ascending(r.processes.map((p) => p.pid))).toEqual([210, 300]);
  });
});

/** The sweep's process table: a shell and three children of its own. */
const SWEEP_TREE = {
  100: { ppid: 1 }, // the shell
  200: { ppid: 100, cmd: "node server.js" },
  201: { ppid: 100, cmd: "sleep 1000", stubborn: true },
  202: { ppid: 100, cmd: "supervisor", immortal: true },
};

describe("the sweep: SIGTERM, a wait, SIGKILL, a wait", () => {
  it("a stubborn process is killed after the wait and counted in killed", async () => {
    const f = fakeProcfs({
      1: INIT,
      100: SWEEP_TREE[100],
      200: SWEEP_TREE[200],
      201: SWEEP_TREE[201],
    });
    const r = await stopBeforeClose({ shellPids: [100], cwdRoots: [] }, f.proc);
    expect(f.signals).toEqual([
      [200, "TERM"],
      [201, "TERM"],
      [201, "KILL"],
    ]);
    expect(r).toEqual({
      matched: 2,
      terminated: 1,
      killed: 1,
      left: 0,
      processes: [
        { pid: 200, cmd: "node server.js", by: "TERM" },
        { pid: 201, cmd: "sleep 1000", by: "KILL" },
      ],
    });
    expect(f.sleeps).toEqual([3000, 1000]); // the named waits, by default
  });

  it("one that survives KILL is left", async () => {
    const f = fakeProcfs({ 1: INIT, ...SWEEP_TREE });
    const r = await stopBeforeClose({ shellPids: [100], cwdRoots: [] }, f.proc);
    expect(f.signals).toEqual([
      [200, "TERM"],
      [201, "TERM"],
      [202, "TERM"],
      [201, "KILL"],
      [202, "KILL"],
    ]);
    expect(r).toMatchObject({ matched: 3, terminated: 1, killed: 1, left: 1 });
    expect(r.processes.map((p) => [p.pid, p.by])).toEqual([
      [200, "TERM"],
      [201, "KILL"],
      [202, "left"],
    ]);
  });

  it("the waits are the caller's to name", async () => {
    const f = fakeProcfs({
      1: INIT,
      100: SWEEP_TREE[100],
      201: SWEEP_TREE[201],
    });
    await stopBeforeClose(
      { shellPids: [100], cwdRoots: [], termWaitMs: 50, killWaitMs: 20 },
      f.proc,
    );
    expect(f.sleeps).toEqual([50, 20]);
  });
});

describe("the sweep's edges: a skipped wait, a vanished process, one listing", () => {
  it("does not wait for what was never signalled", async () => {
    // All gone after SIGTERM: no SIGKILL is sent, so no second wait.
    const f = fakeProcfs({
      1: INIT,
      100: SWEEP_TREE[100],
      200: SWEEP_TREE[200],
    });
    const r = await stopBeforeClose({ shellPids: [100], cwdRoots: [] }, f.proc);
    expect(f.sleeps).toEqual([3000]);
    expect(r).toMatchObject({ matched: 1, terminated: 1, killed: 0, left: 0 });
  });

  it("a process that vanishes between the scan and the signal counts as terminated", async () => {
    const f = fakeProcfs({
      1: INIT,
      100: SWEEP_TREE[100],
      200: { ...SWEEP_TREE[200], gone: true },
    });
    const r = await stopBeforeClose({ shellPids: [100], cwdRoots: [] }, f.proc);
    expect(r).toMatchObject({ matched: 1, terminated: 1, killed: 0, left: 0 });
    expect(r.processes[0]).toEqual({
      pid: 200,
      cmd: "node server.js",
      by: "TERM",
    });
  });

  it("lists the process table once for every root", async () => {
    const f = fakeProcfs({
      1: INIT,
      100: SWEEP_TREE[100],
      110: { ppid: 1 },
      200: SWEEP_TREE[200],
      210: { ppid: 110 },
      300: { ppid: 1, cwd: "/wt" },
      310: { ppid: 1, cwd: "/other" },
    });
    const list = f.proc.pids.bind(f.proc);
    f.proc.pids = () => {
      f.listings += 1;
      return list();
    };
    await stopBeforeClose(
      { shellPids: [100, 110], cwdRoots: ["/wt", "/other"] },
      f.proc,
    );
    expect(ascending(signalled(f))).toEqual([200, 210, 300, 310]);
    expect(f.listings).toBe(1);
  });
});

describe("a procfs that cannot be read", () => {
  it("skips: the reason is reported, no signal is sent, nothing waits", async () => {
    const f = fakeProcfs(
      { 1: INIT, 100: { ppid: 1 }, 200: { ppid: 100 } },
      new Error("EACCES: permission denied, scandir '/proc'"),
    );
    const r = await stopBeforeClose(
      { shellPids: [100], cwdRoots: ["/wt"] },
      f.proc,
    );
    expect(r).toEqual({
      matched: 0,
      terminated: 0,
      killed: 0,
      left: 0,
      skipped: "EACCES: permission denied, scandir '/proc'",
      processes: [],
    });
    expect(f.signals).toEqual([]);
    expect(f.sleeps).toEqual([]);
  });
});

describe("summaryLine: the one line a closing tool appends", () => {
  const report = (r: Partial<StopReport>): StopReport => ({
    matched: 0,
    terminated: 0,
    killed: 0,
    left: 0,
    processes: [],
    ...r,
  });

  it("nothing matched", () => {
    expect(summaryLine(report({}))).toBe("no process to stop");
  });

  it("skipped, even though nothing was matched either", () => {
    const line = summaryLine(
      report({ skipped: "EACCES: permission denied, scandir '/proc'" }),
    );
    expect(line).toBe(
      "processes: not stopped (EACCES: permission denied, scandir '/proc')",
    );
  });

  it("stopped", () => {
    const line = summaryLine(report({ matched: 17, terminated: 17 }));
    expect(line).toBe("stopped 17 processes (0 by SIGKILL)");
  });

  it("stopped, with what is left running", () => {
    const line = summaryLine(
      report({ matched: 17, terminated: 12, killed: 4, left: 1 }),
    );
    expect(line).toBe("stopped 16 processes (4 by SIGKILL), 1 left running");
  });
});

describe("nothing matched", () => {
  it("matched 0: no process to stop, no signal, no wait", async () => {
    const f = fakeProcfs({
      1: INIT,
      100: { ppid: 1 }, // a shell without children
      900: { ppid: 1, cwd: "/elsewhere" }, // a process elsewhere
    });
    const r = await stopBeforeClose(
      { shellPids: [100], cwdRoots: ["/wt"] },
      f.proc,
    );
    expect(r).toEqual({
      matched: 0,
      terminated: 0,
      killed: 0,
      left: 0,
      processes: [],
    });
    expect(summaryLine(r)).toBe("no process to stop");
    expect(f.signals).toEqual([]);
    expect(f.sleeps).toEqual([]);
  });
});

/** `/proc/<pid>/status` as Linux prints it, in the given state. */
const statusIn = (state: string): string =>
  `Name:\tsleep\nUmask:\t0022\nState:\t${state}\nPPid:\t1\n`;
/** A pid of the fake alone: too large to exist, so its real status cannot be read. */
const ZOMBIE = 2 ** 31 - 2;

/**
 * `process.kill` faked: nothing reaches a real process. `answer` is
 * what signal 0 says: `true` (it succeeds), or it throws.
 */
function fakeKill(answer: () => true) {
  return vi.spyOn(process, "kill").mockImplementation(answer);
}

/** Signal 0 succeeds. */
const succeeds = (): true => true;

/** An error as `process.kill` throws it, with its code. */
const failed = (code: string) => (): true => {
  throw Object.assign(new Error(`kill ${code}`), { code });
};

describe("linuxProc.alive: a zombie is not alive", () => {
  it("State Z, dead and not reaped: not alive, and signal 0 is not even asked", () => {
    fakedStatus.set(ZOMBIE, statusIn("Z (zombie)"));
    const kill = fakeKill(succeeds); // would succeed, as it does on a zombie
    try {
      expect(linuxProc.alive(ZOMBIE)).toBe(false);
      expect(kill).not.toHaveBeenCalled();
    } finally {
      kill.mockRestore();
      fakedStatus.delete(ZOMBIE);
    }
  });

  it("a status that cannot be read decides nothing: signal 0 alone", () => {
    // ZOMBIE is in no fake: as for a process that is gone, or another user's.
    const kill = fakeKill(succeeds);
    try {
      expect(linuxProc.alive(ZOMBIE)).toBe(true);
      expect(kill).toHaveBeenCalledWith(ZOMBIE, 0);
    } finally {
      kill.mockRestore();
    }
  });
});

describe("linuxProc.alive: every other state is the signal-0 test, as before", () => {
  it.each(["R (running)", "S (sleeping)", "D (disk sleep)", "T (stopped)"])(
    "State %s",
    (state) => {
      fakedStatus.set(ZOMBIE, statusIn(state));
      const kill = fakeKill(succeeds);
      try {
        expect(linuxProc.alive(ZOMBIE)).toBe(true);
        expect(kill).toHaveBeenCalledWith(ZOMBIE, 0);
        kill.mockImplementation(failed("ESRCH"));
        expect(linuxProc.alive(ZOMBIE)).toBe(false); // gone
        kill.mockImplementation(failed("EPERM"));
        expect(linuxProc.alive(ZOMBIE)).toBe(true); // another user's
      } finally {
        kill.mockRestore();
        fakedStatus.delete(ZOMBIE);
      }
    },
  );
});

describe("linuxProc: the real /proc, read only", () => {
  it("sees processes, the caller's parent and the caller's working directory", () => {
    // The one live check: it reads /proc and signals nothing, not even signal 0.
    const pids = linuxProc.pids();
    expect(pids.length).toBeGreaterThan(0);
    expect(pids).toContain(1);
    expect(linuxProc.ppid(process.pid)).toBeGreaterThan(0);
    expect(linuxProc.cwd(process.pid)).toBeDefined();
  });
});
