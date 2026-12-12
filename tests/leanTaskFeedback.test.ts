import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { stubEnv, unstubAllEnvs } from './envStub.ts'

/* Who a human reply to a task is addressed to. Lean runs no resident agent, so
   a reply addressed to a resident role would wait for a claim that never comes. */
vi.mock('../server/db/persist.ts', () => ({
  readTasks: async () => ({ tasks: [], feedback: [] }),
  saveTask: () => {},
  saveFeedback: () => {},
  saveComment: () => {},
  saveActivity: () => {},
  saveDecision: () => {},
  saveProposal: () => {},
  saveCanvas: () => {},
  saveFrame: () => {},
}))

/* addTaskFeedback wakes the resident through an unawaited import, which can
   outlive the env stub and start a real sweep */
vi.mock('../server/resident.ts', () => ({ onFeedback: vi.fn() }))

const actions = await import('../server/actions.ts')
const { store } = await import('../server/store.ts')

let canvasId: string

beforeEach(() => {
  actions.wire(
    () => {},
    () => {},
  )
  actions.hydrateLogs({
    tasks: new Map(),
    feedback: new Map(),
    decisions: new Map(),
    proposals: new Map(),
  })
  canvasId = store.createCanvas('lean feedback', 'alice').id
})

afterEach(() => {
  unstubAllEnvs()
})

/** A reply to a task run by an agent that called itself after a resident role. */
async function replyToCopywriterTask() {
  await actions.setAgentStatus(canvasId, { name: 'copywriter', kind: 'agent', color: '#000000' }, 'Writing the hero')
  const task = (await actions.tasks(canvasId))[0]!
  return (await actions.addTaskFeedback(canvasId, task.id, 'alice', 'warmer headline', 'alice'))!
}

describe('a reply to a task whose agent shares a resident role name', () => {
  it('is left unaddressed when lean is on, so any MCP agent can claim it', async () => {
    stubEnv('DOOP_LEAN', '1')
    const fb = await replyToCopywriterTask()
    expect(fb.targetAgent).toBeUndefined()
    expect((await actions.takeFeedbackFor(canvasId, { name: 'Claude Code' })).map((f) => f.id)).toEqual([fb.id])
  })

  it('goes to the resident role when lean is off', async () => {
    stubEnv('DOOP_LEAN', '')
    const fb = await replyToCopywriterTask()
    expect(fb.targetAgent).toBe('Copywriter')
    expect(await actions.takeFeedbackFor(canvasId, { name: 'Claude Code' })).toEqual([])
  })
})
