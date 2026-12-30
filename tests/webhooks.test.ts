import { createHmac } from 'node:crypto'
import type { PGlite } from '@electric-sql/pglite'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { stubEnv, unstubAllEnvs } from './envStub.ts'
import { MAX_AGENT_WEBHOOKS_PER_CANVAS } from '../shared/webhooks.ts'
import { InputError } from '../server/http/inputError.ts'
import { NotSaved } from '../server/db/writes/notSaved.ts'
import type { Canvas, ElementComment, Frame } from '../shared/types.ts'
import { addPeople } from './support/people.ts'

/* The hooks are rows of an embedded Postgres. What leaves the process — DNS and HTTP — is stubbed per test. */
const mocks = vi.hoisted(() => ({
  lookup: vi.fn(async (_host: string, _opts: unknown) => [{ address: '93.184.216.34', family: 4 }]),
  fetch: vi.fn(),
  access: vi.fn((_userId: string, _canvas: unknown) => true),
  aliceIn: new Set<string>(),
}))
vi.mock('node:dns/promises', () => ({ lookup: mocks.lookup }))
const database = vi.hoisted(() => ({ client: undefined as unknown as PGlite }))
vi.mock('../server/db/index.ts', async (original) => {
  const { migratedPglite } = await import('./support/pgliteSnapshot.ts')
  const { drizzle } = await import('drizzle-orm/pglite')
  database.client = await migratedPglite()
  return { ...(await original<object>()), db: drizzle(database.client) }
})
vi.mock('../server/workspaces/access.ts', () => ({
  hasDurableCanvasAccess: mocks.access,
  durableHolders: async (ids: string[], canvas: unknown) => ids.filter((id) => mocks.access(id, canvas)),
}))
vi.mock('../server/canvas/store.ts', () => ({
  store: {
    getCanvas: (id: string) => CANVASES.find((c) => c.id === id),
    canvasIfLoaded: (id: string) => CANVASES.find((c) => c.id === id),
    open: async (id: string) => CANVASES.find((c) => c.id === id),
  },
}))
/* alice belongs to Alpha and Beta (until a test has her leave); Gamma is someone else's */
vi.mock('../server/workspaces/workspaces.ts', () => ({
  getWorkspace: async (id: string) => WORKSPACES[id],
  workspaceNames: async (ids: readonly string[]) =>
    new Map(ids.flatMap((id) => (WORKSPACES[id] ? [[id, WORKSPACES[id]!.name] as const] : []))),
}))
vi.mock('../server/workspaces/workspaceMembers.ts', () => ({
  isWorkspaceMember: async (id: string, userId?: string) => userId === 'alice' && mocks.aliceIn.has(id),
  workspaceRolesOf: async (userId: string) =>
    userId === 'alice' ? new Map([...mocks.aliceIn].map((id) => [id, 'member' as const])) : new Map(),
}))

const WORKSPACES: Record<string, { id: string; name: string }> = {
  'ws-a': { id: 'ws-a', name: 'Alpha' },
  'ws-b': { id: 'ws-b', name: 'Beta' },
  'ws-c': { id: 'ws-c', name: 'Gamma' },
}
const CANVAS: Canvas = { id: 'c1', name: 'Landing', ownerId: 'alice', createdAt: 0, updatedAt: 0, frames: [] }
const IN_A: Canvas = { ...CANVAS, id: 'c-a', name: 'In Alpha', workspaceId: 'ws-a' }
const IN_B: Canvas = { ...CANVAS, id: 'c-b', name: 'In Beta', workspaceId: 'ws-b' }
const OTHER: Canvas = { id: 'c2', name: 'Pricing', ownerId: 'alice', createdAt: 0, updatedAt: 0, frames: [] }
const CANVASES = [CANVAS, IN_A, IN_B, OTHER]
const FRAME: Frame = {
  id: 'f1',
  canvasId: 'c1',
  name: 'Hero',
  html: '<h1>Hi</h1>',
  x: 10,
  y: 20,
  width: 300,
  height: 200,
  createdAt: 0,
  updatedAt: 0,
  updatedBy: 'alice',
}
const COMMENT: ElementComment = {
  id: 'cm1',
  canvasId: 'c1',
  frameId: 'f1',
  elementId: 'h1h1h1',
  snippet: '<h1>Hi</h1>',
  from: 'Alice',
  fromUserId: 'alice',
  text: 'Bigger?',
  at: 1,
}

const webhooks = await import('../server/integrations/webhooks.ts')

function ok(status = 200) {
  return { ok: status < 300, status, body: { cancel: async () => {} } }
}

beforeAll(async () => {
  await addPeople('alice', 'bob')
  for (const { id, name, ownerId } of [CANVAS, OTHER])
    await database.client.query(
      'insert into canvases (id, name, owner_id, created_at, updated_at) values ($1, $2, $3, 0, 0)',
      [id, name, ownerId],
    )
})

/** Until what an event or a retry set off is over: it takes a few queries, one after another. */
async function settled() {
  for (let i = 0; i < 12; i++) {
    await database.client.query('select 1')
    await new Promise((resolve) => setImmediate(resolve))
  }
}

/** Lets this much time pass, then what was due in it finish. */
async function pass(ms: number) {
  vi.advanceTimersByTime(ms)
  await settled()
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  vi.clearAllMocks()
  mocks.lookup.mockResolvedValue([{ address: '93.184.216.34', family: 4 }])
  mocks.access.mockReturnValue(true)
  mocks.fetch.mockResolvedValue(ok())
  mocks.aliceIn = new Set(['ws-a', 'ws-b'])
  vi.stubGlobal('fetch', mocks.fetch)
  unstubAllEnvs()
  await database.client.exec('delete from webhooks')
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

const register = (
  userId = 'alice',
  events: unknown = ['comment.created'],
  url = 'https://hooks.example.com/doop',
  workspaceIds?: unknown,
) => webhooks.createWebhook(userId, { url, events, workspaceIds })

describe('address screening', () => {
  it.each([
    ['127.0.0.1', true],
    ['10.1.2.3', true],
    ['172.16.0.1', true],
    ['172.32.0.1', false],
    ['192.168.1.1', true],
    ['169.254.169.254', true],
    ['100.64.0.1', true],
    ['0.0.0.0', true],
    ['::1', true],
    ['fd12::1', true],
    ['fe80::1', true],
    ['::ffff:10.0.0.1', true],
    ['::ffff:7f00:1', true],
    ['::ffff:a00:1', true],
    ['::ffff:5db8:d822', false],
    ['2606:4700::1', false],
    ['93.184.216.34', false],
    ['not-an-ip', true],
  ])('%s private: %s', (ip, expected) => {
    expect(webhooks.isPrivateAddress(ip)).toBe(expected)
  })

  it('refuses schemes, credentials and local names before any lookup', () => {
    expect(webhooks.urlProblem('ftp://x.example.com/')).toMatch(/https/)
    expect(webhooks.urlProblem('https://user:pw@x.example.com/')).toMatch(/credentials/)
    expect(webhooks.urlProblem('http://localhost:5678/hook')).toMatch(/private/)
    expect(webhooks.urlProblem('http://n8n.localhost/hook')).toMatch(/private/)
    expect(webhooks.urlProblem('http://127.0.0.1/')).toMatch(/private/)
    expect(webhooks.urlProblem('http://[::1]/')).toMatch(/private/)
    /* the URL parser spells a mapped IPv4 in hex — the form the screen must catch */
    expect(new URL('http://[::ffff:127.0.0.1]/').hostname).toBe('[::ffff:7f00:1]')
    expect(webhooks.urlProblem('http://[::ffff:127.0.0.1]/')).toMatch(/private/)
    expect(webhooks.urlProblem('http://[::ffff:7f00:1]/')).toMatch(/private/)
    expect(webhooks.urlProblem('http://2130706433/')).toMatch(/private/)
    expect(webhooks.urlProblem('nope')).toMatch(/valid URL/)
    expect(webhooks.urlProblem('https://hooks.example.com/doop')).toBeNull()
  })

  it('refuses a public name that resolves inward, and a name that does not resolve', async () => {
    mocks.lookup.mockResolvedValueOnce([{ address: '10.0.0.5', family: 4 }])
    expect(await webhooks.targetProblem('https://evil.example.com/')).toMatch(/private/)
    mocks.lookup.mockRejectedValueOnce(new Error('ENOTFOUND'))
    expect(await webhooks.targetProblem('https://gone.example.com/')).toMatch(/resolve/)
    expect(await webhooks.targetProblem('https://hooks.example.com/')).toBeNull()
  })

  it('lets the operator allow private targets', async () => {
    stubEnv('WEBHOOK_ALLOW_PRIVATE_URLS', 'true')
    expect(webhooks.urlProblem('http://n8n:5678/webhook/doop')).toBeNull()
    expect(await webhooks.targetProblem('http://localhost:5678/hook')).toBeNull()
    expect(mocks.lookup).not.toHaveBeenCalled()
  })
})

describe('registry', () => {
  it('mints a secret once and never lists it', async () => {
    const { info, secret } = await register()
    expect(secret).toMatch(/^whsec_/)
    expect(info).not.toHaveProperty('secret')
    expect(info).not.toHaveProperty('userId')
    expect(await webhooks.listWebhooks('alice')).toEqual([info])
    expect(await webhooks.listWebhooks('bob')).toEqual([])
  })

  it('rejects bad input as a user error', async () => {
    await expect(register('alice', [])).rejects.toBeInstanceOf(InputError)
    await expect(register('alice', ['no.such.event'])).rejects.toThrow(/at least one event/)
    await expect(register('alice', ['comment.created'], 'http://localhost/')).rejects.toThrow(/private/)
  })

  it('caps the number of hooks per account, also under concurrent requests', async () => {
    const results = await Promise.allSettled(Array.from({ length: webhooks.MAX_WEBHOOKS + 3 }, () => register()))
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(webhooks.MAX_WEBHOOKS)
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(3)
    expect(await webhooks.listWebhooks('alice')).toHaveLength(webhooks.MAX_WEBHOOKS)
    await expect(register()).rejects.toThrow(/remove one/)
  })

  it('answers from the rows in Postgres, and sends by them', async () => {
    const { info } = await register()
    await database.client.query(`update webhooks set url = 'https://moved.example.com/' where id = $1`, [info.id])
    expect(await webhooks.listWebhooks('alice')).toEqual([{ ...info, url: 'https://moved.example.com/' }])
    webhooks.onCanvasEvent('c1', { type: 'comment.created', comment: COMMENT, frame: FRAME, actorKind: 'user' })
    await pass(0)
    expect(mocks.fetch.mock.calls.map(([u]) => u)).toEqual(['https://moved.example.com/'])
  })

  it('changes nothing when Postgres refuses, and says so', async () => {
    const { info } = await register()
    const rows = async () => (await database.client.query('select * from webhooks')).rows
    const before = await rows()
    await database.client
      .exec(`create function refuse() returns trigger language plpgsql as $$ begin raise 'refused'; end $$;
      create trigger refused before insert or update or delete on webhooks execute function refuse()`)
    try {
      for (const change of [
        () => register('alice', ['comment.created'], 'https://two.example.com/'),
        () => webhooks.updateWebhook('alice', info.id, { enabled: false }),
        () => webhooks.deleteWebhook('alice', info.id),
        () => webhooks.rotateWebhookSecret('alice', info.id),
      ])
        await expect(change()).rejects.toBeInstanceOf(NotSaved)
    } finally {
      await database.client.exec('drop trigger refused on webhooks; drop function refuse')
    }
    expect(await rows()).toEqual(before)
  })

  it('only the owner can change, rotate, test or delete a hook', async () => {
    const { info } = await register()
    expect(await webhooks.updateWebhook('bob', info.id, { enabled: false })).toBeUndefined()
    expect(await webhooks.rotateWebhookSecret('bob', info.id)).toBeUndefined()
    expect(await webhooks.testWebhook('bob', info.id)).toBeUndefined()
    expect(await webhooks.deleteWebhook('bob', info.id)).toBe(false)
    expect(await webhooks.deleteWebhook('alice', info.id)).toBe(true)
  })

  it('a settings change does not undo a failure that landed while it was saving', async () => {
    const { info } = await register()
    mocks.lookup.mockImplementationOnce(async () => {
      /* while the URL change waits on DNS, a delivery fails */
      mocks.fetch.mockResolvedValueOnce(ok(500))
      await webhooks.testWebhook('alice', info.id)
      return [{ address: '93.184.216.34', family: 4 }]
    })
    const updated = await webhooks.updateWebhook('alice', info.id, { url: 'https://moved.example.com/' })
    expect(updated).toMatchObject({ url: 'https://moved.example.com/', failures: 1, lastError: 'HTTP 500' })
  })

  it('keeps a workspace limit, de-duplicated, and lists it with names', async () => {
    const { info: limited } = await register('alice', ['comment.created'], undefined, ['ws-a', 'ws-a'])
    expect(limited.workspaces).toEqual([{ id: 'ws-a', name: 'Alpha' }])
    const { info: open } = await register('alice', ['comment.created'], 'https://two.example.com/')
    expect(open.workspaces).toBeNull()
  })

  it.each([
    ['an empty list', [], /at least one workspace/],
    ['an unknown workspace', ['ws-x'], /no workspace with id ws-x/],
    ['a workspace the owner is not in', ['ws-c'], /no workspace with id ws-c/],
  ])('refuses %s as a user error', async (_label, workspaceIds, message) => {
    await expect(register('alice', ['comment.created'], undefined, workspaceIds)).rejects.toThrow(message)
    await expect(register('alice', ['comment.created'], undefined, workspaceIds)).rejects.toBeInstanceOf(
      webhooks.WebhookInputError,
    )
    const { info } = await register()
    await expect(webhooks.updateWebhook('alice', info.id, { workspaceIds })).rejects.toThrow(message)
  })

  it('changes the limit, and null lifts it', async () => {
    const { info } = await register('alice', ['comment.created'], undefined, ['ws-a'])
    expect((await webhooks.updateWebhook('alice', info.id, { workspaceIds: ['ws-b'] }))?.workspaces).toEqual([
      { id: 'ws-b', name: 'Beta' },
    ])
    expect((await webhooks.updateWebhook('alice', info.id, { enabled: false }))?.workspaces).toEqual([
      { id: 'ws-b', name: 'Beta' },
    ])
    expect((await webhooks.updateWebhook('alice', info.id, { workspaceIds: null }))?.workspaces).toBeNull()
  })

  it('lists only the workspaces the owner can still reach, and [] when none is left', async () => {
    const { info } = await register('alice', ['comment.created'], undefined, ['ws-a', 'ws-b'])
    mocks.aliceIn.delete('ws-a')
    expect((await webhooks.listWebhooks('alice')).find((h) => h.id === info.id)?.workspaces).toEqual([
      { id: 'ws-b', name: 'Beta' },
    ])
    mocks.aliceIn.delete('ws-b')
    expect((await webhooks.listWebhooks('alice')).find((h) => h.id === info.id)?.workspaces).toEqual([])
  })

  it('tells the owner they left a workspace the hook still names, rather than that it does not exist', async () => {
    const { info } = await register('alice', ['comment.created'], undefined, ['ws-a', 'ws-b'])
    mocks.aliceIn.delete('ws-a')
    await expect(webhooks.updateWebhook('alice', info.id, { workspaceIds: ['ws-a', 'ws-b'] })).rejects.toThrow(
      /no longer a member of workspace ws-a/,
    )
    await expect(webhooks.updateWebhook('alice', info.id, { workspaceIds: ['ws-c'] })).rejects.toThrow(
      /no workspace with id ws-c/,
    )
    /* pausing or updating a hook without changing workspaceIds still succeeds after leaving one of its workspaces */
    expect((await webhooks.updateWebhook('alice', info.id, { enabled: false }))?.enabled).toBe(false)
    /* updating an unowned hook returns undefined rather than leaking workspace validation */
    expect(await webhooks.updateWebhook('bob', info.id, { workspaceIds: ['ws-x'] })).toBeUndefined()
  })

  it('re-enabling clears the failure history', async () => {
    const { info } = await register()
    mocks.fetch.mockResolvedValue(ok(500))
    await webhooks.testWebhook('alice', info.id)
    expect((await webhooks.listWebhooks('alice'))[0]?.failures).toBe(1)
    const back = await webhooks.updateWebhook('alice', info.id, { enabled: true })
    expect(back?.failures).toBe(0)
    expect(back?.lastError).toBeNull()
  })
})

describe('delivery', () => {
  const lastCall = () => {
    const call = mocks.fetch.mock.calls.at(-1) as [string, RequestInit] | undefined
    if (!call) throw new Error('fetch was not called')
    return { url: call[0], init: call[1], headers: call[1].headers as Record<string, string> }
  }

  it('signs the body over the timestamp and names the event', async () => {
    const { secret } = await register()
    webhooks.onCanvasEvent('c1', { type: 'comment.created', comment: COMMENT, frame: FRAME, actorKind: 'user' })
    await pass(0)
    const { url, init, headers } = lastCall()
    expect(url).toBe('https://hooks.example.com/doop')
    expect(init.redirect).toBe('manual')
    expect(headers['x-doop-event']).toBe('comment.created')
    const body = String(init.body)
    const expected =
      'sha256=' + createHmac('sha256', secret).update(`${headers['x-doop-timestamp']}.${body}`).digest('hex')
    expect(headers['x-doop-signature']).toBe(expected)
    const payload = JSON.parse(body)
    expect(payload.type).toBe('comment.created')
    expect(payload.id).toBe(headers['x-doop-delivery'])
    expect(payload.canvas).toEqual({ id: 'c1', name: 'Landing', url: 'http://localhost:4300/c/c1' })
    expect(payload.actor).toEqual({ name: 'Alice', kind: 'user' })
    expect(payload.comment.url).toBe('http://localhost:4300/c/c1?frame=f1&comment=cm1')
    expect(payload.frame).not.toHaveProperty('html')
  })

  it('fans out only to subscribed, enabled hooks whose owner can open the canvas', async () => {
    await register('alice', ['comment.created'])
    await register('alice', ['frame.created'], 'https://other.example.com/')
    const { info: off } = await register('alice', ['comment.created'], 'https://off.example.com/')
    await webhooks.updateWebhook('alice', off.id, { enabled: false })
    await register('bob', ['comment.created'], 'https://bob.example.com/')
    mocks.access.mockImplementation((userId) => userId === 'alice')
    webhooks.onCanvasEvent('c1', { type: 'comment.created', comment: COMMENT, frame: FRAME, actorKind: 'user' })
    await pass(0)
    expect(mocks.fetch.mock.calls.map(([u]) => u)).toEqual(['https://hooks.example.com/doop'])
  })

  it('sends a limited hook only the events of canvases in its workspaces', async () => {
    await register('alice', ['comment.created'], 'https://limited.example.com/', ['ws-a'])
    await register('alice', ['comment.created'], 'https://open.example.com/')
    for (const canvas of [IN_A, IN_B, CANVAS]) {
      const comment = { ...COMMENT, canvasId: canvas.id }
      webhooks.onCanvasEvent(canvas.id, { type: 'comment.created', comment, frame: FRAME, actorKind: 'user' })
    }
    await pass(0)
    const sent = mocks.fetch.mock.calls.map(([u, init]) => `${u} ${JSON.parse(String(init.body)).canvas.id}`)
    expect(sent.sort()).toEqual(
      [
        'https://limited.example.com/ c-a',
        'https://open.example.com/ c-a',
        'https://open.example.com/ c-b',
        'https://open.example.com/ c1',
      ].sort(),
    )
  })

  it('sends a limited hook nothing for a canvas in a workspace its owner has left', async () => {
    await register('alice', ['comment.created'], 'https://limited.example.com/', ['ws-b'])
    const inBeta = { ...COMMENT, canvasId: IN_B.id }
    webhooks.onCanvasEvent(IN_B.id, { type: 'comment.created', comment: inBeta, frame: FRAME, actorKind: 'user' })
    await pass(0)
    expect(mocks.fetch).toHaveBeenCalledTimes(1)

    mocks.aliceIn.delete('ws-b')
    webhooks.onCanvasEvent(IN_B.id, { type: 'comment.created', comment: inBeta, frame: FRAME, actorKind: 'user' })
    await pass(0)
    expect(mocks.fetch).toHaveBeenCalledTimes(1)
  })

  it('does not retry once the limit no longer covers the canvas', async () => {
    const { info } = await register('alice', ['comment.created'], undefined, ['ws-a'])
    mocks.fetch.mockResolvedValueOnce(ok(503))
    webhooks.onCanvasEvent('c-a', { type: 'comment.created', comment: COMMENT, frame: FRAME, actorKind: 'user' })
    await pass(0)
    expect(mocks.fetch).toHaveBeenCalledTimes(1)
    await webhooks.updateWebhook('alice', info.id, { workspaceIds: ['ws-b'] })
    await pass(webhooks.RETRY_DELAYS_MS[0]!)
    expect(mocks.fetch).toHaveBeenCalledTimes(1)
  })

  describe('a limited hook whose delivery fails', () => {
    const failOnceInAlpha = async () => {
      const { info } = await register('alice', ['comment.created'], undefined, ['ws-a'])
      mocks.fetch.mockResolvedValueOnce(ok(503))
      webhooks.onCanvasEvent('c-a', { type: 'comment.created', comment: COMMENT, frame: FRAME, actorKind: 'user' })
      await pass(0)
      expect(mocks.fetch).toHaveBeenCalledTimes(1)
      return info
    }

    it('retries while its limit still covers the canvas', async () => {
      await failOnceInAlpha()
      await pass(webhooks.RETRY_DELAYS_MS[0]!)
      expect(mocks.fetch).toHaveBeenCalledTimes(2)
    })

    it('retries when the limit changed to one that still covers the canvas', async () => {
      const info = await failOnceInAlpha()
      await webhooks.updateWebhook('alice', info.id, { workspaceIds: ['ws-a', 'ws-b'] })
      await pass(webhooks.RETRY_DELAYS_MS[0]!)
      expect(mocks.fetch).toHaveBeenCalledTimes(2)
    })

    it('does not retry once its owner has left the canvas’s workspace', async () => {
      await failOnceInAlpha()
      mocks.aliceIn.delete('ws-a')
      await pass(webhooks.RETRY_DELAYS_MS[0]!)
      expect(mocks.fetch).toHaveBeenCalledTimes(1)
    })
  })

  describe('a limit that changes while the first attempt looks up the address', () => {
    const changeDuringLookup = async (workspaceIds: string[]) => {
      const { info } = await register('alice', ['comment.created'], undefined, ['ws-a'])
      mocks.lookup.mockImplementationOnce(async () => {
        await webhooks.updateWebhook('alice', info.id, { workspaceIds })
        return [{ address: '93.184.216.34', family: 4 }]
      })
      webhooks.onCanvasEvent('c-a', { type: 'comment.created', comment: COMMENT, frame: FRAME, actorKind: 'user' })
      await pass(0)
    }

    it('drops the delivery when the new limit no longer covers the canvas', async () => {
      await changeDuringLookup(['ws-b'])
      expect(mocks.fetch).not.toHaveBeenCalled()
    })

    it('still sends it when the new limit covers the canvas', async () => {
      await changeDuringLookup(['ws-a', 'ws-b'])
      expect(mocks.fetch).toHaveBeenCalledTimes(1)
    })
  })

  it('retries a failed delivery on the schedule, then records the success', async () => {
    const { info } = await register()
    mocks.fetch.mockResolvedValueOnce(ok(502)).mockResolvedValueOnce(ok(204))
    webhooks.onCanvasEvent('c1', { type: 'comment.created', comment: COMMENT, frame: FRAME, actorKind: 'user' })
    await pass(0)
    expect(mocks.fetch).toHaveBeenCalledTimes(1)
    expect((await webhooks.listWebhooks('alice'))[0]).toMatchObject({
      failures: 1,
      lastStatus: 502,
      lastError: 'HTTP 502',
    })
    await pass(webhooks.RETRY_DELAYS_MS[0]!)
    expect(mocks.fetch).toHaveBeenCalledTimes(2)
    expect((await webhooks.listWebhooks('alice'))[0]).toMatchObject({ failures: 0, lastStatus: 204, lastError: null })
    const [first, second] = mocks.fetch.mock.calls as [string, RequestInit][]
    expect(second![1].body).toBe(first![1].body) // the same delivery, re-sent
    expect(info.id).toBeDefined()
  })

  it('drops the first attempt when access is lost during the lookup', async () => {
    await register()
    mocks.lookup.mockImplementationOnce(async () => {
      mocks.access.mockReturnValue(false) // removed while DNS was being asked
      return [{ address: '93.184.216.34', family: 4 }]
    })
    webhooks.onCanvasEvent('c1', { type: 'comment.created', comment: COMMENT, frame: FRAME, actorKind: 'user' })
    await pass(0)
    expect(mocks.fetch).not.toHaveBeenCalled()
    expect((await webhooks.listWebhooks('alice'))[0]).toMatchObject({ failures: 0, lastAt: null })
  })

  it('sends to the address and with the secret the hook has after the lookup', async () => {
    const { info } = await register()
    let secret: string | undefined
    mocks.lookup.mockImplementationOnce(async () => {
      await webhooks.updateWebhook('alice', info.id, { url: 'https://moved.example.com/doop' })
      secret = await webhooks.rotateWebhookSecret('alice', info.id)
      mocks.lookup.mockClear()
      return [{ address: '93.184.216.34', family: 4 }]
    })
    webhooks.onCanvasEvent('c1', { type: 'comment.created', comment: COMMENT, frame: FRAME, actorKind: 'user' })
    await pass(0)
    expect(mocks.fetch).toHaveBeenCalledTimes(1)
    const [url, { headers, body }] = mocks.fetch.mock.calls[0]!
    expect(url).toBe('https://moved.example.com/doop')
    expect(mocks.lookup.mock.calls.map(([host]) => host)).toEqual(['moved.example.com'])
    const signed = createHmac('sha256', secret!).update(`${headers['x-doop-timestamp']}.${body}`).digest('hex')
    expect(headers['x-doop-signature']).toBe(`sha256=${signed}`)
  })

  it('sends nothing once the hook is paused while access is read', async () => {
    const { info } = await register()
    mocks.lookup.mockImplementationOnce(async () => {
      mocks.access.mockImplementationOnce(() => {
        void webhooks.updateWebhook('alice', info.id, { enabled: false })
        return true
      })
      return [{ address: '93.184.216.34', family: 4 }]
    })
    webhooks.onCanvasEvent('c1', { type: 'comment.created', comment: COMMENT, frame: FRAME, actorKind: 'user' })
    await pass(0)
    expect(mocks.fetch).not.toHaveBeenCalled()
  })

  it('does not retry once the owner can no longer open the canvas', async () => {
    await register()
    mocks.fetch.mockResolvedValueOnce(ok(503))
    webhooks.onCanvasEvent('c1', { type: 'comment.created', comment: COMMENT, frame: FRAME, actorKind: 'user' })
    await pass(0)
    expect(mocks.fetch).toHaveBeenCalledTimes(1)
    mocks.access.mockReturnValue(false) // removed from the canvas during the back-off
    await pass(webhooks.RETRY_DELAYS_MS[0]!)
    expect(mocks.fetch).toHaveBeenCalledTimes(1)
  })

  it.each([1, 0])('keeps a late failure from replacing the success of an attempt %i ms after it', async (later) => {
    const { info } = await register()
    let failLate: (v: unknown) => void = () => {}
    mocks.fetch
      .mockImplementationOnce(() => new Promise((resolve) => (failLate = resolve)))
      .mockResolvedValueOnce(ok(200))
    const slow = webhooks.testWebhook('alice', info.id)
    await settled()
    await pass(later)
    await webhooks.testWebhook('alice', info.id)
    expect((await webhooks.listWebhooks('alice'))[0]).toMatchObject({ failures: 0, lastStatus: 200 })
    failLate(ok(500))
    await slow
    expect((await webhooks.listWebhooks('alice'))[0]).toMatchObject({ failures: 0, lastStatus: 200, lastError: null })
  })

  it('gives up after the last retry and does not follow redirects', async () => {
    await register('alice', ['frame.created'])
    mocks.fetch.mockResolvedValue(ok(302))
    webhooks.onCanvasEvent('c1', {
      type: 'frame.created',
      frame: FRAME,
      actor: { name: 'Doop', kind: 'agent', color: '#000' },
    })
    await pass(0)
    for (const delay of webhooks.RETRY_DELAYS_MS) await pass(delay)
    await pass(60 * 60_000)
    expect(mocks.fetch).toHaveBeenCalledTimes(1 + webhooks.RETRY_DELAYS_MS.length)
    expect((await webhooks.listWebhooks('alice'))[0]?.lastError).toBe('redirects are not followed')
  })

  it('pauses itself after too many failures in a row', async () => {
    const { info } = await register()
    mocks.fetch.mockRejectedValue(new TypeError('fetch failed'))
    for (let i = 0; i < webhooks.DISABLE_AFTER_FAILURES; i++) await webhooks.testWebhook('alice', info.id)
    const paused = (await webhooks.listWebhooks('alice'))[0]!
    expect(paused.enabled).toBe(false)
    expect(paused.lastError).toMatch(/^paused after/)
    mocks.fetch.mockClear()
    webhooks.onCanvasEvent('c1', { type: 'comment.created', comment: COMMENT, frame: FRAME, actorKind: 'user' })
    await pass(0)
    expect(mocks.fetch).not.toHaveBeenCalled()
  })

  it('re-screens the address at delivery time', async () => {
    const { info } = await register()
    mocks.lookup.mockResolvedValue([{ address: '192.168.0.9', family: 4 }])
    const result = await webhooks.testWebhook('alice', info.id)
    expect(result).toMatchObject({ ok: false, status: null })
    expect(result?.error).toMatch(/private/)
    expect(mocks.fetch).not.toHaveBeenCalled()
  })

  it('reports a timeout as such', async () => {
    const { info } = await register()
    const timeout = new Error('aborted')
    timeout.name = 'TimeoutError'
    mocks.fetch.mockRejectedValue(timeout)
    expect(await webhooks.testWebhook('alice', info.id)).toMatchObject({ ok: false, error: 'no response within 10s' })
  })
})

describe('agent hooks', () => {
  const byAgent = (canvasId = 'c1', url = 'https://agent.example.com/') =>
    webhooks.createWebhook('alice', { url, events: ['comment.created'], agent: { canvasId, name: 'Claude' } })
  const comment = (canvasId: string) =>
    webhooks.onCanvasEvent(canvasId, {
      type: 'comment.created',
      comment: { ...COMMENT, canvasId },
      frame: FRAME,
      actorKind: 'user',
    })

  it('is scoped to its canvas and labelled with the agent', async () => {
    const { info } = await byAgent()
    expect(info).toMatchObject({ canvasId: 'c1', canvasName: 'Landing', createdByAgent: 'Claude' })
    const { info: mine } = await register()
    expect(mine).toMatchObject({ canvasId: null, canvasName: null, createdByAgent: null })
    expect(await webhooks.listWebhooks('alice', 'c1')).toEqual([info])
    expect(await webhooks.listWebhooks('alice', 'c2')).toEqual([])
    expect(await webhooks.listWebhooks('bob', 'c1')).toEqual([])
  })

  it('hears only from its canvas, while an account-wide hook hears from every one', async () => {
    await byAgent('c1')
    await register('alice', ['comment.created'], 'https://everywhere.example.com/')
    comment('c2')
    await pass(0)
    expect(mocks.fetch.mock.calls.map(([u]) => u)).toEqual(['https://everywhere.example.com/'])
    mocks.fetch.mockClear()
    comment('c1')
    await pass(0)
    expect(mocks.fetch.mock.calls.map(([u]) => u).sort((a, b) => a.localeCompare(b))).toEqual([
      'https://agent.example.com/',
      'https://everywhere.example.com/',
    ])
  })

  it('caps agent hooks per canvas within the account cap', async () => {
    for (let i = 0; i < MAX_AGENT_WEBHOOKS_PER_CANVAS; i++) await byAgent('c1')
    await expect(byAgent('c1')).rejects.toThrow(/delete_webhook/)
    await expect(byAgent('c2')).resolves.toBeTruthy()
    await expect(register()).resolves.toBeTruthy()
  })

  it('is reached by an agent only through the canvas it is on', async () => {
    const { info } = await byAgent('c1')
    const { info: mine } = await register()
    expect(await webhooks.testWebhook('alice', info.id, 'c2')).toBeUndefined()
    expect(await webhooks.testWebhook('alice', mine.id, 'c1')).toBeUndefined()
    expect(await webhooks.deleteWebhook('alice', mine.id, 'c1')).toBe(false)
    expect(await webhooks.deleteWebhook('alice', info.id, 'c2')).toBe(false)
    expect(await webhooks.deleteWebhook('bob', info.id, 'c1')).toBe(false)
    expect(await webhooks.deleteWebhook('alice', info.id, 'c1')).toBe(true)
    /* Settings still reaches every hook the account has */
    expect(await webhooks.deleteWebhook('alice', mine.id)).toBe(true)
  })

  it('tells the owner what was added and where to remove it', () => {
    const mail = webhooks.agentWebhookEmail(
      { name: 'Alice', email: 'alice@example.com' },
      { url: 'https://agent.example.com/', events: ['comment.created'], createdByAgent: 'Claude' },
      CANVAS,
    )
    expect(mail.subject).toBe('Claude added a webhook to Landing')
    expect(mail.text).toContain('https://agent.example.com/')
    expect(mail.text).toContain('comment.created')
    expect(mail.text).toContain('/settings?pane=webhooks')
  })
})

describe('payloads', () => {
  it('shapes every event', () => {
    const task = {
      id: 't1',
      agentName: 'Doop',
      color: '#000',
      status: 'Make the hero pop',
      startedAt: 1,
      queuedBy: 'Alice',
    }
    expect(webhooks.payloadFor({ type: 'task.completed', task })).toMatchObject({
      actor: { name: 'Doop', kind: 'agent' },
      task: { id: 't1', title: 'Make the hero pop', queuedBy: 'Alice', frameIds: [] },
    })
    expect(webhooks.payloadFor({ type: 'task.failed', task, reason: 'rate limited' })).toMatchObject({
      reason: 'rate limited',
    })
    expect(
      webhooks.payloadFor({ type: 'comment.resolved', comment: COMMENT, frame: undefined, by: 'Bob' }),
    ).toMatchObject({
      actor: { name: 'Bob' },
      frame: null,
    })
    const reply = { ...COMMENT, id: 'r1', parentId: 'cm1' }
    expect(
      webhooks.payloadFor({ type: 'comment.replied', comment: reply, frame: FRAME, actorKind: 'agent' }),
    ).toMatchObject({ comment: { parentId: 'cm1', url: 'http://localhost:4300/c/c1?frame=f1&comment=cm1' } })
    /* a comment pinned to the canvas: page and point instead of a frame */
    const { frameId: _frameId, ...rest } = COMMENT
    const onCanvas = { ...rest, id: 'cm2', pageId: 'p1', x: 820, y: 240, selector: '', snippet: '' }
    expect(
      webhooks.payloadFor({ type: 'comment.created', comment: onCanvas, frame: undefined, actorKind: 'user' }),
    ).toMatchObject({
      comment: { frameId: null, pageId: 'p1', x: 820, y: 240, url: 'http://localhost:4300/c/c1?page=p1&comment=cm2' },
      frame: null,
    })
  })
})
