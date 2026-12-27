import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import type { AddressInfo } from 'node:net'
import {
  activeExtensions,
  isLeanDisabledPath,
  leanGate,
  leanMode,
  unlessLean,
  unrecognisedLeanValue,
} from '../server/lean.ts'
import { extensions } from '../server/extensions.ts'
import { stubEnv, unstubAllEnvs } from './envStub.ts'

/**
 * Lean mode is one switch, DOOP_LEAN=1: the features it turns off answer as
 * routes that do not exist, and their background work never starts.
 */

/* lean is off unless a test turns it on, whatever the shell running the suite exports */
beforeEach(() => stubEnv('DOOP_LEAN', undefined))
afterEach(unstubAllEnvs)

describe('leanMode', () => {
  it('is on for 1 and true in any case', () => {
    for (const on of ['1', 'true', 'TRUE', 'True']) {
      stubEnv('DOOP_LEAN', on)
      expect(leanMode()).toBe(true)
    }
  })

  it('ignores whitespace around the value, as a compose environment list leaves it', () => {
    for (const on of ['true ', ' 1', '\tTRUE\n']) {
      stubEnv('DOOP_LEAN', on)
      expect(leanMode()).toBe(true)
    }
  })

  it('is off for anything else', () => {
    for (const off of [undefined, '', '0', 'false', 'yes', 'on', ' 2', 'truee']) {
      stubEnv('DOOP_LEAN', off)
      expect(leanMode()).toBe(false)
    }
  })
})

describe('unrecognisedLeanValue', () => {
  it('names a value that is set but neither on nor off, so the boot log can say it was ignored', () => {
    for (const value of ['yes', 'on', 'enabled', ' 2']) {
      stubEnv('DOOP_LEAN', value)
      expect(unrecognisedLeanValue()).toBe(value)
    }
  })

  it('is undefined for every spelling of on and off', () => {
    for (const value of [undefined, '', ' ', '1', 'true', 'TRUE ', '0', 'false', 'False']) {
      stubEnv('DOOP_LEAN', value)
      expect(unrecognisedLeanValue()).toBeUndefined()
    }
  })
})

describe('isLeanDisabledPath', () => {
  const disabled = [
    '/relay',
    '/relay/e/',
    '/relay/static/array.js',
    '/stripe/webhook',
    '/webhooks/slack',
    '/webhooks/linear/events',
    '/local-agent/mcp/abc',
    '/gemini-cloud/mcp/abc',
    '/api/live-activities',
    '/api/live-activities/config',
    '/api/community',
    '/api/community/abc/copy',
    '/api/automations',
    '/api/automations/abc/run',
    '/api/integrations',
    '/api/integrations/meta',
    '/api/integrations/linear/callback',
    '/api/model-account',
    '/api/model-account/models',
    '/api/model-account/chatgpt/device',
    '/api/agent-runners',
    '/api/agent-runners/default',
    '/api/agent-allowance',
    '/api/local-agent',
    '/api/local-agent/poll',
    '/api/image-model',
    '/api/billing',
    '/api/billing/plans',
    '/api/github/app',
    '/api/github/app/setup',
    '/api/canvases/c1/github',
    '/api/canvases/c1/github/app/start',
    '/api/canvases/c1/github/conn/import',
    '/api/canvases/c1/cards',
    '/api/canvases/c1/cards/t1/retry',
    '/api/canvases/c1/publish',
    '/api/canvases/c1/posthog',
    '/api/canvases/c1/posthog/heatmap',
    '/api/feedback/f1/retry',
    '/api/comments/x1/retry',
    '/api/workspaces/w1/billing/checkout',
    '/api/workspaces/w1/billing/portal',
    '/api/workspaces/w1/billing/sync',
    /* express matches routes case-insensitively and ignores a trailing slash */
    '/API/Billing/plans',
    '/api/community/',
  ]
  const kept = [
    '/healthz',
    '/api/locale-config',
    '/api/workspaces',
    '/api/workspaces/w1',
    '/api/workspaces/w1/members',
    '/api/agent-keys',
    '/api/webhooks',
    '/api/webhooks/h1',
    '/api/canvases',
    '/api/canvases/c1',
    '/api/canvases/c1/comments',
    '/api/canvases/c1/fonts',
    '/api/canvases/c1/duplicate',
    '/api/canvases/c1/export.pdf',
    '/api/comments/x1/replies',
    '/api/tasks/t1/feedback',
    '/api/comments/x1/resolve',
    '/api/frames/f1/comments',
    '/api/fonts',
    '/api/me',
    '/api/auth/sign-in/email',
    '/mcp',
    '/a/abc.png',
    '/i/abc.png',
    '/c/abc',
    '/api/canvases/c1/githubish',
    '/api/canvases/c1/storybook/import',
    '/api/canvases/c1/storybook/sources/s1/sync',
    '/api/communityx',
    '/relayed',
  ]

  it.each(disabled)('disables %s', (path) => {
    expect(isLeanDisabledPath(path)).toBe(true)
  })

  it.each(kept)('keeps %s', (path) => {
    expect(isLeanDisabledPath(path)).toBe(false)
  })
})

describe('activeExtensions', () => {
  it('is the whole list when lean is off, and only the Storybook import when it is on', () => {
    expect(activeExtensions(extensions)).toBe(extensions)
    expect(extensions.map(({ id }) => id)).toEqual(expect.arrayContaining(['linear', 'slack', 'posthog', 'storybook']))
    stubEnv('DOOP_LEAN', '1')
    expect(activeExtensions(extensions).map(({ id }) => id)).toEqual(['storybook'])
  })

  it('leaves out no canvas router whose path the gate lets through, so production answers 404', () => {
    stubEnv('DOOP_LEAN', '1')
    const on = activeExtensions(extensions)
    const off = extensions.filter((extension) => extension.canvasRouter && !on.includes(extension))
    expect(off.map(({ id }) => id)).toContain('posthog')
    for (const { id, canvasPath } of off)
      expect(isLeanDisabledPath(`/api/canvases/c1/${canvasPath ?? id}/x`), id).toBe(true)
  })
})

describe('unlessLean', () => {
  it('starts background work only when lean is off', () => {
    const start = vi.fn()
    stubEnv('DOOP_LEAN', '1')
    unlessLean(start)
    expect(start).not.toHaveBeenCalled()
    stubEnv('DOOP_LEAN', undefined)
    unlessLean(start)
    expect(start).toHaveBeenCalledOnce()
  })
})

describe('leanGate', () => {
  /** An app shaped like the server's: the gate first, then a real route. */
  async function serve() {
    const app = express()
    app.use(leanGate)
    app.get('/api/billing/plans', (_req, res) => res.json({ plans: [] }))
    app.get('/api/locale-config', (_req, res) => res.json({ ok: true }))
    const server = app.listen(0)
    await new Promise((resolve) => server.once('listening', resolve))
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    return { base, close: () => new Promise((resolve) => server.close(resolve)) }
  }

  it('answers a disabled route exactly as a route that does not exist', async () => {
    stubEnv('DOOP_LEAN', '1')
    const { base, close } = await serve()
    try {
      const gated = await fetch(`${base}/api/billing/plans`)
      const missing = await fetch(`${base}/api/nothing-here`)
      expect(gated.status).toBe(404)
      expect(gated.headers.get('content-type')).toBe(missing.headers.get('content-type'))
      expect((await gated.text()).replace('/api/billing/plans', '<path>')).toBe(
        (await missing.text()).replace('/api/nothing-here', '<path>'),
      )
      expect((await fetch(`${base}/api/locale-config`)).status).toBe(200)
    } finally {
      await close()
    }
  })

  it('lets every route through when lean is off', async () => {
    const { base, close } = await serve()
    try {
      const res = await fetch(`${base}/api/billing/plans`)
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ plans: [] })
    } finally {
      await close()
    }
  })
})
