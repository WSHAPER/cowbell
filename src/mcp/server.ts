import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { injectPrompt } from "../opencode/client.js";
import { createWaitRegistry } from "../herdr/waits.js";
import { registerWorkspaceTools } from "./tools/workspace.js";
import { registerWorktreeTools } from "./tools/worktree.js";
import { registerPaneTools } from "./tools/pane.js";
import { registerAgentQueryTools } from "./tools/agent-query.js";
import { registerAgentTranscriptTools } from "./tools/agent-transcript.js";
import { registerModelTools } from "./tools/models.js";
import { registerAgentPromptTools } from "./tools/agent-prompt.js";
import { registerAgentControlTools } from "./tools/agent-control.js";
import { registerWaitTools } from "./tools/wait.js";
import { registerReminderTools } from "./tools/reminder.js";
import { registerAgentHealthTools } from "./tools/agent-health.js";
import { registerMachineTools } from "./tools/machine.js";
import { registerSessionTools } from "./tools/session.js";
import { registerTabTools } from "./tools/tab.js";

/**
 * The cowbell tool surface — a 1:1 mapping onto the canonical herdr
 * specs. Every tool body is: validate -> build spec -> runHerdr.
 * No ad-hoc command strings anywhere.
 *
 * Every tool wrapped in `withT` carries the optional transport params
 * (`machine` | `remote` | `session`, a named local session); the
 * process-local tools carry none, but for `wait_start`, which alone
 * carries `session`, the socket it subscribes on. The default is ALWAYS
 * the default local herdr session. Remote workspaces and agents do not
 * appear in the local UI — callers opt in per call.
 *
 * Composition root only: each per-domain registrar lives in
 * src/mcp/tools/<domain>.ts (moved verbatim from this file). The
 * call order below IS the tool registration order — keep it stable.
 */

function buildServer(): McpServer {
  const server = new McpServer({ name: "cowbell", version: "0.1.0" });
  // The reminder fire action is injected HERE (not imported inside
  // waits.ts): the registry stays a pure state machine, tests pass a
  // recorder, and the opencode process boundary stays in client.ts.
  const waits = createWaitRegistry({
    inject: (session, text, opts) => injectPrompt(session, text, opts),
  });
  registerWorkspaceTools(server);
  registerWorktreeTools(server);
  registerPaneTools(server);
  registerAgentQueryTools(server);
  registerAgentTranscriptTools(server);
  registerModelTools(server);
  registerAgentPromptTools(server);
  registerAgentControlTools(server);
  registerWaitTools(server, waits);
  registerReminderTools(server, waits);
  registerMachineTools(server);
  registerSessionTools(server);
  registerTabTools(server);
  registerAgentHealthTools(server);
  return server;
}

export async function serveStdio(): Promise<void> {
  const server = buildServer();
  await server.connect(new StdioServerTransport());
}
