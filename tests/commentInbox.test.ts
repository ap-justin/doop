import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { drizzle as pgliteDrizzle } from 'drizzle-orm/pglite'
import { and, eq } from 'drizzle-orm'
import { db } from '../server/db/index.ts'
import * as t from '../server/db/schema.ts'
import * as actions from '../server/canvas/actions.ts'
import { store } from '../server/canvas/store.ts'
import { buildMcpServer, mcpAgentKey } from '../server/agents/mcp.ts'
import type { AgentKeyScope } from '../server/accounts/agentKeys.ts'
import * as persist from '../server/db/persist.ts'
import { purgeUserData } from '../server/accounts/accountDeletion.ts'

vi.mock('../server/workspaces/accessReads.ts', () => import('./memoryAccess.ts'))
vi.mock('../server/integrations/slack/jobs.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../server/integrations/slack/jobs.ts')>()),
  disconnectAgent: vi.fn(),
}))
vi.mock('../server/integrations/linear/jobs.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../server/integrations/linear/jobs.ts')>()),
  disconnectAgent: vi.fn(),
}))
vi.mock('../server/db/index.ts', async () => {
  const { PGlite } = await import('@electric-sql/pglite')
  const { drizzle } = await import('drizzle-orm/pglite')
  const schema = await import('../server/db/schema.ts')
  return { db: drizzle(new PGlite(), { schema }) }
})

const ids = ['c-watch', 'c-mentions', 'c-other']
const read = (patch: Partial<Parameters<typeof actions.commentInbox>[0]> = {}) =>
  actions.commentInbox({ agentKey: 'key-a', agentName: 'Robin', ownerId: 'owner-a', canvasIds: ids, ...patch })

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
  const all = [...ids, 'c-private', 'c-doomed', ...Array.from({ length: 10 }, (_, i) => `bulk-${i}`)]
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
    await actions.watchCanvas('c-watch', 'key-a', 'owner-a')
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
    await note('named', 'c-mentions', 'Please @robin, review this', 1)
    await note('role', 'c-mentions', '@dOOP review this too', 2)
    await note('accent', 'c-mentions', '@Robiné is another agent', 3)
    await note('longer', 'c-mentions', '@Robinette is another agent', 3)
    await note('word', 'c-mentions', '@Robin_extra is another agent', 4)
    await note('plain', 'c-mentions', 'No addressee', 5)
    expect((await read()).map((item) => item.id)).toEqual(['named', 'role'])
    expect((await read({ agentName: 'Other', agentKey: 'key-other' })).map((item) => item.id)).toEqual(['role'])
    expect(actions.commentMentionsAgent('Hi @Robin.', ' Robin ')).toBe(true)
    expect(actions.commentMentionsAgent('@Robin2', 'Robin')).toBe(false)
  })

  it('treats a backslash in a name literally', async () => {
    await note('slash', 'c-watch', '@A\\ check this', 1)
    expect(await read({ agentName: 'A\\' })).toMatchObject([{ id: 'slash' }])
  })

  it('omits resolved comments by default and includes them on request', async () => {
    await note('done', 'c-mentions', '@Robin finished', 1, { resolvedAt: 2, resolvedBy: 'Ada' })
    expect(await read()).toEqual([])
    expect(await read({ includeResolved: true })).toEqual([
      expect.objectContaining({ id: 'done', resolvedAt: 2, resolvedBy: 'Ada' }),
    ])
  })

  it('drops a watched comment once it is resolved or the agent replied', async () => {
    await actions.watchCanvas('c-watch', 'key-a', 'owner-a')
    await note('resolved', 'c-watch', 'Fixed already', 1, { resolvedAt: 2, resolvedBy: 'Ada' })
    await note('answered', 'c-watch', 'Make it blue', 3)
    await note('answer', 'c-watch', 'Done', 4, { parentId: 'answered', fromName: 'Robin', fromUserId: 'owner-a' })
    await note('follow', 'c-watch', '@Robin follow-up', 5, { parentId: 'answered' })
    await note('open', 'c-watch', 'Make it red', 5)
    expect((await read()).map((item) => item.id)).toEqual(['open'])
    expect((await read({ includeResolved: true })).map((item) => item.id)).toEqual(['resolved', 'open'])
  })

  it('says which agent already claimed a comment and whether it gave up', async () => {
    await note('taken', 'c-mentions', '@Doop make it bigger', 1, {
      forAgent: true,
      claimedBy: 'Doop Agent',
      targetAgent: 'Doop Agent',
      claimedAt: 2,
    })
    await note('failed', 'c-mentions', '@Doop make it round', 3, {
      forAgent: true,
      claimedBy: 'Doop Agent',
      claimedAt: 4,
      failedAt: 5,
    })
    await note('free', 'c-mentions', '@Doop make it smaller', 6)
    expect(await read()).toEqual([
      expect.objectContaining({
        id: 'taken',
        addressedTo: 'Doop Agent',
        claimedBy: 'Doop Agent',
        claimedAt: 2,
        failedAt: null,
      }),
      expect.objectContaining({ id: 'failed', claimedBy: 'Doop Agent', failedAt: 5 }),
      expect.objectContaining({
        id: 'free',
        resolvedBy: null,
        resolvedAt: null,
        addressedTo: null,
        claimedBy: null,
        claimedAt: null,
        failedAt: null,
      }),
    ])
  })

  it('leaves out threads the agent answered and comments it authored', async () => {
    await note('root', 'c-mentions', '@Robin help', 1)
    await note('reply', 'c-mentions', 'On it', 2, {
      parentId: 'root',
      fromName: 'robin',
      fromUserId: 'owner-a',
      snippet: '',
    })
    await note('mine', 'c-mentions', '@Robin my own note', 3, { fromName: 'Robin', fromUserId: 'owner-a' })
    expect(await read()).toEqual([])
    expect(await read({ includeResolved: true })).toEqual([])
  })

  it('keeps same-named agents on different accounts from answering for each other', async () => {
    await note('a-root', 'c-mentions', '@Robin account A', 1)
    await note('a-reply', 'c-mentions', 'A is on it', 2, {
      parentId: 'a-root',
      fromName: 'Robin',
      fromUserId: 'owner-a',
    })
    await note('b-root', 'c-mentions', '@Robin account B', 3)
    await note('b-reply', 'c-mentions', 'B is on it', 4, {
      parentId: 'b-root',
      fromName: 'robin',
      fromUserId: 'owner-b',
    })
    await note('a-own', 'c-mentions', '@Robin own A', 5, { fromName: 'Robin', fromUserId: 'owner-a' })
    await note('b-own', 'c-mentions', '@Robin own B', 6, { fromName: 'robin', fromUserId: 'owner-b' })
    expect((await read()).map((item) => item.id)).toEqual(['b-root', 'b-own'])
    expect((await read({ agentKey: 'key-b', ownerId: 'owner-b' })).map((item) => item.id)).toEqual(['a-root', 'a-own'])
  })

  it('does not attribute accountless comments to a same-named caller', async () => {
    await note('legacy-root', 'c-mentions', '@Robin legacy', 1)
    await note('legacy-reply', 'c-mentions', 'Unknown account reply', 2, {
      parentId: 'legacy-root',
      fromName: 'Robin',
    })
    await note('legacy-own', 'c-mentions', '@Robin unknown account', 3, { fromName: 'Robin' })
    expect((await read()).map((item) => item.id)).toEqual(['legacy-root', 'legacy-own'])
  })

  it('keeps same-named agents’ watches separate and removes a watch', async () => {
    await actions.watchCanvas('c-watch', 'key-a', 'owner-a')
    await actions.watchCanvas('c-mentions', 'key-b', 'owner-b')
    await note('a', 'c-watch', 'For account A', 1)
    await note('b', 'c-mentions', 'For account B', 2)
    expect((await read()).map((item) => item.id)).toEqual(['a'])
    expect((await read({ agentKey: 'key-b', ownerId: 'owner-b' })).map((item) => item.id)).toEqual(['b'])
    await actions.watchCanvas('c-watch', 'key-a', 'owner-a', false)
    expect(await read()).toEqual([])
    expect((await read({ agentKey: 'key-b', ownerId: 'owner-b' })).map((item) => item.id)).toEqual(['b'])
  })

  it('narrows the answer to canvas_ids', async () => {
    await actions.watchCanvas('c-watch', 'key-a', 'owner-a')
    await actions.watchCanvas('c-other', 'key-a', 'owner-a')
    await note('watched', 'c-watch', 'One', 1)
    await note('other', 'c-other', 'Two', 2)
    expect((await read({ canvasIds: ['c-other'] })).map((item) => item.id)).toEqual(['other'])
    expect(await read({ canvasIds: [] })).toEqual([])
  })

  it('returns a watched mention once, with mention taking precedence', async () => {
    await actions.watchCanvas('c-watch', 'key-a', 'owner-a')
    await note('both', 'c-watch', '@Robin this is watched too', 1)
    expect(await read()).toEqual([expect.objectContaining({ id: 'both', why: 'mention' })])
  })

  it('leaves out a thread when its root is outside the retained comments', async () => {
    await note('old', 'c-watch', '@Robin old', 1)
    await note('orphan', 'c-watch', '@Robin follow-up', 2, { parentId: 'old' })
    await note('current', 'c-watch', '@Robin open', 3)
    await note('child', 'c-watch', '@Robin more', 4, { parentId: 'current' })
    await db.insert(t.comments).values(
      Array.from({ length: 97 }, (_, i) => ({
        id: 'other-' + i,
        canvasId: 'c-watch',
        text: 'other',
        at: i + 5,
        fromName: 'Ada',
        snippet: '',
      })),
    )
    expect((await persist.readComments('c-watch')).at(-1)?.id).toBe('orphan')
    expect(await read()).toMatchObject([{ id: 'current' }, { id: 'child', parentId: 'current' }])
  })

  it('pages across equal timestamps and stops after ten batches of near misses', async () => {
    const canvases = Array.from({ length: 10 }, (_, i) => 'bulk-' + i)
    const rows = canvases.flatMap((canvasId, i) =>
      Array.from({ length: 100 }, (_, j) => ({
        id: 'item-' + String(j).padStart(2, '0') + '-' + i,
        canvasId,
        text: '@Robinette',
        at: j,
        fromName: 'Ada',
        snippet: '',
      })),
    )
    await db.insert(t.comments).values(rows)
    await note('late', 'c-watch', '@Robin actual request', 101)
    const canvasIds = [...canvases, 'c-watch']
    expect(await read({ canvasIds, limit: 1 })).toEqual([])
    await db.delete(t.comments).where(eq(t.comments.id, 'item-00-0'))
    expect(await read({ canvasIds, limit: 1 })).toMatchObject([{ id: 'late' }])
    for (const canvas of canvases) await actions.watchCanvas(canvas, 'key-a', 'owner-a')
    const expected = rows
      .map((r) => r.id)
      .sort()
      .slice(1, 251)
    expect((await read({ canvasIds, limit: 250 })).map((r) => r.id)).toEqual(expected)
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
      const created = await call('create_canvas', { name: 'Inbox created', agent_name: ' Robin ' })
      const body = created.parsed as { id: string; note: string }
      canvasId = body.id
      expect(body.note).toContain('get_comment_inbox')
      const key = mcpAgentKey('owner-a', 'Robin')
      const rows = await db
        .select()
        .from(t.commentWatches)
        .where(and(eq(t.commentWatches.canvasId, canvasId), eq(t.commentWatches.agentKey, key)))
      expect(rows).toMatchObject([{ ownerId: 'owner-a' }])
      await note('new-comment', canvasId, 'Open request', 1, { pageId: 'p1' })
      const inbox = await call('get_comment_inbox', { agent_name: 'Robin', canvas_ids: [canvasId] })
      expect((inbox.parsed as { id: string }[]).map((item) => item.id)).toEqual(['new-comment'])
    } finally {
      if (canvasId) await actions.deleteCanvas(canvasId)
      await close()
    }
  })

  it.each([undefined, '', '   '])(
    'create_canvas without an agent name (%j) writes no watch and says so',
    async (agent_name) => {
      const { call, close } = await connect()
      let canvasId = ''
      try {
        const body = (await call('create_canvas', { name: 'Unnamed caller', agent_name })).parsed as {
          id: string
          note: string
        }
        canvasId = body.id
        expect(body.note).toContain('call watch_canvas')
        expect(await db.select().from(t.commentWatches)).toEqual([])
      } finally {
        if (canvasId) await actions.deleteCanvas(canvasId)
        await close()
      }
    },
  )

  it('reads a watched share-link canvas without canvas_ids until the link closes', async () => {
    const shared = store.getCanvas('c-private')!
    shared.linkAccess = 'view'
    await note('linked', 'c-private', 'Seen through the link', 1)
    const { call, close } = await connect()
    const inbox = async () =>
      ((await call('get_comment_inbox', { agent_name: 'Robin' })).parsed as { id: string }[]).map((item) => item.id)
    try {
      expect(await inbox()).toEqual([])
      expect((await call('watch_canvas', { canvas_id: 'c-private', agent_name: 'Robin' })).isError).toBe(false)
      expect(await inbox()).toEqual(['linked'])
      shared.linkAccess = 'none'
      expect(await inbox()).toEqual([])
    } finally {
      delete shared.linkAccess
      await close()
    }
  })

  it('reads a watched share-link canvas that has left memory', async () => {
    const shared = store.getCanvas('c-private')!
    await db.update(t.canvases).set({ linkAccess: 'view' }).where(eq(t.canvases.id, 'c-private'))
    await note('linked', 'c-private', 'Seen through the link', 1)
    const { call, close } = await connect()
    try {
      shared.linkAccess = 'view'
      expect((await call('watch_canvas', { canvas_id: 'c-private', agent_name: 'Robin' })).isError).toBe(false)
      store.canvases.delete('c-private')
      expect((await call('get_comment_inbox', { agent_name: 'Robin' })).parsed).toMatchObject([{ id: 'linked' }])
    } finally {
      await db.update(t.canvases).set({ linkAccess: null }).where(eq(t.canvases.id, 'c-private'))
      delete shared.linkAccess
      store.canvases.set('c-private', shared)
      await close()
    }
  })

  it('separates watches by account and exact agent name', async () => {
    const shared = store.getCanvas('c-watch')!
    shared.linkAccess = 'view'
    const a = await connect()
    const b = await connect('owner-b')
    const args = { agent_name: 'PM', canvas_id: shared.id }
    try {
      await note('shared', shared.id, 'Review', 1)
      expect((await a.call('watch_canvas', args)).isError).toBe(false)
      expect((await b.call('watch_canvas', { ...args, watch: false })).isError).toBe(false)
      const query = { agent_name: 'PM', canvas_ids: [shared.id] }
      expect((await b.call('get_comment_inbox', query)).parsed).toEqual([])
      expect((await a.call('get_comment_inbox', { ...query, agent_name: 'pm' })).parsed).toEqual([])
      expect((await a.call('get_comment_inbox', query)).parsed).toMatchObject([{ id: 'shared' }])
    } finally {
      delete shared.linkAccess
      await a.close()
      await b.close()
    }
  })

  it('returns 50 open items by default and honors include_resolved and limit through MCP', async () => {
    await note('done', 'c-watch', 'Fixed', 1, { resolvedAt: 2, resolvedBy: 'Ada' })
    const open = Array.from({ length: 51 }, (_, i) => ({
      id: 'open-' + i,
      canvasId: 'c-watch',
      fromName: 'Ada',
      text: 'Review',
      at: i + 3,
      snippet: '',
    }))
    await db.insert(t.comments).values(open)
    const { call, close } = await connect()
    try {
      await call('watch_canvas', { canvas_id: 'c-watch', agent_name: 'Robin' })
      const query = { agent_name: 'Robin', canvas_ids: ['c-watch'] }
      const inbox = await call('get_comment_inbox', query)
      expect(inbox.parsed).toMatchObject(open.slice(0, 50).map(({ id }) => ({ id })))
      const options = { ...query, include_resolved: true, limit: 1 }
      const first = await call('get_comment_inbox', options)
      expect(first.parsed).toMatchObject([{ id: 'done', text: 'Fixed', at: 1, resolvedAt: 2, resolvedBy: 'Ada' }])
      expect((await call('get_comment_inbox', options)).parsed).toEqual(first.parsed)
    } finally {
      await close()
    }
  })

  it('narrows canvas_ids and never reads or watches an inaccessible canvas', async () => {
    const key = mcpAgentKey('owner-a', 'Robin')
    await actions.watchCanvas('c-private', key, 'owner-a')
    await note('private', 'c-private', '@Robin secret', 1)
    await note('other', 'c-other', '@Robin other', 2)
    await note('watched', 'c-watch', '@Robin watched', 3)
    const { call, close } = await connect()
    try {
      const tooMany = await call('get_comment_inbox', {
        agent_name: 'Robin',
        canvas_ids: Array.from({ length: 101 }, (_, i) => String(i)),
      })
      expect(tooMany.isError).toBe(true)
      const all = await call('get_comment_inbox', { agent_name: 'Robin' })
      expect((all.parsed as { id: string }[]).map((item) => item.id)).toEqual(['other', 'watched'])
      const narrowed = await call('get_comment_inbox', { agent_name: 'Robin', canvas_ids: ['c-other', 'c-private'] })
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
      expect(await db.select().from(t.commentWatches)).toMatchObject([{ ownerId: 'owner-a' }])
      expect((await call('get_comment_inbox', { agent_name: 'PM' })).parsed as { id: string }[]).toHaveLength(1)
      expect((await call('watch_canvas', { canvas_id: 'c-watch', agent_name: 'PM', watch: false })).isError).toBeFalsy()
      expect((await call('get_comment_inbox', { agent_name: 'PM' })).parsed).toEqual([])
    } finally {
      await close()
    }
  })
})

it('purges an account’s watches from canvases that survive account deletion', async () => {
  await actions.watchCanvas('c-other', 'leaving-key', 'owner-leaving')
  await actions.watchCanvas('c-other', 'staying-key', 'owner-staying')
  await purgeUserData('owner-leaving')
  expect(await db.select().from(t.commentWatches)).toMatchObject([{ ownerId: 'owner-staying' }])
})

it('purges watches with their canvas', async () => {
  await actions.watchCanvas('c-doomed', 'key-a', 'owner-a')
  expect(await actions.deleteCanvas('c-doomed')).toBe(true)
  await persist.settleWrites((id) => store.getFrame(id))
  expect(await db.select().from(t.commentWatches).where(eq(t.commentWatches.canvasId, 'c-doomed'))).toEqual([])
})
