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
import * as worktrees from "../../herdr/spec-worktree.js";
import { withT, transport, text, exec } from "../glue.js";
import type { TransportParams } from "../shared.js";

/** `deps` is the test seam of worktree_remove: { roots, stop } as fakes. */
export function registerWorktreeTools(
  server: McpServer,
  deps: Partial<CloseDeps> = {},
): void {
  server.tool(
    "worktree_create",
    "Create a Git worktree and open it as a workspace (returns workspace_id + root pane_id). Note: cwd must be the repo parent/main checkout, not a linked worktree",
    withT({
      cwd: z.string().describe("Repo directory to create the worktree from"),
      branch: z.string().describe("Branch name for the new worktree"),
      base: z.string().optional().describe("Base ref (defaults to HEAD)"),
      label: z.string().optional().describe("Workspace label"),
      focus: z.boolean().optional().default(false),
    }),
    async (
      v: TransportParams & {
        cwd: string;
        branch: string;
        base?: string;
        label?: string;
        focus?: boolean;
      },
    ) =>
      text(
        await exec(
          worktrees.worktreeCreate({
            cwd: v.cwd,
            branch: v.branch,
            base: v.base,
            label: v.label,
            focus: v.focus,
          }),
          transport(v),
        ),
      ),
  );

  registerWorktreeRemoveTool(server, deps);
}

/**
 * `worktree_remove`, the one worktree tool that stops first (design:
 * docs/stop-before-close.md): the pane trees, and every process under the
 * linked checkout. `deps` is the test seam of the stop. Over `machine`
 * or `remote` the workspace is on another machine: nothing is read and
 * nothing is stopped here.
 */
function registerWorktreeRemoveTool(
  server: McpServer,
  deps: Partial<CloseDeps>,
): void {
  const { roots, stop } = closeDeps(deps);

  server.tool(
    "worktree_remove",
    `Remove a worktree checkout and close its workspace. The branch ref survives removal. ${STOP_FIRST}`,
    withT({
      id: z.string().describe("Workspace id of the worktree to remove"),
      force: z.boolean().optional().default(false),
    }),
    async (v: TransportParams & { id: string; force?: boolean }) => {
      const t = transport(v);
      const r = rootsOnAnotherMachine(t) ?? (await roots(v.id, t));
      const report = await stopFirst(r, stop);
      return {
        content: closingBlocks(
          await exec(worktrees.worktreeRemove(v.id, v.force ?? false), t),
          r,
          report,
        ),
      };
    },
  );
}
