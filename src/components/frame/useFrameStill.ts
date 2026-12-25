import { useEffect, useMemo, useState } from 'react'
import type { Frame } from '../../../shared/types'
import { isCanvasElement } from '../../lib/drawing'
import { useFrameSaves } from '../../lib/frameSaves'
import { FRAMES_SHOW_STILLS, noteStill, useFrameStills } from '../../lib/frameStills'

/** The server draws a few new images a minute for a visitor who is not signed in, and refuses the rest. */
const RETRY_MS = 60_000

function digest(text: string): number {
  let hash = 0
  for (let i = 0; i < text.length; i++) hash = (Math.imul(hash, 31) + text.charCodeAt(i)) | 0
  return hash >>> 0
}

/** Whether a frame paints its live document, and the image that stands in for it (frameStills.ts). `shared` is what the
 *  canvas's tokens and components supply to the document: the image changes with it too. `settling` is on after a text
 *  edit ends, until its last change has left the document. */
export function useFrameStill(frame: Frame, shared: string, editing: boolean, settling: boolean) {
  const chosen = useFrameStills((s) => s.live.has(frame.id))
  const kept = useFrameStills((s) => s.kept.has(frame.id))
  const saving = useFrameSaves((s) => !!s.pending[frame.id])
  const live = !FRAMES_SHOW_STILLS || chosen || editing || !frame.html || isCanvasElement(frame.html)
  /* the frame's own HTML counts too: an edit made here changes it before the server gives it a new version. `card` asks
     for an image with the current styles (a plain link may get one from earlier today) and with entrance animations
     finished */
  const design = useMemo(() => (FRAMES_SHOW_STILLS ? digest(shared + frame.html) : 0), [shared, frame.html])
  const src = `/i/${frame.id}.jpg?card&v=${frame.updatedAt}.${frame.rendered ?? 0}.${design}`
  const unsaved = saving || settling

  /* the last image that loaded stays until a newer one has: a refused one never takes the picture away */
  const [shown, setShown] = useState<string | null>(null)
  const [refused, setRefused] = useState<string | null>(null)
  const missing = !!refused && src !== shown
  /* on from a minute after the refusal until the server has answered again. The frame counts as refused all that time,
     so its place in the limit goes to no other while its document is still painted */
  const [retrying, setRetrying] = useState(false)

  /* a frame looked at or edited here loads its image off the stage too, so it shows the edit when it is back */
  const [seen, setSeen] = useState(false)
  if (!seen && (chosen || editing)) setSeen(true)

  /* a live document's image waits: each save would have the server render the frame again */
  const wanted = retrying || (!live && src !== refused)
  const asked = wanted && !unsaved && src !== shown ? src : null

  const state = missing ? 'refused' : FRAMES_SHOW_STILLS && src === shown && !unsaved && !editing ? 'here' : undefined
  useEffect(() => noteStill(frame.id, state), [frame.id, state])
  useEffect(() => () => noteStill(frame.id, undefined), [frame.id])
  useEffect(() => {
    if (!missing || retrying) return
    const timer = window.setTimeout(() => setRetrying(true), RETRY_MS)
    return () => window.clearTimeout(timer)
  }, [missing, retrying, refused])

  function answered(src: string, ok: boolean) {
    if (ok) setShown(src)
    setRefused(ok ? null : src)
    setRetrying(false)
  }

  return {
    painted: live || kept,
    shown,
    asked,
    missing,
    answered,
    loading: seen ? ('eager' as const) : ('lazy' as const),
  }
}
