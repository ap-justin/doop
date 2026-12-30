import { afterEach, describe, expect, it, vi } from 'vitest'
import type { CustomFont } from '../shared/fonts'
import type { Canvas } from '../shared/types'
import { fontFaceRule } from '../shared/fonts'
import { annotatedFields } from '../shared/frameFields.ts'
import { frameFields } from '../server/canvas/frames/frameHtml.ts'

/* The swap that follows a replacing upload runs after the upload is stored, so nothing it
   hits may fail the upload or stop the canvases after it. In process: the store is real,
   persistence is stubbed, and the announcement is the one the library module makes. */

const stored = vi.hoisted(() => ({
  canvases: new Map<string, Canvas>(),
  rows: new Map<string, { id: string; html: string }[]>(),
  workspaces: new Map<string, string>(),
  failLoad: new Set<string>(),
}))
const holding = vi.hoisted(() => ({
  find: vi.fn<(ids: readonly string[], texts: readonly string[]) => Promise<string[]>>(),
}))

vi.mock('../server/db/persist.ts', async () =>
  (await import('./support/persistStandIn.ts')).persistStandIn({
    readCanvas: async (id: string) => {
      const { unloadHtml } = await import('../server/canvas/frames/frameHtml.ts')
      const canvas = stored.canvases.get(id)
      if (!canvas) return undefined
      const frames = canvas.frames.map((frame) => ({ ...frame }))
      frames.forEach(unloadHtml)
      return { ...canvas, frames }
    },
    canvasesForFaces: async (library) =>
      'workspaceId' in library
        ? [...stored.workspaces]
            .filter(([, workspaceId]) => workspaceId === library.workspaceId)
            .map(([id]) => ({ id, carries: false }))
        : [],
    canvasesWithFrameText: (ids: readonly string[], texts: readonly string[]) => holding.find(ids, texts),
  }),
)
vi.mock('../server/db/frameHtmlRows.ts', () => ({
  loadFrameHtml: async (frameIds: readonly string[]) => {
    const html = new Map<string, string>()
    for (const [canvasId, rows] of stored.rows) {
      const wanted = rows.filter((row) => frameIds.includes(row.id))
      if (!wanted.length) continue
      if (stored.failLoad.has(canvasId)) throw new Error('the read failed')
      for (const row of wanted) html.set(row.id, row.html)
    }
    return html
  },
}))

vi.mock('../server/render/thumbs.ts', () => ({ purge: () => {} }))

const NEXT: CustomFont = {
  id: 'next',
  family: 'Fail Sans',
  weight: '400',
  style: 'normal',
  format: 'woff2',
  url: 'https://doop.test/a/next.woff2',
  fileName: 'next.woff2',
  size: 1,
  createdAt: 2,
}
vi.mock('../server/assets/fonts.ts', () => ({
  fontsForCanvas: () => [NEXT],
  foreignFontAssetIds: () => new Set<string>(),
}))

const actions = await import('../server/canvas/actions.ts')
const { store } = await import('../server/canvas/store.ts')
const { announceFacesReplaced } = await import('../server/assets/fontReplaced.ts')

actions.wire(
  () => {},
  () => {},
)

let counter = 0
/** a face of the family under its own file, so each test's canvases are its own */
function oldFace(): CustomFont {
  const n = ++counter
  return {
    ...NEXT,
    id: `old-${n}`,
    url: `https://doop.test/a/old-${n}.woff2`,
    fileName: `old-${n}.woff2`,
    createdAt: 1,
  }
}

/** a workspace canvas whose one frame's font block names `face`; written as an annotation so the
 *  library's covering face is not added at creation */
function canvasNaming(workspaceId: string, face: CustomFont) {
  const canvas = store.createCanvas(`c${++counter}`, 'owner', workspaceId)
  const frame = actions.createFrame(
    canvas.id,
    { name: 'F', html: '<!doctype html><html><head></head><body><p>Hi</p></body></html>' },
    { name: 'Tester', kind: 'user', color: '#000' },
  )!
  const html = `<!doctype html><html><head><style data-doop-fonts>\n${fontFaceRule(face)}\n</style></head><body><p style="font-family:'Fail Sans'">Hi</p></body></html>`
  store.keepFrame(frame, annotatedFields(frameFields(frame)), { html, annotation: true })
  stored.rows.set(canvas.id, [{ id: frame.id, html }])
  stored.workspaces.set(canvas.id, workspaceId)
  stored.canvases.set(canvas.id, structuredClone({ ...canvas, frames: [{ ...canvas.frames[0]!, html }] }))
  return { canvasId: canvas.id, frameId: frame.id }
}

const announce = (workspaceId: string, from: CustomFont) =>
  announceFacesReplaced({ scope: { workspaceId }, userId: 'owner', replaced: [{ from: from.url, to: NEXT }] })

afterEach(() => {
  vi.restoreAllMocks()
  holding.find.mockReset()
  stored.failLoad.clear()
})

describe('a swap that fails somewhere', () => {
  it('lets the next loaded canvas swap when one canvas’s write throws', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const face = oldFace()
    const first = canvasNaming('ws-loaded', face)
    const second = canvasNaming('ws-loaded', face)
    const real = store.keepFrame.bind(store)
    vi.spyOn(store, 'keepFrame').mockImplementation((frame, ...rest) => {
      if (frame.id === first.frameId) throw new Error('write refused')
      return real(frame, ...rest)
    })

    expect(() => announce('ws-loaded', face)).not.toThrow()

    expect(store.getFrame(second.frameId)!.html).toContain(NEXT.url)
    expect(store.getFrame(second.frameId)!.html).not.toContain(face.url)
    expect(store.getFrame(first.frameId)!.html).toContain(face.url)
    expect(error).toHaveBeenCalledWith(expect.stringContaining(first.canvasId), expect.any(Error))
  })

  describe('on canvases that went idle', () => {
    function idle(...canvasIds: string[]) {
      store.evictIdle(0, Date.now() + 1)
      for (const id of canvasIds) expect(store.isLoaded(id)).toBe(false)
    }

    it('swaps the canvases the lookup names, once they are read back', async () => {
      const face = oldFace()
      const only = canvasNaming('ws-idle-live', face)
      idle(only.canvasId)
      holding.find.mockResolvedValue([only.canvasId])

      announce('ws-idle-live', face)

      await expect.poll(() => store.getFrame(only.frameId)?.html.includes(NEXT.url), { timeout: 5000 }).toBe(true)
      expect(holding.find).toHaveBeenCalledWith([only.canvasId], [face.url])
    })

    it('logs and swaps nothing when the lookup of canvases rejects, and the announcement still returns', async () => {
      const error = vi.spyOn(console, 'error').mockImplementation(() => {})
      const face = oldFace()
      const only = canvasNaming('ws-idle-lookup', face)
      idle(only.canvasId)
      holding.find.mockRejectedValue(new Error('database unreachable'))

      expect(() => announce('ws-idle-lookup', face)).not.toThrow()

      await expect.poll(() => error.mock.calls.length, { timeout: 5000 }).toBe(1)
      expect(String(error.mock.calls[0]![0])).toContain('finding the canvases that use it failed')
      expect(store.isLoaded(only.canvasId)).toBe(false)
    })

    it('lets the next canvas swap when reading one back fails', async () => {
      const error = vi.spyOn(console, 'error').mockImplementation(() => {})
      const face = oldFace()
      const broken = canvasNaming('ws-idle-read', face)
      const fine = canvasNaming('ws-idle-read', face)
      idle(broken.canvasId, fine.canvasId)
      stored.failLoad.add(broken.canvasId)
      holding.find.mockResolvedValue([broken.canvasId, fine.canvasId])

      announce('ws-idle-read', face)

      await expect.poll(() => store.getFrame(fine.frameId)?.html.includes(NEXT.url), { timeout: 5000 }).toBe(true)
      expect(error).toHaveBeenCalledWith(expect.stringContaining(broken.canvasId), expect.any(Error))
    })
  })
})
