import { describe, expect, it } from 'vitest'
import { findBrowserPath } from '../server/screenshot'
import { pagePerTest } from './browser'
import { canvasFrame, openCanvasPage } from './canvasPageFixture'

/* The phone layout is decided twice: by Tailwind's `md:` (--breakpoint-md) and by useIsMobile() (MOBILE_QUERY).
   At a width where only one of them says phone, the tool rail stands upright over the top bar. */
describe.skipIf(!findBrowserPath())('the canvas at the phone breakpoint', () => {
  const pages = pagePerTest()

  it.each([
    { width: 899, layout: 'phone' },
    { width: 900, layout: 'phone' },
    { width: 901, layout: 'desktop' },
  ])('lays out the bar and the tool rail for a $layout at $width px', async ({ width, layout }) => {
    const page = await pages.open()
    await page.setViewport({ width, height: 916 })
    await openCanvasPage(page, [canvasFrame({ id: 'board', name: 'Board', x: 0, y: 0, width: 294, height: 256 })])
    const seen = await page.evaluate(() => {
      const tools = document.querySelector('[role="toolbar"][aria-label="Canvas tools"]')!
      const box = tools.getBoundingClientRect()
      return {
        /* what useIsMobile() says */
        orientation: tools.getAttribute('aria-orientation'),
        /* what `md:` says */
        drawn: box.width > box.height ? 'horizontal' : 'vertical',
        alongTheBottom: box.top > innerHeight / 2,
        actionsButton: document.querySelector('button[aria-label="Canvas actions"]')!.checkVisibility(),
      }
    })
    const phone = layout === 'phone'
    const orientation = phone ? 'horizontal' : 'vertical'
    expect(seen).toEqual({ orientation, drawn: orientation, alongTheBottom: phone, actionsButton: phone })
  })

  it('draws the phone strip as the desktop rail on its side', async () => {
    const page = await pages.open()
    /* the rail's thickness, and where each part starts and ends along it */
    const measure = async (width: number) => {
      await page.setViewport({ width, height: 916 })
      await page.waitForSelector(
        `[aria-label="Canvas tools"][aria-orientation="${width < 901 ? 'horizontal' : 'vertical'}"]`,
      )
      return page.evaluate(() => {
        const tools = document.querySelector('[role="toolbar"][aria-label="Canvas tools"]')!
        const bar = tools.getBoundingClientRect()
        const across = bar.width > bar.height
        const parts = [...tools.querySelectorAll('[data-slot="toolbar-button"], [data-slot="toolbar-divider"]')]
        return {
          thickness: across ? bar.height : bar.width,
          length: across ? bar.width : bar.height,
          parts: parts.map((part) => {
            const box = part.getBoundingClientRect()
            return across
              ? { start: box.left - bar.left, length: box.width, inset: box.top - bar.top, thickness: box.height }
              : { start: box.top - bar.top, length: box.height, inset: box.left - bar.left, thickness: box.width }
          }),
        }
      })
    }
    await page.setViewport({ width: 901, height: 916 })
    await openCanvasPage(page, [canvasFrame({ id: 'board', name: 'Board', x: 0, y: 0, width: 294, height: 256 })])
    const rail = await measure(901)
    expect(rail.parts).toHaveLength(11)
    expect(await measure(900)).toEqual(rail)
  })

  it('leaves a finger more room than the button it sees', async () => {
    const page = await pages.open()
    await page.setViewport({ width: 390, height: 844 })
    await openCanvasPage(page, [canvasFrame({ id: 'board', name: 'Board', x: 0, y: 0, width: 294, height: 256 })])
    const hand = await page.$eval('[aria-label="Canvas tools"] [aria-label="Hand"]', (button) => {
      const { left, right, top, bottom } = button.getBoundingClientRect()
      return { middle: (left + right) / 2, right, top, bottom }
    })
    const toolAfterTap = async (x: number, y: number) => {
      await page.click('[aria-label="Canvas tools"] [aria-label="Select"]')
      await page.mouse.click(x, y)
      return page.evaluate(() => window.canvasPageHarness.tool())
    }
    expect(await toolAfterTap(hand.middle, hand.top - 3)).toBe('hand')
    expect(await toolAfterTap(hand.middle, hand.bottom + 3)).toBe('hand')
    /* the 2px between two buttons belong to one or the other */
    expect(['hand', 'frame']).toContain(await toolAfterTap(hand.right + 1, hand.top + 1))
  })
})
