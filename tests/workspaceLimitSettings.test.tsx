// @vitest-environment happy-dom
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { AgentKeyInfo } from '../shared/api/agentSettings'
import type { WebhookListing } from '../shared/api/webhooks'
import type { WorkspaceSummary } from '../shared/types'

type WorkspacesResponse = { workspaces: WorkspaceSummary[]; billing: { enabled: boolean } }
import { webhooks } from '../src/lib/i18n/en/webhooks'

/* Agent keys and webhooks reach every canvas by default; Settings can limit a
   new one to some of the person's workspaces, and each list names the limit. */

const mocks = vi.hoisted(() => ({
  listWorkspaces: vi.fn(),
  listAgentKeys: vi.fn(),
  createAgentKey: vi.fn(),
  listWebhooks: vi.fn(),
  createWebhook: vi.fn(),
  updateWebhook: vi.fn(),
  testWebhook: vi.fn(),
}))

vi.mock('../src/lib/posthog', () => ({ posthog: { capture: vi.fn() } }))
vi.mock('../src/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/api')>()
  return { ...actual, api: { ...actual.api, ...mocks } }
})

import { AgentKeys } from '../src/components/AgentKeys'
import { Webhooks } from '../src/components/Webhooks'
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let root: Root
let container: HTMLDivElement

const workspace = (id: string, name: string) => ({ id, name }) as WorkspaceSummary
const workspaces = (list: WorkspaceSummary[]): WorkspacesResponse => ({ workspaces: list }) as WorkspacesResponse
const key = (id: string, name: string, limit: AgentKeyInfo['workspaces']): AgentKeyInfo => ({
  id,
  name,
  start: 'dpk_abc',
  scope: 'full',
  workspaces: limit,
  createdAt: 0,
  lastUsedAt: null,
})
const hook = (id: string, url: string, limit: WebhookListing['workspaces']): WebhookListing => ({
  id,
  url,
  events: ['comment.created'],
  enabled: true,
  createdAt: 0,
  lastStatus: null,
  lastAt: null,
  lastError: null,
  failures: 0,
  canvasId: null,
  createdByAgent: null,
  workspaces: limit,
})

function button(label: string): HTMLButtonElement {
  const found = Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.trim() === label)
  if (!found) throw new Error(`no button "${label}"`)
  return found
}
function checkbox(label: string): HTMLInputElement {
  const found = Array.from(container.querySelectorAll('label')).find((l) => l.textContent?.trim() === label)
  const input = found?.querySelector('input')
  if (!input) throw new Error(`no checkbox "${label}"`)
  return input
}
function hasButton(label: string): boolean {
  return Array.from(container.querySelectorAll('button')).some((b) => b.textContent?.trim() === label)
}
/* a row's limit editor, named for its hook's host: the All/Some switch, which
   Radix's single toggle group renders as a radiogroup */
function rowPicker(host: string): HTMLElement {
  const found = container.querySelector<HTMLElement>(`[role="radiogroup"][aria-label="Canvases ${host} hears from"]`)
  if (!found) throw new Error(`no limit picker for ${host}`)
  return found
}
function checkedSegment(host: string): HTMLElement {
  const found = rowPicker(host).querySelector<HTMLElement>('[role="radio"][aria-checked="true"]')
  if (!found) throw new Error(`no chosen segment in the limit picker for ${host}`)
  return found
}
function editButton(host: string): HTMLButtonElement {
  const found = container.querySelector<HTMLButtonElement>(`button[aria-label="Change canvases for ${host}"]`)
  if (!found) throw new Error(`no "Change canvases" button for ${host}`)
  return found
}
async function click(el: HTMLElement) {
  await act(async () => el.click())
}
function type(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
  act(() => {
    setter.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}
async function mount(node: ReactNode) {
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  await act(async () => root.render(node))
}

beforeEach(() => {
  for (const fn of Object.values(mocks)) fn.mockReset()
  mocks.listWorkspaces.mockResolvedValue(workspaces([workspace('w1', 'Acme'), workspace('w2', 'Studio')]))
  mocks.listAgentKeys.mockResolvedValue([])
  mocks.listWebhooks.mockResolvedValue([])
})

afterEach(() => {
  vi.restoreAllMocks()
  act(() => root.unmount())
  container.remove()
})

it('creates an agent key for every canvas by default, sending no workspaces', async () => {
  mocks.createAgentKey.mockResolvedValue({ ...key('k1', 'ci', null), secret: 'dpk_secret' })
  await mount(<AgentKeys />)

  await click(button('Create key'))
  expect(mocks.createAgentKey).toHaveBeenCalledWith('', 'full', undefined)
  expect(container.textContent).toContain('All canvases')
})

it('limits a new agent key to the workspaces checked, and lists it by name', async () => {
  mocks.createAgentKey.mockResolvedValue({ ...key('k1', 'ci', [{ id: 'w2', name: 'Studio' }]), secret: 'dpk_secret' })
  await mount(<AgentKeys />)

  await click(button('Only some workspaces'))
  /* nothing checked yet is no limit at all, so the key cannot be made */
  expect(button('Create key').disabled).toBe(true)
  expect(container.textContent).toContain('Pick at least one workspace.')

  await click(checkbox('Studio'))
  expect(button('Create key').disabled).toBe(false)
  await click(button('Create key'))
  expect(mocks.createAgentKey).toHaveBeenCalledWith('', 'full', ['w2'])
  expect(container.textContent).toContain('Only in Studio')
})

it('offers no workspace choice to someone without workspaces', async () => {
  mocks.listWorkspaces.mockResolvedValue(workspaces([]))
  await mount(<AgentKeys />)

  expect(container.textContent).toContain('All canvases')
  expect(Array.from(container.querySelectorAll('button')).some((b) => b.textContent === 'Only some workspaces')).toBe(
    false,
  )
})

it('shows each listed key its limit next to its scope', async () => {
  mocks.listAgentKeys.mockResolvedValue([
    key('k1', 'ci', null),
    key('k2', 'mastra', [
      { id: 'w1', name: 'Acme' },
      { id: 'w2', name: 'Studio' },
    ]),
  ])
  await mount(<AgentKeys />)

  expect(container.textContent).toContain('Full accessAll canvases')
  expect(container.textContent).toContain('Full accessOnly in Acme, Studio')
})

it('limits a new webhook to the checked workspaces and lists each hook its limit', async () => {
  mocks.listWebhooks.mockResolvedValue([hook('h1', 'https://hooks.example.com/doop', null)])
  mocks.createWebhook.mockResolvedValue({
    ...hook('h2', 'https://n8n.example.org/webhook', [{ id: 'w1', name: 'Acme' }]),
    secret: 'whsec_new',
  })
  await mount(<Webhooks />)
  expect(container.textContent).toContain('All canvases')

  type(container.querySelector<HTMLInputElement>('input[aria-label="Webhook URL"]')!, 'https://n8n.example.org/webhook')
  await click(button('Only some workspaces'))
  await click(checkbox('Acme'))
  await click(button('Add webhook'))

  expect(mocks.createWebhook).toHaveBeenCalledWith(expect.objectContaining({ workspaceIds: ['w1'] }))
  expect(container.textContent).toContain('Only in Acme')
})

it('creates a webhook for every canvas by default, sending no workspaces', async () => {
  mocks.createWebhook.mockResolvedValue({ ...hook('h1', 'https://hooks.example.com/doop', null), secret: 'whsec' })
  await mount(<Webhooks />)

  type(container.querySelector<HTMLInputElement>('input[aria-label="Webhook URL"]')!, 'https://hooks.example.com/doop')
  await click(button('Add webhook'))
  expect(mocks.createWebhook.mock.calls[0]?.[0]).toMatchObject({ workspaceIds: undefined })
})

it('keeps Create off while the workspaces load, so the choice is offered before a key is made', async () => {
  let resolve!: (value: WorkspacesResponse) => void
  mocks.listWorkspaces.mockReturnValue(new Promise<WorkspacesResponse>((r) => (resolve = r)))
  await mount(<AgentKeys />)

  expect(container.textContent).toContain('Loading…')
  expect(container.textContent).not.toContain('All canvases')
  expect(button('Create key').disabled).toBe(true)

  await act(async () => resolve(workspaces([workspace('w1', 'Acme')])))
  expect(button('Create key').disabled).toBe(false)
  expect(hasButton('Only some workspaces')).toBe(true)
})

it('says a failed workspace load out loud, keeps Create off and retries on request', async () => {
  mocks.listWorkspaces.mockRejectedValueOnce(new Error('500'))
  vi.spyOn(console, 'error').mockImplementation(() => {})
  await mount(<AgentKeys />)

  expect(container.textContent).toContain('Your workspaces could not be loaded')
  expect(container.textContent).not.toContain('All canvases')
  expect(button('Create key').disabled).toBe(true)

  await click(button('Try again'))
  expect(mocks.listWorkspaces).toHaveBeenCalledTimes(2)
  expect(container.textContent).not.toContain('Your workspaces could not be loaded')
  expect(button('Create key').disabled).toBe(false)
  expect(hasButton('Only some workspaces')).toBe(true)
})

it('keeps the webhook form closed while its workspaces fail to load', async () => {
  mocks.listWorkspaces.mockRejectedValueOnce(new Error('500'))
  vi.spyOn(console, 'error').mockImplementation(() => {})
  await mount(<Webhooks />)

  type(container.querySelector<HTMLInputElement>('input[aria-label="Webhook URL"]')!, 'https://hooks.example.com/doop')
  expect(container.textContent).toContain('Your workspaces could not be loaded')
  expect(button('Add webhook').disabled).toBe(true)
})

it('names a limit whose workspaces are all out of reach instead of a cut-off sentence', async () => {
  mocks.listAgentKeys.mockResolvedValue([key('k1', 'ci', [])])
  mocks.listWebhooks.mockResolvedValue([hook('h1', 'https://hooks.example.com/doop', [])])
  await mount(
    <>
      <AgentKeys />
      <Webhooks />
    </>,
  )

  expect(container.textContent).toContain('Full accessNo workspace available')
  expect(container.textContent?.match(/No workspace available/g)).toHaveLength(2)
  expect(container.textContent).not.toMatch(/Only in (?![A-Z])/)
})

it('starts the next key at every canvas after one was made with a limit', async () => {
  mocks.createAgentKey.mockResolvedValue({ ...key('k1', 'ci', [{ id: 'w2', name: 'Studio' }]), secret: 'dpk_secret' })
  await mount(<AgentKeys />)

  await click(button('Only some workspaces'))
  await click(checkbox('Studio'))
  await click(button('Create key'))
  await click(button('Create key'))
  expect(mocks.createAgentKey).toHaveBeenLastCalledWith('', 'full', undefined)
})

it('lifts a webhook limit from its row, sending null for every canvas', async () => {
  const limited = hook('h1', 'https://hooks.example.com/doop', [{ id: 'w1', name: 'Acme' }])
  mocks.listWebhooks.mockResolvedValue([limited])
  mocks.updateWebhook.mockResolvedValue({ ...limited, workspaces: null })
  await mount(<Webhooks />)

  const edit = container.querySelector<HTMLButtonElement>('button[aria-label="Change canvases for hooks.example.com"]')!
  await click(edit)
  /* the editor opens on the hook's own limit */
  expect(checkbox('Acme').checked).toBe(true)
  /* and the button that opened it is off until the editor closes */
  expect(edit.disabled).toBe(true)

  const all = Array.from(rowPicker('hooks.example.com').querySelectorAll('button')).find(
    (b) => b.textContent?.trim() === 'All canvases',
  )!
  await click(all)
  await click(button('Save'))

  expect(mocks.updateWebhook).toHaveBeenCalledWith('h1', { workspaceIds: null })
  expect(hasButton('Save')).toBe(false)
  expect(container.textContent).not.toContain('Only in Acme')
})

it('changes a webhook limit to other workspaces and never sends an empty list', async () => {
  const limited = hook('h1', 'https://hooks.example.com/doop', [{ id: 'w1', name: 'Acme' }])
  mocks.listWebhooks.mockResolvedValue([limited])
  mocks.updateWebhook.mockResolvedValue({ ...limited, workspaces: [{ id: 'w2', name: 'Studio' }] })
  await mount(<Webhooks />)

  await click(container.querySelector<HTMLButtonElement>('button[aria-label="Change canvases for hooks.example.com"]')!)
  await click(checkbox('Acme'))
  expect(button('Save').disabled).toBe(true)
  await click(checkbox('Studio'))
  await click(button('Save'))

  expect(mocks.updateWebhook).toHaveBeenCalledWith('h1', { workspaceIds: ['w2'] })
  expect(container.textContent).toContain('Only in Studio')
})

it('lifts a stranded webhook limit for someone with no workspaces left', async () => {
  mocks.listWorkspaces.mockResolvedValue(workspaces([]))
  const stranded = hook('h1', 'https://hooks.example.com/doop', [])
  mocks.listWebhooks.mockResolvedValue([stranded])
  mocks.updateWebhook.mockResolvedValue({ ...stranded, workspaces: null })
  await mount(<Webhooks />)

  await click(editButton('hooks.example.com'))
  /* every canvas is the one answer left, so Save is on */
  expect(button('Save').disabled).toBe(false)
  await click(button('Save'))

  expect(mocks.updateWebhook).toHaveBeenCalledWith('h1', { workspaceIds: null })
  expect(container.textContent).not.toContain('No workspace available')
})

const widenNote = webhooks.limitWidenNote
function segment(host: string, label: string): HTMLButtonElement {
  const found = Array.from(rowPicker(host).querySelectorAll('button')).find((b) => b.textContent?.trim() === label)
  if (!found) throw new Error(`no segment "${label}" in the limit picker for ${host}`)
  return found
}
const showAll = () => segment('hooks.example.com', 'All canvases')

it('warns before saving every canvas over a limit with no workspace left', async () => {
  mocks.listWebhooks.mockResolvedValue([hook('h1', 'https://hooks.example.com/doop', [])])
  await mount(<Webhooks />)

  await click(editButton('hooks.example.com'))
  /* the editor opens on "Only some workspaces", which saves nothing wider */
  expect(container.textContent).not.toContain(widenNote)
  await click(showAll())
  expect(container.textContent).toContain(widenNote)
  const describedBy = button('Save').getAttribute('aria-describedby')
  expect(describedBy && document.getElementById(describedBy)?.textContent).toBe(widenNote)
  await click(segment('hooks.example.com', 'Only some workspaces'))
  expect(container.textContent).not.toContain(widenNote)
  expect(button('Save').hasAttribute('aria-describedby')).toBe(false)
})

it('saves every canvas for a limit with no workspace left once the warning has shown', async () => {
  const stranded = hook('h1', 'https://hooks.example.com/doop', [])
  mocks.listWebhooks.mockResolvedValue([stranded])
  mocks.updateWebhook.mockResolvedValue({ ...stranded, workspaces: null })
  await mount(<Webhooks />)

  await click(editButton('hooks.example.com'))
  await click(showAll())
  expect(container.textContent).toContain(widenNote)
  await click(button('Save'))

  expect(mocks.updateWebhook).toHaveBeenCalledWith('h1', { workspaceIds: null })
  expect(hasButton('Save')).toBe(false)
  expect(container.textContent).not.toContain(widenNote)
})

it('warns when no workspace is left to pick and every canvas is the only choice', async () => {
  mocks.listWorkspaces.mockResolvedValue(workspaces([]))
  mocks.listWebhooks.mockResolvedValue([hook('h1', 'https://hooks.example.com/doop', [])])
  await mount(<Webhooks />)

  await click(editButton('hooks.example.com'))
  expect(container.textContent).toContain(widenNote)
  /* the editor focuses Save straight away here, so the warning has to ride on it */
  expect(document.activeElement).toBe(button('Save'))
  const describedBy = button('Save').getAttribute('aria-describedby')
  expect(describedBy && document.getElementById(describedBy)?.textContent).toBe(widenNote)
})

it('stays quiet about widening for a hook that still has a workspace, or none limited', async () => {
  mocks.listWebhooks.mockResolvedValue([
    hook('h1', 'https://hooks.example.com/doop', [{ id: 'w1', name: 'Acme' }]),
    hook('h2', 'https://other.example.com/doop', null),
  ])
  await mount(<Webhooks />)

  await click(editButton('hooks.example.com'))
  await click(showAll())
  expect(container.textContent).not.toContain(widenNote)
  await click(button('Cancel'))
  expect(hasButton('Save')).toBe(false)

  await click(editButton('other.example.com'))
  /* a hook with no limit opens on "All canvases" */
  expect(checkedSegment('other.example.com').textContent?.trim()).toBe('All canvases')
  expect(container.textContent).not.toContain(widenNote)
})

it('keeps the widening warning off while the workspaces failed to load', async () => {
  mocks.listWorkspaces.mockRejectedValue(new Error('500'))
  vi.spyOn(console, 'error').mockImplementation(() => {})
  mocks.listWebhooks.mockResolvedValue([hook('h1', 'https://hooks.example.com/doop', [])])
  await mount(<Webhooks />)

  await click(editButton('hooks.example.com'))
  /* the row editor is open (its own Save and Try again), with no picker to choose from */
  expect(hasButton('Save')).toBe(true)
  const retries = Array.from(container.querySelectorAll('button')).filter((b) => b.textContent?.trim() === 'Try again')
  expect(retries).toHaveLength(2)
  expect(container.textContent).not.toContain(widenNote)
  expect(button('Save').hasAttribute('aria-describedby')).toBe(false)
})

it('shows the widening warning once a failed workspace load is retried and no workspace is left', async () => {
  mocks.listWorkspaces.mockRejectedValueOnce(new Error('500'))
  mocks.listWorkspaces.mockResolvedValue(workspaces([]))
  vi.spyOn(console, 'error').mockImplementation(() => {})
  mocks.listWebhooks.mockResolvedValue([hook('h1', 'https://hooks.example.com/doop', [])])
  await mount(<Webhooks />)

  await click(editButton('hooks.example.com'))
  expect(container.textContent).not.toContain(widenNote)
  /* the new-webhook form's Try again comes first, the row editor's second */
  const retries = Array.from(container.querySelectorAll('button')).filter((b) => b.textContent?.trim() === 'Try again')
  expect(retries).toHaveLength(2)
  await click(retries[1]!)

  expect(container.textContent).toContain(widenNote)
  const describedBy = button('Save').getAttribute('aria-describedby')
  expect(describedBy && document.getElementById(describedBy)?.textContent).toBe(widenNote)
})

it('clears a failed limit save from the row once a retry succeeds', async () => {
  const limited = hook('h1', 'https://hooks.example.com/doop', [{ id: 'w1', name: 'Acme' }])
  mocks.listWebhooks.mockResolvedValue([limited])
  mocks.updateWebhook
    .mockRejectedValueOnce(new Error('500'))
    .mockResolvedValueOnce({ ...limited, workspaces: [{ id: 'w2', name: 'Studio' }] })
  await mount(<Webhooks />)

  await click(editButton('hooks.example.com'))
  await click(checkbox('Studio'))
  await click(button('Save'))
  expect(container.textContent).toContain('The canvases could not be changed')

  await click(button('Save'))
  expect(container.textContent).not.toContain('The canvases could not be changed')
  expect(container.textContent).toContain('no deliveries yet')
})

it('clears a failed limit save from the row on Cancel', async () => {
  const limited = hook('h1', 'https://hooks.example.com/doop', [{ id: 'w1', name: 'Acme' }])
  mocks.listWebhooks.mockResolvedValue([limited])
  mocks.updateWebhook.mockRejectedValueOnce(new Error('500'))
  await mount(<Webhooks />)

  await click(editButton('hooks.example.com'))
  await click(checkbox('Studio'))
  await click(button('Save'))
  /* announced, not just painted */
  expect(container.querySelector('[role="alert"]')?.textContent).toBe('The canvases could not be changed')

  await click(button('Cancel'))
  expect(container.textContent).not.toContain('The canvases could not be changed')
  expect(container.textContent).toContain('no deliveries yet')
})

it('keeps a test-ping result on the row through opening and cancelling the limit editor', async () => {
  mocks.listWebhooks.mockResolvedValue([hook('h1', 'https://hooks.example.com/doop', [{ id: 'w1', name: 'Acme' }])])
  mocks.testWebhook.mockResolvedValue({ ok: false, status: null, error: 'timeout' })
  await mount(<Webhooks />)

  await click(button('Send test'))
  expect(container.textContent).toContain('ping failed: timeout')

  await click(editButton('hooks.example.com'))
  expect(container.textContent).toContain('ping failed: timeout')
  await click(button('Cancel'))
  expect(container.textContent).toContain('ping failed: timeout')
})

it('announces a limit save that fails twice the same way a second time', async () => {
  mocks.listWebhooks.mockResolvedValue([hook('h1', 'https://hooks.example.com/doop', [{ id: 'w1', name: 'Acme' }])])
  mocks.updateWebhook.mockRejectedValue(new Error('500'))
  await mount(<Webhooks />)

  await click(editButton('hooks.example.com'))
  await click(checkbox('Studio'))
  await click(button('Save'))
  const first = container.querySelector('[role="alert"]')
  expect(first?.textContent).toBe('The canvases could not be changed')

  await click(button('Save'))
  const second = container.querySelector('[role="alert"]')
  expect(second?.textContent).toBe('The canvases could not be changed')
  /* a screen reader announces an alert node as it is inserted, not a reused one */
  expect(second).not.toBe(first)
  expect(first?.isConnected).toBe(false)
})

it('clears a failed toggle from the row once a retry succeeds', async () => {
  const live = hook('h1', 'https://hooks.example.com/doop', null)
  mocks.listWebhooks.mockResolvedValue([live])
  mocks.updateWebhook.mockRejectedValueOnce(new Error('500')).mockResolvedValueOnce({ ...live, enabled: false })
  await mount(<Webhooks />)

  await click(button('Turn off'))
  expect(container.textContent).toContain('That could not be saved')

  await click(button('Turn off'))
  expect(container.textContent).not.toContain('That could not be saved')
  expect(container.textContent).toContain('off — nothing is sent')
})

it('keeps a test-ping result on the row through a successful limit save', async () => {
  const limited = hook('h1', 'https://hooks.example.com/doop', [{ id: 'w1', name: 'Acme' }])
  mocks.listWebhooks.mockResolvedValue([limited])
  mocks.testWebhook.mockResolvedValue({ ok: false, status: null, error: 'timeout' })
  mocks.updateWebhook.mockResolvedValue({ ...limited, workspaces: [{ id: 'w2', name: 'Studio' }] })
  await mount(<Webhooks />)

  await click(button('Send test'))
  await click(editButton('hooks.example.com'))
  await click(checkbox('Studio'))
  await click(button('Save'))

  expect(container.textContent).toContain('Only in Studio')
  expect(container.textContent).toContain('ping failed: timeout')
})

it('keeps a failed toggle on the row through opening and cancelling the limit editor', async () => {
  mocks.listWebhooks.mockResolvedValue([hook('h1', 'https://hooks.example.com/doop', null)])
  mocks.updateWebhook.mockRejectedValue(new Error('500'))
  await mount(<Webhooks />)

  await click(button('Turn off'))
  expect(container.textContent).toContain('That could not be saved')

  await click(editButton('hooks.example.com'))
  expect(container.textContent).toContain('That could not be saved')
  await click(button('Cancel'))
  expect(container.textContent).toContain('That could not be saved')
})

it('keeps the editor another hook opened when an earlier save lands late', async () => {
  const first = hook('h1', 'https://hooks.example.com/doop', [{ id: 'w1', name: 'Acme' }])
  const second = hook('h2', 'https://n8n.example.org/webhook', [{ id: 'w2', name: 'Studio' }])
  mocks.listWebhooks.mockResolvedValue([first, second])
  let land!: (value: WebhookListing) => void
  mocks.updateWebhook.mockReturnValueOnce(new Promise<WebhookListing>((r) => (land = r)))
  await mount(<Webhooks />)

  await click(editButton('hooks.example.com'))
  await click(checkbox('Studio'))
  await click(button('Save'))
  await click(button('Cancel'))
  await click(editButton('n8n.example.org'))

  await act(async () => land({ ...first, workspaces: [{ id: 'w2', name: 'Studio' }] }))
  /* the second hook's editor is still open on its own limit */
  expect(rowPicker('n8n.example.org')).toBeTruthy()
  expect(checkbox('Studio').checked).toBe(true)
  expect(hasButton('Save')).toBe(true)
})

it('moves focus into the limit editor when it opens and back to its button when it closes', async () => {
  mocks.listWebhooks.mockResolvedValue([hook('h1', 'https://hooks.example.com/doop', [{ id: 'w1', name: 'Acme' }])])
  mocks.updateWebhook.mockResolvedValue(hook('h1', 'https://hooks.example.com/doop', null))
  await mount(<Webhooks />)

  const edit = editButton('hooks.example.com')
  edit.focus()
  await click(edit)
  /* the chosen segment, not the first one in the picker */
  expect(document.activeElement).toBe(checkedSegment('hooks.example.com'))
  expect(document.activeElement?.textContent?.trim()).toBe('Only some workspaces')

  const cancel = button('Cancel')
  cancel.focus()
  await click(cancel)
  expect(document.activeElement).toBe(editButton('hooks.example.com'))

  await click(editButton('hooks.example.com'))
  const save = button('Save')
  save.focus()
  await click(save)
  expect(document.activeElement).toBe(editButton('hooks.example.com'))
})

it('focuses the chosen "All canvases" segment when an unlimited hook opens its editor', async () => {
  mocks.listWebhooks.mockResolvedValue([hook('h1', 'https://hooks.example.com/doop', null)])
  await mount(<Webhooks />)

  await click(editButton('hooks.example.com'))
  expect(document.activeElement).toBe(checkedSegment('hooks.example.com'))
  expect(document.activeElement?.textContent?.trim()).toBe('All canvases')
})

it('keeps a failed limit save on the row through a successful toggle', async () => {
  const limited = hook('h1', 'https://hooks.example.com/doop', [{ id: 'w1', name: 'Acme' }])
  mocks.listWebhooks.mockResolvedValue([limited])
  mocks.updateWebhook.mockRejectedValueOnce(new Error('500')).mockResolvedValueOnce({ ...limited, enabled: false })
  await mount(<Webhooks />)

  await click(editButton('hooks.example.com'))
  await click(checkbox('Studio'))
  await click(button('Save'))
  expect(container.textContent).toContain('The canvases could not be changed')

  /* the editor is still open after the failed save; the toggle is a different action */
  await click(button('Turn off'))
  expect(mocks.updateWebhook).toHaveBeenLastCalledWith('h1', { enabled: false })
  expect(container.textContent).toContain('The canvases could not be changed')
})

it('clears a failed toggle from the row once a limit save succeeds', async () => {
  const limited = hook('h1', 'https://hooks.example.com/doop', [{ id: 'w1', name: 'Acme' }])
  mocks.listWebhooks.mockResolvedValue([limited])
  mocks.updateWebhook
    .mockRejectedValueOnce(new Error('500'))
    .mockResolvedValueOnce({ ...limited, workspaces: [{ id: 'w2', name: 'Studio' }] })
  await mount(<Webhooks />)

  await click(button('Turn off'))
  expect(container.textContent).toContain('That could not be saved')

  await click(editButton('hooks.example.com'))
  await click(checkbox('Studio'))
  await click(button('Save'))
  expect(container.textContent).toContain('Only in Studio')
  expect(container.textContent).not.toContain('That could not be saved')
})

it('focuses the first enabled button of the limit editor when its workspaces failed to load', async () => {
  mocks.listWorkspaces.mockRejectedValue(new Error('500'))
  vi.spyOn(console, 'error').mockImplementation(() => {})
  mocks.listWebhooks.mockResolvedValue([hook('h1', 'https://hooks.example.com/doop', [{ id: 'w1', name: 'Acme' }])])
  await mount(<Webhooks />)

  await click(editButton('hooks.example.com'))
  /* no segment to choose; the new-webhook form's Try again comes first, the row editor's second */
  const retries = Array.from(container.querySelectorAll('button')).filter((b) => b.textContent?.trim() === 'Try again')
  expect(retries).toHaveLength(2)
  expect(document.activeElement).toBe(retries[1])
})
