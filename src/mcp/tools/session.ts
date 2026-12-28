import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  STOP_FIRST,
  closeDeps,
  closingBlocks,
  rootsOnAnotherMachine,
  sessionCloseRoots,
  stopFirst,
  type CloseDeps,
} from "../../herdr/close-roots.js";
import * as sessions from "../../herdr/spec-session.js";
import { withT, transport, text, exec } from "../glue.js";
import type { TransportParams } from "../shared.js";

/**
 * `herdr session` — manage NAMED persistent sessions. Transport
 * params apply: these are API commands, so the transport applies.
 * `session` is the server that receives the command, and `name` the
 * session it manages (`herdr --session <X> session stop <Y>`).
 * `session attach` is deliberately NOT wrapped: interactive attach
 * has no sane MCP semantics.
 */

/** `deps` is the test seam of session_stop: { roots, stop } as fakes. */
export function registerSessionTools(
  server: McpServer,
  deps: Partial<CloseDeps> = {},
): void {
  const { roots, stop } = closeDeps({
    // The session named is the one being stopped, whoever runs the
    // command: a session of THIS machine (no `machine` or `remote`),
    // its roots are read on this machine.
    roots: sessionCloseRoots,
    ...deps,
  });

  server.tool(
    "session_list",
    "List named persistent sessions (local herdr server by default)",
    withT({}),
    async (v: TransportParams) =>
      text(await exec(sessions.sessionList(), transport(v))),
  );

  // Stop first, then stop the session (design: docs/stop-before-close.md).
  // Over `machine` or `remote` the session named is on another machine:
  // nothing is read and nothing is stopped here.
  server.tool(
    "session_stop",
    `Stop a named persistent session. ${STOP_FIRST} A session of this machine (no \`machine\` or \`remote\`): every workspace of the session named is read, on this machine, whoever runs the command.`,
    withT({ name: z.string().min(1).describe("Session name") }),
    async (v: TransportParams & { name: string }) => {
      const t = transport(v);
      const r = rootsOnAnotherMachine(t) ?? (await roots(v.name));
      const report = await stopFirst(r, stop);
      return {
        content: closingBlocks(
          await exec(sessions.sessionStop(v.name), t),
          r,
          report,
        ),
      };
    },
  );

  server.tool(
    "session_delete",
    "Delete a named persistent session — only a STOPPED session can be deleted; stop it first",
    withT({ name: z.string().min(1).describe("Session name") }),
    async (v: TransportParams & { name: string }) =>
      text(await exec(sessions.sessionDelete(v.name), transport(v))),
  );
}
