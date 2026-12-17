import { createHash, timingSafeEqual } from 'node:crypto'
import { eq, sql } from 'drizzle-orm'
import express, { type Express, type Request, type Router } from 'express'
import * as agentKeys from './agentKeys.ts'
import { clientAddress } from './auth.ts'
import { db } from './db/index.ts'
import * as authSchema from './db/auth-schema.ts'
import { env } from './env.ts'
import { rateLimiter, type RateLimiter } from './rateLimit.ts'
import { parseWorkspaceLimit } from './workspaceLimit.ts'

/**
 * Opt-in server-side agent key enrollment (`POST /api/v1/enrollment/keys`).
 *
 * Disabled completely (404) unless both `DOOP_ENROLLMENT_SECRET` (>= 32 chars,
 * never starting with the `dpk_` agent-key prefix) and `DOOP_ENROLLMENT_OWNER_EMAIL`
 * are configured. Callers present `Authorization: Bearer <secret>` to mint scoped,
 * optionally workspace-limited agent keys owned by that configured account.
 *
 * Mounted ahead of `/api/v1` and the `/api` browser session gate; the enrollment
 * secret is checked here in constant time and is never accepted by `/mcp`, `/api/v1`
 * frame routes, or session-gated routes.
 */

const MIN_ENROLLMENT_SECRET_LENGTH = 32
const ENROLLMENT_RATE_LIMIT = 60
const ENROLLMENT_RATE_WINDOW_MS = 10 * 60_000
const ENROLLMENT_KEY_FIELDS = new Set(['name', 'scope', 'workspaceIds'])

interface EnrollmentConfig {
  secret: string
  ownerEmail: string
}

/** Validated enrollment configuration, or null when unset or invalid. */
export function enrollmentConfig(): EnrollmentConfig | null {
  const secret = env.DOOP_ENROLLMENT_SECRET?.trim() ?? ''
  const ownerEmail = env.DOOP_ENROLLMENT_OWNER_EMAIL?.trim().toLowerCase() ?? ''
  if (secret.length < MIN_ENROLLMENT_SECRET_LENGTH) return null
  if (agentKeys.isAgentKeySecret(secret)) return null
  if (!ownerEmail || !ownerEmail.includes('@') || /\s/.test(ownerEmail)) return null
  return { secret, ownerEmail }
}

/** Non-null boot warning when enrollment is partially or invalidly configured. Never echoes the secret. */
export function enrollmentConfigWarning(): string | null {
  const hasAny = Boolean(env.DOOP_ENROLLMENT_SECRET || env.DOOP_ENROLLMENT_OWNER_EMAIL)
  if (!hasAny || enrollmentConfig()) return null
  return 'set both DOOP_ENROLLMENT_SECRET (>= 32 chars, not starting with dpk_) and a valid DOOP_ENROLLMENT_OWNER_EMAIL'
}

function secretsMatch(provided: string, expected: string): boolean {
  const providedDigest = createHash('sha256').update(provided).digest()
  const expectedDigest = createHash('sha256').update(expected).digest()
  return timingSafeEqual(providedDigest, expectedDigest)
}

function extractBearer(header: string | undefined): string | null {
  const token = /^Bearer\s+(.+)$/i.exec(header ?? '')?.[1]
  return token && token.length > 0 ? token : null
}

interface EnrollmentRouterOptions {
  limiter?: RateLimiter
  getClientIp?: (req: Request) => string | null
}

export function createAgentEnrollmentRouter(options: EnrollmentRouterOptions = {}): Router {
  const router = express.Router()
  const limiter =
    options.limiter ?? rateLimiter({ limit: ENROLLMENT_RATE_LIMIT, windowMs: ENROLLMENT_RATE_WINDOW_MS })
  const getClientIp = options.getClientIp ?? clientAddress

  router.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store')
    if (!enrollmentConfig()) return res.status(404).json({ error: 'not found' })
    next()
  })

  router.post('/keys', async (req, res) => {
    const config = enrollmentConfig()
    if (!config) return res.status(404).json({ error: 'not found' })

    const address = getClientIp(req)
    const bucket = address ? `ip:${address}` : 'global'
    if (!limiter.take(bucket)) {
      const retryAfterSeconds = Math.max(1, Math.ceil(limiter.retryAfter(bucket) / 1000))
      return res
        .set('Retry-After', String(retryAfterSeconds))
        .status(429)
        .json({ error: 'too many enrollment requests — try again later' })
    }

    /* verify the shared secret before touching the database so unauthenticated
       callers cannot observe whether the configured owner account exists or is banned */
    const bearer = extractBearer(req.headers.authorization)
    if (!bearer || !secretsMatch(bearer, config.secret)) {
      return res.status(401).json({ error: 'unauthorized' })
    }

    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
      return res.status(400).json({ error: 'request body must be a JSON object' })
    }
    const body = req.body as Record<string, unknown>
    /* refused, not ignored: a misspelled workspaceIds would mint an unlimited key */
    const unknownField = Object.keys(body).find((field) => !ENROLLMENT_KEY_FIELDS.has(field))
    if (unknownField !== undefined) {
      return res.status(400).json({ error: `unknown field: ${unknownField}` })
    }

    if (typeof body.name !== 'string') {
      return res.status(400).json({ error: 'name is required' })
    }
    const name = body.name.trim()
    if (!name) {
      return res.status(400).json({ error: 'name is required' })
    }
    if (name.length > agentKeys.MAX_AGENT_KEY_NAME_LENGTH) {
      return res.status(400).json({ error: `name must be ${agentKeys.MAX_AGENT_KEY_NAME_LENGTH} characters or fewer` })
    }

    const scope = body.scope === undefined ? 'full' : body.scope
    if (!agentKeys.isAgentKeyScope(scope)) {
      return res.status(400).json({ error: `scope must be one of: ${agentKeys.AGENT_KEY_SCOPES.join(', ')}` })
    }

    const [owner] = await db
      .select({ id: authSchema.user.id, banned: authSchema.user.banned })
      .from(authSchema.user)
      .where(eq(sql`lower(${authSchema.user.email})`, config.ownerEmail))
      .limit(1)
    if (!owner) {
      return res.status(404).json({ error: 'enrollment owner account not found' })
    }
    if (owner.banned) {
      return res.status(403).json({ error: 'enrollment owner account is disabled' })
    }

    const limit = parseWorkspaceLimit(owner.id, body.workspaceIds)
    if (!limit.ok) {
      return res.status(400).json({ error: limit.error })
    }

    const created = await agentKeys.createUniqueAgentKey(owner.id, name, scope, limit.limit)
    if (!created.ok) {
      if (created.reason === 'owner_not_found') {
        return res.status(404).json({ error: 'enrollment owner account not found' })
      }
      if (created.reason === 'owner_banned') {
        return res.status(403).json({ error: 'enrollment owner account is disabled' })
      }
      if (created.reason === 'duplicate_name') {
        return res.status(409).json({ error: 'an agent key with that name already exists' })
      }
      return res.status(409).json({ error: 'agent key limit reached — revoke one you no longer use' })
    }

    const { id, name: keyName, start, scope: keyScope, workspaces, createdAt, secret } = created.key
    console.log(
      `[agent-enrollment] minted key id=${id} name=${JSON.stringify(keyName)} scope=${keyScope} owner=${owner.id}`,
    )
    return res.status(201).json({
      id,
      name: keyName,
      start,
      scope: keyScope,
      workspaces,
      createdAt,
      secret,
    })
  })

  router.use((_req, res) => {
    res.status(404).json({ error: 'not found' })
  })

  return router
}

export function mountAgentEnrollmentRoutes(app: Express): void {
  app.use('/api/v1/enrollment', createAgentEnrollmentRouter())
}
