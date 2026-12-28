import { homedir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { herdrSocketPath, sessionSocketPath } from "../src/herdr/socket.js";

/**
 * `sessionSocketPath("default")` IS the default session's socket,
 * whatever the environment.
 *
 * herdr resolves the session NAME `default` to the default session
 * (herdr 0.9.5, verified live 2026-12-28): `herdr session list` prints
 * `default` at `~/.config/herdr/herdr.sock` and nothing under
 * `sessions/default`; `herdr --session default status server` prints
 * `socket: ~/.config/herdr/herdr.sock`, and the flag wins over BOTH
 * environment variables: in a scratch named session,
 * `HERDR_SOCKET_PATH=<its socket> herdr --session default status server`
 * prints the same line. So the name consults neither: in a pane of a
 * named session (HERDR_SOCKET_PATH names it) the tools called with
 * `session: "default"` run in the default session, and a wait scoped to
 * that session must read the same socket, not the named one.
 *
 * Every case passes its own environment: a herdr pane inherits
 * HERDR_SOCKET_PATH, so the process environment is never a fixture.
 */

const CONFIG = path.join(homedir(), ".config", "herdr");
const DEFAULT_SOCKET = path.join(CONFIG, "herdr.sock");
const PROBE_SOCKET = "/tmp/opencode/cowbell-session-path-probe.sock";

const namedSocket = (name: string) =>
  path.join(CONFIG, "sessions", name, "herdr.sock");

describe("sessionSocketPath: the name default is the default session", () => {
  it('sessionSocketPath("default") is the default socket, whatever the environment', () => {
    const envs: NodeJS.ProcessEnv[] = [
      {},
      { HERDR_SESSION: "default" },
      { HERDR_SOCKET_PATH: PROBE_SOCKET },
      { HERDR_SESSION: "fleet" },
      { HERDR_SOCKET_PATH: namedSocket("fleet"), HERDR_SESSION: "fleet" },
    ];
    for (const env of envs) {
      expect(sessionSocketPath("default", env)).toBe(DEFAULT_SOCKET);
    }
    // The process environment, whatever a pane put in it.
    expect(sessionSocketPath("default")).toBe(DEFAULT_SOCKET);
  });

  it("in a pane of a named session (HERDR_SOCKET_PATH names it) the name still reads the default session's socket", () => {
    // The defect: the name followed HERDR_SOCKET_PATH, so a wait scoped to
    // `default` read the named session while the tools (the flag wins) ran in
    // the default one.
    expect(
      sessionSocketPath("default", { HERDR_SOCKET_PATH: namedSocket("fleet") }),
    ).toBe(DEFAULT_SOCKET);
  });

  it("the name default is not moved by a HERDR_SESSION naming another session", () => {
    expect(sessionSocketPath("default", { HERDR_SESSION: "fleet" })).toBe(
      DEFAULT_SOCKET,
    );
  });

  it("a named session keeps its directory, whatever the variables", () => {
    expect(sessionSocketPath("fleet")).toBe(namedSocket("fleet"));
    expect(
      sessionSocketPath("fleet", { HERDR_SOCKET_PATH: PROBE_SOCKET }),
    ).toBe(namedSocket("fleet"));
    expect(
      sessionSocketPath("fleet", {
        HERDR_SOCKET_PATH: namedSocket("other"),
        HERDR_SESSION: "default",
      }),
    ).toBe(namedSocket("fleet"));
  });
});

describe("herdrSocketPath: its own order is unchanged", () => {
  it("HERDR_SOCKET_PATH first, over HERDR_SESSION and the default socket", () => {
    expect(
      herdrSocketPath({
        HERDR_SOCKET_PATH: PROBE_SOCKET,
        HERDR_SESSION: "fleet",
      }),
    ).toBe(PROBE_SOCKET);
  });

  it("then HERDR_SESSION: a named session its own directory, default the default session", () => {
    expect(herdrSocketPath({ HERDR_SESSION: "fleet" })).toBe(
      namedSocket("fleet"),
    );
    expect(herdrSocketPath({ HERDR_SESSION: "default" })).toBe(DEFAULT_SOCKET);
  });

  it("then the default session socket", () => {
    expect(herdrSocketPath({})).toBe(DEFAULT_SOCKET);
  });
});
