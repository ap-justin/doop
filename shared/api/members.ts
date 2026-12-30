import { z } from 'zod'
import type { CanvasRole } from '../canvasRole.ts'
import type { PendingCanvasInvite } from '../inviteLinks.ts'
import { json, type RouteTable } from './route.ts'

/* The people on one canvas: who was invited to it, and what each may do there. */

export interface CanvasMember {
  userId: string
  name: string
  email: string
  /** the profile photo's URL when the person uploaded one */
  image?: string
  owner: boolean
  /** what an invited member may do; unset for the owner */
  role?: CanvasRole
}

/** Someone a comment may @mention: a name and a face, never an address. */
export interface CanvasPerson {
  id: string
  name: string
  image?: string
}

const role = z.enum(['view', 'comment', 'edit'], 'role must be view, comment or edit')

/** Sharing a canvas lands one of two ways: an existing account is a collaborator at once;
 *  an unknown email gets an invite link (shown to the inviter, or sent by email when SMTP is set up). */
export type CanvasInviteResult = CanvasMember | { invite: PendingCanvasInvite; link?: string; emailed: boolean }

export const memberRoutes = {
  'GET /api/canvases/:id/members': { answer: json<CanvasMember[]>() },
  /* for an address with an account, or an invite link for an unknown address */
  'POST /api/canvases/:id/members': {
    body: z.object({
      email: z.string('email required').trim().toLowerCase().min(1, 'email required'),
      role: role.nullish().transform((given) => given ?? 'edit'),
    }),
    answer: json<CanvasInviteResult>(),
  },
  'GET /api/canvases/:id/invites': { answer: json<PendingCanvasInvite[]>() },
  'DELETE /api/canvases/:id/invites/:inviteId': { answer: json<{ ok: true }>() },
  'PATCH /api/canvases/:id/members/:userId': {
    body: z.object({ role }),
    answer: json<{ ok: true; role: CanvasRole }>(),
  },
  'DELETE /api/canvases/:id/members/:userId': { answer: json<{ ok: true }>() },
  /* whoever a comment may @mention: the owner, the members and the workspace's members */
  'GET /api/canvases/:id/people': { answer: json<CanvasPerson[]>() },
} satisfies RouteTable
