import { createHash, timingSafeEqual } from 'node:crypto'
import { eq, sql } from 'drizzle-orm'
import express, { type ErrorRequestHandler, type Express, type Request, type Response, type Router } from 'express'
import * as agentKeys from '../../accounts/agentKeys.ts'
import { clientAddress } from '../../accounts/auth.ts'
import { db } from '../../db/index.ts'
import * as authSchema from '../../db/authSchema.ts'
import { env } from '../../env.ts'
import { rateLimiter, type RateLimiter } from '../../http/rateLimit.ts'
import { parseWorkspaceLimit } from '../../workspaces/workspaceLimit.ts'

/**
 * Opt-in server-side agent key enrollment (`POST /api/v1/enrollment/keys`).
 *
 * Disabled completely (404) unless both `DOOP_ENROLLMENT_SECRET` (>= 32 chars,
 * never starting with the `dpk_` agent-key prefix) and `DOOP_ENROLLMENT_OWNER_EMAIL`
 * are configured. Callers present `Authorization: Bearer <secret>` to mint scoped,
 * optionally workspace-limited agent keys owned by that configured account.
 *
 * Mounted ahead of the global JSON parser, `/api/v1` agent-key auth, and the `/api`
 * browser session gate so disabled and unauthenticated requests are rejected before
 * any body parsing or database lookup, and the enrollment secret is never accepted
 * by `/mcp`, `/api/v1` frame routes, or session-gated routes.
 */

const MIN_ENROLLMENT_SECRET_LENGTH = 32
const ENROLLMENT_RATE_LIMIT = 60
const ENROLLMENT_RATE_WINDOW_MS = 10 * 60_000
const ENROLLMENT_MAX_BODY_BYTES = '16kb'
const ENROLLMENT_KEY_FIELDS = new Set(['name', 'scope', 'workspaceIds'])
const SIMPLE_EMAIL_RE = /^[^\s@]+@[^\s@]+$/

type EnrollmentErrorCode =
  | 'not_found'
  | 'rate_limited'
  | 'unauthorized'
  | 'unsupported_media_type'
  | 'too_large'
  | 'invalid'
  | 'owner_not_found'
  | 'owner_disabled'
  | 'duplicate_name'
  | 'limit_reached'

function fail(res: Response, status: number, code: EnrollmentErrorCode, message: string): Response {
  return res.status(status).json({ error: { code, message } })
}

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
  if (!SIMPLE_EMAIL_RE.test(ownerEmail)) return null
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
  const limiter = options.limiter ?? rateLimiter({ limit: ENROLLMENT_RATE_LIMIT, windowMs: ENROLLMENT_RATE_WINDOW_MS })
  const getClientIp = options.getClientIp ?? clientAddress
  const parseJson = express.json({ limit: ENROLLMENT_MAX_BODY_BYTES })

  router.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store')
    if (!enrollmentConfig()) return fail(res, 404, 'not_found', 'not found')
    next()
  })

  /* rate limit and verify the shared secret before parsing JSON or querying the
     database, so unauthenticated callers cannot probe owner state or force parsing */
  router.post(
    '/keys',
    (req, res, next) => {
      const config = enrollmentConfig()
      if (!config) return fail(res, 404, 'not_found', 'not found')

      const address = getClientIp(req)
      const bucket = address ? `ip:${address}` : 'global'
      if (!limiter.take(bucket)) {
        const retryAfterSeconds = Math.max(1, Math.ceil(limiter.retryAfter(bucket) / 1000))
        res.set('Retry-After', String(retryAfterSeconds))
        return fail(res, 429, 'rate_limited', 'too many enrollment requests; try again later')
      }

      const bearer = extractBearer(req.headers.authorization)
      if (!bearer || !secretsMatch(bearer, config.secret)) {
        return fail(res, 401, 'unauthorized', 'unauthorized')
      }

      if (!req.is('application/json')) {
        return fail(res, 415, 'unsupported_media_type', 'send JSON with Content-Type: application/json')
      }

      res.locals.enrollmentOwnerEmail = config.ownerEmail
      next()
    },
    parseJson,
    async (req, res) => {
      const ownerEmail = res.locals.enrollmentOwnerEmail as string
      if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
        return fail(res, 400, 'invalid', 'request body must be a JSON object')
      }
      const body = req.body as Record<string, unknown>
      /* refused, not ignored: a misspelled workspaceIds would mint an unlimited key */
      const unknownField = Object.keys(body).find((field) => !ENROLLMENT_KEY_FIELDS.has(field))
      if (unknownField !== undefined) {
        return fail(res, 400, 'invalid', `unknown field: ${unknownField}`)
      }

      if (typeof body.name !== 'string') {
        return fail(res, 400, 'invalid', 'name is required')
      }
      const name = body.name.trim()
      if (!name) {
        return fail(res, 400, 'invalid', 'name is required')
      }
      if (name.length > agentKeys.MAX_AGENT_KEY_NAME_LENGTH) {
        return fail(res, 400, 'invalid', `name must be ${agentKeys.MAX_AGENT_KEY_NAME_LENGTH} characters or fewer`)
      }

      const scope = body.scope === undefined ? 'full' : body.scope
      if (!agentKeys.isAgentKeyScope(scope)) {
        return fail(res, 400, 'invalid', `scope must be one of: ${agentKeys.AGENT_KEY_SCOPES.join(', ')}`)
      }

      const [owner] = await db
        .select({ id: authSchema.user.id, banned: authSchema.user.banned })
        .from(authSchema.user)
        .where(eq(sql`lower(${authSchema.user.email})`, ownerEmail))
        .limit(1)
      if (!owner) {
        return fail(res, 404, 'owner_not_found', 'enrollment owner account not found')
      }
      if (owner.banned) {
        return fail(res, 403, 'owner_disabled', 'enrollment owner account is disabled')
      }

      const limit = await parseWorkspaceLimit(owner.id, body.workspaceIds)
      if (!limit.ok) {
        return fail(res, 400, 'invalid', limit.error)
      }

      const created = await agentKeys.createUniqueAgentKey(owner.id, name, scope, limit.limit)
      if (!created.ok) {
        if (created.reason === 'owner_not_found') {
          return fail(res, 404, 'owner_not_found', 'enrollment owner account not found')
        }
        if (created.reason === 'owner_banned') {
          return fail(res, 403, 'owner_disabled', 'enrollment owner account is disabled')
        }
        if (created.reason === 'duplicate_name') {
          return fail(res, 409, 'duplicate_name', 'an agent key with that name already exists')
        }
        return fail(res, 409, 'limit_reached', 'agent key limit reached; revoke one you no longer use')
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
    },
  )

  router.use((_req, res) => {
    fail(res, 404, 'not_found', 'not found')
  })

  const parseErrors: ErrorRequestHandler = (error, _req, res, next) => {
    if (res.headersSent) return next(error)
    const type = typeof error === 'object' && error !== null ? (error as { type?: unknown }).type : undefined
    if (type === 'entity.too.large') {
      return fail(res, 413, 'too_large', 'enrollment request body is too large')
    }
    if (type === 'charset.unsupported' || type === 'encoding.unsupported') {
      return fail(res, 415, 'unsupported_media_type', 'unsupported request charset or encoding')
    }
    if (type === 'entity.parse.failed') {
      return fail(res, 400, 'invalid', 'request body must be valid JSON')
    }
    next(error)
  }
  router.use(parseErrors)

  return router
}

export function mountAgentEnrollmentRoutes(app: Express): void {
  app.use('/api/v1/enrollment', createAgentEnrollmentRouter())
}
