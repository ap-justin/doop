// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Canvas } from '../shared/types'

/* What lean mode swaps or hides because the in-app Doop Agent is gone, and the
   welcome survey, whose answers a self-hosted canvas has no use for. */

const onboarding = vi.hoisted(() => vi.fn(() => Promise.resolve({ profile: null })))
const account = vi.hoisted(() => ({ loaded: true }))

vi.mock('../src/lib/api', () => ({
  api: {
    addCard: vi.fn(() => Promise.resolve({})),
    agentAllowance: vi.fn(() => Promise.resolve({ used: 0, limit: 5, byoModel: false })),
    agentRunners: () => Promise.resolve({ runners: [] }),
    listCustomAgents: () => Promise.resolve([]),
    listBuiltInAgents: () => Promise.resolve([]),
    listSkills: () => Promise.resolve([]),
    imageDescriptions: () => Promise.resolve({ mode: 'off', describer: { label: null, reason: 'off' }, paidBy: null }),
    onboarding,
    notificationSettings: () => Promise.resolve({ commentEmails: true, emailConfigured: true }),
  },
  ApiError: class ApiError extends Error {},
}))
vi.mock('../src/lib/posthog', () => ({ posthog: { capture: vi.fn() } }))
vi.mock('../src/lib/auth', () => ({ authClient: { useSession: () => ({ data: { user: { id: 'alice' } } }) } }))
vi.mock('../src/lib/me', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useMe: (userId: string | undefined) => (userId && account.loaded ? { id: userId } : null),
}))
vi.mock('../src/lib/accountPassword', () => ({ accountHasPassword: () => Promise.resolve(false) }))
vi.mock('../src/components/DeleteAccount', () => ({ DeleteAccountCard: () => null }))
vi.mock('../src/lib/frameClipboard', () => ({ uploadImageFrames: () => Promise.resolve([]) }))
vi.mock('../src/components/ChatPanel', () => ({ ChatPanel: () => null }))
vi.mock('../src/components/MemoryPanel', () => ({ MemoryPanel: () => null }))
vi.mock('../src/components/ModelAccount', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  ModelAccountPanel: () => null,
}))
vi.mock('../src/components/ImageModelCard', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  ImageModelCard: () => null,
}))
vi.mock('../src/components/DashShell', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  AccountMenu: () => null,
}))

const { useStore } = await import('../src/lib/store')
const { setLean } = await import('../src/lib/lean')
const { ActivityPanel } = await import('../src/components/ActivityPanel')
const { TooltipProvider } = await import('../src/components/ui/tooltip')
const { GeneralSettings } = await import('../src/components/GeneralSettings')
const { Settings } = await import('../src/pages/Settings')
const { workspacePanesFor } = await import('../src/components/AppRail')
const { ComponentsPanel } = await import('../src/components/ComponentsPanel')
const { useOnboardingAsk } = await import('../src/hooks/use-onboarding')
const { AccountSettings } = await import('../src/components/AccountSettings')

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const canvas = { id: 'c1', name: 'Canvas', frames: [], pages: [] } as unknown as Canvas

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
  setLean(false)
})

describe('the Agents tab with no tasks', () => {
  beforeEach(() => {
    useStore.setState({ canvas, tasks: [], panelTab: 'tasks', composerFocusAt: 0, composerDrafts: {} })
  })

  async function renderPanel() {
    await act(async () =>
      root.render(
        <TooltipProvider>
          <ActivityPanel canvasId="c1" onClose={() => {}} />
        </TooltipProvider>,
      ),
    )
  }

  it('points at the composer below when lean is off', async () => {
    await renderPanel()
    expect(container.textContent).toContain('Ask the Doop Agent below')
  })

  it('points at connecting an MCP agent when lean is on', async () => {
    setLean(true)
    await renderPanel()
    expect(container.textContent).toContain('No tasks yet. Connect an MCP agent')
    expect(container.textContent).not.toContain('Ask the Doop Agent below')
  })
})

describe('the Components tab', () => {
  const renderPanel = async () => {
    useStore.setState({ canvas })
    const shared = { status: null, reload: () => {} } as unknown as Parameters<typeof ComponentsPanel>[0]['shared']
    await act(async () => root.render(<ComponentsPanel shared={shared} />))
  }

  it('offers Community components when lean is off', async () => {
    await renderPanel()
    expect(container.textContent).toContain('Browse Community')
  })

  it('offers only other canvases when lean is on, as the server refuses Community', async () => {
    setLean(true)
    await renderPanel()
    expect(container.textContent).toContain('Import from another canvas')
    expect(container.textContent).not.toContain('Browse Community')
  })
})

describe('Settings → General', () => {
  const promptBoxSwitch = () => container.querySelector('#show-prompt-box')

  it('offers the Show Prompt Box switch when lean is off', async () => {
    await act(async () => root.render(<GeneralSettings />))
    expect(promptBoxSwitch()).not.toBeNull()
  })

  it('drops the Show Prompt Box card when lean is on', async () => {
    setLean(true)
    await act(async () => root.render(<GeneralSettings />))
    expect(promptBoxSwitch()).toBeNull()
    expect(container.textContent).not.toContain('Show Prompt Box')
  })
})

/* one list drives both the rail's rows under a workspace and the panes the
   Workspace page will open, so a ?pane=agents link falls back to members */
describe("a workspace's panes", () => {
  it('include Agents when lean is off', () => {
    expect(workspacePanesFor('owner', false)).toContain('agents')
    expect(workspacePanesFor('member', false)).toContain('agents')
  })

  it('leave Agents out when lean is on, for every role', () => {
    expect(workspacePanesFor('owner', true)).toEqual(['members', 'groups', 'fonts', 'libraries', 'billing', 'general'])
    expect(workspacePanesFor('member', true)).toEqual(['members', 'fonts', 'libraries'])
  })
})

describe('Settings opened on the Doop Agent pane', () => {
  const heading = () => container.querySelector('h1')?.textContent

  afterEach(() => window.history.replaceState(null, '', '/'))

  it('falls back to General when lean turns on after it opened', async () => {
    window.history.replaceState(null, '', '/settings?pane=agent')
    await act(async () => root.render(<Settings />))
    expect(heading()).toBe('Doop Agent')

    await act(async () => setLean(true))
    expect(heading()).toBe('General')
    expect(container.textContent).toContain('Make Doop work the way you like in this browser.')
    expect(container.textContent).not.toContain('Your connections, and the one the agent runs on')
  })
})

describe('the welcome survey', () => {
  const survey = () => document.querySelector('[data-testid="onboarding-survey"]')
  const updateAnswers = () =>
    [...container.querySelectorAll('button')].find((button) => button.textContent === 'Update answers')
  let pending: boolean[]

  /* what Home and a canvas do with the hook: render the survey, hold other prompts while it is pending */
  function Page() {
    const ask = useOnboardingAsk('alice')
    pending.push(ask.pending)
    return ask.survey
  }

  beforeEach(() => {
    pending = []
    onboarding.mockClear()
  })

  afterEach(() => {
    account.loaded = true
  })

  /* the page is up before the account has loaded, as on a real visit */
  async function openPage() {
    account.loaded = false
    await act(async () => root.render(<Page />))
    account.loaded = true
    await act(async () => root.render(<Page />))
  }

  it('opens for an account with no answers when lean is off, holding other prompts until it is known', async () => {
    await openPage()
    expect(survey()).not.toBeNull()
    expect(pending[0]).toBe(true)
    expect(pending.slice(0, -1)).not.toContain(false)
    expect(pending.at(-1)).toBe(false)
  })

  it('never opens, loads or holds other prompts when lean is on', async () => {
    setLean(true)
    await openPage()
    expect(survey()).toBeNull()
    expect(onboarding).not.toHaveBeenCalled()
    expect(pending).not.toContain(true)
  })

  it('can be redone from Settings → Your account when lean is off', async () => {
    await act(async () => root.render(<AccountSettings />))
    expect(updateAnswers()).toBeDefined()
  })

  it('has no card and loads nothing in Settings → Your account when lean is on', async () => {
    setLean(true)
    await act(async () => root.render(<AccountSettings />))
    expect(updateAnswers()).toBeUndefined()
    expect(onboarding).not.toHaveBeenCalled()
  })
})
