// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { CanvasRole } from '../shared/canvasRole'

/* Whoever may invite people to a canvas sees the invites still waiting, the link of one just made
   (the server shows it once) and the button that cancels it. */

const mocks = vi.hoisted(() => ({
  listWorkspaces: vi.fn(),
  listCanvasInvites: vi.fn(),
  inviteMember: vi.fn(),
  revokeCanvasInvite: vi.fn(),
}))

vi.mock('../src/lib/auth', () => ({ authClient: { useSession: () => ({ data: { user: { id: 'me' } } }) } }))
vi.mock('../src/lib/posthog', () => ({ posthog: { capture: vi.fn() } }))
vi.mock('../src/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/api')>()
  return { ...actual, api: { ...actual.api, listMembers: () => Promise.resolve([]), ...mocks } }
})

import { ShareModal } from '../src/components/ShareModal'
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const invite = (email: string, role: CanvasRole) => ({ id: `id of ${email}`, email, role, createdAt: 1, expiresAt: 2 })

let root: Root
let container: HTMLDivElement
beforeEach(() => {
  mocks.listCanvasInvites.mockResolvedValue([invite('waiting@example.com', 'comment')])
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.clearAllMocks()
})

/** The dialog on someone else's canvas for a person with `role` in its workspace, or on the owner's personal one. */
async function openAs(role: 'admin' | 'member' | 'owner') {
  const canvas = role === 'owner' ? { ownerId: 'me' } : { ownerId: 'boss', workspaceId: 'ws' }
  mocks.listWorkspaces.mockResolvedValue({
    workspaces: role === 'owner' ? [] : [{ id: 'ws', name: 'Team', role, memberCount: 3 }],
  })
  await act(async () =>
    root.render(
      <ShareModal
        canvas={{ id: 'ca', name: 'Board', ...canvas }}
        onChange={vi.fn()}
        onClose={vi.fn()}
        onCopied={vi.fn()}
      />,
    ),
  )
}

const button = (label: string) =>
  Array.from(document.body.querySelectorAll('button')).find(
    (b) => b.getAttribute('aria-label') === label || b.textContent?.trim() === label,
  )!

const field = () => document.body.querySelector<HTMLInputElement>('input[placeholder="Invite by email"]')

function press(el: Element, key: string) {
  el.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
}

async function inviteAs(email: string, role: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field(), email)
    field()!.dispatchEvent(new Event('input', { bubbles: true }))
  })
  act(() => press(document.body.querySelector('[role="combobox"]')!, 'ArrowDown'))
  const option = Array.from(document.querySelectorAll('[role="option"]')).find((el) => el.textContent === role)!
  await act(async () => press(option, 'Enter'))
  await act(async () => button('Invite').click())
}

it.each(['owner', 'admin'] as const)(
  'shows the %s the waiting invites, the link of a new one, and cancels it',
  async (role) => {
    await openAs(role)
    expect(document.body.textContent).toContain('waiting@example.comCan comment')

    const link = 'https://doop.test/invite/token'
    mocks.inviteMember.mockResolvedValue({ invite: invite('new@example.com', 'view'), link, emailed: false })
    await inviteAs('new@example.com', 'Can view')
    expect(mocks.inviteMember).toHaveBeenCalledExactlyOnceWith('ca', 'new@example.com', 'view')
    expect(Array.from(document.body.querySelectorAll('input')).map((input) => input.value)).toContain(link)

    mocks.revokeCanvasInvite.mockResolvedValue({ ok: true })
    await act(async () => button('Revoke the invite for new@example.com').click())
    expect(mocks.revokeCanvasInvite).toHaveBeenCalledExactlyOnceWith('ca', 'id of new@example.com')
    expect(document.body.textContent).not.toContain('new@example.com')
    expect(document.body.textContent).toContain('waiting@example.com')
  },
)

it('stops showing someone as waiting once they are added directly', async () => {
  await openAs('admin')
  mocks.inviteMember.mockResolvedValue({ userId: 'w', name: 'Wes', email: 'waiting@example.com', role: 'view' })
  await inviteAs('waiting@example.com', 'Can view')
  expect(document.body.textContent).toContain('Wes')
  expect(document.body.textContent).not.toContain('Can comment')
})

it('offers a plain member neither inviting nor the waiting invites', async () => {
  await openAs('member')
  expect(document.body.textContent).toContain('Everyone in Team')
  expect(field()).toBeNull()
  expect(document.body.textContent).not.toContain('waiting@example.com')
})
