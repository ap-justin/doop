import { blockedRecipients } from '../userBlocks.ts'
import type express from 'express'
import { eq, inArray } from 'drizzle-orm'
import { store } from '../../canvas/store.ts'
import { mentionablePeople } from '../../canvas/canvasPeople.ts'
import { avatarUrl } from '../../../shared/avatar.ts'
import { canManageCanvas } from '../access.ts'
import { provided, refuse, routesOn } from '../../http/apiRoute.ts'
import { db } from '../../db/index.ts'
import * as authSchema from '../../db/authSchema.ts'
import { emailShare } from '../canvasShares.ts'
import { mailerConfigured } from '../../ops/mailer.ts'
import {
  createCanvasInvite,
  dropCanvasInvite,
  emailCanvasInvite,
  listCanvasInvites,
  revokeCanvasInvite,
  undoCanvasInvite,
} from './inviteLinks.ts'
import * as userEvents from '../../http/userEvents.ts'
import { loadCanvas, loadCanvasContent } from '../../http/middleware/canvasLoading.ts'
import { canvas } from '../../http/middleware/gates.ts'

const account = {
  id: authSchema.user.id,
  name: authSchema.user.name,
  email: authSchema.user.email,
  image: authSchema.user.image,
}

/** Whoever runs the canvas: its owner, or an admin of its workspace. */
const manager = (doing: string) =>
  provided(
    canvas('edit', loadCanvas),
    async ({ canvas, user }) =>
      !(await canManageCanvas(user.id, canvas)) && refuse(403, `only the owner or a workspace admin can ${doing}`),
  )

export function mountCanvasMemberRoutes(app: express.Express): void {
  const on = routesOn(app)

  /* ------------------------------------------------------------------ */
  /* Collaborators: Figma-style invites. The owner invites existing doop */
  /* accounts by email; members get full edit access regardless of the   */
  /* link setting. Management is owner-only (members may remove          */
  /* themselves); the people list is visible to anyone with access.      */
  /* ------------------------------------------------------------------ */

  on('GET /api/canvases/:id/members', canvas('view', loadCanvasContent), async ({ canvas }) => {
    const ids = [...(canvas.ownerId ? [canvas.ownerId] : []), ...(canvas.memberIds ?? [])]
    const rows = ids.length
      ? await db.select(account).from(authSchema.user).where(inArray(authSchema.user.id, ids))
      : []
    const byId = new Map(rows.map((row) => [row.id, row]))
    return ids.map((id) => ({
      userId: id,
      name: byId.get(id)?.name ?? 'Unknown',
      email: byId.get(id)?.email ?? '',
      image: avatarUrl(byId.get(id)?.image),
      owner: id === canvas.ownerId,
      ...(id === canvas.ownerId ? {} : { role: canvas.memberRoles?.[id] ?? 'edit' }),
    }))
  })

  on('GET /api/canvases/:id/people', canvas('comment', loadCanvas), ({ canvas }) => mentionablePeople(canvas))

  on('POST /api/canvases/:id/members', manager('invite people'), async ({ canvas, user, body: { email, role } }) => {
    const [row] = await db.select(account).from(authSchema.user).where(eq(authSchema.user.email, email))
    if (!row) {
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return refuse(400, 'a valid email is required')
      const { invite, link, write } = await createCanvasInvite(canvas.id, email, user.id, role)
      try {
        await emailCanvasInvite(user, email, canvas.name, link)
      } catch (err) {
        /* roll back only this request's write, so an invite already pending for the address keeps its link */
        console.error('[invites] canvas invite email failed', err)
        await undoCanvasInvite(write).catch((undoErr) =>
          console.error('[invites] could not take back the unsent canvas invite', undoErr),
        )
        return refuse(502, 'could not send the invite email. Try again.')
      }
      /* with a mailer the link goes by email alone: the inviter never holds it */
      return mailerConfigured ? { invite, emailed: true } : { invite, link, emailed: false }
    }
    if (row.id === canvas.ownerId) return refuse(400, 'the owner already has access')
    if (canvas.memberIds?.includes(row.id)) await store.setMemberRole(canvas.id, row.id, role)
    else {
      if ((await blockedRecipients(user.id, [row.id])).size)
        return refuse(403, 'This person is unavailable for invitations.')
      await store.addMember(canvas.id, row.id, user.id, role)
      void emailShare(user, row.id, canvas)
      userEvents.notifyUsers([row.id], { type: 'canvases' })
    }
    await dropCanvasInvite(canvas.id, email)
    return { userId: row.id, name: row.name, email: row.email, image: avatarUrl(row.image), owner: false, role }
  })

  on('GET /api/canvases/:id/invites', manager('see pending invites'), ({ canvas }) => listCanvasInvites(canvas.id))

  on('DELETE /api/canvases/:id/invites/:inviteId', manager('revoke invites'), async ({ canvas, params }) => {
    await revokeCanvasInvite(canvas.id, params.inviteId)
    return { ok: true }
  })

  on(
    'PATCH /api/canvases/:id/members/:userId',
    manager('change what people may do'),
    async ({ canvas, params, body: { role } }) =>
      (await store.setMemberRole(canvas.id, params.userId, role))
        ? { ok: true, role }
        : refuse(404, 'not a collaborator'),
  )

  /* whoever may invite, or the person themselves, leaving */
  on('DELETE /api/canvases/:id/members/:userId', canvas('view', loadCanvas), async ({ canvas, user, params }) => {
    if (!(await canManageCanvas(user.id, canvas)) && params.userId !== user.id)
      return refuse(403, 'only the owner or a workspace admin can remove collaborators')
    if (!(await store.removeMember(canvas.id, params.userId))) return refuse(404, 'not a collaborator')
    /* an open tab of theirs stops hearing the room */
    userEvents.notifyUsers([params.userId], { type: 'canvases' })
    return { ok: true }
  })
}
