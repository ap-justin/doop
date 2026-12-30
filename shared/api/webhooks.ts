import { z } from 'zod'
import { WEBHOOK_EVENTS, type WebhookDeliveryResult, type WebhookInfo } from '../webhooks.ts'
import type { WorkspaceLimit } from './agentSettings.ts'
import { json, type RouteTable } from './route.ts'

/** A webhook as the settings list carries it, with its workspace limit. */
export type WebhookListing = WebhookInfo & { workspaces: WorkspaceLimit }

/* A person's outbound webhooks. The secret is answered once, when a webhook is made or its secret
   is rotated. */

/** Like `worded`, but keeps unrecognized-key errors naming the misspelled field. */
const strictWorded = <Schema extends z.ZodType>(text: string, schema: Schema) =>
  z.preprocess((sent: z.input<Schema>, context) => {
    const parsed = schema.safeParse(sent)
    if (!parsed.success) {
      const unknown = parsed.error.issues.find((issue) => issue.code === 'unrecognized_keys')
      context.addIssue(unknown ? `unknown field: ${unknown.keys.join(', ')}` : text)
    }
    return sent
  }, schema)

const workspaceIds = z.array(z.string()).nullable().optional()
const webhook = z
  .object({ url: z.string().trim().min(1), events: z.array(z.enum(WEBHOOK_EVENTS)).min(1), workspaceIds })
  .strict()
const change = z
  .object({
    url: z.string().trim().min(1).optional(),
    events: z.array(z.enum(WEBHOOK_EVENTS)).min(1).optional(),
    enabled: z.boolean().optional(),
    workspaceIds,
  })
  .strict()
  .refine(
    (fields) =>
      fields.url !== undefined ||
      fields.events !== undefined ||
      fields.enabled !== undefined ||
      fields.workspaceIds !== undefined,
    'nothing to change',
  )

export const webhookRoutes = {
  'GET /api/webhooks': { answer: json<WebhookListing[]>() },
  'POST /api/webhooks': {
    body: strictWorded('a URL and at least one event are required', webhook),
    answer: json<WebhookListing & { secret: string }>(),
  },
  'PATCH /api/webhooks/:id': { body: strictWorded('invalid webhook change', change), answer: json<WebhookListing>() },
  'DELETE /api/webhooks/:id': { answer: json<{ ok: true }>() },
  'POST /api/webhooks/:id/rotate': { answer: json<{ secret: string }>() },
  /** sends it an event and says what came back */
  'POST /api/webhooks/:id/test': { answer: json<WebhookDeliveryResult>() },
} satisfies RouteTable
