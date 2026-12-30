import type { PGlite } from '@electric-sql/pglite'
import express from 'express'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { stubEnv, unstubAllEnvs } from './envStub.ts'

/* Lean mode stops new billing, never the cleanup of subscriptions Stripe already charges for. */

const stripeCalls = vi.hoisted(() => ({
  cancel: [] as string[],
  quantity: [] as number[],
}))
vi.mock('stripe', () => ({
  default: class {
    subscriptions = {
      cancel: async (id: string) => void stripeCalls.cancel.push(id),
      retrieve: async () => ({ status: 'active', items: { data: [{ id: 'si_seats', quantity: 1 }] } }),
    }
    subscriptionItems = {
      update: async (_id: string, { quantity }: { quantity: number }) => void stripeCalls.quantity.push(quantity),
    }
  },
}))
const database = vi.hoisted(() => ({ client: undefined as unknown as PGlite }))
vi.mock('../server/db/index.ts', async (original) => {
  const { migratedPglite } = await import('./support/pgliteSnapshot.ts')
  const { drizzle } = await import('drizzle-orm/pglite')
  database.client = await migratedPglite()
  return { ...(await original<object>()), db: drizzle(database.client) }
})
vi.mock('../server/canvas/store.ts', () => ({ store: { detachWorkspace: vi.fn(() => []) } }))
vi.mock('../server/assets/fonts.ts', () => ({ dropWorkspaceFonts: vi.fn(async () => undefined) }))
vi.mock('../server/http/userEvents.ts', () => ({ notifyUsers: vi.fn() }))

beforeEach(async () => {
  stripeCalls.cancel.length = 0
  stripeCalls.quantity.length = 0
  if (database.client) {
    await database.client.exec('delete from workspace_subscriptions; delete from stripe_subscriptions')
  }
})
afterEach(() => unstubAllEnvs())

/** Send `DELETE /:id` as the workspace owner through `workspacesRouter`. */
async function deleteWorkspaceRoute(router: express.Router, workspaceId: string) {
  const app = express()
  app.use((req, _res, next) => {
    req.user = { id: 'owner' } as typeof req.user
    next()
  })
  app.use(router)
  let server!: Server
  await new Promise<void>((resolve, reject) => {
    server = app.listen(0, '127.0.0.1', (error) => (error ? reject(error) : resolve()))
  })
  try {
    const port = (server.address() as AddressInfo).port
    const res = await fetch(`http://127.0.0.1:${port}/${workspaceId}`, { method: 'DELETE' })
    expect(res.status).toBe(200)
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
}

/** A fresh import, so billing.ts reads the Stripe key stubbed here. */
async function paidWorkspace(env: { lean?: string; stripeKey?: string }) {
  vi.resetModules()
  stubEnv('DOOP_LEAN', env.lean)
  stubEnv('STRIPE_SECRET_KEY', env.stripeKey)
  const { addPeople } = await import('./support/people.ts')
  await addPeople('owner', 'second')
  const { db } = await import('../server/db/index.ts')
  const t = await import('../server/db/schema.ts')
  const workspaces = await import('../server/workspaces/workspaces.ts')
  const members = await import('../server/workspaces/workspaceMembers.ts')
  const ws = await workspaces.createWorkspace('Paid team', 'owner')
  await db.insert(t.stripeSubscriptions).values({
    id: 'sub_paid',
    status: 'active',
    quantity: 1,
    interval: 'month',
    currentPeriodEnd: Date.now() + 86_400_000,
    cancelAtPeriodEnd: false,
  })
  await db.insert(t.workspaceSubscriptions).values({
    id: 'wsub_paid',
    workspaceId: ws.id,
    plan: 'team',
    stripeSubscriptionId: 'sub_paid',
    createdAt: Date.now(),
  })
  return { workspaces, members, ws }
}

describe.each([
  { mode: 'lean on', lean: '1' },
  { mode: 'lean off', lean: undefined },
])('with a Stripe key and $mode', ({ lean }) => {
  it('cancels the subscription of a deleted workspace', async () => {
    const { workspaces, ws } = await paidWorkspace({ lean, stripeKey: 'sk_test_doop_fake' })
    await deleteWorkspaceRoute(workspaces.workspacesRouter, ws.id)
    expect(stripeCalls.cancel).toEqual(['sub_paid'])
  })

  it('keeps the billed seats equal to the members', async () => {
    const { members, ws } = await paidWorkspace({ lean, stripeKey: 'sk_test_doop_fake' })
    await members.addMember(ws.id, 'second', 'member', 'owner')
    await vi.waitFor(() => expect(stripeCalls.quantity).toEqual([2]))
  })
})

it('touches nothing on Stripe without a key', async () => {
  const { workspaces, members, ws } = await paidWorkspace({ lean: '1' })
  await members.addMember(ws.id, 'second', 'member', 'owner')
  await deleteWorkspaceRoute(workspaces.workspacesRouter, ws.id)
  await new Promise((resolve) => setTimeout(resolve, 20))
  expect(stripeCalls).toEqual({ cancel: [], quantity: [] })
})
