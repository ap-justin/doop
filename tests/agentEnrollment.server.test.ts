import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { Client, startServer, type Server } from './harness.ts'

/**
 * Server-side agent key enrollment (`POST /api/v1/enrollment/keys`) and
 * configurable per-account key limits (`DOOP_MAX_AGENT_KEYS`), exercised
 * against the real server, database, /mcp and /api/v1 gates.
 */

const VALID_SECRET = 'enroll-secret-0123456789abcdef0123456789abcdef'
const OWNER_EMAIL = 'enroll-owner@test.dev'

interface ErrorEnvelope {
  error: { code: string; message: string }
}

function enroll(
  base: string,
  body: unknown,
  options: {
    secret?: string
    authHeader?: string
    contentType?: string | null
    rawBody?: string
    method?: string
  } = {},
) {
  const { secret = VALID_SECRET, authHeader, contentType = 'application/json', rawBody, method = 'POST' } = options
  const headers: Record<string, string> = {}
  if (contentType !== null) headers['Content-Type'] = contentType
  if (authHeader !== undefined) headers.Authorization = authHeader
  else if (secret) headers.Authorization = `Bearer ${secret}`
  return fetch(`${base}/api/v1/enrollment/keys`, {
    method,
    headers,
    ...(method === 'GET' ? {} : { body: rawBody ?? JSON.stringify(body) }),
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

  it('answers 404 with no-store when env vars are unset, even on malformed JSON', async () => {
    const res = await enroll(unconfigured.base, { name: 'bot-a' })
    expect(res.status).toBe(404)
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect((await res.json()) as ErrorEnvelope).toMatchObject({ error: { code: 'not_found' } })

    const malformed = await enroll(unconfigured.base, undefined, { rawBody: '{bad json' })
    expect(malformed.status).toBe(404)
    expect(malformed.headers.get('cache-control')).toBe('no-store')
    expect((await malformed.json()) as ErrorEnvelope).toMatchObject({ error: { code: 'not_found' } })
  })

  it('answers 404 when the configured secret is shorter than 32 characters', async () => {
    const res = await enroll(shortSecret.base, { name: 'bot-a' }, { secret: 'too-short-secret-under-32-bytes' })
    expect(res.status).toBe(404)
    expect((await res.json()) as ErrorEnvelope).toMatchObject({ error: { code: 'not_found' } })
  })

  it('answers 404 when the configured secret uses the dpk_ agent key prefix', async () => {
    const res = await enroll(
      agentKeyPrefix.base,
      { name: 'bot-a' },
      { secret: 'dpk_0123456789abcdef0123456789abcdef012345' },
    )
    expect(res.status).toBe(404)
    expect((await res.json()) as ErrorEnvelope).toMatchObject({ error: { code: 'not_found' } })
  })
})

describe('agent enrollment before owner account exists', () => {
  let server: Server

  beforeAll(async () => {
    server = await startServer({
      DOOP_ENROLLMENT_SECRET: VALID_SECRET,
      DOOP_ENROLLMENT_OWNER_EMAIL: 'Enroll-Owner@Test.Dev',
    })
  }, 70_000)

  afterAll(() => server?.stop())

  it('checks the secret before body parsing or owner lookup', async () => {
    const missingAuth = await enroll(server.base, { name: 'early-bot' }, { secret: '' })
    expect(missingAuth.status).toBe(401)
    expect(missingAuth.headers.get('cache-control')).toBe('no-store')
    expect((await missingAuth.json()) as ErrorEnvelope).toMatchObject({ error: { code: 'unauthorized' } })

    const wrongScheme = await enroll(server.base, { name: 'early-bot' }, { authHeader: `Basic ${VALID_SECRET}` })
    expect(wrongScheme.status).toBe(401)

    const emptyBearer = await enroll(server.base, { name: 'early-bot' }, { authHeader: 'Bearer ' })
    expect(emptyBearer.status).toBe(401)

    /* unauthenticated malformed JSON still returns 401 + no-store, not 400 from a global parser */
    const unauthBadJson = await enroll(server.base, undefined, { secret: 'wrong-secret', rawBody: '{bad' })
    expect(unauthBadJson.status).toBe(401)
    expect(unauthBadJson.headers.get('cache-control')).toBe('no-store')

    const validBeforeSignup = await enroll(server.base, { name: 'early-bot' })
    expect(validBeforeSignup.status).toBe(404)
    expect((await validBeforeSignup.json()) as ErrorEnvelope).toMatchObject({ error: { code: 'owner_not_found' } })
  })

  it('returns 404 for non-POST methods under /api/v1/enrollment', async () => {
    const res = await enroll(server.base, undefined, { method: 'GET', secret: '' })
    expect(res.status).toBe(404)
    expect((await res.json()) as ErrorEnvelope).toMatchObject({ error: { code: 'not_found' } })
  })
})

describe('agent enrollment with an active owner account', () => {
  let server: Server
  let owner: Client
  let stranger: Client
  let wsA: string
  let wsB: string
  let wsStranger: string
  let canvasA: string
  let canvasB: string
  let frameA: string

  beforeAll(async () => {
    server = await startServer({
      DOOP_ENROLLMENT_SECRET: VALID_SECRET,
      /* mixed case on purpose: owner lookup must match case-insensitively */
      DOOP_ENROLLMENT_OWNER_EMAIL: 'Enroll-Owner@Test.Dev',
      DOOP_MAX_AGENT_KEYS: '3',
    })
    owner = await new Client(server).signUp(OWNER_EMAIL, 'Enroll Owner')
    stranger = await new Client(server).signUp('enroll-stranger@test.dev', 'Enroll Stranger')
    wsA = ((await (await owner.post('/api/workspaces', { name: 'Design' })).json()) as { id: string }).id
    wsB = ((await (await owner.post('/api/workspaces', { name: 'Private' })).json()) as { id: string }).id
    wsStranger = ((await (await stranger.post('/api/workspaces', { name: 'Other' })).json()) as { id: string }).id
    canvasA = ((await (await owner.post('/api/canvases', { name: 'Home', workspaceId: wsA })).json()) as { id: string })
      .id
    canvasB = (
      (await (await owner.post('/api/canvases', { name: 'Secret', workspaceId: wsB })).json()) as { id: string }
    ).id
    frameA = ((await (await owner.post(`/api/canvases/${canvasA}/frames`, { name: 'Hero' })).json()) as { id: string })
      .id
  }, 70_000)

  beforeEach(async () => {
    await server.sql(`delete from agent_keys`)
    await server.sql(`update "user" set banned = false where lower(email) = '${OWNER_EMAIL}'`)
  })

  afterAll(() => server?.stop())

  it('mints a scoped, workspace-limited key that enforces scope and workspace limits on /mcp and /api/v1', async () => {
    const beforeMint = Date.now()
    const res = await enroll(server.base, {
      name: '  reviewer-bot  ',
      scope: 'comment',
      workspaceIds: [wsA, wsA],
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
    expect(body.createdAt).toBeGreaterThanOrEqual(beforeMint)
    expect(body.createdAt).toBeLessThanOrEqual(Date.now())

    /* the minted key works on /mcp inside wsA */
    const mcpRes = await mcpInitialize(server.base, body.secret)
    expect(mcpRes.status).toBe(200)
    expect(await mcpRes.text()).toContain('serverInfo')

    const readAllowed = await mcpCall(server.base, body.secret, 'get_canvas', {
      canvas_id: canvasA,
      agent_name: 'Reviewer',
    })
    expect(((await readAllowed.json()) as { result?: { isError?: boolean } }).result?.isError).toBeFalsy()

    /* refuses writes under comment scope */
    const writeDenied = await mcpCall(server.base, body.secret, 'create_frame', {
      canvas_id: canvasA,
      name: 'Denied',
      html: '<p>x</p>',
      agent_name: 'Reviewer',
    })
    const writeBody = (await writeDenied.json()) as { result?: { isError?: boolean; content: { text: string }[] } }
    expect(writeBody.result?.isError).toBe(true)
    expect(writeBody.result?.content[0]?.text).toContain('limited to reading and comments')

    /* hides canvases in other workspaces owned by the same user */
    const outsideWs = await mcpCall(server.base, body.secret, 'get_canvas', {
      canvas_id: canvasB,
      agent_name: 'Reviewer',
    })
    expect(((await outsideWs.json()) as { result?: { isError?: boolean } }).result?.isError).toBe(true)

    /* works on /api/v1 reads inside wsA */
    const apiRead = await fetch(`${server.base}/api/v1/frames/${frameA}/html`, {
      headers: { Authorization: `Bearer ${body.secret}` },
    })
    expect(apiRead.status).toBe(200)

    /* appears in the owner's key list without secret or secretHash */
    const listed = (await (await owner.get('/api/agent-keys')).json()) as Record<string, unknown>[]
    expect(listed).toHaveLength(1)
    expect(listed[0]).toMatchObject({
      id: body.id,
      name: 'reviewer-bot',
      scope: 'comment',
      workspaces: [{ id: wsA, name: 'Design' }],
    })
    expect(listed[0]).not.toHaveProperty('secret')
    expect(listed[0]).not.toHaveProperty('secretHash')
  })

  it('accepts boundary lengths, lowercase bearer, explicit full scope, and null workspaceIds', async () => {
    const exact60 = 'k'.repeat(60)
    const res = await enroll(
      server.base,
      { name: `  ${exact60}  `, scope: 'full', workspaceIds: null },
      { authHeader: `bearer ${VALID_SECRET}` },
    )
    expect(res.status).toBe(201)
    const body = (await res.json()) as { name: string; scope: string; workspaces: unknown }
    expect(body.name).toBe(exact60)
    expect(body.scope).toBe('full')
    expect(body.workspaces).toBeNull()
  })

  it('never accepts the enrollment secret on /mcp, /api/v1 or /api/agent-keys', async () => {
    expect((await mcpInitialize(server.base, VALID_SECRET)).status).toBe(401)
    const apiV1 = await fetch(`${server.base}/api/v1/frames/${frameA}/html`, {
      headers: { Authorization: `Bearer ${VALID_SECRET}` },
    })
    expect(apiV1.status).toBe(401)
    const sessionRoute = await fetch(`${server.base}/api/agent-keys`, {
      headers: { Authorization: `Bearer ${VALID_SECRET}` },
    })
    expect(sessionRoute.status).toBe(401)
  })

  it('rejects non-JSON Content-Type (415) and malformed JSON (400) for authenticated callers', async () => {
    const wrongType = await enroll(
      server.base,
      { name: 'wrong-type' },
      { contentType: 'application/x-www-form-urlencoded' },
    )
    expect(wrongType.status).toBe(415)
    expect(wrongType.headers.get('cache-control')).toBe('no-store')
    expect((await wrongType.json()) as ErrorEnvelope).toMatchObject({
      error: { code: 'unsupported_media_type' },
    })

    const missingType = await enroll(server.base, { name: 'missing-type' }, { contentType: null })
    expect(missingType.status).toBe(415)

    const malformed = await enroll(server.base, undefined, { rawBody: '{not valid json' })
    expect(malformed.status).toBe(400)
    expect(malformed.headers.get('cache-control')).toBe('no-store')
    expect((await malformed.json()) as ErrorEnvelope).toMatchObject({
      error: { code: 'invalid' },
    })
  })

  it.each<[string, () => unknown, RegExp]>([
    ['unknown fields', () => ({ name: 'bad-field', workspace_ids: [wsA] }), /unknown field: workspace_ids/],
    ['missing name', () => ({ scope: 'full' }), /name is required/],
    ['blank name', () => ({ name: '   ' }), /name is required/],
    ['non-string name', () => ({ name: 123 }), /name is required/],
    ['overlong name', () => ({ name: 'a'.repeat(61) }), /60 characters or fewer/],
    ['invalid scope', () => ({ name: 'bad-scope', scope: 'admin' }), /scope must be one of/],
    ['null scope', () => ({ name: 'null-scope', scope: null }), /scope must be one of/],
    ['empty workspaceIds', () => ({ name: 'empty-ws', workspaceIds: [] }), /at least one workspace/],
    ['unknown workspaceIds', () => ({ name: 'unknown-ws', workspaceIds: ['no-such-workspace'] }), /no workspace/],
    ['stranger workspaceIds', () => ({ name: 'foreign-ws', workspaceIds: [wsStranger] }), /no workspace/],
    [
      'mixed owned and stranger workspaceIds',
      () => ({ name: 'mixed-ws', workspaceIds: [wsA, wsStranger] }),
      /no workspace/,
    ],
    ['non-string workspaceIds items', () => ({ name: 'num-ws', workspaceIds: [123] }), /list of workspace ids/],
    ['non-array workspaceIds', () => ({ name: 'str-ws', workspaceIds: 'all' }), /list of workspace ids/],
    ['non-object body', () => ['not-an-object'], /JSON object/],
  ])('rejects %s with 400', async (_label, buildPayload, expectedMessage) => {
    const res = await enroll(server.base, buildPayload())
    expect(res.status).toBe(400)
    const body = (await res.json()) as ErrorEnvelope
    expect(body.error.code).toBe('invalid')
    expect(body.error.message).toMatch(expectedMessage)
  })

  it('rejects duplicate active key names case-insensitively, padded, and under concurrency with 409', async () => {
    expect((await enroll(server.base, { name: 'reviewer-bot' })).status).toBe(201)

    for (const dup of ['reviewer-bot', 'REVIEWER-BOT', '  reviewer-bot  ']) {
      const res = await enroll(server.base, { name: dup })
      expect(res.status).toBe(409)
      expect((await res.json()) as ErrorEnvelope).toMatchObject({ error: { code: 'duplicate_name' } })
    }

    const concurrent = await Promise.all(
      Array.from({ length: 4 }, () => enroll(server.base, { name: 'concurrent-bot' })),
    )
    expect(concurrent.filter((r) => r.status === 201)).toHaveLength(1)
    const conflicts = concurrent.filter((r) => r.status === 409)
    expect(conflicts).toHaveLength(3)
    for (const conflict of conflicts) {
      expect((await conflict.json()) as ErrorEnvelope).toMatchObject({ error: { code: 'duplicate_name' } })
    }
  })

  it('enforces the configurable DOOP_MAX_AGENT_KEYS ceiling concurrently across enrollment and settings', async () => {
    const mixed = await Promise.all([
      enroll(server.base, { name: 'cap-enroll-1' }),
      enroll(server.base, { name: 'cap-enroll-2' }),
      enroll(server.base, { name: 'cap-enroll-3' }),
      owner.post('/api/agent-keys', { name: 'cap-settings-1' }),
      owner.post('/api/agent-keys', { name: 'cap-settings-2' }),
    ])
    const minted = mixed.filter((r) => r.status === 200 || r.status === 201)
    expect(minted).toHaveLength(3)

    /* further creates fail with limit_reached (409) on enrollment and 400 on settings */
    const overEnroll = await enroll(server.base, { name: 'cap-overflow' })
    expect(overEnroll.status).toBe(409)
    expect((await overEnroll.json()) as ErrorEnvelope).toMatchObject({ error: { code: 'limit_reached' } })
    expect((await owner.post('/api/agent-keys', { name: 'cap-overflow-settings' })).status).toBe(400)

    /* deleting one key frees both its slot and its name */
    const listed = (await (await owner.get('/api/agent-keys')).json()) as { id: string; name: string }[]
    expect(listed).toHaveLength(3)
    const victim = listed[0]!
    expect((await owner.delete(`/api/agent-keys/${victim.id}`)).status).toBe(200)
    expect((await enroll(server.base, { name: victim.name })).status).toBe(201)
  })

  it('refuses a banned owner with 403 without leaking ban state to wrong secrets', async () => {
    await server.sql(`update "user" set banned = true where lower(email) = '${OWNER_EMAIL}'`)
    const badSecret = await enroll(server.base, { name: 'after-ban' }, { secret: 'wrong-secret' })
    expect(badSecret.status).toBe(401)
    expect((await badSecret.json()) as ErrorEnvelope).toMatchObject({ error: { code: 'unauthorized' } })

    const banned = await enroll(server.base, { name: 'after-ban' })
    expect(banned.status).toBe(403)
    expect((await banned.json()) as ErrorEnvelope).toMatchObject({ error: { code: 'owner_disabled' } })
  })
})
