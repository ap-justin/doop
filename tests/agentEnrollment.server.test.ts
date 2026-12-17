import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Client, startServer, type Server } from './harness.ts'

/**
 * Server-side agent key enrollment (`POST /api/v1/enrollment/keys`) and
 * configurable per-account key limits (`DOOP_MAX_AGENT_KEYS`), exercised
 * against the real server, database, /mcp and /api/v1 gates.
 */

const VALID_SECRET = 'enroll-secret-0123456789abcdef0123456789abcdef'
const OWNER_EMAIL = 'enroll-owner@test.dev'

function enroll(
  base: string,
  body: unknown,
  options: { secret?: string; headers?: Record<string, string>; method?: string } = {},
) {
  const { secret = VALID_SECRET, headers = {}, method = 'POST' } = options
  return fetch(`${base}/api/v1/enrollment/keys`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(secret ? { Authorization: `Bearer ${secret}` } : {}),
      ...headers,
    },
    ...(method === 'GET' ? {} : { body: JSON.stringify(body) }),
  })
}

function mcpInitialize(base: string, secret: string) {
  return fetch(`${base}/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${secret}`,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'enrollment-test', version: '1.0.0' },
      },
    }),
  })
}

function mcpCall(base: string, secret: string, name: string, args: Record<string, unknown>) {
  return fetch(`${base}/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${secret}`,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } }),
  })
}

describe('agent enrollment disabled when unconfigured or invalid', () => {
  let unconfigured: Server
  let shortSecret: Server
  let agentKeyPrefix: Server

  beforeAll(async () => {
    unconfigured = await startServer({
      DOOP_ENROLLMENT_SECRET: '',
      DOOP_ENROLLMENT_OWNER_EMAIL: '',
    })
    shortSecret = await startServer({
      DOOP_ENROLLMENT_SECRET: 'too-short-secret-under-32-bytes',
      DOOP_ENROLLMENT_OWNER_EMAIL: OWNER_EMAIL,
    })
    agentKeyPrefix = await startServer({
      DOOP_ENROLLMENT_SECRET: 'dpk_0123456789abcdef0123456789abcdef012345',
      DOOP_ENROLLMENT_OWNER_EMAIL: OWNER_EMAIL,
    })
  }, 90_000)

  afterAll(async () => {
    await Promise.all([unconfigured?.stop(), shortSecret?.stop(), agentKeyPrefix?.stop()])
  })

  it('answers 404 when env vars are unset', async () => {
    const res = await enroll(unconfigured.base, { name: 'bot-a' })
    expect(res.status).toBe(404)
    expect(res.headers.get('cache-control')).toBe('no-store')
  })

  it('answers 404 when the configured secret is shorter than 32 characters', async () => {
    const res = await enroll(shortSecret.base, { name: 'bot-a' }, { secret: 'too-short-secret-under-32-bytes' })
    expect(res.status).toBe(404)
  })

  it('answers 404 when the configured secret uses the dpk_ agent key prefix', async () => {
    const res = await enroll(
      agentKeyPrefix.base,
      { name: 'bot-a' },
      { secret: 'dpk_0123456789abcdef0123456789abcdef012345' },
    )
    expect(res.status).toBe(404)
  })
})

describe('agent enrollment enabled', () => {
  let server: Server
  let owner: Client
  let stranger: Client
  let wsA: string
  let wsStranger: string
  let canvasId: string
  let frameId: string

  beforeAll(async () => {
    server = await startServer({
      DOOP_ENROLLMENT_SECRET: VALID_SECRET,
      /* mixed case on purpose: owner lookup must match case-insensitively */
      DOOP_ENROLLMENT_OWNER_EMAIL: 'Enroll-Owner@Test.Dev',
      DOOP_MAX_AGENT_KEYS: '3',
    })
  }, 70_000)

  afterAll(() => server?.stop())

  it('checks the secret before looking up the owner account', async () => {
    const missingAuth = await enroll(server.base, { name: 'early-bot' }, { secret: '' })
    expect(missingAuth.status).toBe(401)
    expect(missingAuth.headers.get('cache-control')).toBe('no-store')

    const wrongSecret = await enroll(server.base, { name: 'early-bot' }, { secret: 'wrong-secret-value' })
    expect(wrongSecret.status).toBe(401)

    const validBeforeSignup = await enroll(server.base, { name: 'early-bot' })
    expect(validBeforeSignup.status).toBe(404)
  })

  it('returns 404 for non-POST methods under /api/v1/enrollment', async () => {
    const res = await enroll(server.base, undefined, { method: 'GET', secret: '' })
    expect(res.status).toBe(404)
  })

  describe('with an active owner account', () => {
    let mintedKeyId: string
    let mintedSecret: string

    beforeAll(async () => {
      owner = await new Client(server).signUp(OWNER_EMAIL, 'Enroll Owner')
      stranger = await new Client(server).signUp('enroll-stranger@test.dev', 'Enroll Stranger')
      wsA = ((await (await owner.post('/api/workspaces', { name: 'Design' })).json()) as { id: string }).id
      wsStranger = ((await (await stranger.post('/api/workspaces', { name: 'Other' })).json()) as { id: string }).id
      const canvas = (await (await owner.post('/api/canvases', { name: 'Home', workspaceId: wsA })).json()) as {
        id: string
      }
      canvasId = canvas.id
      frameId = (
        (await (await owner.post(`/api/canvases/${canvas.id}/frames`, { name: 'Hero' })).json()) as { id: string }
      ).id
    })

    it('mints a scoped, workspace-limited key that authenticates /mcp', async () => {
      const res = await enroll(server.base, {
        name: '  reviewer-bot  ',
        scope: 'comment',
        workspaceIds: [wsA],
      })
      expect(res.status).toBe(201)
      expect(res.headers.get('cache-control')).toBe('no-store')
      const body = (await res.json()) as {
        id: string
        name: string
        start: string
        scope: string
        workspaces: { id: string; name: string }[] | null
        createdAt: number
        secret: string
      }
      expect(Object.keys(body).sort()).toEqual(['createdAt', 'id', 'name', 'scope', 'secret', 'start', 'workspaces'])
      expect(body.name).toBe('reviewer-bot')
      expect(body.scope).toBe('comment')
      expect(body.workspaces).toEqual([{ id: wsA, name: 'Design' }])
      expect(body.secret).toMatch(/^dpk_[\w-]{32}$/)
      expect(body.start).toBe(body.secret.slice(0, 8))
      expect(typeof body.createdAt).toBe('number')
      mintedKeyId = body.id
      mintedSecret = body.secret

      /* the minted key works on /mcp and honours its comment scope and workspace limit */
      const mcpRes = await mcpInitialize(server.base, mintedSecret)
      expect(mcpRes.status).toBe(200)
      expect(await mcpRes.text()).toContain('serverInfo')

      const readRes = await mcpCall(server.base, mintedSecret, 'get_canvas', {
        canvas_id: canvasId,
        agent_name: 'Reviewer',
      })
      const readBody = (await readRes.json()) as { result?: { isError?: boolean } }
      expect(readBody.result?.isError).toBeFalsy()

      const writeRes = await mcpCall(server.base, mintedSecret, 'create_frame', {
        canvas_id: canvasId,
        name: 'Denied',
        html: '<p>x</p>',
        agent_name: 'Reviewer',
      })
      const writeBody = (await writeRes.json()) as { result?: { isError?: boolean; content: { text: string }[] } }
      expect(writeBody.result?.isError).toBe(true)
      expect(writeBody.result?.content[0]?.text).toContain('limited to reading and comments')

      /* and appears in the owner's key list without the secret */
      const listed = (await (await owner.get('/api/agent-keys')).json()) as Record<string, unknown>[]
      expect(listed).toHaveLength(1)
      expect(listed[0]).toMatchObject({ id: mintedKeyId, name: 'reviewer-bot', scope: 'comment' })
      expect(listed[0]).not.toHaveProperty('secret')
    })

    it('never accepts the enrollment secret on /mcp, /api/v1 or /api/agent-keys', async () => {
      expect((await mcpInitialize(server.base, VALID_SECRET)).status).toBe(401)
      const apiV1 = await fetch(`${server.base}/api/v1/frames/${frameId}/html`, {
        headers: { Authorization: `Bearer ${VALID_SECRET}` },
      })
      expect(apiV1.status).toBe(401)
      const sessionRoute = await fetch(`${server.base}/api/agent-keys`, {
        headers: { Authorization: `Bearer ${VALID_SECRET}` },
      })
      expect(sessionRoute.status).toBe(401)
    })

    it.each([
      ['unknown fields', { name: 'bad-field', workspace_ids: [wsA] }],
      ['missing name', { scope: 'full' }],
      ['blank name', { name: '   ' }],
      ['non-string name', { name: 123 }],
      ['overlong name', { name: 'a'.repeat(61) }],
      ['invalid scope', { name: 'bad-scope', scope: 'admin' }],
      ['null scope', { name: 'null-scope', scope: null }],
      ['empty workspaceIds', { name: 'empty-ws', workspaceIds: [] }],
      ['unknown workspaceIds', { name: 'unknown-ws', workspaceIds: ['no-such-workspace'] }],
      ['stranger workspaceIds', { name: 'foreign-ws', workspaceIds: [wsStranger] }],
      ['non-array workspaceIds', { name: 'str-ws', workspaceIds: 'all' }],
      ['non-object body', ['not-an-object']],
    ])('rejects %s with 400', async (_label, payload) => {
      const res = await enroll(server.base, payload)
      expect(res.status).toBe(400)
    })

    it('rejects duplicate active key names case-insensitively and under concurrency with 409', async () => {
      expect((await enroll(server.base, { name: 'reviewer-bot' })).status).toBe(409)
      expect((await enroll(server.base, { name: 'REVIEWER-BOT' })).status).toBe(409)

      const concurrent = await Promise.all(
        Array.from({ length: 4 }, () => enroll(server.base, { name: 'concurrent-bot' })),
      )
      expect(concurrent.filter((r) => r.status === 201)).toHaveLength(1)
      expect(concurrent.filter((r) => r.status === 409)).toHaveLength(3)
    })

    it('enforces the configurable DOOP_MAX_AGENT_KEYS ceiling across enrollment and settings', async () => {
      /* currently holding 2 keys (reviewer-bot + concurrent-bot) out of 3 */
      const third = await enroll(server.base, { name: 'third-bot' })
      expect(third.status).toBe(201)
      const thirdBody = (await third.json()) as { id: string; scope: string; workspaces: unknown }
      expect(thirdBody.scope).toBe('full')
      expect(thirdBody.workspaces).toBeNull()

      /* 4th fails on both enrollment (409) and settings (400) */
      expect((await enroll(server.base, { name: 'fourth-bot' })).status).toBe(409)
      expect((await owner.post('/api/agent-keys', { name: 'fourth-settings' })).status).toBe(400)

      /* deleting a key frees both the slot and its name */
      expect((await owner.delete(`/api/agent-keys/${thirdBody.id}`)).status).toBe(200)
      expect((await enroll(server.base, { name: 'third-bot' })).status).toBe(201)
    })

    it('refuses a banned owner with 403 without leaking ban state to wrong secrets', async () => {
      await server.sql(`update "user" set banned = true where lower(email) = '${OWNER_EMAIL}'`)
      expect((await enroll(server.base, { name: 'after-ban' }, { secret: 'wrong-secret' })).status).toBe(401)
      expect((await enroll(server.base, { name: 'after-ban' })).status).toBe(403)
    })
  })
})
