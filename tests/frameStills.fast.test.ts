import { describe, expect, it } from 'vitest'
import { liveFrames } from '../src/lib/frameStills'

const phone = { width: 393, height: 659 }
/* 14 full-size designs down one column */
const frames = Array.from({ length: 14 }, (_, i) => ({ id: `f${i}`, x: 0, y: i * 1300, width: 1440, height: 1200 }))
const pick = (
  zoom: number,
  y: number,
  options: { changed?: string[]; first?: string[]; failed?: string[] } = {},
  page = frames,
) => [
  ...liveFrames(page, { x: 0, y, zoom }, phone, {
    density: 3,
    changed: new Set(options.changed),
    first: new Set(options.first),
    failed: new Set(options.failed),
  }),
]

describe('liveFrames', () => {
  it('paints no document while the images are sharp enough, and only the nearest once they are not', () => {
    /* an image has one pixel for each design pixel: on a 3x screen that is enough up to a third of full size. The
       middle of the stage is over the third frame */
    expect(pick(0.33, -700)).toEqual([])
    expect(pick(0.34, -700)).toEqual(['f2'])
  })

  it('paints a selected frame at any zoom, before the others and however tall', () => {
    const tall = frames.map((f) => (f.id === 'f9' ? { ...f, height: 6000 } : f))
    expect(pick(0.08, 0, { first: ['f9'] }, tall)).toEqual(['f9'])
    expect(pick(0.5, -1300, { first: ['f3'] })).toEqual(['f3'])
  })

  it('paints a frame whose edit is being saved before the selected one', () => {
    expect(pick(0.08, 0, { changed: ['f9'], first: ['f1'] })).toEqual(['f9'])
  })

  it('keeps the limit when no image loads, or every frame is selected or being saved', () => {
    const all = frames.map((f) => f.id)
    expect(pick(0.08, 0, { failed: all })).toHaveLength(1)
    expect(pick(0.08, 0, { first: all })).toHaveLength(1)
    expect(pick(0.08, 0, { changed: all })).toHaveLength(1)
  })

  it('paints several small frames', () => {
    const cards = frames.map((f, i) => ({ ...f, y: i * 220, width: 320, height: 200 }))
    expect(pick(0.5, 0, {}, cards)).toHaveLength(14)
  })
})
