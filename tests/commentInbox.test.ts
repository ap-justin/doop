import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { drizzle as pgliteDrizzle } from 'drizzle-orm/pglite'
import { and, eq } from 'drizzle-orm'
import { db } from '../server/db/index.ts'
import * as t from '../server/db/schema.ts'
import * as actions from '../server/actions.ts'
import { store } from '../server/store.ts'
import { buildMcpServer, mcpAgentKey } from '../server/mcp.ts'
import type { AgentKeyScope } from '../server/agentKeys.ts'

vi.mock('../server/accessReads.ts', () => import('./memoryAccess.ts'))
vi.mock('../server/db/index.ts', async () => {
  const { PGlite } = await import('@electric-sql/pglite')
  const { drizzle } = await import('drizzle-orm/pglite')
  const schema = await import('../server/db/schema.ts')
  return { db: drizzle(new PGlite(), { schema }) }
})

const ids = ['c-watch', 'c-mentions', 'c-other']
const read = (patch: Partial<Parameters<typeof actions.commentInbox>[0]> = {}) =>
  actions.commentInbox({ agentKey: 'key-a', agentName: 'Nora', canvasIds: ids, ...patch })

async function note(
  id: string,
  canvasId: string,
  text: string,
  at: number,
  extra: Partial<typeof t.comments.$inferInsert> = {},
) {
  await db.insert(t.comments).values({ id, canvasId, fromName: 'Ada', text, at, snippet: '  <h1>Hi</h1>  ', ...extra })
}

beforeAll(async () => {
  const { migrate } = await import('drizzle-orm/pglite/migrator')
  await migrate(db as unknown as ReturnType<typeof pgliteDrizzle>, { migrationsFolder: 'server/db/migrations' })
  const all = [...ids, 'c-private']
  await db.insert(t.canvases).values(
    all.map((id) => ({
      id,
      name: `Canvas ${id}`,
      ownerId: id === 'c-private' ? 'owner-b' : 'owner-a',
      pages: [{ id: 'p1', name: 'Main page' }],
      createdAt: 1,
      updatedAt: 1,
    })),
  )
  await db.insert(t.frames).values({
    id: 'f1',
    canvasId: 'c-watch',
    name: 'Hero frame',
    html: '<h1>Hi</h1>',
    x: 0,
    y: 0,
    width: 100,
    height: 100,
    createdAt: 1,
    updatedAt: 1,
    updatedBy: 'Ada',
  })
  for (const id of all)
    store.canvases.set(id, {
      id,
      name: `Canvas ${id}`,
      ownerId: id === 'c-private' ? 'owner-b' : 'owner-a',
      pages: [{ id: 'p1', name: 'Main page' }],
      frames: [],
      createdAt: 1,
      updatedAt: 1,
    })
})

beforeEach(async () => {
  await db.delete(t.comments)
  await db.delete(t.commentWatches)
})

describe('commentInbox', () => {
  it('returns a watched canvas’s open comments oldest first with anchors', async () => {
    await actions.watchCanvas('c-watch', 'key-a')
    await note('later', 'c-watch', 'Canvas note', 20, { pageId: 'p1', x: 1, y: 2 })
    await note('first', 'c-watch', 'Frame note', 10, { frameId: 'f1', elementId: 'hero' })
    const items = await read()
    expect(items.map((item) => item.id)).toEqual(['first', 'later'])
    expect(items[0]).toMatchObject({
      canvasId: 'c-watch',
      canvasName: 'Canvas c-watch',
      frameId: 'f1',
      frameName: 'Hero frame',
      elementId: 'hero',
      snippet: '<h1>Hi</h1>',
      author: 'Ada',
      why: 'watch',
      parentId: null,
    })
    expect(items[1]?.page).toEqual({ id: 'p1', name: 'Main page' })
    expect((await read({ limit: 1 })).map((item) => item.id)).toEqual(['first'])
  })

  it('finds @name and @Doop mentions without a watch, with exact boundaries', async () => {
    await note('named', 'c-mentions', 'Please @nora, review this', 1)
    await note('role', 'c-mentions', '@dOOP review this too', 2)
    await note('longer', 'c-mentions', '@Norah is another agent', 3)
    await note('word', 'c-mentions', '@Nora_extra is another agent', 4)
    await note('plain', 'c-mentions', 'No addressee', 5)
    expect((await read()).map((item) => item.id)).toEqual(['named', 'role'])
    expect((await read({ agentName: 'Other', agentKey: 'key-other' })).map((item) => item.id)).toEqual(['role'])
    expect(actions.commentMentionsAgent('Hi @Nora.', ' Nora ')).toBe(true)
    expect(actions.commentMentionsAgent('@Nora2', 'Nora')).toBe(false)
  })

  it('omits resolved comments by default and includes them on request', async () => {
    await note('done', 'c-mentions', '@Nora finished', 1, { resolvedAt: 2, resolvedBy: 'Ada' })
    expect(await read()).toEqual([])
    expect((await read({ includeResolved: true })).map((item) => item.id)).toEqual(['done'])
  })

  it('leaves out threads the agent answered and comments it authored', async () => {
    await note('root', 'c-mentions', '@Nora help', 1)
    await note('reply', 'c-mentions', 'On it', 2, { parentId: 'root', fromName: 'nora', snippet: '' })
    await note('mine', 'c-mentions', '@Nora my own note', 3, { fromName: 'Nora' })
    expect(await read()).toEqual([])
    expect(await read({ includeResolved: true })).toEqual([])
  })

  it('keeps same-named agents’ watches separate and removes a watch', async () => {
    await actions.watchCanvas('c-watch', 'key-a')
    await actions.watchCanvas('c-mentions', 'key-b')
    await note('a', 'c-watch', 'For account A', 1)
    await note('b', 'c-mentions', 'For account B', 2)
    expect((await read()).map((item) => item.id)).toEqual(['a'])
    expect((await read({ agentKey: 'key-b' })).map((item) => item.id)).toEqual(['b'])
    await actions.watchCanvas('c-watch', 'key-a', false)
    expect(await read()).toEqual([])
    expect((await read({ agentKey: 'key-b' })).map((item) => item.id)).toEqual(['b'])
  })

  it('narrows the answer to canvas_ids', async () => {
    await actions.watchCanvas('c-watch', 'key-a')
    await actions.watchCanvas('c-other', 'key-a')
    await note('watched', 'c-watch', 'One', 1)
    await note('other', 'c-other', 'Two', 2)
    expect((await read({ canvasIds: ['c-other'] })).map((item) => item.id)).toEqual(['other'])
    expect(await read({ canvasIds: [] })).toEqual([])
  })
})

async function connect(ownerId = 'owner-a', scope: AgentKeyScope = 'full') {
  const server = buildMcpServer('Owner', ownerId, 'test', scope)
  const client = new Client({ name: 'inbox-test', version: '1.0.0' })
  const [a, b] = InMemoryTransport.createLinkedPair()
  await server.connect(b)
  await client.connect(a)
  return {
    client,
    close: async () => {
      await client.close()
      await server.close()
    },
    call: async (name: string, args: Record<string, unknown>) => {
      const result = await client.callTool({ name, arguments: args })
      const raw = (result.content as { text?: string }[]).map((part) => part.text ?? '').join('\n')
      const isError = 'isError' in result && result.isError === true
      try {
        return { ...result, isError, parsed: JSON.parse(raw) as unknown }
      } catch {
        return { ...result, isError, parsed: raw }
      }
    },
  }
}

describe('comment inbox MCP tools', () => {
  it('create_canvas watches for its caller', async () => {
    const { call, close } = await connect()
    let canvasId = ''
    try {
      const created = await call('create_canvas', { name: 'Inbox created', agent_name: ' Nora ' })
      const body = created.parsed as { id: string; note: string }
      canvasId = body.id
      expect(body.note).toContain('get_comment_inbox')
      const key = mcpAgentKey('owner-a', 'Nora')
      const rows = await db
        .select()
        .from(t.commentWatches)
        .where(and(eq(t.commentWatches.canvasId, canvasId), eq(t.commentWatches.agentKey, key)))
      expect(rows).toHaveLength(1)
      await note('new-comment', canvasId, 'Open request', 1, { pageId: 'p1' })
      const inbox = await call('get_comment_inbox', { agent_name: 'Nora', canvas_ids: [canvasId] })
      expect((inbox.parsed as { id: string }[]).map((item) => item.id)).toEqual(['new-comment'])
    } finally {
      if (canvasId) store.canvases.delete(canvasId)
      await close()
    }
  })

  it('narrows canvas_ids and never reads or watches an inaccessible canvas', async () => {
    const key = mcpAgentKey('owner-a', 'Nora')
    await actions.watchCanvas('c-private', key)
    await note('private', 'c-private', '@Nora secret', 1)
    await note('other', 'c-other', '@Nora other', 2)
    await note('watched', 'c-watch', '@Nora watched', 3)
    const { call, close } = await connect()
    try {
      const all = await call('get_comment_inbox', { agent_name: 'Nora' })
      expect((all.parsed as { id: string }[]).map((item) => item.id)).toEqual(['other', 'watched'])
      const narrowed = await call('get_comment_inbox', { agent_name: 'Nora', canvas_ids: ['c-other', 'c-private'] })
      expect((narrowed.parsed as { id: string }[]).map((item) => item.id)).toEqual(['other'])
      const denied = await call('watch_canvas', { canvas_id: 'c-private', agent_name: 'Blocked' })
      expect(denied.isError).toBe(true)
      const blockedKey = mcpAgentKey('owner-a', 'Blocked')
      expect(await db.select().from(t.commentWatches).where(eq(t.commentWatches.agentKey, blockedKey))).toEqual([])
    } finally {
      await close()
    }
  })

  it('allows both tools with a comment-scoped key and watch false stops items', async () => {
    await note('for-pm', 'c-watch', 'Review this', 1)
    const { client, call, close } = await connect('owner-a', 'comment')
    try {
      const tools = (await client.listTools()).tools
      expect(tools.find((tool) => tool.name === 'get_comment_inbox')?.annotations?.readOnlyHint).toBe(true)
      expect(tools.find((tool) => tool.name === 'watch_canvas')?.inputSchema.required).toEqual(
        expect.arrayContaining(['canvas_id', 'agent_name']),
      )
      for (let i = 0; i < 2; i++) {
        expect((await call('watch_canvas', { canvas_id: 'c-watch', agent_name: 'PM' })).isError).toBeFalsy()
      }
      expect((await call('get_comment_inbox', { agent_name: 'PM' })).parsed as { id: string }[]).toHaveLength(1)
      expect((await call('watch_canvas', { canvas_id: 'c-watch', agent_name: 'PM', watch: false })).isError).toBeFalsy()
      expect((await call('get_comment_inbox', { agent_name: 'PM' })).parsed).toEqual([])
    } finally {
      await close()
    }
  })
})
