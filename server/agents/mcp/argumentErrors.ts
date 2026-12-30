import type { McpServer, RegisteredTool } from '@modelcontextprotocol/sdk/server/mcp.js'
import { getObjectShape, safeParse } from '@modelcontextprotocol/sdk/server/zod-compat.js'

/** Tells a refused call which argument names to use when it sent an unknown one or left out a required
 *  one. The SDK checks arguments before any tool callback runs and reports only what is missing or wrong
 *  ("expected string, received undefined at component"), never the unknown name sent in its place, so
 *  its own check is wrapped here. That method is private in the SDK's types: an SDK release that renames
 *  it fails the typecheck here. */
export function explainArgumentNames(server: McpServer) {
  const validate = server['validateToolInput'].bind(server)
  server['validateToolInput'] = async (tool: RegisteredTool, args: unknown, toolName: string) => {
    try {
      return await validate(tool, args, toolName)
    } catch (error) {
      const hint = argumentNamesHint(tool, args, toolName)
      if (hint && error instanceof Error) error.message += `\n${hint}`
      throw error
    }
  }
}

/** Names keys only, never the values sent with them. Undefined when no key is unknown and no required
 *  one is missing, since then the SDK's message already points at the value to fix. It ends on the keys
 *  the schema always requires; some tools also need some of their optional keys, and their own errors
 *  say so. */
function argumentNamesHint(tool: RegisteredTool, args: unknown, toolName: string): string | undefined {
  const fields = getObjectShape(tool.inputSchema)
  if (!fields) return undefined
  const accepted = Object.keys(fields)
  const required = Object.entries(fields)
    .filter(([, field]) => !safeParse(field, undefined).success)
    .map(([key]) => key)
  const sent = Object.keys(args ?? {})
  const unknown = sent.filter((key) => !accepted.includes(key))
  if (!unknown.length && required.every((key) => sent.includes(key))) return undefined
  return [
    ...(unknown.length ? [`Unknown keys: ${unknown.join(', ')}.`] : []),
    `${toolName} takes ${accepted.join(', ')}.`,
    ...(required.length ? [`Call it with at least { ${required.join(', ')} }.`] : []),
  ].join(' ')
}
