import { createHash } from 'node:crypto'
import { and, count, desc, eq, sql } from 'drizzle-orm'
import { nanoid } from 'nanoid'
import { db } from './db/index.ts'
import { capture } from './analytics.ts'
import { agentConnectionEvent } from './extensions.ts'
import { agentKeys } from './db/schema.ts'
import { env } from './env.ts'
import { describeWorkspaceLimit, type LimitWorkspace, type WorkspaceLimit } from './workspaceLimit.ts'
import { session as authSession, user as authUser } from './db/auth-schema.ts'

/**
 * Agent keys: account-scoped bearer credentials for the /mcp endpoint.
 *
 * The OAuth flow assumes a human at a browser to approve the connection;
 * a headless agent (a Mastra workflow, n8n, CI) has neither. A key minted
 * here goes into that client's `Authorization: Bearer dpk_…` header and
 * resolves to its owner on EVERY request — so revocation (row deletion)
 * and account bans bite immediately, with no issued-token grace window.
 *
 * The secret leaves the server exactly once, in the create response. At
 * rest only its sha256 lives here: the nanoid carries ~190 bits of entropy,
 * so a plain hash is preimage-proof without bcrypt's cost per MCP call.
 */

const PREFIX = 'dpk_'

/** What a key may do over /mcp and /api/v1: `full` is every tool and route, `comment`
 *  only reads canvases and takes part in comment threads (see COMMENT_SCOPE_TOOLS;
 *  on /api/v1 anything but a read is a 403). */
export const AGENT_KEY_SCOPES = ['full', 'comment'] as const
export type AgentKeyScope = (typeof AGENT_KEY_SCOPES)[number]

export function isAgentKeyScope(value: unknown): value is AgentKeyScope {
  return AGENT_KEY_SCOPES.some((scope) => scope === value)
}

/** A stored scope this build does not know gets the narrower one. */
const asScope = (value: string): AgentKeyScope => (isAgentKeyScope(value) ? value : 'comment')

/** Maximum length of a stored agent key name. */
export const MAX_AGENT_KEY_NAME_LENGTH = 60

export interface AgentKeyInfo {
  id: string
  name: string
  /** the secret's first characters — enough to recognise, never to use */
  start: string
  scope: AgentKeyScope
  /** the workspaces the key is limited to; null = every canvas the owner can reach */
  workspaces: LimitWorkspace[] | null
  createdAt: number
  lastUsedAt: number | null
}

const publicColumns = {
  id: agentKeys.id,
  name: agentKeys.name,
  start: agentKeys.start,
  scope: agentKeys.scope,
  workspaceIds: agentKeys.workspaceIds,
  createdAt: agentKeys.createdAt,
  lastUsedAt: agentKeys.lastUsedAt,
}

function hash(secret: string): string {
  return createHash('sha256').update(secret).digest('hex')
}

/** Whether a bearer credential is ours — routes it away from the OAuth path
 *  before any lookup, so a malformed key never triggers OAuth discovery. */
export function isAgentKeySecret(bearer: string): boolean {
  return bearer.startsWith(PREFIX)
}

type KeyTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0]

/** Serialize all key creations for one account across both settings and enrollment,
 *  so concurrent calls under Postgres READ COMMITTED cannot race past DOOP_MAX_AGENT_KEYS
 *  or the enrollment duplicate-name check. */
async function lockUserKeyMint(tx: KeyTransaction, userId: string): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${userId}, 0))`)
}

async function insertAgentKey(
  tx: KeyTransaction,
  userId: string,
  name: string,
  scope: AgentKeyScope,
  workspaceIds: string[] | null,
  maxKeys: number,
): Promise<(AgentKeyInfo & { secret: string }) | null> {
  const [existing] = await tx.select({ total: count() }).from(agentKeys).where(eq(agentKeys.userId, userId))
  if ((existing?.total ?? 0) >= maxKeys) return null

  const secret = PREFIX + nanoid(32)
  const info: AgentKeyInfo = {
    id: nanoid(8),
    name,
    start: secret.slice(0, PREFIX.length + 4),
    scope,
    workspaces: describeWorkspaceLimit(workspaceIds, userId),
    createdAt: Date.now(),
    lastUsedAt: null,
  }
  await tx.insert(agentKeys).values({
    id: info.id,
    secretHash: hash(secret),
    userId,
    name: info.name,
    start: info.start,
    scope: info.scope,
    createdAt: info.createdAt,
    lastUsedAt: null,
    workspaceIds,
  })
  return { ...info, secret }
}

/** Reported once the key is stored, never from inside its transaction. */
function reportKeyCreated(userId: string): void {
  const event = agentConnectionEvent()
  if (event) capture(userId, event, { kind: 'key' })
}

/** null = the account is at DOOP_MAX_AGENT_KEYS. Acquires a per-user advisory
 *  transaction lock before counting and inserting so concurrent requests cannot
 *  race past the ceiling on either Postgres or embedded PGlite. */
export async function createAgentKey(
  userId: string,
  name: string,
  scope: AgentKeyScope = 'full',
  workspaceIds: string[] | null = null,
): Promise<(AgentKeyInfo & { secret: string }) | null> {
  const displayName = name.trim().slice(0, MAX_AGENT_KEY_NAME_LENGTH) || 'Agent key'
  const created = await db.transaction(async (tx) => {
    await lockUserKeyMint(tx, userId)
    return insertAgentKey(tx, userId, displayName, scope, workspaceIds, env.DOOP_MAX_AGENT_KEYS)
  })
  if (created) reportKeyCreated(userId)
  return created
}

type CreateUniqueAgentKeyResult =
  | { ok: true; key: AgentKeyInfo & { secret: string } }
  | { ok: false; reason: 'owner_not_found' | 'owner_banned' | 'duplicate_name' | 'limit_reached' }

/** Atomic enrollment mint: takes the shared per-user advisory lock and a non-key
 *  row lock on the owner so concurrent enrollment or settings calls cannot race
 *  past the ban check, case-insensitive duplicate-name check, or per-account cap. */
export async function createUniqueAgentKey(
  userId: string,
  name: string,
  scope: AgentKeyScope = 'full',
  workspaceIds: string[] | null = null,
): Promise<CreateUniqueAgentKeyResult> {
  const trimmedName = name.trim()
  const result = await db.transaction(async (tx): Promise<CreateUniqueAgentKeyResult> => {
    await lockUserKeyMint(tx, userId)
    const [owner] = await tx
      .select({ id: authUser.id, banned: authUser.banned })
      .from(authUser)
      .where(eq(authUser.id, userId))
      .for('no key update')
    if (!owner) return { ok: false, reason: 'owner_not_found' }
    if (owner.banned) return { ok: false, reason: 'owner_banned' }
    const [duplicate] = await tx
      .select({ id: agentKeys.id })
      .from(agentKeys)
      .where(and(eq(agentKeys.userId, userId), eq(sql`lower(${agentKeys.name})`, sql`lower(${trimmedName})`)))
      .limit(1)
    if (duplicate) return { ok: false, reason: 'duplicate_name' }
    const created = await insertAgentKey(tx, userId, trimmedName, scope, workspaceIds, env.DOOP_MAX_AGENT_KEYS)
    if (!created) return { ok: false, reason: 'limit_reached' }
    return { ok: true, key: created }
  })
  if (result.ok) reportKeyCreated(userId)
  return result
}

export async function listAgentKeys(userId: string): Promise<AgentKeyInfo[]> {
  const rows = await db
    .select(publicColumns)
    .from(agentKeys)
    .where(eq(agentKeys.userId, userId))
    .orderBy(desc(agentKeys.createdAt))
  return rows.map(({ workspaceIds, ...row }) => ({
    ...row,
    scope: asScope(row.scope),
    workspaces: describeWorkspaceLimit(workspaceIds, userId),
  }))
}

/** The `userAgent` of the browser sessions a key's editor extension opened for its
 *  canvas views (server/editorConnect.ts): they end with the key. */
export function embedSessionAgent(keyId: string): string {
  return `doop-editor-embed:${keyId}`
}

/** Revocation is deletion: the next MCP request with the secret gets a 401, and
 *  the canvas views an editor extension signed in with it are signed out. */
export async function deleteAgentKey(userId: string, id: string): Promise<boolean> {
  const gone = await db
    .delete(agentKeys)
    .where(and(eq(agentKeys.id, id), eq(agentKeys.userId, userId)))
    .returning({ id: agentKeys.id })
  if (gone.length)
    await db
      .delete(authSession)
      .where(and(eq(authSession.userId, userId), eq(authSession.userAgent, embedSessionAgent(id))))
  return gone.length > 0
}

/* lastUsedAt is display metadata ("still in use?"), not an audit log — one
   design task is dozens of MCP calls, so touch the row at most once a
   minute per key rather than on every call */
const touched = new Map<string, number>()
const TOUCH_INTERVAL_MS = 60_000

/** The MCP gate: a valid secret resolves to the account it acts as. */
export async function verifyAgentKey(
  secret: string,
): Promise<{ userId: string; keyId: string; scope: AgentKeyScope; workspaceIds: WorkspaceLimit } | null> {
  if (!/^dpk_[\w-]{20,}$/.test(secret)) return null
  const [key] = await db
    .select({
      id: agentKeys.id,
      userId: agentKeys.userId,
      scope: agentKeys.scope,
      workspaceIds: agentKeys.workspaceIds,
    })
    .from(agentKeys)
    .where(eq(agentKeys.secretHash, hash(secret)))
  if (!key) return null
  const now = Date.now()
  if (now - (touched.get(key.id) ?? 0) > TOUCH_INTERVAL_MS) {
    touched.set(key.id, now)
    db.update(agentKeys)
      .set({ lastUsedAt: now })
      .where(eq(agentKeys.id, key.id))
      .catch((err: unknown) => console.error('[agent-keys] lastUsedAt write failed', err))
  }
  return { userId: key.userId, keyId: key.id, scope: asScope(key.scope), workspaceIds: key.workspaceIds }
}
