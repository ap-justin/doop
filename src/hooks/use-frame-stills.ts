import { useEffect, type RefObject } from 'react'
import { useCamera } from '../lib/camera'
import { isCanvasElement } from '../lib/drawing'
import { useFrameSaves } from '../lib/frameSaves'
import { FRAMES_SHOW_STILLS, liveFrames, useFrameStills } from '../lib/frameStills'
import { currentPageCanvas } from '../lib/pages'
import { useStore } from '../lib/store'
import { farOffscreen } from './use-parked-frames'

const SETTLE_MS = 150

const sameIds = (a: ReadonlySet<string>, b: ReadonlySet<string>) => a.size === b.size && [...a].every((id) => b.has(id))

/** Choose which frames on the stage paint their live document (frameStills.ts): once the camera and the page rest, and
 *  at once when the selection, an agent's work, the frames being saved or their images change. */
export function useFrameStillChoice(stageRef: RefObject<HTMLElement | null>): void {
  useEffect(() => {
    const stage = stageRef.current
    if (!FRAMES_SHOW_STILLS || !stage) return
    let timer = 0
    function choose() {
      window.clearTimeout(timer)
      const { viewport } = useCamera.getState()
      const { selectedIds, streams } = useStore.getState()
      const { live, kept, images } = useFrameStills.getState()
      const size = { width: stage!.clientWidth, height: stage!.clientHeight }
      const frames = currentPageCanvas()?.frames ?? []
      const onStage = frames.filter(
        (f) => !f.hidden && f.html && !isCanvasElement(f.html) && !farOffscreen(f, viewport, size, 0, 0),
      )
      const pick = (changed: string[]) =>
        liveFrames(onStage, viewport, size, {
          density: window.devicePixelRatio,
          changed: new Set(changed),
          first: new Set([...selectedIds, ...Object.keys(streams)]),
          failed: new Set([...images.keys()].filter((id) => images.get(id) === 'refused')),
        })
      const saving = Object.keys(useFrameSaves.getState().pending)
      const wanted = pick(saving)
      /* a painted document stays until an image of what it shows is here, so an edit is never seen to go back. It
         counts in the limit: many frames saved together would otherwise all wait painted. A frame an agent writes does
         not wait: no image catches up with it, so it would never give its place to an edit made here */
      const waiting = [...live, ...kept].filter((id) => !images.has(id) && !streams[id])
      const painted = [...pick([...saving, ...waiting])]
      const next = {
        live: new Set(painted.filter((id) => wanted.has(id))),
        kept: new Set(painted.filter((id) => !wanted.has(id))),
      }
      if (!sameIds(next.live, live) || !sameIds(next.kept, kept)) useFrameStills.setState(next)
    }
    function rest() {
      window.clearTimeout(timer)
      timer = window.setTimeout(choose, SETTLE_MS)
    }
    const unsubs = [
      useCamera.subscribe(rest),
      useStore.subscribe((s, prev) => {
        if (s.selectedIds !== prev.selectedIds || s.streams !== prev.streams) choose()
        /* a page that opens still has to move the camera to its frames */
        else if (s.canvas !== prev.canvas || s.activePageId !== prev.activePageId) rest()
      }),
      useFrameSaves.subscribe(choose),
      useFrameStills.subscribe((s, prev) => {
        if (s.images !== prev.images) choose()
      }),
    ]
    const resize = new ResizeObserver(rest)
    resize.observe(stage)
    return () => {
      window.clearTimeout(timer)
      resize.disconnect()
      for (const unsub of unsubs) unsub()
    }
  }, [stageRef])
}
