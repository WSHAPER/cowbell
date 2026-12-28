import { readFileSync } from "node:fs";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { sessionSocketPath } from "../src/herdr/socket.js";
import type { WaitRegistry } from "../src/herdr/waits.js";
import { waitStartShape, type WaitStartParams } from "../src/mcp/shared.js";
import { registerWaitTools } from "../src/mcp/tools/wait.js";

/**
 * wait_start's REGISTERED shape for the named-session transport
 * (docs/named-session-transport.md §2). `session` is OPTIONAL and is
 * the one transport the wait takes: a NAMED LOCAL session whose own
 * socket the wait reads its agent list on and subscribes to.
 * machine/remote are absent — their sockets are not local.
 *
 * Pinned at three depths, because a raw shape is stripped SILENTLY
 * when a key is undeclared (the F1 lesson): on the exported shape at
 * runtime, by z.infer linkage to WaitStartParams (each side fails
 * `npm run typecheck` when the other drops the key), and over a real
 * MCP transport — the JSON schema a client is advertised, and the
 * scope a call with `session` hands the registry.
 */

/** One entry per wait_start call: the arguments the tool layer passed. */
type WaitStartCalls = unknown[][];

/**
 * A recording stand-in for the registry. wait_start is the only tool
 * these tests call, so it is the only method that needs to exist — a
 * call to anything else throws, which is the loud outcome wanted.
 */
function recordingRegistry(calls: WaitStartCalls): WaitRegistry {
  return {
    waitStart: async (...args: unknown[]) => {
      calls.push(args);
      return { wait_id: "wait_probe", state: "pending" };
    },
  } as unknown as WaitRegistry;
}

/** The wait tools on a real MCP server, reached through an in-memory client. */
async function connectWaitTools(waits: WaitRegistry): Promise<{
  client: Client;
  close: () => Promise<void>;
}> {
  const server = new McpServer({ name: "cowbell-test", version: "0.0.0" });
  registerWaitTools(server, waits);
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "cowbell-test-client", version: "0.0.0" });
  await client.connect(clientTransport);
  return {
    client,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

/** The registered keys, in order: the three REQUIRED ones, then session. */
const SHAPE_KEYS = ["target", "until", "timeout_ms", "session"];
const REQUIRED_KEYS = ["target", "until", "timeout_ms"];
const BASE = {
  target: "w1:p1",
  until: ["idle"],
  timeout_ms: 5_000,
} satisfies WaitStartParams;

describe("MCP schema layer: wait_start declares the optional session transport", () => {
  it("declares target/until/timeout_ms plus an OPTIONAL session — and no machine/remote", () => {
    expect(Object.keys(waitStartShape)).toEqual(SHAPE_KEYS);
    const schema = z.object(waitStartShape);
    expect(schema.parse(BASE)).toEqual(BASE); // session is optional
    expect(schema.parse({ ...BASE, session: "fleet" })).toEqual({
      ...BASE,
      session: "fleet",
    });
    expect(() => schema.parse({ ...BASE, session: "" })).toThrow(); // a name, never ""
    expect(() => schema.parse({ target: "w1:p1", until: ["idle"] })).toThrow(); // timeout_ms REQUIRED
    expect(() => schema.parse({ ...BASE, until: [] })).toThrow();
  });

  it("describes session as a NAMED LOCAL session, and says why machine/remote are absent", () => {
    const description = waitStartShape.session.description ?? "";
    expect(description).toContain("Named LOCAL herdr session");
    expect(description).toContain("`herdr --session <name>`");
    expect(description).toContain("machine/remote");
  });

  it("z.infer linkage: the registered shape AND WaitStartParams carry an optional session", () => {
    type FromSchema = z.infer<z.ZodObject<typeof waitStartShape>>;
    // Each cross-assignment fails `npm run typecheck` when a side
    // drops the key — the F1 model twin pattern.
    const fromShape: NonNullable<FromSchema["session"]> = "fleet";
    const intoParams: NonNullable<WaitStartParams["session"]> = fromShape;
    expect(intoParams).toBe("fleet");
    // Optional on both sides: one call site type-checks without it.
    const withoutSession: WaitStartParams & FromSchema = { ...BASE };
    expect(withoutSession.session).toBeUndefined();
  });

  it("wait.ts registers wait_start via the shared shape — never wrapped in withT", () => {
    const src = readFileSync(
      new URL("../src/mcp/tools/wait.ts", import.meta.url),
      "utf8",
    );
    const block = src.slice(
      src.indexOf('"wait_start"'),
      src.indexOf('"file_wait_start"'),
    );
    expect(block).toContain("waitStartShape");
    expect(block).toContain("sessionScope(v.session)");
    // The scope's path comes from the single seam, never a second formula.
    expect(src).toContain("sessionSocketPath(session)");
    // No tool of the wait family takes machine/remote: not local.
    expect(src).not.toContain("withT");
  });
});

describe("MCP wire: wait_start as a client sees it", () => {
  it("advertises session as optional in the JSON schema, with no machine/remote", async () => {
    const { client, close } = await connectWaitTools(recordingRegistry([]));
    try {
      const { tools } = await client.listTools();
      const waitStart = tools.find((t) => t.name === "wait_start");
      if (!waitStart) throw new Error("wait_start is not registered");
      const properties = waitStart.inputSchema.properties ?? {};
      expect(Object.keys(properties)).toEqual(SHAPE_KEYS);
      expect(waitStart.inputSchema.required).toEqual(REQUIRED_KEYS);
      expect(JSON.stringify(properties.session)).toContain(
        "Named LOCAL herdr session",
      );
      expect(waitStart.description).toContain("`session`");
    } finally {
      await close();
    }
  });

  it("a call with session hands the registry THAT session's socket path; without one, no scope", async () => {
    const calls: WaitStartCalls = [];
    const { client, close } = await connectWaitTools(recordingRegistry(calls));
    try {
      const scoped = await client.callTool({
        name: "wait_start",
        arguments: { ...BASE, session: "fleet" },
      });
      const local = await client.callTool({
        name: "wait_start",
        arguments: { ...BASE },
      });
      for (const result of [scoped, local])
        expect(result.isError).not.toBe(true);
    } finally {
      await close();
    }
    // The pre-registered seam's path: <config>/herdr/sessions/<name>/herdr.sock.
    const fleetSocket = sessionSocketPath("fleet");
    expect(
      fleetSocket.endsWith(
        path.join(".config", "herdr", "sessions", "fleet", "herdr.sock"),
      ),
    ).toBe(true);
    expect(calls).toEqual([
      ["w1:p1", ["idle"], 5_000, { socketPath: fleetSocket }],
      ["w1:p1", ["idle"], 5_000, undefined],
    ]);
  });
});
