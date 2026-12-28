import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  STOP_FIRST,
  closeDeps,
  closingBlocks,
  rootsOnAnotherMachine,
  stopFirst,
  type CloseDeps,
} from "../../herdr/close-roots.js";
import * as workspaces from "../../herdr/spec-workspace.js";
import { withT, transport, text, exec } from "../glue.js";
import type {
  TransportParams,
  IdParams,
  CreateWorkspaceParams,
} from "../shared.js";

/**
 * `deps` is the seam the tests inject fakes into ({ roots, stop }): a
 * test never reaches herdr or procfs. Untouched, the real ones read the
 * roots from herdr and stop them through /proc.
 */
export function registerWorkspaceTools(
  server: McpServer,
  deps: Partial<CloseDeps> = {},
): void {
  server.tool(
    "workspace_list",
    "List herdr workspaces (local session by default)",
    withT({}),
    async (v: TransportParams) =>
      text(await exec(workspaces.workspaceList(), transport(v))),
  );

  server.tool(
    "workspace_get",
    "Show one workspace",
    withT({ id: z.string().describe("Workspace id, e.g. w36") }),
    async (v: IdParams) =>
      text(await exec(workspaces.workspaceGet(v.id), transport(v))),
  );

  server.tool(
    "workspace_create",
    "Create a workspace (returns the root pane id)",
    withT({
      cwd: z.string().describe("Working directory on the target session"),
      label: z.string().optional(),
      focus: z.boolean().optional().default(false),
    }),
    async (v: CreateWorkspaceParams) =>
      text(
        await exec(
          workspaces.workspaceCreate({
            cwd: v.cwd,
            label: v.label,
            focus: v.focus,
          }),
          transport(v),
        ),
      ),
  );

  registerWorkspaceCloseTool(server, deps);

  server.tool(
    "workspace_focus",
    "Focus a workspace",
    withT({ id: z.string() }),
    async (v: IdParams) =>
      text(await exec(workspaces.workspaceFocus(v.id), transport(v))),
  );
}

/**
 * `workspace_close`, the one workspace tool that stops first (design:
 * docs/stop-before-close.md): the roots are read, stopped, and only then
 * does the command run. `deps` is the test seam of the stop. Over
 * `machine` or `remote` the workspace is on another machine: nothing
 * is read and nothing is stopped here.
 */
function registerWorkspaceCloseTool(
  server: McpServer,
  deps: Partial<CloseDeps>,
): void {
  const { roots, stop } = closeDeps(deps);

  server.tool(
    "workspace_close",
    `Close a workspace. ${STOP_FIRST}`,
    withT({ id: z.string().describe("Workspace id, e.g. w36") }),
    async (v: IdParams) => {
      const t = transport(v);
      const r = rootsOnAnotherMachine(t) ?? (await roots(v.id, t));
      const report = await stopFirst(r, stop);
      return {
        content: closingBlocks(
          await exec(workspaces.workspaceClose(v.id), t),
          r,
          report,
        ),
      };
    },
  );
}
