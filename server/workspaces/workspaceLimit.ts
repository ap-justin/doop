import type { Canvas } from '../../shared/types.ts'
import { getWorkspace, workspaceNames } from './workspaces.ts'
import { isWorkspaceMember, workspaceRolesOf } from './workspaceMembers.ts'

/**
 * The limit an agent key or account webhook can carry: the workspaces whose
 * canvases it may reach, or null for every canvas its owner can reach. A
 * canvas is inside a limit only when it lives in one of the listed
 * workspaces and the owner is still a member there, so a personal canvas, a
 * canvas reached by invite or share link, and a workspace the owner has left
 * are outside every limit.
 */
export type WorkspaceLimit = readonly string[] | null

export interface LimitWorkspace {
  id: string
  name: string
}

/** Reads a requested limit: absent or null is no limit; a list must name at
 *  least one workspace, each one the caller belongs to. An unknown id and a
 *  workspace of someone else's get the same answer, so the check reveals
 *  nothing about workspaces the caller cannot see; an id in `current` (the
 *  limit being replaced, which the caller already holds) that the caller has
 *  since left is named as such. */
export async function parseWorkspaceLimit(
  userId: string,
  value: unknown,
  current: WorkspaceLimit = null,
): Promise<{ ok: true; limit: string[] | null } | { ok: false; error: string }> {
  if (value === undefined || value === null) return { ok: true, limit: null }
  if (!Array.isArray(value) || !value.every((id): id is string => typeof id === 'string'))
    return { ok: false, error: 'workspaceIds must be a list of workspace ids' }
  const ids = [...new Set(value)]
  if (!ids.length) return { ok: false, error: 'pick at least one workspace, or leave the limit off' }
  const [roles, names] = await Promise.all([workspaceRolesOf(userId), workspaceNames(ids)])
  const unreachable = ids.find((id) => !roles.has(id) || !names.has(id))
  if (unreachable === undefined) return { ok: true, limit: ids }
  if (current?.includes(unreachable) && (await getWorkspace(unreachable)))
    return { ok: false, error: `this account is no longer a member of workspace ${unreachable}` }
  return { ok: false, error: `no workspace with id ${unreachable}` }
}

/** Does the limit name this workspace (no limit names them all)? Membership is the caller's check. */
export function limitIncludes(limit: WorkspaceLimit, workspaceId: string): boolean {
  return !limit || limit.includes(workspaceId)
}

export async function withinWorkspaceLimit(
  limit: WorkspaceLimit,
  userId: string | undefined,
  canvas: Pick<Canvas, 'workspaceId'>,
): Promise<boolean> {
  if (!limit) return true
  const ws = canvas.workspaceId
  return !!ws && limit.includes(ws) && (await isWorkspaceMember(ws, userId)) && !!(await getWorkspace(ws))
}

/** A limit as the settings pages and agents see it: only the workspaces the
 *  owner can still reach, so one deleted or left since drops out. null is no
 *  limit; [] is a limit that reaches nothing any more. */
export async function describeWorkspaceLimit(
  limit: WorkspaceLimit,
  userId: string | undefined,
): Promise<LimitWorkspace[] | null> {
  if (!limit) return null
  if (!userId || !limit.length) return []
  const [roles, names] = await Promise.all([workspaceRolesOf(userId), workspaceNames(limit)])
  return limit.flatMap((id) => {
    const name = roles.has(id) ? names.get(id) : undefined
    return name !== undefined ? [{ id, name }] : []
  })
}
