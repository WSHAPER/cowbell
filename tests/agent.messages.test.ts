import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  agentMessages,
  isNativeOpenCodeSession,
  isOffThisMachine,
  type MessagesDeps,
} from "../src/herdr/messages.js";
import { agentMessagesResultSchema } from "../src/herdr/messages.js";
import type { Transport } from "../src/herdr/transport-args.js";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const fx = (name: string) =>
  readFileSync(path.join(root, "tests", "fixtures", name), "utf8");

const WITH_SESSION = fx("herdr-agent-get.session.json");
const NO_SESSION = fx("herdr-agent-get.no-session.json");
const OC_MESSAGES = fx("opencode-message-list.sample.json");

type Call = { bin: string; argv: string[] };

// -- transports ----------------------------------------------------------------

/**
 * The transports that are OFF this machine — the only two that may
 * degrade a local-only signal — each with the argv `withTransport`
 * must prefix. Literal on purpose: the expectation is data, not a
 * second implementation of the routing (a two-way conditional on the
 * kind would stop narrowing the day a third kind lands).
 */
const OFF_MACHINE: [string, Transport, string[]][] = [
  ["machine", { kind: "machine", label: "lab" }, ["--machine", "lab"]],
  [
    "remote",
    { kind: "remote", sshTarget: "fleet@box" },
    ["--remote", "fleet@box"],
  ],
];

/**
 * The `session` transport: a named LOCAL herdr session, which is this
 * machine. The case below pins that the structured channel is kept for
 * it; only machine and remote degrade it.
 */
const SESSION: Transport = { kind: "session", name: "fleet" };

function fakeDeps(
  herdrOut: (call: Call) => string,
  opencodeOut: (call: Call) => string = () => OC_MESSAGES,
): { deps: MessagesDeps; herdrCalls: Call[]; opencodeCalls: Call[] } {
  const herdrCalls: Call[] = [];
  const opencodeCalls: Call[] = [];
  return {
    herdrCalls,
    opencodeCalls,
    deps: {
      herdr: async (s) => {
        const call = { bin: s.argv[0]!, argv: s.argv };
        herdrCalls.push(call);
        return herdrOut(call);
      },
      opencode: async (argv) => {
        const call = { bin: argv[0]!, argv };
        opencodeCalls.push(call);
        return opencodeOut(call);
      },
    },
  };
}

/**
 * The agent_messages decision matrix. The channel field is the
 * contract: structured only when a native opencode session resolves
 * AND the local opencode API answers; everything else is an explicit
 * pane_fallback that says why.
 */
describe("agentMessages channel: structured", () => {
  it("native opencode session + reachable API", async () => {
    const { deps, herdrCalls, opencodeCalls } = fakeDeps(() => WITH_SESSION);
    const r = await agentMessages("w20:p1", { limit: 25 }, deps);

    expect(r.channel).toBe("structured");
    if (r.channel !== "structured") return;
    expect(r.target).toBe("w20:p1");
    expect(r.session).toEqual({
      id: "ses_fixture0001AAAAAAAAAAAAAAAA",
      source: "herdr:opencode",
    });
    expect(r.messages).toHaveLength(4);
    expect(r.messages[0]!.role).toBe("user");
    expect(r.messages[1]!.role).toBe("synthetic");
    expect(r.messages[3]!.parts).toContainEqual({
      type: "tool",
      name: "shell",
      status: "completed",
    });

    // resolution then one API call, oldest first
    expect(herdrCalls).toHaveLength(1);
    expect(herdrCalls[0]!.argv).toEqual(["herdr", "agent", "get", "w20:p1"]);
    expect(opencodeCalls).toHaveLength(1);
    expect(opencodeCalls[0]!.argv).toEqual([
      "opencode",
      "api",
      "session.message.list",
      "--param",
      "sessionID=ses_fixture0001AAAAAAAAAAAAAAAA",
      "--param",
      "limit=25",
      "--param",
      "order=asc",
    ]);
  });
});

describe("agentMessages channel: pane_fallback", () => {
  it("no native agent_session", async () => {
    const { deps, herdrCalls, opencodeCalls } = fakeDeps(() => NO_SESSION);
    const r = await agentMessages(
      "w3H:p1",
      { lines: 120, source: "visible" },
      deps,
    );

    expect(r.channel).toBe("pane_fallback");
    if (r.channel !== "pane_fallback") return;
    expect(r.reason).toMatch(/no native agent_session/);
    expect(r.pane).toEqual({ lines: 120, source: "visible" });
    expect(r.text).toBe(NO_SESSION);
    expect(opencodeCalls).toHaveLength(0);
    expect(herdrCalls[1]!.argv).toEqual([
      "herdr",
      "agent",
      "read",
      "w3H:p1",
      "--source",
      "visible",
      "--lines",
      "120",
    ]);
  });

  it("non-opencode native session", async () => {
    const claude = JSON.stringify({
      id: "cli:agent:get",
      result: {
        type: "agent_info",
        agent: {
          agent: "claude",
          agent_session: {
            agent: "claude",
            kind: "id",
            source: "herdr:claude",
            value: "claude-fixturesession",
          },
          pane_id: "w9:p1",
        },
      },
    });
    const { deps, opencodeCalls } = fakeDeps(() => claude);
    const r = await agentMessages("w9:p1", {}, deps);
    expect(r.channel).toBe("pane_fallback");
    if (r.channel !== "pane_fallback") return;
    expect(r.reason).toMatch(/not an opencode session/);
    expect(opencodeCalls).toHaveLength(0);
  });
});

describe("agentMessages channel: pane_fallback guards", () => {
  it("opencode API unreachable", async () => {
    const { deps } = fakeDeps(
      () => WITH_SESSION,
      () => {
        throw new Error("spawn opencode ENOENT");
      },
    );
    const r = await agentMessages("w20:p1", {}, deps);
    expect(r.channel).toBe("pane_fallback");
    if (r.channel !== "pane_fallback") return;
    expect(r.reason).toMatch(/opencode api unreachable: .*ENOENT/);
  });
});

/**
 * The transport matrix against the local opencode API. The guard is
 * "off this machine" — machine and remote only — so the API is hit
 * for no transport AND for a session transport alike; only the two
 * remote kinds degrade, each with the published reason and both
 * herdr calls routed.
 */
describe("agentMessages: transports and the local opencode API", () => {
  const REMOTE_REASON =
    "structured transcripts are local-session only; machine/remote transports read the pane";

  for (const [kind, t, route] of OFF_MACHINE) {
    it(`off this machine (${kind}) → pane_fallback, the API never hit`, async () => {
      const { deps, opencodeCalls, herdrCalls } = fakeDeps(() => WITH_SESSION);
      const r = await agentMessages("w20:p1", { transport: t }, deps);
      expect(r.channel).toBe("pane_fallback");
      if (r.channel !== "pane_fallback") return;
      expect(r.reason).toBe(REMOTE_REASON);
      expect(r.text).toBe(WITH_SESSION);
      expect(opencodeCalls).toHaveLength(0);
      expect(herdrCalls).toHaveLength(2); // agent get, then the pane read
      expect(herdrCalls[0]!.argv).toEqual([
        "herdr",
        ...route,
        "agent",
        "get",
        "w20:p1",
      ]);
      expect(herdrCalls[1]!.argv).toEqual([
        "herdr",
        ...route,
        "agent",
        "read",
        "w20:p1",
        "--source",
        "visible",
        "--lines",
        "200",
      ]);
    });
  }
});

describe("agentMessages: this machine, the default session or a named one", () => {
  it("no transport (the default session) → structured, the API is hit", async () => {
    const { deps, opencodeCalls, herdrCalls } = fakeDeps(() => WITH_SESSION);
    const r = await agentMessages("w20:p1", {}, deps);
    expect(r.channel).toBe("structured");
    expect(opencodeCalls).toHaveLength(1);
    expect(herdrCalls).toHaveLength(1);
    expect(herdrCalls[0]!.argv).toEqual(["herdr", "agent", "get", "w20:p1"]);
  });

  it("a session transport (a named session of this machine) → structured, the API is hit", async () => {
    const { deps, opencodeCalls, herdrCalls } = fakeDeps(() => WITH_SESSION);
    const r = await agentMessages("w20:p1", { transport: SESSION }, deps);
    expect(r.channel).toBe("structured");
    expect(opencodeCalls).toHaveLength(1);
    expect(herdrCalls).toHaveLength(1);
    expect(herdrCalls[0]!.argv).toEqual([
      "herdr",
      "--session",
      "fleet",
      "agent",
      "get",
      "w20:p1",
    ]);
  });
});

/** The guard itself — a positive list of the off-machine kinds. */
describe("isOffThisMachine", () => {
  it("true for machine and remote only; no transport and a session are this machine", () => {
    for (const [, t] of OFF_MACHINE) expect(isOffThisMachine(t)).toBe(true);
    expect(isOffThisMachine(undefined)).toBe(false);
    expect(isOffThisMachine(SESSION)).toBe(false);
  });
});

describe("agentMessages errors and schema", () => {
  it("herdr failure propagates (unknown target is an honest error)", async () => {
    const { deps } = fakeDeps(() => {
      throw new Error("herdr (agent get) failed: no agent for target");
    });
    await expect(agentMessages("wNOPE:p1", {}, deps)).rejects.toThrow(
      /agent get/,
    );
  });

  it("every result validates against the published schema", async () => {
    const { deps: a } = fakeDeps(() => WITH_SESSION);
    const { deps: b } = fakeDeps(() => NO_SESSION);
    for (const r of [
      await agentMessages("w20:p1", {}, a),
      await agentMessages("w3H:p1", {}, b),
    ]) {
      expect(agentMessagesResultSchema.safeParse(r).success).toBe(true);
    }
  });
});

describe("isNativeOpenCodeSession", () => {
  const mk = (
    over: Partial<{
      agent: string;
      kind: string;
      source: string;
      value: string;
    }>,
  ) => ({
    agent: "opencode",
    kind: "id",
    source: "herdr:opencode",
    value: "ses_ok123",
    ...over,
  });

  it("accepts kind id + opencode + ses_ value", () => {
    expect(isNativeOpenCodeSession(mk({}))).toBe(true);
  });
  it("rejects other agents, kinds, and id shapes", () => {
    expect(isNativeOpenCodeSession(mk({ agent: "claude" }))).toBe(false);
    expect(isNativeOpenCodeSession(mk({ kind: "name" }))).toBe(false);
    expect(isNativeOpenCodeSession(mk({ value: "not-a-ses-id" }))).toBe(false);
  });
});
