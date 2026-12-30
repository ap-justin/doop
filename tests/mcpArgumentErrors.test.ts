import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildMcpServer } from '../server/agents/mcp.ts'

let client: Client

beforeEach(async () => {
  const server = buildMcpServer('Test Owner', 'test-owner-id')
  client = new Client({ name: 'doop-argument-errors-test', version: '1.0.0' })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  await client.connect(clientTransport)
})

afterEach(() => client.close())

async function refusal(name: string, args?: Record<string, unknown>) {
  const result = await client.callTool({ name, arguments: args })
  expect(result.isError).toBe(true)
  return (result.content as { text: string }[])[0]!.text
}

describe('MCP calls with wrong argument names', () => {
  it('names old_str and new_str when edit_frame_html gets old_string and new_string', async () => {
    const text = await refusal('edit_frame_html', {
      frame_id: 'frame-1',
      old_string: 'private old markup',
      new_string: 'private new markup',
      agent_name: 'Tester',
    })

    expect(text).toContain('at old_str')
    expect(text).toContain('Unknown keys: old_string, new_string. edit_frame_html takes frame_id, old_str, new_str')
    expect(text).toContain('Call it with at least { frame_id, old_str, new_str')
    expect(text).not.toContain('private')
  })

  it('names component when get_component gets component_id', async () => {
    const text = await refusal('get_component', { canvas_id: 'canvas-1', component_id: 'Button' })

    expect(text).toContain('Unknown keys: component_id. get_component takes canvas_id, component')
    expect(text).toContain('Call it with at least { canvas_id, component }.')
  })

  it('names canvas_id when get_canvas gets canvasId', async () => {
    const text = await refusal('get_canvas', { canvasId: 'canvas-1' })

    expect(text).toContain('Unknown keys: canvasId. get_canvas takes canvas_id,')
    expect(text).toContain('Call it with at least { canvas_id }.')
  })

  it('names canvas_id when get_canvas gets no arguments', async () => {
    const text = await refusal('get_canvas')

    expect(text).not.toContain('Unknown keys')
    expect(text).toContain('get_canvas takes canvas_id,')
    expect(text).toContain('Call it with at least { canvas_id }.')
  })

  it('names every required key when only one of them is missing', async () => {
    const text = await refusal('get_component', { component: 'Button' })

    expect(text).not.toContain('Unknown keys')
    expect(text).toContain('Call it with at least { canvas_id, component }.')
  })

  it('leaves the message alone when only a value is wrong', async () => {
    const text = await refusal('get_canvas', { canvas_id: 'canvas-1', view: 'everything' })

    expect(text).toMatch(/at view$/)
  })

  it('still runs a valid call that carries an unknown key', async () => {
    const result = await client.callTool({
      name: 'get_guide',
      arguments: { topic: 'doop-instructions', canvasId: 'canvas-1' },
    })

    expect(result.isError).toBeFalsy()
  })
})
