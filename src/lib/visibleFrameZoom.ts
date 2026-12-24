import { unrotatePoint } from '../../shared/frameRotation'
import { useCamera } from './camera'
import { askFrameWindow } from './frameBridge'
import { zoomPreview } from './frameRaster'
import { layoutZoomFor, MAX_ZOOM } from './layoutZoom'

// A snapshot is optional. If two fresh animation ticks take too long,
// change the density directly instead of waiting on a busy renderer.
const READY_TIMEOUT_MS = 150
const DEEP_ZOOM = 4
// A recent animation callback doesn't mean the compositor has the new tiles.
// A slow photo frame can take a second. This only limits the backing layer's
// lifetime, never how long the user waits for the live iframe.
const PREVIEW_LIFETIME_MS = 2000

/* Chromium may only have tiles for a small part of a magnified iframe. Keep
   one small rendering of the main visible document ready, outside the DOM.
   On a deep zoom out it goes UNDER the iframe, so live pixels always win. */
type Preview = { controller: AbortController; canvas: HTMLCanvasElement | null; cleanup?: number }
const previews = new WeakMap<HTMLIFrameElement, Preview>()

export function discardZoomPreview(frame: HTMLIFrameElement) {
  const preview = previews.get(frame)
  if (!preview) return
  previews.delete(frame)
  window.clearTimeout(preview.cleanup)
  preview.controller.abort()
  preview.canvas?.remove()
}

function prepareZoomPreview(frame: HTMLIFrameElement) {
  const id = frame.parentElement?.dataset.frameHome
  if (!id) return
  const existing = previews.get(frame)
  if (existing) {
    window.clearTimeout(existing.cleanup)
    existing.cleanup = undefined
    existing.canvas?.remove()
    return
  }
  const preview: Preview = { controller: new AbortController(), canvas: null }
  previews.set(frame, preview)
  const signal = AbortSignal.any([preview.controller.signal, AbortSignal.timeout(2000)])
  const width = parseFloat(frame.style.width)
  const height = parseFloat(frame.style.height)
  // An unreadable document still zooms normally.
  void zoomPreview(id, width, height, signal)
    .catch(() => null)
    .then((canvas) => {
      if (previews.get(frame) !== preview) return
      if (!canvas || signal.aborted) return discardZoomPreview(frame)
      canvas.className = 'pointer-events-none absolute inset-0 size-full'
      canvas.setAttribute('aria-hidden', 'true')
      preview.canvas = canvas
      // A fast reversal can land while the preview is finishing.
      if (preview.cleanup !== undefined) frame.before(canvas)
    })
}

function showZoomPreview(frame: HTMLIFrameElement) {
  const preview = previews.get(frame)
  if (!preview || preview.cleanup !== undefined) return
  if (preview.canvas) frame.before(preview.canvas)
  preview.cleanup = window.setTimeout(() => discardZoomPreview(frame), PREVIEW_LIFETIME_MS)
}

/* Scoped transitions are available in newer Chromium. While one captures an
   element, a press on anything inside lands on an ancestor instead. So each
   frame is captured on the box around its iframe: the surface's shield, the
   pins and the titles are outside it and keep taking the pointer. */
type Holder = HTMLElement & Partial<Pick<Document, 'startViewTransition'>>

/** Chromium passes an iframe's own CSS zoom into its document as pixel
 *  density. Scale the box back around its top left to keep its place in the
 *  world. */
export function setFrameDensity(frame: HTMLIFrameElement, density: number) {
  frame.style.zoom = String(density)
  frame.style.transform = density === 1 ? '' : `scale(${1 / density})`
}

/** A zoomed-in document only has pixels for the exposed part of the frame.
 * Let Chrome draw the full frame during a deep zoom out, before the
 * camera settles. Parked documents need only the base density. */
export function releaseFrameDensity(frame: HTMLIFrameElement, zoom: number | 'parked') {
  const density = Number(frame.style.zoom)
  // Keep normal zoom steps sharp. At four times the required density Chrome
  // would be drawing sixteen times the pixels for the newly exposed area.
  if (zoom === 'parked') discardZoomPreview(frame)
  if (density > 1 && (zoom === 'parked' || density >= DEEP_ZOOM * Math.max(1, zoom))) setFrameDensity(frame, 1)
}

/** Shrinks a holder to the part of its frame inside the stage, in whole design
 *  px. Chromium captures all of an element at its size on screen, so a large
 *  frame at 8x can take gigabytes. Returns the change without making it, so many
 *  frames share one layout, or null when no part is inside: a turned frame's
 *  bounds can overlap the stage while the frame itself does not. */
function crop(holder: HTMLElement, frame: HTMLIFrameElement, stage: DOMRect) {
  const { zoom } = useCamera.getState().viewport
  const box = holder.closest('[data-frame-box]')
  const turn = new DOMMatrix(box ? getComputedStyle(box).transform : '')
  const rotation = (Math.atan2(turn.b, turn.a) * 180) / Math.PI
  const width = parseFloat(frame.style.width)
  const height = parseFloat(frame.style.height)
  const bounds = frame.getBoundingClientRect()
  const corners = [
    { x: stage.left, y: stage.top },
    { x: stage.right, y: stage.top },
    { x: stage.right, y: stage.bottom },
    { x: stage.left, y: stage.bottom },
  ].map((corner) => unrotatePoint(corner, bounds, { width: width * zoom, height: height * zoom }, rotation))
  const xs = corners.map((corner) => corner.x / zoom)
  const ys = corners.map((corner) => corner.y / zoom)
  const left = Math.max(0, Math.floor(Math.min(...xs)))
  const top = Math.max(0, Math.floor(Math.min(...ys)))
  const right = Math.min(width, Math.ceil(Math.max(...xs)))
  const bottom = Math.min(height, Math.ceil(Math.max(...ys)))
  if (right <= left || bottom <= top) return null
  return () => {
    holder.style.width = `${right - left}px`
    holder.style.height = `${bottom - top}px`
    holder.style.margin = `${top}px 0 0 ${left}px`
    holder.style.overflow = 'clip'
    frame.parentElement!.style.translate = `${-left}px ${-top}px`
  }
}

function uncrop(holder: HTMLElement) {
  holder.style.width = holder.style.height = holder.style.margin = holder.style.overflow = ''
  holder.querySelector<HTMLElement>('[data-frame-home]')!.style.translate = ''
}

/** One pending change per stage, with one capture per frame. A camera move
 *  invalidates both late replies from the old viewport and callbacks from
 *  skipped transitions. */
export function visibleFrameZoom() {
  let generation = 0
  let main: HTMLIFrameElement | undefined
  let prepareTimer = 0
  let settleTimer = 0
  let redraw = false
  let active: { holder: Holder; swap: ViewTransition }[] = []

  function cancel() {
    generation++
    window.clearTimeout(prepareTimer)
    window.clearTimeout(settleTimer)
    settleTimer = 0
    for (const { holder, swap } of active) {
      swap.skipTransition()
      uncrop(holder)
    }
    active = []
  }

  function schedule(stage: HTMLElement, world: HTMLElement, zoom: number, reason: 'camera' | 'frames') {
    if (reason === 'camera') cancel()
    else if (settleTimer) {
      // Background batches must not restart the timer or cancel the change
      // while we wait for a reply. Recheck frames that arrive during it.
      redraw = true
      return
    }
    preview(stage, world, zoom)
    redraw = false
    const current = generation
    // At high magnification the stretched pixels are particularly visible.
    // Leave enough time to coalesce successive steps of a pinch.
    settleTimer = window.setTimeout(
      () => {
        void settle(stage, world, layoutZoomFor(zoom, MAX_ZOOM)).finally(() => {
          if (current !== generation) return
          settleTimer = 0
          if (redraw) schedule(stage, world, zoom, 'frames')
        })
      },
      zoom >= DEEP_ZOOM ? 50 : 250,
    )
  }

  function preview(stage: HTMLElement, world: HTMLElement, zoom: number) {
    if (main && !main.isConnected) main = undefined
    if (zoom <= 1 && main) showZoomPreview(main)
    if (zoom < DEEP_ZOOM) return

    // Start the first preview as soon as the camera step finishes. Only
    // reconsider which frame to use after a pause in a magnified pan.
    const delay = main && previews.has(main) ? 50 : 0
    prepareTimer = window.setTimeout(() => {
      const bounds = stage.getBoundingClientRect()
      let candidate: HTMLIFrameElement | undefined
      let largest = 0
      for (const frame of world.querySelectorAll<HTMLIFrameElement>(
        '[data-frame-home] > iframe:not([data-standalone])',
      )) {
        const r = frame.getBoundingClientRect()
        const w = Math.min(bounds.right, r.right) - Math.max(bounds.left, r.left)
        const h = Math.min(bounds.bottom, r.bottom) - Math.max(bounds.top, r.top)
        if (w <= 0 || h <= 0 || w * h < largest) continue
        candidate = frame
        largest = w * h
      }
      if (main && main !== candidate) discardZoomPreview(main)
      main = candidate
      if (main) prepareZoomPreview(main)
    }, delay)
  }

  async function settle(stage: HTMLElement, world: HTMLElement, density: number) {
    const current = generation
    const bounds = stage.getBoundingClientRect()
    const visible = [...world.querySelectorAll<HTMLIFrameElement>('[data-frame-home] > iframe')].filter((frame) => {
      if (Number(frame.style.zoom || 1) === density) return false
      const r = frame.getBoundingClientRect()
      return (
        r.width > 0 &&
        r.height > 0 &&
        r.right > bounds.left &&
        r.left < bounds.right &&
        r.bottom > bounds.top &&
        r.top < bounds.bottom
      )
    })
    if (!visible.length) return

    function update() {
      for (const frame of visible) {
        if (world.contains(frame)) setFrameDensity(frame, density)
      }
    }
    if (!('startViewTransition' in stage)) return update()

    /* After a large overview Chrome can still have seconds of iframe paints
       queued. Starting a capture then can stall the editor's animation frames.
       Only ask the documents we are about to change. */
    const since = performance.timeOrigin + performance.now()
    const replies = await Promise.all(
      visible.map(async (frame) => {
        const win = frame.contentWindow
        if (!win) return null
        return askFrameWindow(win, 'doop:zoom-ready', { since, timeout: READY_TIMEOUT_MS }, READY_TIMEOUT_MS)
      }),
    )
    if (current !== generation) return
    // A throttled or unresponsive document must not block sharpening forever.
    if (replies.some((reply) => !reply)) return update()

    const held = visible
      .filter((frame) => world.contains(frame))
      .map((frame) => {
        // A frame being edited has no shield: its iframe takes the pointer, so it is not captured.
        const holder = frame.closest<Holder>('.zoom-settle:not([data-editing])')
        return { frame, holder, shrink: holder && crop(holder, frame, bounds) }
      })
    const swaps = held.flatMap(({ frame, holder, shrink }) => {
      if (!holder?.startViewTransition || !shrink) {
        setFrameDensity(frame, density)
        return []
      }
      shrink()
      const swap = holder.startViewTransition(() => {
        if (current === generation && holder.contains(frame)) setFrameDensity(frame, density)
      })
      void swap.ready.catch(() => {}) // a pan may skip the capture
      return [{ holder, swap }]
    })
    active = swaps
    await Promise.all(swaps.map(({ swap }) => swap.finished))
    if (active !== swaps) return
    for (const { holder } of swaps) uncrop(holder)
    active = []
  }
  return { schedule, cancel }
}
