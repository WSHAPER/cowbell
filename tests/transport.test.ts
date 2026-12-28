import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { z } from "zod";
import { paneRun } from "../src/herdr/spec-pane.js";
import { withTransport } from "../src/herdr/transport-args.js";
import { withT, transport } from "../src/mcp/glue.js";
import { registerTabTools } from "../src/mcp/tools/tab.js";
import {
  TransportSchema,
  toTransport,
  type TransportParams,
} from "../src/mcp/transport.js";

/**
 * Transport pins: local is the DEFAULT (identity); machine / remote /
 * session are explicit opt-ins that prefix the CLI globals after the
 * binary name. The builder under transport is irrelevant to the
 * prefixing — paneRun keeps the argv short so the prefixes are the
 * visible delta.
 *
 * The globals are verified against the local herdr 0.9.5 binary via
 * `herdr --help` (read-only): the usage form `herdr --session <name>
 * [options]` and the option `--session <name>  Use or create a named
 * persistent session` stand beside `--machine <label-or-id>` and
 * `--remote <target>`. They are GLOBAL flags of the top-level usage,
 * which the captured surface fixture (tests/fixtures/herdr-surface.txt)
 * deliberately does not pin: it holds the per-subcommand `--help` tree
 * only — neither `--machine` nor `--remote` nor `--session` is in it.
 */
describe("transport", () => {
  const base = paneRun("w36:p1", "do it");

  it("no transport = local, argv untouched", () => {
    expect(withTransport(base)).toEqual(base);
    expect(withTransport(base, undefined)).toEqual(base);
  });

  it("machine transport prefixes --machine <label>", () => {
    expect(
      withTransport(base, { kind: "machine", label: "gpu-box" }).argv,
    ).toEqual([
      "herdr",
      "--machine",
      "gpu-box",
      "pane",
      "run",
      "w36:p1",
      "do it",
    ]);
  });

  it("remote transport prefixes --remote <ssh-target>", () => {
    expect(
      withTransport(base, { kind: "remote", sshTarget: "root@10.0.0.4" }).argv,
    ).toEqual([
      "herdr",
      "--remote",
      "root@10.0.0.4",
      "pane",
      "run",
      "w36:p1",
      "do it",
    ]);
  });

  it("surface identity survives transport (drift pins still match)", () => {
    expect(withTransport(base, { kind: "machine", label: "x" }).surface).toBe(
      base.surface,
    );
    expect(withTransport(base, { kind: "session", name: "x" }).surface).toBe(
      base.surface,
    );
  });
});

/**
 * The session kind: a NAMED session of THIS machine. Same contract as
 * its siblings — the global goes right after the binary name — plus
 * the one positional trap of the argv: a `--` hands the rest to the
 * agent binary, so the global must never land past it.
 */
describe("transport: session (a named LOCAL herdr session)", () => {
  const base = paneRun("w36:p1", "do it");

  it("session transport prefixes --session <name>", () => {
    expect(
      withTransport(base, { kind: "session", name: "fleet-a" }).argv,
    ).toEqual([
      "herdr",
      "--session",
      "fleet-a",
      "pane",
      "run",
      "w36:p1",
      "do it",
    ]);
  });

  it("the prefix is exactly two tokens, straight after the binary — never past a `--` separator", () => {
    // `agent start` is the one surface whose argv carries a `--`: what
    // follows it goes to the AGENT binary, so a transport global that
    // landed there would be swallowed by the agent, not read by herdr.
    // A literal spec, not the builder: withTransport is position-only.
    const start = {
      argv: [
        "herdr",
        "agent",
        "start",
        "n",
        "--kind",
        "opencode",
        "--pane",
        "w36:p1",
        "--",
        "-m",
        "zai/glm-5.3",
      ],
      surface: "agent start",
    };
    const argv = withTransport(start, {
      kind: "session",
      name: "fleet-a",
    }).argv;
    expect(argv.slice(0, 3)).toEqual(["herdr", "--session", "fleet-a"]);
    expect(argv.slice(3)).toEqual(start.argv.slice(1));
  });
});

/** The one message that refuses every pairing — and all three at once. */
const EXCLUSIVE =
  /machine, remote and session are mutually exclusive — pass at most one/;

/**
 * The MCP side of the transport: the three params name different
 * places a command could run, so TransportSchema refuses them together
 * and toTransport maps the one given onto the spec-layer kind.
 */
describe("MCP transport params: machine, remote and session", () => {
  const base = paneRun("w36:p1", "do it");

  it("session alone is accepted, and maps to the session transport", () => {
    expect(TransportSchema.parse({ session: "fleet-a" })).toEqual({
      session: "fleet-a",
    });
    expect(toTransport({ session: "fleet-a" })).toEqual({
      kind: "session",
      name: "fleet-a",
    });
  });

  it.each(["machine", "remote", "session"] as const)(
    "an empty `%s` is refused: it never runs on the default session in silence",
    (kind) => {
      expect(TransportSchema.safeParse({ [kind]: "" }).success).toBe(false);
      expect(() => transport({ [kind]: "" })).toThrow();
    },
  );

  it.each(["machine", "remote", "session"] as const)(
    "an empty `%s` handed straight to toTransport builds its kind; the spec layer refuses it",
    (kind) => {
      // pick() no longer reads "" as absent: the kind is built, so the
      // refusal is the spec layer's (nonEmptyText), naming the builder.
      const built = toTransport({ [kind]: "" });
      expect(built?.kind).toBe(kind);
      expect(() => withTransport(base, built)).toThrow(/withTransport/);
    },
  );

  it.each([
    ["machine + remote", { machine: "gpu-box", remote: "root@10.0.0.4" }],
    ["machine + session", { machine: "gpu-box", session: "fleet-a" }],
    ["remote + session", { remote: "root@10.0.0.4", session: "fleet-a" }],
    [
      "all three",
      { machine: "gpu-box", remote: "root@10.0.0.4", session: "fleet-a" },
    ],
  ])("%s is rejected, by a message that names them", (_pairing, params) => {
    expect(() => TransportSchema.parse(params)).toThrow(EXCLUSIVE);
  });

  it("each param alone maps to its own kind; none given = the default session", () => {
    expect(toTransport({ machine: "gpu-box" })).toEqual({
      kind: "machine",
      label: "gpu-box",
    });
    expect(toTransport({ remote: "root@10.0.0.4" })).toEqual({
      kind: "remote",
      sshTarget: "root@10.0.0.4",
    });
    expect(TransportSchema.parse({})).toEqual({});
    expect(toTransport({})).toBeUndefined();
    expect(toTransport(undefined)).toBeUndefined();
  });
});

/**
 * The MCP side, shape level: `session` rides `withT` beside
 * machine/remote, so every tool wrapped in withT carries it with no
 * registration change. Pinned on the single source (withT's shape),
 * compile-linked to TransportParams and to the registered agent_start
 * shape (the F1 model-twin pattern of mcp.schema.test.ts), and
 * forwarded by glue's transport().
 */
describe("MCP transport: the session twin rides withT into every wrapped tool", () => {
  it("withT appends exactly the trio; a parsed `session` is kept, not stripped", () => {
    expect(Object.keys(withT({}))).toEqual(["machine", "remote", "session"]);
    const schema = z.object(withT({ id: z.string() }));
    // zod strips an undeclared key silently (the F1 lesson): a parse
    // that KEEPS `session` is what lets a wrapped tool's handler see it.
    expect(schema.parse({ id: "w36:t1", session: "fleet-a" })).toEqual({
      id: "w36:t1",
      session: "fleet-a",
    });
    expect(schema.parse({ id: "w36:t1" })).toEqual({ id: "w36:t1" }); // all three optional
  });

  it("z.infer linkage: the registered withT shape AND TransportParams both carry session", async () => {
    const { agentStartShape } = await import("../src/mcp/shared.js");
    type Registered = z.infer<z.ZodObject<typeof agentStartShape>>;
    // Each cross-assignment fails `npm run typecheck` when a side
    // drops the key — Property 'session' does not exist.
    const registered: Registered["session"] = "fleet-a";
    const paramsSession: TransportParams["session"] = registered;
    const back: Registered["session"] = paramsSession;
    // Runtime mirror of the compile pin (the agent_start precedent).
    const probe = { name: "mesh", kind: "opencode", pane: "w1:p1" } as const;
    const parsed = z.object(agentStartShape).parse({ ...probe, session: back });
    expect(parsed.session).toBe("fleet-a");
  });

  it("glue's transport() forwards session and refuses a pairing by the message that names them", () => {
    expect(transport({ session: "fleet-a" })).toEqual({
      kind: "session",
      name: "fleet-a",
    });
    expect(transport({})).toBeUndefined();
    expect(() => transport({ machine: "gpu-box", session: "fleet-a" })).toThrow(
      /machine, remote and session are mutually exclusive/,
    );
  });
});

/**
 * The same twin from the client's side: through the real registration
 * path of the SDK (a registrar that wraps in withT, no registration
 * change) the JSON schema an MCP client is shown carries `session` —
 * optional, and described as the LOCAL session it names.
 */
describe("MCP transport: the registered tool schema an MCP client is shown carries `session`", () => {
  it("every tool of a withT registrar carries the trio; `session` is optional and described", async () => {
    const server = new McpServer({ name: "cowbell", version: "test" });
    registerTabTools(server); // a real withT registrar — no registration change
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: "test", version: "test" });
    await client.connect(clientTransport);
    try {
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name)).toContain("tab_get");
      for (const tool of tools) {
        const props = (tool.inputSchema.properties ?? {}) as Record<
          string,
          { type?: string; description?: string; minLength?: number }
        >;
        for (const key of ["machine", "remote", "session"]) {
          expect(props[key], `${tool.name} carries ${key}`).toMatchObject({
            type: "string",
          });
          // An empty name is no transport: the advertised shape bounds all three.
          expect(props[key]?.minLength, `${tool.name} bounds ${key}`).toBe(1);
        }
        expect(props.session?.description).toBe(
          "Named LOCAL herdr session (`herdr --session <name>`) — run there instead of the default session",
        );
        expect(tool.inputSchema.required ?? []).not.toContain("session");
      }
    } finally {
      await client.close();
    }
  });
});
