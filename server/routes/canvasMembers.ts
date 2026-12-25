import type express from 'express'
import { eq, inArray } from 'drizzle-orm'
import { store } from '../store.ts'
import { mentionablePeople } from '../canvasPeople.ts'
import { avatarUrl } from '../../shared/avatar.ts'
import { canManageCanvas } from '../access.ts'
import { isCanvasRole } from '../../shared/canvasRole.ts'
import { db } from '../db/index.ts'
import * as authSchema from '../db/auth-schema.ts'
import { reportError } from '../errorReports.ts'
import { emailShare } from '../canvasShares.ts'
import { mailerConfigured } from '../mailer.ts'
import {
  createCanvasInvite,
  dropCanvasInvite,
  emailCanvasInvite,
  listCanvasInvites,
  revokeCanvasInvite,
  undoCanvasInvite,
} from '../inviteLinks.ts'
import * as userEvents from '../userEvents.ts'
import { requireCanvas } from '../middleware/canvasAccess.ts'
import { loadCanvas, loadCanvasContent } from '../middleware/canvasLoading.ts'

export function mountCanvasMemberRoutes(app: express.Express): void {
  /* ------------------------------------------------------------------ */
  /* Collaborators: Figma-style invites by email, each at a role (view,  */
  /* comment or edit) the link setting can raise but never lower. The    */
  /* owner and the workspace's admins manage them (members may remove    */
  /* themselves); the people list is visible to anyone with access.      */
  /* ------------------------------------------------------------------ */

  app.get('/api/canvases/:id/members', loadCanvasContent, async (req, res) => {
    const c = await requireCanvas(req, res, req.params.id, 'view')
    if (!c) return
    const ids = [...(c.ownerId ? [c.ownerId] : []), ...(c.memberIds ?? [])]
    const rows = ids.length
      ? await db
          .select({
            id: authSchema.user.id,
            name: authSchema.user.name,
            email: authSchema.user.email,
            image: authSchema.user.image,
          })
          .from(authSchema.user)
          .where(inArray(authSchema.user.id, ids))
      : []
    const byId = new Map(rows.map((r) => [r.id, r]))
    res.json(
      ids.map((id) => ({
        userId: id,
        name: byId.get(id)?.name ?? 'Unknown',
        email: byId.get(id)?.email ?? '',
        image: avatarUrl(byId.get(id)?.image),
        owner: id === c.ownerId,
        ...(id === c.ownerId ? {} : { role: c.memberRoles?.[id] ?? 'edit' }),
      })),
    )
  })

  /* the people a comment may @mention (owner, members, workspace members),
     names and faces only, for the comment field's picker */
  app.get('/api/canvases/:id/people', loadCanvas, async (req, res) => {
    const c = await requireCanvas(req, res, req.params.id, 'comment')
    if (!c) return
    mentionablePeople(c)
      .then((people) => res.json(people))
      .catch((err: unknown) => {
        reportError(err, { where: 'canvas.people', req })
        res.status(500).json({ error: 'could not list the people on this canvas' })
      })
  })

  app.post('/api/canvases/:id/members', loadCanvas, async (req, res) => {
    const c = await requireCanvas(req, res, req.params.id, 'edit')
    if (!c) return
    if (!(await canManageCanvas(req.user!.id, c)))
      return res.status(403).json({ error: 'only the owner or a workspace admin can invite people' })
    const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : ''
    if (!email) return res.status(400).json({ error: 'email required' })
    const role: unknown = req.body?.role ?? 'edit'
    if (!isCanvasRole(role)) return res.status(400).json({ error: 'role must be view, comment or edit' })
    const [row] = await db
      .select({
        id: authSchema.user.id,
        name: authSchema.user.name,
        email: authSchema.user.email,
        image: authSchema.user.image,
      })
      .from(authSchema.user)
      .where(eq(authSchema.user.email, email))
    if (!row) {
      /* no account yet: the invite becomes a link that creates one */
      if (!email.includes('@')) return res.status(400).json({ error: 'a valid email is required' })
      const { invite, link, write } = await createCanvasInvite(c.id, email, req.user!.id, role)
      try {
        await emailCanvasInvite(req.user!, email, c.name, link)
      } catch (err) {
        /* this link reached nobody: take back only this request's write, so an
           invite already pending for the address keeps its link */
        console.error('[invites] canvas invite email failed', err)
        await undoCanvasInvite(write).catch((undoErr) =>
          console.error('[invites] could not take back the unsent canvas invite', undoErr),
        )
        return res.status(502).json({ error: 'could not send the invite email. Try again.' })
      }
      /* with a mailer the link goes by email alone: the inviter never holds it */
      return res.json(mailerConfigured ? { invite, emailed: true } : { invite, link, emailed: false })
    }
    if (row.id === c.ownerId) return res.status(400).json({ error: 'the owner already has access' })
    const isNew = !c.memberIds?.includes(row.id)
    if (isNew) {
      await store.addMember(c.id, row.id, req.user!.id, role)
      void emailShare(req.user!, row.id, c)
      userEvents.notifyUsers([row.id], { type: 'canvases' })
    } else await store.setMemberRole(c.id, row.id, role)
    await dropCanvasInvite(c.id, email)
    res.json({ userId: row.id, name: row.name, email: row.email, image: avatarUrl(row.image), owner: false, role })
  })

  app.get('/api/canvases/:id/invites', loadCanvas, async (req, res) => {
    const c = await requireCanvas(req, res, req.params.id, 'edit')
    if (!c) return
    if (!(await canManageCanvas(req.user!.id, c)))
      return res.status(403).json({ error: 'only the owner or a workspace admin can see pending invites' })
    res.json(await listCanvasInvites(c.id))
  })

  app.delete('/api/canvases/:id/invites/:inviteId', loadCanvas, async (req, res) => {
    const c = await requireCanvas(req, res, req.params.id, 'edit')
    if (!c) return
    if (!(await canManageCanvas(req.user!.id, c)))
      return res.status(403).json({ error: 'only the owner or a workspace admin can revoke invites' })
    await revokeCanvasInvite(c.id, req.params.inviteId)
    res.json({ ok: true })
  })

  /* What one invited person may do on the canvas: view, comment or edit. */
  app.patch('/api/canvases/:id/members/:userId', loadCanvas, async (req, res) => {
    const c = await requireCanvas(req, res, req.params.id, 'edit')
    if (!c) return
    if (!(await canManageCanvas(req.user!.id, c)))
      return res.status(403).json({ error: 'only the owner or a workspace admin can change what people may do' })
    const role: unknown = req.body?.role
    if (!isCanvasRole(role)) return res.status(400).json({ error: 'role must be view, comment or edit' })
    if (!(await store.setMemberRole(c.id, req.params.userId, role)))
      return res.status(404).json({ error: 'not a collaborator' })
    res.json({ ok: true, role })
  })

  /* Take someone off the canvas: whoever may invite (its owner, the workspace's
     admins), or the person themselves, leaving */
  app.delete('/api/canvases/:id/members/:userId', loadCanvas, async (req, res) => {
    const c = await requireCanvas(req, res, req.params.id, 'view')
    if (!c) return
    if (!(await canManageCanvas(req.user!.id, c)) && req.params.userId !== req.user!.id)
      return res.status(403).json({ error: 'only the owner or a workspace admin can remove collaborators' })
    if (!(await store.removeMember(c.id, req.params.userId)))
      return res.status(404).json({ error: 'not a collaborator' })
    userEvents.notifyUsers([req.params.userId], { type: 'canvases' })
    /* an open tab of theirs stops hearing the room */
    res.json({ ok: true })
  })
}
