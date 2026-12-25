import { create } from 'zustand'
import type { Frame } from '../../shared/types'
import type { Viewport } from './camera'
import { nativeAppPlatform } from './nativeApp'

/*
 * On iPhone and iPad most frames show their rendered image (`/i/<id>.jpg`), and only a few paint their live document.
 *
 * Safari keeps a separate picture of a document for each sticky bar, scroller or animation in it. The picture has the
 * frame's full design size at the screen's density, however small the frame is on the canvas. Fourteen full-size
 * designs zoomed to fit held about 2.8 GB in WebKit on Linux, and about 0.4 GB as images. iOS reloads a tab that takes
 * too much memory. A document with `visibility: hidden` holds no pictures. It stays loaded and laid out, so selecting,
 * measuring and editing work.
 *
 * The image is drawn at 1x, so it is as sharp as the document until the screen needs more pixels than that.
 */
export const FRAMES_SHOW_STILLS = typeof navigator !== 'undefined' && nativeAppPlatform() === 'ios'

/** Screen pixels the painted documents may cover at their design size: about one 1440 x 1235 design on a 3x screen. */
const LIVE_PIXELS = 16_000_000

export const useFrameStills = create<{
  /** the frames that paint their live document */
  live: ReadonlySet<string>
  /** the frames that paint it only until an image of what it shows is here */
  kept: ReadonlySet<string>
  /** whether the image of what a frame now shows is here, or was refused by the server; no entry while it is awaited */
  images: ReadonlyMap<string, StillState>
}>(() => ({ live: new Set(), kept: new Set(), images: new Map() }))

export type StillState = 'here' | 'refused'

export function noteStill(frameId: string, state: StillState | undefined): void {
  const { images } = useFrameStills.getState()
  if (images.get(frameId) === state) return
  const next = new Map(images)
  if (state) next.set(frameId, state)
  else next.delete(frameId)
  useFrameStills.setState({ images: next })
}

type Box = Pick<Frame, 'id' | 'x' | 'y' | 'width' | 'height'>

/**
 * Which of the frames on the stage paint their live document: those in `changed` (their image does not show their last
 * change yet), then those in `first` (selected, or being written by an agent), then those in `failed` (the server
 * refused their image), joined by all the others once a 1x image is too coarse for the screen. In each group the
 * nearest to the middle of the stage come first, until their design sizes add up to `LIVE_PIXELS`. The first frame is
 * always painted, however large it is.
 */
export function liveFrames(
  onStage: readonly Box[],
  vp: Viewport,
  stage: { width: number; height: number },
  {
    density,
    changed,
    first,
    failed,
  }: { density: number; changed: ReadonlySet<string>; first: ReadonlySet<string>; failed: ReadonlySet<string> },
): Set<string> {
  const x = (stage.width / 2 - vp.x) / vp.zoom
  const y = (stage.height / 2 - vp.y) / vp.zoom
  const distance = (f: Box) =>
    Math.hypot(Math.max(f.x - x, 0, x - f.x - f.width), Math.max(f.y - y, 0, y - f.y - f.height))
  const rank = (f: Box) => (changed.has(f.id) ? 0 : first.has(f.id) ? 1 : 2)
  const ranked = onStage
    .filter((f) => vp.zoom * density > 1 || rank(f) < 2 || failed.has(f.id))
    .sort((a, b) => rank(a) - rank(b) || distance(a) - distance(b))
  const live = new Set<string>()
  let pixels = 0
  for (const f of ranked) {
    pixels += f.width * f.height * density * density
    if (live.size && pixels > LIVE_PIXELS) break
    live.add(f.id)
  }
  return live
}
