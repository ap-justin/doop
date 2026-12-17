import http from 'node:http'
import type { AddressInfo } from 'node:net'
import express from 'express'
import { afterEach, describe, expect, it } from 'vitest'
import { createAgentEnrollmentRouter, enrollmentConfig, enrollmentConfigWarning } from '../server/agentEnrollment.ts'
import { emptyBodyByDefault } from '../server/http.ts'
import { rateLimiter } from '../server/rateLimit.ts'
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

  it('rejects partial, short, dpk_-prefixed, or invalid-email configs without echoing the secret', () => {
    stubEnv('DOOP_ENROLLMENT_SECRET', VALID_SECRET)
    stubEnv('DOOP_ENROLLMENT_OWNER_EMAIL', undefined)
    expect(enrollmentConfig()).toBeNull()
    expect(enrollmentConfigWarning()).toContain('DOOP_ENROLLMENT_OWNER_EMAIL')
    expect(enrollmentConfigWarning()).not.toContain(VALID_SECRET)

    const shortSecret = 'short-secret-value-under-32-chr'
    stubEnv('DOOP_ENROLLMENT_SECRET', shortSecret)
    stubEnv('DOOP_ENROLLMENT_OWNER_EMAIL', 'owner@example.com')
    expect(enrollmentConfig()).toBeNull()
    expect(enrollmentConfigWarning()).not.toContain(shortSecret)

    const keyLikeSecret = 'dpk_0123456789abcdef0123456789abcdef012345'
    stubEnv('DOOP_ENROLLMENT_SECRET', keyLikeSecret)
    expect(enrollmentConfig()).toBeNull()
    expect(enrollmentConfigWarning()).not.toContain(keyLikeSecret)

    stubEnv('DOOP_ENROLLMENT_SECRET', VALID_SECRET)
    stubEnv('DOOP_ENROLLMENT_OWNER_EMAIL', 'not-an-email')
    expect(enrollmentConfig()).toBeNull()
    expect(enrollmentConfigWarning()).not.toBeNull()
  })

  it('normalizes valid secret and owner email', () => {
    stubEnv('DOOP_ENROLLMENT_SECRET', `  ${VALID_SECRET}  `)
    stubEnv('DOOP_ENROLLMENT_OWNER_EMAIL', '  Owner@Example.COM  ')
    expect(enrollmentConfig()).toEqual({
      secret: VALID_SECRET,
      ownerEmail: 'owner@example.com',
    })
    expect(enrollmentConfigWarning()).toBeNull()
  })
})

describe('enrollment rate limiting', () => {
  it('throttles bursts with 429, Retry-After and Cache-Control: no-store', async () => {
    stubEnv('DOOP_ENROLLMENT_SECRET', VALID_SECRET)
    stubEnv('DOOP_ENROLLMENT_OWNER_EMAIL', 'owner@example.com')

    const app = express()
    app.use(express.json())
    app.use(emptyBodyByDefault)
    app.use(
      '/api/v1/enrollment',
      createAgentEnrollmentRouter({
        limiter: rateLimiter({ limit: 2, windowMs: 60_000 }),
        getClientIp: () => '203.0.113.10',
      }),
    )

    const server = http.createServer(app)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
      const { port } = server.address() as AddressInfo
      const url = `http://127.0.0.1:${port}/api/v1/enrollment/keys`
      const postBadSecret = () =>
        fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer wrong' },
          body: JSON.stringify({ name: 'bot-a' }),
        })

      expect((await postBadSecret()).status).toBe(401)
      expect((await postBadSecret()).status).toBe(401)
      const throttled = await postBadSecret()
      expect(throttled.status).toBe(429)
      expect(throttled.headers.get('cache-control')).toBe('no-store')
      expect(Number(throttled.headers.get('retry-after'))).toBeGreaterThanOrEqual(1)
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
})
