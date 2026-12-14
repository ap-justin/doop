import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { registerWebhookTools } from './webhooks.ts'
import { registerFolderTools } from './folders.ts'
import { type ToolContext } from '../context.ts'
import { text, err } from '../responses.ts'
export function registerFoldersAndWebhooksTools(
  server: McpServer,
  { canvasFor, noCanvas, arrive, ownerId, workspaceLimit }: ToolContext,
) {
  registerWebhookTools(server, { ownerId, workspaceLimit, canvasFor, noCanvas, arrive, text, err })

  registerFolderTools(server, { ownerId, workspaceLimit, canvasFor, noCanvas, text, err })
}
