import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { extensions, type McpToolHelpers } from '../../../extensions.ts'
import { activeExtensions } from '../../../lib/lean.ts'
import { frameSummary } from '../../canvasOverview.ts'
import { agentName, type ToolContext } from '../context.ts'
import { imports } from '../rateLimits.ts'
import { text, textWithNudge, err } from '../responses.ts'

/** Expose the subset of request helpers shared by all integrations. */
export function registerExtensionTools(server: McpServer, ctx: ToolContext): void {
  const { ownerId, actorFrom, canvasFor, noCanvas, withFeedback, withStatusNudge, workspaceLimit } = ctx
  const extensionHelpers: McpToolHelpers = {
    ownerId,
    agentName,
    previewMeta: ctx.previewMeta,
    withPreview: ctx.withPreview,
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
