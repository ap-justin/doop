import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { extensions, type McpToolHelpers } from '../../extensions.ts'
import { activeExtensions } from '../../lean.ts'
import { frameSummary } from '../../canvasOverview.ts'
import { type ToolContext, agentName } from '../context.ts'
import { err, text, textWithNudge } from '../responses.ts'
import { imports } from '../rateLimits.ts'
export function registerExtensionsTools(
  server: McpServer,
  { actorFrom, canvasFor, noCanvas, withFeedback, withStatusNudge, ownerId, workspaceLimit }: ToolContext,
) {
  /* extension tools get the same
     per-session helpers the built-in tools close over */
  const extensionHelpers: McpToolHelpers = {
    ownerId,
    agentName,
    actorFrom,
    canvasFor,
    noCanvas,
    err,
    text,
    textWithNudge,
    withFeedback,
    withStatusNudge,
    frameSummary,
    takeImportSlot: (key) => imports.take(key),
  }

  /* The tools of an extension that reaches a workspace outside Doop's canvases
     (`reachesOutsideDoop`) cannot be bounded by a workspace limit, so a limited key is not given them: unregistered, they
     are absent from tools/list and a call gets the SDK's unknown-tool error. The other extensions'
     tools (Storybook's) act on a canvas and check access to it themselves, so a limited key keeps them. */
  for (const extension of activeExtensions(extensions)) {
    if (workspaceLimit && extension.reachesOutsideDoop) continue
    extension.registerMcpTools?.(server, extensionHelpers)
  }
}
