import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { err } from './responses.ts'

/** The only tools a `comment`-scoped agent key may call: read a canvas, its
 *  components, renders and exports, the style guides, tokens and references a review is judged against, and take
 *  part in its comment threads. Everything else is refused before it runs. */
export const COMMENT_SCOPE_TOOLS: ReadonlySet<string> = new Set([
  'list_canvases',
  'get_canvas',
  'get_comments',
  'get_comment_inbox',
  'watch_canvas',
  'get_frame',
  'get_frame_screenshot',
  'inspect_frame',
  'export_frame',
  'export_layer',
  'list_components',
  'get_component',
  'get_component_preview',
  'list_frame_versions',
  'get_prototype',
  'list_guidelines',
  'get_guidelines',
  'get_tokens',
  'get_reference',
  'get_profile',
  'get_guide',
  'reply_to_comment',
  'resolve_comment',
])

/** Leads get_guide for a `comment` key, whose guide otherwise describes a
 *  design workflow it cannot carry out. */
export const COMMENT_SCOPE_GUIDE_NOTE = `This connection uses a read-and-comment agent key. You can read canvases, frames, components, screenshots, inspections, exports, style guides, tokens and references. Use watch_canvas and get_comment_inbox to follow comments. You can also reply to or resolve threads with comment access. Every tool that creates or changes anything else returns an error, so leave design changes to the people on the canvas and say what you would change in a comment reply instead.

`

/** Wraps server.registerTool so every tool registered after this call and
 *  outside COMMENT_SCOPE_TOOLS gets a handler that refuses; call it before the
 *  first registration. The SDK's own enable/disable would hide a tool but
 *  answer a call with a protocol error that says nothing about why, so the
 *  tool stays listed and the refusal explains the key's limit. */
export function limitToComments(server: McpServer) {
  const register = server.registerTool.bind(server) as (name: string, config: unknown, cb: unknown) => unknown
  const limited = (name: string, config: unknown, cb: unknown) =>
    register(
      name,
      config,
      COMMENT_SCOPE_TOOLS.has(name)
        ? cb
        : () => err(`this agent key is limited to reading and comments, so ${name} is not available to it`),
    )
  server.registerTool = limited as unknown as typeof server.registerTool
}
