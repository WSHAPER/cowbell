import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HerdrSocketError } from "../src/herdr/socket.js";
import {
  WAIT_STATES,
  createWaitRegistry,
  waitRecordSchema,
  type WaitRecord,
  type WaitRegistry,
  type WaitScope,
  type WaitState,
} from "../src/herdr/waits.js";
import { MockHerdrSocket } from "./helpers/mock-herdr-socket.js";

/**
 * Mock-socket unit tests for the session-owned wait registry. The mock
 * speaks the real wire framing (NDJSON, one request per connection,
 * subscription_started acks, events_lost error+close), so these cover
 * the full client stack below the MCP layer.
 *
 * Two sockets listen for every test, each on its own path: `mock`
 * (the registry's own, via createWaitRegistry({ socketPath })) and
 * `sessiond` (a named local session's, reached per wait through the
 * scope of waitStart). The tests that need one wait per socket put
 * the SAME pane id on both on purpose — an event can then only be
 * told apart by WHICH socket the wait subscribed on, which is the
 * whole property under test.
 */

/** Every record the registry hands out must satisfy the pinned contract. */
function contract(r: WaitRecord): WaitState {
  expect(waitRecordSchema.parse(r)).toEqual(r);
  expect(WAIT_STATES).toContain(r.state);
  return r.state;
}
let mock: MockHerdrSocket;
let sessiond: MockHerdrSocket;

const agent = (
  pane_id: string,
  agent_status: string,
  name?: string,
): Record<string, unknown> => ({
  agent: "opencode",
  name,
  pane_id,
  workspace_id: "w1",
  agent_status,
});

function registry(): WaitRegistry {
  return createWaitRegistry({ socketPath: mock.socketPath });
}

function one(waits: WaitRegistry, id: string): WaitRecord {
  const r = waits.waitStatus(id);
  if (!("wait_id" in r)) throw new Error(`expected one wait, got all-list`);
  return r;
}

/** The same agent, working, on BOTH sockets (see the header). */
function bothWorking(): void {
  mock.agents = [agent("w1:p1", "working", "impl")];
  sessiond.agents = [agent("w1:p1", "working", "impl")];
}

/** A wait scoped to the named session's socket — same pane, same statuses. */
function scopedStart(reg: WaitRegistry) {
  return reg.waitStart("w1:p1", ["idle"], 5_000, {
    socketPath: sessiond.socketPath,
  });
}

/**
 * One wait armed on each socket: subscribed once AND reconciled once
 * (the read that closes the check->arm race) — 1 subscribe and 2
 * agent.list reads on each, and the numbers stay there.
 */
async function armedOnBoth(): Promise<void> {
  for (const socket of [mock, sessiond]) {
    await vi.waitFor(() => expect(socket.subscribes).toBe(1));
    await vi.waitFor(() => expect(socket.agentListRequests).toBe(2));
  }
}

beforeEach(async () => {
  mock = new MockHerdrSocket();
  sessiond = new MockHerdrSocket();
  await Promise.all([mock.start(), sessiond.start()]);
});

afterEach(async () => {
  await Promise.all([mock.stop(), sessiond.stop()]);
});

describe("wait registry: immediate fire", () => {
  it("fires without subscribing when the target already matches", async () => {
    mock.agents = [agent("w1:p1", "idle", "impl")];
    const reg = registry();
    const rec = await reg.waitStart("w1:p1", ["idle", "done"], 5_000);
    expect(contract(rec)).toBe("fired");
    expect(rec.result).toBe("idle");
    expect(mock.subscribes).toBe(0);
    expect(mock.agentListRequests).toBe(1);
  });

  it("resolves targets by name", async () => {
    mock.agents = [agent("w1:p1", "done", "impl")];
    const reg = registry();
    const rec = await reg.waitStart("impl", ["done"], 5_000);
    expect(rec.pane_id).toBe("w1:p1");
    expect(rec.state).toBe("fired");
  });

  it("treats a missing agent_status as unknown", async () => {
    mock.agents = [{ agent: "opencode", pane_id: "w1:p1" }];
    const reg = registry();
    const rec = await reg.waitStart("w1:p1", ["unknown"], 5_000);
    expect(rec.state).toBe("fired");
    expect(rec.result).toBe("unknown");
  });

  it("rejects unknown targets at start", async () => {
    mock.agents = [agent("w1:p1", "idle")];
    const reg = registry();
    await expect(reg.waitStart("ghost", ["idle"], 5_000)).rejects.toThrow(
      /not found/,
    );
  });
});

describe("wait registry: event-driven fire", () => {
  it("fires on a pushed status event for the target pane", async () => {
    mock.agents = [agent("w1:p1", "working", "impl")];
    const reg = registry();
    const rec = await reg.waitStart("w1:p1", ["idle"], 5_000);
    expect(rec.state).toBe("pending");
    await vi.waitFor(() => expect(mock.subscribes).toBe(1));
    mock.pushStatusEvent("w1:p1", "idle");
    await vi.waitFor(() => expect(one(reg, rec.wait_id).state).toBe("fired"));
    expect(contract(one(reg, rec.wait_id))).toBe("fired");
    const fired = one(reg, rec.wait_id);
    if (!("until" in fired)) throw new Error("expected a status wait");
    expect(fired.result).toBe("idle");
  });

  it("ignores events for other panes and non-matching statuses", async () => {
    mock.agents = [agent("w1:p1", "working"), agent("w1:p2", "working")];
    const reg = registry();
    const rec = await reg.waitStart("w1:p1", ["done"], 5_000);
    await vi.waitFor(() => expect(mock.subscribes).toBe(1));
    mock.pushStatusEvent("w1:p2", "done");
    mock.pushStatusEvent("w1:p1", "blocked");
    await new Promise((r) => setTimeout(r, 150));
    expect(one(reg, rec.wait_id).state).toBe("pending");
    mock.pushStatusEvent("w1:p1", "done");
    await vi.waitFor(() => expect(one(reg, rec.wait_id).state).toBe("fired"));
  });
});

describe("wait registry: timeout and cancel", () => {
  it("times out client-side and closes the subscription", async () => {
    mock.agents = [agent("w1:p1", "working")];
    const reg = registry();
    const rec = await reg.waitStart("w1:p1", ["idle"], 120);
    await vi.waitFor(() => expect(mock.subscribes).toBe(1));
    await vi.waitFor(() =>
      expect(contract(one(reg, rec.wait_id))).toBe("timed_out"),
    );
    const timedOut = one(reg, rec.wait_id);
    if (!("until" in timedOut)) throw new Error("expected a status wait");
    expect(timedOut.result).toBeUndefined();
    await vi.waitFor(() => expect(mock.liveSubscriptions()).toBe(0));
  });

  it("cancel forgets the wait; later events cannot resurrect it", async () => {
    mock.agents = [agent("w1:p1", "working")];
    const reg = registry();
    const rec = await reg.waitStart("w1:p1", ["idle"], 5_000);
    expect(reg.waitCancel({ wait_id: rec.wait_id })).toEqual({
      cancelled: [rec.wait_id],
    });
    expect(reg.waitStatus()).toEqual({ waits: [] });
    mock.pushStatusEvent("w1:p1", "idle");
    await new Promise((r) => setTimeout(r, 100));
    expect(reg.waitStatus()).toEqual({ waits: [] });
    expect(() => reg.waitStatus(rec.wait_id)).toThrow(/not owned/);
  });

  it("cancel requires exactly one of wait_id or all", () => {
    const reg = registry();
    expect(() => reg.waitCancel({})).toThrow(/exactly one/);
    expect(() => reg.waitCancel({ wait_id: "w9", all: true })).toThrow(
      /exactly one/,
    );
    expect(() => reg.waitCancel({ wait_id: "w9" })).toThrow(/not owned/);
  });
});

describe("wait registry: events_lost and stream death", () => {
  it("resubscribes and reconciles via agent.list — never replays", async () => {
    mock.agents = [agent("w1:p1", "working")];
    const reg = registry();
    const rec = await reg.waitStart("w1:p1", ["idle"], 5_000);
    await vi.waitFor(() => expect(mock.subscribes).toBe(1));
    const readsBefore = mock.agentListRequests;

    // The authoritative state moves to idle, then the stream is lost.
    mock.agents = [agent("w1:p1", "idle")];
    mock.emitEventsLost();
    await vi.waitFor(() => expect(one(reg, rec.wait_id).state).toBe("fired"));

    const fired = one(reg, rec.wait_id);
    if (!("until" in fired)) throw new Error("expected a status wait");
    expect(fired.result).toBe("idle");
    expect(mock.subscribes).toBeGreaterThanOrEqual(2);
    expect(mock.agentListRequests).toBeGreaterThan(readsBefore);
    // The fire came from the authoritative read, not a replayed event.
    expect(mock.pushedEvents).toBe(0);
  });

  it("holds pending (no resubscribe loop) when the pane vanishes", async () => {
    mock.agents = [agent("w1:p1", "working")];
    const reg = registry();
    const rec = await reg.waitStart("w1:p1", ["idle"], 200);
    await vi.waitFor(() => expect(mock.subscribes).toBe(1));
    mock.rejectNextSubscribe = true;
    mock.agents = []; // pane gone from the authoritative list too
    mock.emitEventsLost();
    await vi.waitFor(() =>
      expect(one(reg, rec.wait_id).state).toBe("timed_out"),
    );
    expect(mock.subscribes).toBe(1); // the not_found reconcile stopped retrying
  });

  it("falls back to the timeout when the socket dies mid-wait", async () => {
    mock.agents = [agent("w1:p1", "working")];
    const reg = registry();
    const rec = await reg.waitStart("w1:p1", ["idle"], 250);
    await vi.waitFor(() => expect(mock.subscribes).toBe(1));
    mock.kill();
    await vi.waitFor(() =>
      expect(one(reg, rec.wait_id).state).toBe("timed_out"),
    );
  });
});

describe("wait registry: ownership is process-scoped", () => {
  it("one registry's cancel never touches another registry's waits", async () => {
    mock.agents = [agent("w1:p1", "working")];
    const mine = registry();
    const theirs = registry();
    const a = await mine.waitStart("w1:p1", ["idle"], 5_000);
    const b = await theirs.waitStart("w1:p1", ["idle"], 5_000);
    await vi.waitFor(() => expect(mock.subscribes).toBe(2));
    expect(mine.waitCancel({ all: true })).toEqual({ cancelled: [a.wait_id] });
    expect(one(theirs, b.wait_id).state).toBe("pending");
    mock.pushStatusEvent("w1:p1", "idle");
    await vi.waitFor(() => expect(one(theirs, b.wait_id).state).toBe("fired"));
    expect(mine.waitStatus()).toEqual({ waits: [] });
  });
});

/**
 * A wait bound to ONE socket (docs/named-session-transport.md §2):
 * the scope of waitStart is a named local session's, and the waits
 * without one keep the registry's socket — in the same registry.
 */
describe("wait registry: two sockets, one registry", () => {
  it("a session-scoped wait reads and subscribes on ITS socket; a local one on the registry's", async () => {
    bothWorking();
    const reg = registry();
    const onSession = await scopedStart(reg);
    const onLocal = await reg.waitStart("w1:p1", ["idle"], 5_000);
    await armedOnBoth();
    expect(contract(one(reg, onSession.wait_id))).toBe("pending");
    expect(contract(one(reg, onLocal.wait_id))).toBe("pending");
  });

  it("an event on the session socket fires the session wait and not the local one", async () => {
    bothWorking();
    const reg = registry();
    const onSession = await scopedStart(reg);
    const onLocal = await reg.waitStart("w1:p1", ["idle"], 5_000);
    await armedOnBoth();

    sessiond.pushStatusEvent("w1:p1", "idle");
    await vi.waitFor(() =>
      expect(one(reg, onSession.wait_id).state).toBe("fired"),
    );
    expect(one(reg, onLocal.wait_id).state).toBe("pending");

    // The mirror image: the registry's socket reaches only the local
    // wait — neither wait hears the other socket's events.
    mock.pushStatusEvent("w1:p1", "idle");
    await vi.waitFor(() =>
      expect(one(reg, onLocal.wait_id).state).toBe("fired"),
    );
    const fired = one(reg, onSession.wait_id);
    if (!("until" in fired)) throw new Error("expected a status wait");
    expect(fired.result).toBe("idle");
  });
});

describe("wait registry: a session socket that is not there", () => {
  it("fails the start with the connection error naming that path, and arms nothing", async () => {
    // Both live sockets COULD answer an agent.list — neither may be asked.
    bothWorking();
    const reg = registry();
    const absent = `${sessiond.socketPath}.not-running`;
    const start = reg.waitStart("w1:p1", ["idle"], 5_000, {
      socketPath: absent,
    });

    const err: unknown = await start.catch((e: unknown) => e);
    if (!(err instanceof HerdrSocketError))
      throw new Error(`expected a HerdrSocketError, got ${String(err)}`);
    expect(err.code).toBe("connection_error");
    expect(err.message).toContain(absent);

    expect(reg.waitStatus()).toEqual({ waits: [] });
    for (const socket of [mock, sessiond]) {
      expect(socket.agentListRequests).toBe(0);
      expect(socket.subscribes).toBe(0);
    }
  });

  it("rejects a malformed scope loudly — never a silent fall back to the registry's socket", async () => {
    bothWorking();
    const reg = registry();
    const empty = { socketPath: "" };
    const misspelled = {
      socketpath: sessiond.socketPath,
    } as unknown as WaitScope;
    await expect(
      reg.waitStart("w1:p1", ["idle"], 5_000, empty),
    ).rejects.toThrow(/socketPath/);
    await expect(
      reg.waitStart("w1:p1", ["idle"], 5_000, misspelled),
    ).rejects.toThrow(/Unrecognized key/);
    expect(reg.waitStatus()).toEqual({ waits: [] });
    for (const socket of [mock, sessiond])
      expect(socket.agentListRequests).toBe(0);
  });
});

describe("wait registry: recovery stays on the wait's socket", () => {
  it("resubscribes on the SAME socket after events_lost, and reconciles there", async () => {
    bothWorking();
    const reg = registry();
    const onSession = await scopedStart(reg);
    const onLocal = await reg.waitStart("w1:p1", ["idle"], 5_000);
    await armedOnBoth();

    // The session's authoritative state moves to idle, then ITS stream is lost.
    sessiond.agents = [agent("w1:p1", "idle", "impl")];
    sessiond.emitEventsLost();
    await vi.waitFor(() =>
      expect(one(reg, onSession.wait_id).state).toBe("fired"),
    );

    const fired = one(reg, onSession.wait_id);
    if (!("until" in fired)) throw new Error("expected a status wait");
    expect(fired.result).toBe("idle");
    // Fired by the reconcile read that followed the resubscribe — the
    // session socket's 2nd subscribe and 3rd read, no replayed event...
    expect(sessiond.subscribes).toBe(2);
    expect(sessiond.agentListRequests).toBe(3);
    expect(sessiond.pushedEvents).toBe(0);
    // ...while the registry's own socket saw nothing of the recovery.
    expect(mock.subscribes).toBe(1);
    expect(mock.agentListRequests).toBe(2);
    expect(one(reg, onLocal.wait_id).state).toBe("pending");
  });

  it("a REFUSED resubscribe reconciles on the session socket too (pane gone: hold pending)", async () => {
    bothWorking();
    const reg = registry();
    const onSession = await reg.waitStart("w1:p1", ["idle"], 200, {
      socketPath: sessiond.socketPath,
    });
    await vi.waitFor(() => expect(sessiond.subscribes).toBe(1));
    await vi.waitFor(() => expect(sessiond.agentListRequests).toBe(2));

    sessiond.rejectNextSubscribe = true;
    sessiond.agents = []; // gone from the session's authoritative list as well
    sessiond.emitEventsLost();
    await vi.waitFor(() =>
      expect(contract(one(reg, onSession.wait_id))).toBe("timed_out"),
    );
    // The not_found reconcile read was the session socket's 3rd read;
    // the refused subscribe was not retried; the registry's saw nothing.
    expect(sessiond.agentListRequests).toBe(3);
    expect(sessiond.subscribes).toBe(1);
    expect(mock.agentListRequests).toBe(0);
    expect(mock.subscribes).toBe(0);
  });
});

describe("wait registry: a dead session stream", () => {
  it("is retried on the session socket: the timeout decides, the registry's is never tried", async () => {
    bothWorking();
    const reg = registry();
    const onSession = await reg.waitStart("w1:p1", ["idle"], 250, {
      socketPath: sessiond.socketPath,
    });
    await vi.waitFor(() => expect(sessiond.subscribes).toBe(1));
    sessiond.kill();
    await vi.waitFor(() =>
      expect(contract(one(reg, onSession.wait_id))).toBe("timed_out"),
    );
    expect(mock.subscribes).toBe(0);
    expect(mock.agentListRequests).toBe(0);
  });
});
