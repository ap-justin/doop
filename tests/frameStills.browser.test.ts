import { beforeEach, describe, expect, it } from 'vitest'
import type { Page, ResponseForRequest } from 'puppeteer-core'
import { findBrowserPath } from '../server/render/screenshot'
import { editingFrame, frameBarrier, pagePerTest } from './browser'
import { canvasFrame, FRAME_IMAGE, prepareCanvasPage, showCanvasPage } from './canvasPageFixture'

/* iOS reloads a tab that takes too much memory, and each painted document of a full-size design takes a lot
   (frameStills.ts). */

const IPHONE =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1'

/* seven screens, each at desktop and at phone width */
const FRAMES = Array.from({ length: 14 }, (_, i) => ({
  ...canvasFrame({
    id: `f${i}`,
    name: `Screen ${i}`,
    x: i % 2 ? 1640 : 0,
    y: Math.floor(i / 2) * 1300,
    width: i % 2 ? 375 : 1440,
    height: 1200,
  }),
  html: `<body style="margin:0"><h1 data-doop-id="aaaaaa" style="margin:0;font-size:200px">Screen ${i}</h1></body>`,
}))

describe.skipIf(!findBrowserPath())('a page of full-size frames on an iPhone', () => {
  const pages = pagePerTest()
  let page: Page
  /** what the server answers for a path, when a test has its own answer */
  let replies: Map<string, () => Promise<Partial<ResponseForRequest>>>
  /** the paths asked for that `hold` answers */
  let asked: string[]
  const refuse = async () => ({ status: 429 })

  beforeEach(async () => {
    replies = new Map()
    asked = []
    page = await pages.open()
    await page.setUserAgent({ userAgent: IPHONE })
    await page.setViewport({ width: 393, height: 659, deviceScaleFactor: 3, isMobile: true, hasTouch: true })
    await prepareCanvasPage(page, (path) => replies.get(path)?.())
  })

  async function open() {
    await showCanvasPage(page, FRAMES)
    await page.waitForFunction((n) => document.querySelectorAll('iframe[data-doop-frame]').length === n, {}, 14)
  }
  /** hold the replies for `path`; the function it returns sends them */
  function hold(path: string) {
    let send!: (reply: Partial<ResponseForRequest>) => void
    const reply = new Promise<Partial<ResponseForRequest>>((resolve) => (send = resolve))
    replies.set(path, () => (asked.push(path), reply))
    return send
  }
  /** the frame as the room sends it after a save */
  const newVersion = (id: string) =>
    page.evaluate((id) => window.canvasPageHarness.patchFrame(id, { updatedAt: 1 }), id)
  /** the screen point of design point (dx, dy) in a frame */
  const pointIn = (id: string, dx: number, dy: number) =>
    page.$eval(
      `[data-frame-home="${id}"]`,
      (home, dx, dy) => {
        const surface = home.closest<HTMLElement>('[data-frame-surface]')!
        const box = surface.getBoundingClientRect()
        const zoom = box.width / surface.offsetWidth
        return { x: box.left + dx * zoom, y: box.top + dy * zoom }
      },
      dx,
      dy,
    )

  /** the frames whose live document is painted */
  const painted = () =>
    page.$$eval('iframe[data-doop-frame]', (docs) =>
      docs
        .filter((doc) => getComputedStyle(doc).visibility === 'visible')
        .map((doc) => doc.title.replace('Screen ', 'f')),
    )
  /** the frames that show their image */
  const stills = () =>
    page.$$eval('[data-frame-home]', (homes) =>
      (homes as HTMLElement[])
        .filter((home) => {
          const images = home.closest('[data-frame-box]')!.querySelectorAll<HTMLImageElement>('[data-frame-still]')
          return [...images].some((i) => i.naturalWidth > 0 && getComputedStyle(i).visibility === 'visible')
        })
        .map((home) => home.dataset.frameHome),
    )
  /** pinch by `steps` about the middle of the stage, one step a frame; the layout zoom right after the last step */
  const pinch = (steps: number) =>
    page.evaluate(async (steps) => {
      const stage = document.querySelector('.stage')!
      for (let i = 0; i < Math.abs(steps); i++) {
        const at = { clientX: 196, clientY: 330, bubbles: true, cancelable: true }
        stage.dispatchEvent(new WheelEvent('wheel', { ...at, deltaY: steps > 0 ? -20 : 20, ctrlKey: true }))
        await new Promise((resolve) => requestAnimationFrame(resolve))
      }
      return Number(getComputedStyle(document.querySelector('[data-frame-home]')!.closest('.world')!).zoom)
    }, steps)

  /** a frame's document, once its design is in */
  async function design(id: string) {
    const doc = (await (await page.$(`iframe[title="${id.replace('f', 'Screen ')}"]`))!.contentFrame())!
    await expect.poll(async () => (await doc.$('h1')) !== null).toBe(true)
    return doc
  }

  /** type into the heading of a frame in the left column; the function it returns ends the edit */
  async function typeIn(id: string) {
    /* a press before the design is in finds no text, and nothing retries it */
    await design(id)
    await page.keyboard.press('t')
    const text = await pointIn(id, 200, 120)
    await page.mouse.click(text.x, text.y)
    await editingFrame(page, id.replace('f', 'Screen '))
    await page.keyboard.type('New')
    return async () => {
      /* the empty canvas between the two columns: a click ends the edit, the next one deselects the frame */
      const beside = await pointIn(id, 1540, 600)
      await page.mouse.click(beside.x, beside.y)
      await page.mouse.click(beside.x, beside.y)
      await expect.poll(() => asked).toContain(`/api/frames/${id}/elements/aaaaaa`)
    }
  }

  it('shows every frame by its image when the whole page is in view, and measures in the hidden documents', async () => {
    await open()
    await expect.poll(async () => (await stills()).length).toBe(14)
    expect(await painted()).toEqual([])
    const hidden = await design('f3')
    expect(await hidden.$eval('h1', (h1) => h1.getBoundingClientRect().height)).toBeGreaterThan(100)
  })

  it('paints the frame looked at closely, and the images of the others stay', async () => {
    await open()
    await expect.poll(async () => (await stills()).length).toBe(14)
    await pinch(14)
    await expect.poll(painted).toHaveLength(1)
    const [close] = await painted()
    expect(await stills()).toHaveLength(13)
    expect(await stills()).not.toContain(close)
    await pinch(-14)
    await expect.poll(painted).toEqual([])
    expect(await stills()).toContain(close)
  })

  it('stops painting a frame that leaves the stage before its image is here', async () => {
    for (const { id } of FRAMES) hold(`/i/${id}.jpg`)
    await open()
    await pinch(14)
    await expect.poll(painted).toHaveLength(1)
    const [left] = await painted()
    await page.evaluate(() => {
      const at = { clientX: 196, clientY: 330, bubbles: true, cancelable: true }
      document.querySelector('.stage')!.dispatchEvent(new WheelEvent('wheel', { ...at, deltaY: 1300 }))
    })
    await expect.poll(painted).not.toContain(left)
    expect(await painted()).toHaveLength(1)
  })

  it('paints the frame being edited, until an image of the saved edit is here', async () => {
    await open()
    await expect.poll(async () => (await stills()).length).toBe(14)
    const answerSave = hold('/api/frames/f6/elements/aaaaaa')
    const answerImage = hold('/i/f6.jpg')

    const endEdit = await typeIn('f6')
    expect(await painted()).toEqual(['f6'])
    await endEdit()
    await frameBarrier(page, 'iframe[title="Screen 6"]')
    expect(asked).not.toContain('/i/f6.jpg')
    expect(await painted()).toEqual(['f6'])

    answerSave({ contentType: 'application/json', body: '{}' })
    await expect.poll(() => asked).toContain('/i/f6.jpg')
    expect(await painted()).toEqual(['f6'])
    answerImage(FRAME_IMAGE)
    await expect.poll(painted).toEqual([])
    expect(await stills()).toContain('f6')
  })

  it('paints the frame edited here before a nearer one that an agent writes', async () => {
    await open()
    await expect.poll(async () => (await stills()).length).toBe(14)
    hold('/api/frames/f8/elements/aaaaaa')
    /* no image catches up with a frame that keeps changing */
    hold('/i/f6.jpg')
    await page.evaluate(() => {
      window.canvasPageHarness.stream('f6')
      window.canvasPageHarness.patchFrame('f6', { html: '<h1>Written by an agent</h1>' })
    })
    await expect.poll(painted).toEqual(['f6'])
    const endEdit = await typeIn('f8')
    await endEdit()
    expect(await painted()).toEqual(['f8'])
  })

  it('paints no more documents while an edit of every frame is saved', async () => {
    await open()
    await expect.poll(async () => (await stills()).length).toBe(14)
    /* the saves are answered nearest to the middle first: each answer gives the place in the limit to the next frame */
    const nearest = [6, 7, 4, 5, 8, 9, 2, 3, 10, 11, 0, 1, 12, 13]
    const answerSaves = nearest.map((i) => hold(`/api/frames/f${i}`))
    const answerImages = nearest.map((i) => hold(`/i/f${i}.jpg`))

    await page.keyboard.down('Meta')
    await page.keyboard.down('Alt')
    await page.keyboard.press('KeyF')
    await page.keyboard.up('Alt')
    await page.keyboard.up('Meta')
    await page.locator('input[aria-label="Find"]').fill('Screen')
    await page.locator('input[aria-label="Replace with"]').fill('View')
    await page.locator('::-p-text(Replace all)').click()
    await expect.poll(() => asked.filter((path) => path.startsWith('/api/frames/'))).toHaveLength(14)
    expect(await painted()).toHaveLength(1)

    for (const answer of answerSaves) answer({ contentType: 'application/json', body: '{}' })
    await expect.poll(() => asked.filter((path) => path.startsWith('/i/'))).toHaveLength(14)
    expect(await painted()).toHaveLength(1)
    for (const answer of answerImages) answer(FRAME_IMAGE)
    await expect.poll(painted).toEqual([])
    expect(await stills()).toHaveLength(14)
  })

  it('leaves no frame blank when the server refuses images, and asks for them again later', async () => {
    await page.evaluateOnNewDocument(() => {
      const wait = window.setTimeout
      const held: (() => void)[] = []
      window.setTimeout = ((run: () => void, ms: number) =>
        ms >= 30_000 ? held.push(run) : wait(run, ms)) as typeof window.setTimeout
      Object.assign(window, { passMinute: () => held.pop()?.() })
    })
    /** ask again for the frame refused last */
    const passMinute = () => page.evaluate(() => (window as unknown as { passMinute: () => void }).passMinute())
    const labels = () =>
      page.$$eval('[data-frame-surface]', (all) => all.filter((s) => s.textContent?.includes('unavailable')).length)
    const counts = async () => ({
      painted: (await painted()).length,
      stills: (await stills()).length,
      labels: await labels(),
    })
    replies.set('/i/f2.jpg', refuse).set('/i/f4.jpg', refuse)
    await open()
    /* the limit has room for one of the two */
    await expect.poll(counts).toEqual({ painted: 1, stills: 12, labels: 1 })

    replies.clear()
    await expect.poll(async () => (await passMinute(), counts())).toEqual({ painted: 0, stills: 14, labels: 0 })

    /* newer images refused: the room goes to the frame nearer to the middle, and the other shows the image it has */
    replies.set('/i/f2.jpg', refuse).set('/i/f4.jpg', refuse)
    await newVersion('f2')
    await expect.poll(painted).toEqual(['f2'])
    await newVersion('f4')
    await expect.poll(painted).toEqual(['f4'])
    expect(await counts()).toEqual({ painted: 1, stills: 13, labels: 0 })

    /* its place goes to no other until the server has answered again */
    const answerImage = hold('/i/f4.jpg')
    await passMinute()
    await expect.poll(() => asked).toEqual(['/i/f4.jpg'])
    expect(await painted()).toEqual(['f4'])
    answerImage(FRAME_IMAGE)
    await expect.poll(painted).toEqual(['f2'])
  })

  it('asks for a new image when a design token that the frame uses changes', async () => {
    await showCanvasPage(page, [{ ...FRAMES[0]!, html: '<body style="background:var(--color-brand)"></body>' }])
    await expect.poll(stills).toEqual(['f0'])
    hold('/i/f0.jpg')
    await page.evaluate(() => {
      const change = { order: 0, updatedAt: 1, updatedBy: 'Tester' }
      window.canvasPageHarness.setTokens([{ name: '--color-brand', type: 'color', value: '#00f', ...change }], [])
    })
    await expect.poll(() => asked).toEqual(['/i/f0.jpg'])
  })

  it('paints every document in another browser', async () => {
    await page.setUserAgent({ userAgent: await page.browser().userAgent() })
    await open()
    expect(await painted()).toHaveLength(14)
    expect(await page.$('[data-frame-still]')).toBeNull()
  })

  it('lowers the layout zoom during a deep zoom out, before the camera rests', async () => {
    await open()
    await pinch(25)
    const world = () =>
      page.$eval('[data-frame-home]', (home) => Number(getComputedStyle(home.closest('.world')!).zoom))
    await expect.poll(world).toBeGreaterThan(4)
    expect(await pinch(-25)).toBeLessThanOrEqual(2)
  })
})
