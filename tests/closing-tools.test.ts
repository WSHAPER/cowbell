import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Spec } from "../src/herdr/spec.js";
import {
  closingBlocks,
  closeDeps,
  type CloseDeps,
  type CloseRoots,
  rootsOnAnotherMachine,
  sessionCloseRoots,
  stopFirst,
  workspaceCloseRoots,
} from "../src/herdr/close-roots.js";
import {
  stopBeforeClose,
  summaryLine,
  type StopOptions,
  type StopReport,
} from "../src/herdr/proctree.js";
import { registerSessionTools } from "../src/mcp/tools/session.js";
import { registerWorkspaceTools } from "../src/mcp/tools/workspace.js";
import { registerWorktreeTools } from "../src/mcp/tools/worktree.js";

/**
 * The three closing tools stop first, then run their command (design:
 * docs/stop-before-close.md), here over a real MCP server reached
 * through an in-memory client. Two fakes keep every test off the machine:
 * the roots and the stop are injected ({ roots, stop }), and runHerdr is
 * mocked at the one process boundary, scripted per EXACT argv: no herdr
 * command runs, nothing is signalled, no procfs is read.
 */
const herdr = vi.hoisted<{
  /** Every act, in order: `run <argv>`, `stop <options>`. */
  log: string[];
  answers: Record<string, string>;
}>(() => ({ log: [], answers: {} }));

vi.mock("../src/herdr/exec.js", () => ({
  runHerdr: async (spec: Spec): Promise<string> => {
    const key = spec.argv.join(" ");
    herdr.log.push(`run ${key}`);
    const out = herdr.answers[key];
    if (out === undefined) throw new Error(`no scripted answer for: ${key}`);
    if (out.startsWith("!")) throw new Error(out.slice(1));
    return out;
  },
}));

type Registrar = (s: McpServer, deps?: Partial<CloseDeps>) => void;

const TOOLS = [
  {
    name: "workspace_close",
    register: registerWorkspaceTools,
    args: { id: "w36" },
    command: "herdr workspace close w36",
  },
  {
    name: "worktree_remove",
    register: registerWorktreeTools,
    args: { id: "w36", force: true },
    command: "herdr worktree remove --workspace w36 --force",
  },
  {
    name: "session_stop",
    register: registerSessionTools,
    args: { name: "fleet" },
    command: "herdr session stop fleet",
  },
] as const satisfies ReadonlyArray<{
  name: string;
  register: Registrar;
  args: Record<string, unknown>;
  command: string;
}>;

const CLI_OUT = '{"id":"cli:probe","result":{"type":"closed"}}';
const NO_ROOTS: CloseRoots = { shellPids: [], cwdRoots: [] };
const CLEAN: StopReport = {
  matched: 0,
  terminated: 0,
  killed: 0,
  left: 0,
  processes: [],
};
/** The second block over `machine` or `remote`, the whole of it. */
const NOT_STOPPED_HERE =
  "processes: not stopped (the workspace is on another machine)";

/**
 * The transports that run the command on ANOTHER machine, with the
 * globals each prefixes to the argv.
 */
const OFF_MACHINE: [Record<string, string>, string[]][] = [
  [{ machine: "lab" }, ["--machine", "lab"]],
  [{ remote: "box" }, ["--remote", "box"]],
];

/** Every closing tool over each transport off this machine. */
const OFF_MACHINE_CASES = TOOLS.flatMap((tool) =>
  OFF_MACHINE.map(([transport, globals]) => {
    const [, ...rest] = tool.command.split(" ");
    return {
      case: `${tool.name} with ${JSON.stringify(transport)}`,
      tool,
      args: { ...tool.args, ...transport },
      command: ["herdr", ...globals, ...rest].join(" "),
    };
  }),
);

/** One block of a tool's result, as the client receives it (text or not). */
type Block = { type: unknown; text?: unknown };

/** A text block, as a closing tool returns two of. */
const block = (text: string): { type: "text"; text: string } => ({
  type: "text",
  text,
});

/** A registrar on a real MCP server, reached through an in-memory client. */
async function connect(register: Registrar, deps: Partial<CloseDeps> = {}) {
  const server = new McpServer({ name: "cowbell-test", version: "0.0.0" });
  register(server, deps);
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "cowbell-test-client", version: "0.0.0" });
  await client.connect(clientTransport);
  return {
    /** The content blocks of the tool's result, in order. */
    call: async (
      name: string,
      args: Record<string, unknown>,
    ): Promise<Block[]> => {
      const res = await client.callTool({ name, arguments: args });
      return res.content as Block[];
    },
    tools: async () => (await client.listTools()).tools,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

/** A stop that records itself and answers the given report (nothing matched by default). */
function stopFake(report: Partial<StopReport> = {}): CloseDeps["stop"] {
  return async (opts: StopOptions) => {
    herdr.log.push(`stop ${JSON.stringify(opts)}`);
    return { ...CLEAN, ...report };
  };
}

/** Roots that record themselves and are the given ones. */
function rootsFake(roots: CloseRoots): CloseDeps["roots"] {
  return async () => {
    herdr.log.push("roots");
    return roots;
  };
}

beforeEach(() => {
  herdr.log.length = 0;
  herdr.answers = {};
});

describe("the three closing tools: stop first, then the command", () => {
  it.each(TOOLS)(
    "$name: the stop runs BEFORE the command, with the roots",
    async (tool) => {
      herdr.answers[tool.command] = CLI_OUT;
      const roots = { shellPids: [111], cwdRoots: ["/wt/x"] };
      const h = await connect(tool.register, {
        roots: rootsFake(roots),
        stop: stopFake(),
      });
      try {
        await h.call(tool.name, tool.args);
        expect(herdr.log).toEqual([
          "roots",
          'stop {"shellPids":[111],"cwdRoots":["/wt/x"]}',
          `run ${tool.command}`,
        ]);
      } finally {
        await h.close();
      }
    },
  );

  it.each(TOOLS)(
    "$name: the result is TWO text blocks: the CLI's text, then the summary line",
    async (tool) => {
      const report: StopReport = {
        matched: 3,
        terminated: 2,
        killed: 1,
        left: 0,
        processes: [],
      };
      herdr.answers[tool.command] = CLI_OUT;
      const h = await connect(tool.register, {
        roots: rootsFake(NO_ROOTS),
        stop: stopFake(report),
      });
      try {
        expect(await h.call(tool.name, tool.args)).toEqual([
          block(CLI_OUT),
          block(summaryLine(report)),
        ]);
      } finally {
        await h.close();
      }
    },
  );
});

describe("over machine or remote: the workspace is on another machine", () => {
  it.each(OFF_MACHINE_CASES)(
    "$case: neither fake is called, the command alone runs, and the second block says why nothing was stopped",
    async ({ tool, args, command }) => {
      herdr.answers[command] = CLI_OUT;
      const h = await connect(tool.register, {
        roots: rootsFake({ shellPids: [111], cwdRoots: ["/wt/x"] }),
        stop: stopFake(),
      });
      try {
        expect(await h.call(tool.name, args)).toEqual([
          block(CLI_OUT),
          block(NOT_STOPPED_HERE),
        ]);
        // The log holds the command alone, once: no `roots`, no `stop`.
        expect(herdr.log).toEqual([`run ${command}`]);
      } finally {
        await h.close();
      }
    },
  );
});

describe("roots not read: said only when something was not read", () => {
  it.each(TOOLS)("$name", async (tool) => {
    herdr.answers[tool.command] = CLI_OUT;
    const gone: CloseRoots = {
      ...NO_ROOTS,
      unreadable: "workspace w36 not found",
    };
    const read = await connect(tool.register, {
      roots: rootsFake(NO_ROOTS),
      stop: stopFake(),
    });
    const notRead = await connect(tool.register, {
      roots: rootsFake(gone),
      stop: stopFake(),
    });
    try {
      // Nothing unreadable: the second block is the summary line alone.
      expect(await read.call(tool.name, tool.args)).toEqual([
        block(CLI_OUT),
        block(summaryLine(CLEAN)),
      ]);
      // Something unreadable: the second block says so, before the summary.
      expect(await notRead.call(tool.name, tool.args)).toEqual([
        block(CLI_OUT),
        block(`roots not read: workspace w36 not found\n${summaryLine(CLEAN)}`),
      ]);
    } finally {
      await read.close();
      await notRead.close();
    }
  });
});

describe("a stop that throws (it should not)", () => {
  it.each(TOOLS)(
    "$name: the command still runs, and the second block says so",
    async (tool) => {
      herdr.answers[tool.command] = CLI_OUT;
      const stop: CloseDeps["stop"] = async () => {
        throw new Error("procfs is gone");
      };
      const h = await connect(tool.register, {
        roots: rootsFake(NO_ROOTS),
        stop,
      });
      try {
        expect(await h.call(tool.name, tool.args)).toEqual([
          block(CLI_OUT),
          block("processes: not stopped (procfs is gone)"),
        ]);
        expect(herdr.log).toEqual(["roots", `run ${tool.command}`]);
      } finally {
        await h.close();
      }
    },
  );
});

describe("where each half runs", () => {
  it("workspace_close: the roots are read on the tool's transport, like the command", async () => {
    herdr.answers["herdr --session other workspace close w36"] = CLI_OUT;
    const seen: unknown[][] = [];
    const roots: CloseDeps["roots"] = async (...args) => {
      seen.push(args);
      return NO_ROOTS;
    };
    const h = await connect(registerWorkspaceTools, {
      roots,
      stop: stopFake(),
    });
    try {
      await h.call("workspace_close", { id: "w36", session: "other" });
      expect(seen).toEqual([["w36", { kind: "session", name: "other" }]]);
      // The stop is the recording fake; the roots fake here does not record.
      expect(herdr.log).toEqual([
        'stop {"shellPids":[],"cwdRoots":[]}',
        "run herdr --session other workspace close w36",
      ]);
    } finally {
      await h.close();
    }
  });

  it("session_stop: the roots are the named session's, whoever runs the command", async () => {
    herdr.answers["herdr --session other session stop fleet"] = CLI_OUT;
    const seen: unknown[][] = [];
    const roots: CloseDeps["roots"] = async (...args) => {
      seen.push(args);
      return NO_ROOTS;
    };
    const h = await connect(registerSessionTools, { roots, stop: stopFake() });
    try {
      await h.call("session_stop", { name: "fleet", session: "other" });
      expect(seen).toEqual([["fleet"]]);
      expect(herdr.log).toEqual([
        'stop {"shellPids":[],"cwdRoots":[]}',
        "run herdr --session other session stop fleet",
      ]);
    } finally {
      await h.close();
    }
  });
});

describe("with no roots fake, the real roots read through the same spec layer", () => {
  it("session_stop: workspace list, pane list, process-info, stop, command, in that order", async () => {
    herdr.answers = {
      "herdr --session fleet workspace list":
        '{"id":"cli:workspace:list","result":{"type":"workspace_list","workspaces":' +
        '[{"workspace_id":"w36","worktree":{"checkout_path":"/wt/x","is_linked_worktree":true}}]}}',
      "herdr --session fleet pane list --workspace w36":
        '{"id":"cli:pane:list","result":{"panes":[{"pane_id":"w36:p1"}],"type":"pane_list"}}',
      "herdr --session fleet pane process-info --pane w36:p1":
        '{"id":"cli:pane:process_info","result":{"process_info":{"pane_id":"w36:p1",' +
        '"shell_pid":111,"foreground_processes":[]},"type":"pane_process_info"}}',
      "herdr session stop fleet": CLI_OUT,
    };
    const h = await connect(registerSessionTools, { stop: stopFake() });
    try {
      expect(await h.call("session_stop", { name: "fleet" })).toEqual([
        block(CLI_OUT),
        block(summaryLine(CLEAN)),
      ]);
      expect(herdr.log).toEqual([
        "run herdr --session fleet workspace list",
        "run herdr --session fleet pane list --workspace w36",
        "run herdr --session fleet pane process-info --pane w36:p1",
        'stop {"shellPids":[111],"cwdRoots":["/wt/x"]}',
        "run herdr session stop fleet",
      ]);
    } finally {
      await h.close();
    }
  });
});

describe("the descriptions say what is stopped and what is not", () => {
  const SAID = [
    "Stops first, then runs the command",
    "process tree",
    "shell pid herdr reports",
    "the shell itself is left to herdr",
    "MCP servers of an agent session",
    "A plain workspace's directory is never a root",
    "Where /proc cannot be read nothing is stopped and the result says so",
    "Over `machine` or `remote` the workspace is on another machine: nothing is read and nothing is stopped on this machine",
  ];

  it.each(TOOLS)("$name", async (tool) => {
    const h = await connect(tool.register); // no deps: the server's own call
    try {
      const tools = await h.tools();
      const d = tools.find((t) => t.name === tool.name)?.description ?? "";
      for (const said of SAID) expect(d, said).toContain(said);
    } finally {
      await h.close();
    }
  });
});

describe("the pieces the tools share", () => {
  it("closeDeps: the real roots and stop by default, the given ones over them", () => {
    expect(closeDeps()).toEqual({
      roots: workspaceCloseRoots,
      stop: stopBeforeClose,
    });
    expect(closeDeps({ roots: sessionCloseRoots }).roots).toBe(
      sessionCloseRoots,
    );
    const stop = stopFake();
    expect(closeDeps({ stop })).toMatchObject({ roots: workspaceCloseRoots });
  });

  it("stopFirst hands the stop the two halves, never `unreadable`", async () => {
    const seen: StopOptions[] = [];
    const report = { ...CLEAN, matched: 2 };
    const r = await stopFirst(
      {
        shellPids: [111],
        cwdRoots: ["/wt/x"],
        unreadable: "pane w36:p2: gone",
      },
      async (opts) => {
        seen.push(opts);
        return report;
      },
    );
    expect(seen).toEqual([{ shellPids: [111], cwdRoots: ["/wt/x"] }]);
    expect(r).toBe(report);
  });

  it("closingBlocks: the CLI's text BYTE FOR BYTE, then the note and the summary beside it", () => {
    // A CLI text that ends with a newline is not given a separator, nor trimmed.
    for (const cli of ["done", "done\n"]) {
      expect(closingBlocks(cli, NO_ROOTS, CLEAN)).toEqual([
        block(cli),
        block(summaryLine(CLEAN)),
      ]);
    }
    const gone: CloseRoots = { ...NO_ROOTS, unreadable: "pane w36:p1: gone" };
    expect(closingBlocks("done", gone, CLEAN)).toEqual([
      block("done"),
      block(`roots not read: pane w36:p1: gone\n${summaryLine(CLEAN)}`),
    ]);
  });
});

describe("the guard over another machine: the pieces the tools share", () => {
  it("rootsOnAnotherMachine: machine and remote only; this machine, its named sessions included, reads its roots", () => {
    const elsewhere: CloseRoots = {
      shellPids: [],
      cwdRoots: [],
      onAnotherMachine: true,
    };
    expect(rootsOnAnotherMachine({ kind: "machine", label: "lab" })).toEqual(
      elsewhere,
    );
    expect(rootsOnAnotherMachine({ kind: "remote", sshTarget: "box" })).toEqual(
      elsewhere,
    );
    expect(rootsOnAnotherMachine()).toBeNull();
    expect(
      rootsOnAnotherMachine({ kind: "session", name: "other" }),
    ).toBeNull();
  });

  it("stopFirst: roots on another machine are not stopped, not even by a call, and the line says why", async () => {
    const stop = stopFake();
    const elsewhere: CloseRoots = {
      shellPids: [],
      cwdRoots: [],
      onAnotherMachine: true,
    };
    const report = await stopFirst(elsewhere, stop);
    expect(herdr.log).toEqual([]); // the recording fake was not called
    expect(report.skipped).toBe("the workspace is on another machine");
    expect(summaryLine(report)).toBe(NOT_STOPPED_HERE);
    // Two blocks, the second exactly that line: nothing is said to be unreadable.
    expect(closingBlocks(CLI_OUT, elsewhere, report)).toEqual([
      block(CLI_OUT),
      block(NOT_STOPPED_HERE),
    ]);
  });
});
