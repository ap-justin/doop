import http from 'node:http'
import type { AddressInfo } from 'node:net'
import express from 'express'
import { afterEach, describe, expect, it } from 'vitest'
import {
  createAgentEnrollmentRouter,
  enrollmentConfig,
  enrollmentConfigWarning,
} from '../server/agents/routes/agentEnrollment.ts'
import { rateLimiter } from '../server/http/rateLimit.ts'
import { stubEnv, unstubAllEnvs } from './envStub.ts'

const VALID_SECRET = 'enroll-secret-0123456789abcdef0123456789abcdef'

afterEach(unstubAllEnvs)

describe('enrollmentConfig', () => {
  it('stays off with no warning when both variables are unset', () => {
    stubEnv('DOOP_ENROLLMENT_SECRET', undefined)
    stubEnv('DOOP_ENROLLMENT_OWNER_EMAIL', undefined)
    expect(enrollmentConfig()).toBeNull()
    expect(enrollmentConfigWarning()).toBeNull()
  })

  it('rejects partial, short, dpk_-prefixed, or malformed-email configs without echoing the secret', () => {
    stubEnv('DOOP_ENROLLMENT_SECRET', VALID_SECRET)
    stubEnv('DOOP_ENROLLMENT_OWNER_EMAIL', undefined)
    expect(enrollmentConfig()).toBeNull()
    expect(enrollmentConfigWarning()).toContain('DOOP_ENROLLMENT_OWNER_EMAIL')
    expect(enrollmentConfigWarning()).not.toContain(VALID_SECRET)

    stubEnv('DOOP_ENROLLMENT_SECRET', undefined)
    stubEnv('DOOP_ENROLLMENT_OWNER_EMAIL', 'owner@example.com')
    expect(enrollmentConfig()).toBeNull()
    expect(enrollmentConfigWarning()).toContain('DOOP_ENROLLMENT_SECRET')

    const shortSecret = 'short-secret-value-under-32-chr'
    stubEnv('DOOP_ENROLLMENT_SECRET', `  ${shortSecret}  `)
    stubEnv('DOOP_ENROLLMENT_OWNER_EMAIL', 'owner@example.com')
    expect(enrollmentConfig()).toBeNull()
    expect(enrollmentConfigWarning()).not.toContain(shortSecret)

    const keyLikeSecret = 'dpk_0123456789abcdef0123456789abcdef012345'
    stubEnv('DOOP_ENROLLMENT_SECRET', keyLikeSecret)
    stubEnv('DOOP_ENROLLMENT_OWNER_EMAIL', 'owner@example.com')
    expect(enrollmentConfig()).toBeNull()
    expect(enrollmentConfigWarning()).not.toContain(keyLikeSecret)

    for (const badEmail of ['not-an-email', '@', 'owner@', '@example.com', 'a@b@c', 'a b@example.com']) {
      stubEnv('DOOP_ENROLLMENT_SECRET', VALID_SECRET)
      stubEnv('DOOP_ENROLLMENT_OWNER_EMAIL', badEmail)
      expect(enrollmentConfig()).toBeNull()
      const warning = enrollmentConfigWarning()
      expect(warning).toContain('DOOP_ENROLLMENT_OWNER_EMAIL')
      expect(warning).not.toContain(VALID_SECRET)
    }
  })

  it('normalizes valid secret (including exact 32-char boundary) and owner email', () => {
    const exact32 = 'a'.repeat(32)
    stubEnv('DOOP_ENROLLMENT_SECRET', `  ${exact32}  `)
    stubEnv('DOOP_ENROLLMENT_OWNER_EMAIL', '  Owner@Example.COM  ')
    expect(enrollmentConfig()).toEqual({
      secret: exact32,
      ownerEmail: 'owner@example.com',
    })
    expect(enrollmentConfigWarning()).toBeNull()
  })
})

describe('enrollment rate limiting', () => {
  it('throttles per-IP bursts, isolates distinct IPs, and falls back to a global bucket when IP is null', async () => {
    stubEnv('DOOP_ENROLLMENT_SECRET', VALID_SECRET)
    stubEnv('DOOP_ENROLLMENT_OWNER_EMAIL', 'owner@example.com')

    let currentIp: string | null = '203.0.113.10'
    const app = express()
    app.use(
      '/api/v1/enrollment',
      createAgentEnrollmentRouter({
        limiter: rateLimiter({ limit: 2, windowMs: 60_000 }),
        getClientIp: () => currentIp,
      }),
    )

    const server = http.createServer(app)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
      const { port } = server.address() as AddressInfo
      const url = `http://127.0.0.1:${port}/api/v1/enrollment/keys`
      const post = (secret: string, body: unknown) =>
        fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${secret}` },
          body: JSON.stringify(body),
        })

      /* both 401 and 400 consume the IP bucket */
      expect((await post('wrong', { name: 'bot-a' })).status).toBe(401)
      expect((await post(VALID_SECRET, { name: '' })).status).toBe(400)
      const throttled = await post(VALID_SECRET, { name: 'bot-a' })
      expect(throttled.status).toBe(429)
      expect(throttled.headers.get('cache-control')).toBe('no-store')
      expect(Number(throttled.headers.get('retry-after'))).toBeGreaterThanOrEqual(1)
      expect((await throttled.json()) as { error: { code: string } }).toMatchObject({
        error: { code: 'rate_limited' },
      })

      /* a distinct IP gets its own bucket */
      currentIp = '203.0.113.11'
      expect((await post('wrong', { name: 'bot-b' })).status).toBe(401)

      /* null IP falls back to the shared global bucket instead of bypassing limits */
      currentIp = null
      expect((await post('wrong', { name: 'bot-c' })).status).toBe(401)
      expect((await post('wrong', { name: 'bot-c' })).status).toBe(401)
      const globalThrottled = await post('wrong', { name: 'bot-c' })
      expect(globalThrottled.status).toBe(429)
      expect((await globalThrottled.json()) as { error: { code: string } }).toMatchObject({
        error: { code: 'rate_limited' },
      })
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
})
