import { runOperation } from '../workBudget.ts'
import { afterCommit, atomic, detached } from '../../db/writes/journal.ts'
import { rewriteComponentCss } from '../components/componentEngine.ts'
import type { ComponentDef } from '../../../shared/components.ts'
import { store } from '../store.ts'
import * as persist from '../../db/persist.ts'
import { repairPublishedFaces, swapPublishedFaces } from '../components/componentLibrary.ts'
import { onFacesReplaced, type FacesReplaced } from '../../assets/fontReplaced.ts'
import {
  rewriteCarriedCss,
  swapFaceRules,
  withFontFaces,
  withLibraryFaceRules,
  type CustomFont,
  type FaceReplacement,
} from '../../../shared/fonts.ts'
import { extractAssetIds } from '../../assets/assets.ts'
import { FORMATS as FONT_FORMATS } from '../../assets/fontFile.ts'
import {
  fontsForCanvas,
  fontsForCanvasFrom,
  foreignFontAssetIds,
  foreignFontAssetIdsFrom,
  readAllFaces,
} from '../../assets/fonts.ts'
import { withCanvasFaces } from '../frames/canvasFaces.ts'
import type { Canvas } from '../../../shared/types.ts'
import { annotatedFields } from '../../../shared/frameFields.ts'
import { frameFields } from '../frames/frameHtml.ts'
import { fileAnnotation } from './annotate.ts'
import { resolveActor } from './effects.ts'
import { isFrameMidStream } from './playback.ts'

/** Whether a canvas designs with the library an upload just changed. */
function usesLibrary(canvas: Canvas, { scope, userId }: FacesReplaced): boolean {
  if ('workspaceId' in scope) return canvas.workspaceId === scope.workspaceId
  return !canvas.workspaceId && canvas.ownerId === userId
}

/** Put the faces that took a replaced face's place into the frames that carried it: their
 *  font block, and the component stylesheets already in their head, where only the replaced
 *  files' URLs change, so instances still behind their component keep the styles they were
 *  rendered with. Annotation writes: the design did not change, so sign-off stands and no
 *  version or undo step is filed. A frame with an open append stream gets the swap with its
 *  done chunk, which reads the library as it is then. */
const swapReplacedFaces = atomic(function swapReplacedFaces(
  canvasId: string,
  replaced: readonly FaceReplacement[],
  ownLibrary: boolean,
) {
  /* a canvas that only holds a library copy of a component designs with another library: its
     frames take the URL swap in their component and carried stylesheets, never a rebuilt block */
  rewriteFrameFaces(
    canvasId,
    (html) => replaced.some(({ from }) => html.includes(from)),
    (html) => {
      const swap = (css: string) => swapFaceRules(css, replaced)
      return rewriteCarriedCss(
        rewriteComponentCss(ownLibrary ? withCanvasFaces(canvasId, html, replaced) : html, swap),
        swap,
      )
    },
  )
})

/** Annotation-write each frame of a canvas whose html `wants` and `rewrite` changes; how many were written. */
function rewriteFrameFaces(
  canvasId: string,
  wants: (html: string) => boolean,
  rewrite: (html: string) => string,
): number {
  const canvas = store.getCanvas(canvasId)
  if (!canvas) return 0
  let written = 0
  for (const frame of [...canvas.frames]) {
    if (isFrameMidStream(frame.id) || !wants(frame.html)) continue
    const html = rewrite(frame.html)
    if (html === frame.html) continue
    const actor = resolveActor({ name: frame.updatedBy, kind: 'user' })
    fileAnnotation(frame, { fields: annotatedFields(frameFields(frame)), html }, { actor, restyled: true })
    written++
  }
  return written
}

/** A component's CSS with replaced faces swapped, read the way its main's next write reads
 *  it (shared/framePipeline.ts `prepareMains`), so that write files no revision: in a definition whose
 *  main is on this canvas, a rule loading an upload the canvas library no longer lists points
 *  at the library's file for that face, unless another library holds that file; a library
 *  copy, with no main here, takes the replacement. */
function swappedFaceCss(canvas: Canvas, def: ComponentDef, replaced: readonly FaceReplacement[]) {
  if (def.source?.library) return { css: swapFaceRules(def.css, replaced), rawCss: swapFaceRules(def.rawCss, replaced) }
  const library = fontsForCanvas(canvas)
  const foreign = foreignFontAssetIds(canvas)
  return {
    css: withLibraryFaceRules(def.css, library, foreign),
    rawCss: withLibraryFaceRules(def.rawCss, library, foreign),
  }
}

const swapReplacedFacesInComponents = atomic(function swapReplacedFacesInComponents(
  canvasId: string,
  replaced: readonly FaceReplacement[],
) {
  const canvas = store.getCanvas(canvasId)
  if (!canvas) return
  for (const def of [...store.getComponents(canvasId)]) {
    const { css, rawCss } = swappedFaceCss(canvas, def, replaced)
    if (css === def.css && rawCss === def.rawCss) continue
    store.saveComponent(canvasId, { ...def, css, rawCss })
  }
})

/** One part of a swap: a failure is logged and the rest carries on, since the upload
 *  that set it off has already been stored. */
function swapPart(what: string, work: () => void) {
  try {
    work()
  } catch (err) {
    console.error(`[fonts] replaced face not swapped in ${what}:`, err)
  }
}

/** The swap for the canvases the upload's own pass did not finish, after its response: found
 *  from their rows, since a canvas nobody has open is not in memory, and only those whose
 *  stored frames or components load a replaced file are read, one at a time. */
async function swapReplacedFacesWhenLoaded(event: FacesReplaced, done: ReadonlySet<string>) {
  const { replaced, scope, userId } = event
  const urls = replaced.map(({ from }) => from)
  let reached: string[]
  try {
    const library = 'workspaceId' in scope ? { workspaceId: scope.workspaceId } : { ownerId: userId }
    const canvases = (await persist.canvasesForFaces(library, urls)).filter(({ id }) => !done.has(id))
    const holding = new Set(
      await persist.canvasesWithFrameText(
        canvases.map(({ id }) => id),
        urls,
      ),
    )
    reached = canvases.filter(({ id, carries }) => carries || holding.has(id)).map(({ id }) => id)
  } catch (err) {
    console.error('[fonts] replaced face not swapped: finding the canvases that use it failed', err)
    return
  }
  for (const canvasId of reached) {
    try {
      await store.withCanvas(canvasId, async () =>
        runOperation('fonts.swap', canvasId, () => {
          swapReplacedFacesInComponents(canvasId, replaced)
          const canvas = store.getCanvas(canvasId)
          if (canvas) swapReplacedFaces(canvasId, replaced, usesLibrary(canvas, event))
        }),
      )
    } catch (err) {
      console.error(`[fonts] replaced face not swapped in canvas ${canvasId}:`, err)
    }
  }
}

onFacesReplaced((event) => {
  /* components can carry a face into any canvas, so every canvas is looked at: those with their
     frame HTML in memory now, the rest after the upload, read only where they load the file */
  const done = new Set<string>()
  for (const canvas of store.canvasesInMemory()) {
    if (!store.isLoaded(canvas.id)) continue
    const own = usesLibrary(canvas, event)
    const carries = (store.componentsIfLoaded(canvas.id) ?? []).some((def) =>
      event.replaced.some(({ from }) => def.css.includes(from) || def.rawCss.includes(from)),
    )
    done.add(canvas.id)
    /* a canvas holding a copy of the component has frames showing it, whoever's library it designs with */
    if (!own && !carries) continue
    swapPart(`canvas ${canvas.id}`, () =>
      runOperation('fonts.swap', canvas.id, () => {
        if (carries) swapReplacedFacesInComponents(canvas.id, event.replaced)
        swapReplacedFaces(canvas.id, event.replaced, own)
      }),
    )
  }
  afterCommit(() =>
    detached(async () => {
      try {
        await runOperation('fonts.swap', undefined, () => swapPublishedFaces(event.replaced))
      } catch (err) {
        console.error('[fonts] replaced face not swapped in published library components:', err)
      }
      await swapReplacedFacesWhenLoaded(event, done)
    }),
  )
})

/** The file types a font upload stores. */
const FONT_ASSET_EXTS = Object.values(FONT_FORMATS).map((format) => format.ext)

/** A document's font rules healed against `library`: its font block rebuilt by `fontBlock`,
 *  and each rule of its component and carried stylesheets that loads an upload the library
 *  no longer lists pointed at the library's file for that face; a rule loading a file in
 *  `foreign` (one another library holds) is left as written. */
function healFaceRules(
  html: string,
  library: readonly CustomFont[],
  foreign: ReadonlySet<string>,
  fontBlock: (html: string) => string,
): string {
  const heal = (css: string) => withLibraryFaceRules(css, library, foreign)
  return rewriteCarriedCss(rewriteComponentCss(fontBlock(html), heal), heal)
}

const timesLoaded = (text: string, assetId: string) => text.split(`/a/${assetId}.`).length - 1

/** Whether healing would take a stale file out of any of these stored style blocks. A rule
 *  for a family the library no longer has, a face it has no file for, or one in a stylesheet
 *  Doop did not write stays as it is, so a canvas holding only those is never read. */
function healsStyleBlocks(
  blocks: readonly string[],
  stale: ReadonlySet<string>,
  library: readonly CustomFont[],
  foreign: ReadonlySet<string>,
) {
  return blocks.some((block) => {
    const healed = healFaceRules(block, library, foreign, (html) => withFontFaces(html, library, { rebuild: true }))
    return healed !== block && [...stale].some((id) => timesLoaded(healed, id) < timesLoaded(block, id))
  })
}

/** Each component of a canvas, library copies included, with its face rules pointed at the
 *  library's files, as `prepareMains` reads a main's; how many definitions were saved. A copy
 *  is healed here too: its instances' stylesheets are, and the next write syncing them from
 *  the definition would otherwise put the stale file back. */
const repairFacesInComponents = atomic(function repairFacesInComponents(
  canvasId: string,
  library: readonly CustomFont[],
  foreign: ReadonlySet<string>,
): number {
  let saved = 0
  for (const def of [...store.getComponents(canvasId)]) {
    const css = withLibraryFaceRules(def.css, library, foreign)
    const rawCss = withLibraryFaceRules(def.rawCss, library, foreign)
    if (css === def.css && rawCss === def.rawCss) continue
    store.saveComponent(canvasId, { ...def, css, rawCss })
    saved++
  }
  return saved
})

/** Heal what a replacement never named: frames, components and published copies whose font
 *  rules still load uploads their canvas's library no longer lists (a face replaced before the
 *  swap existed, or removed from a library that still has its family). Frames are found through the
 *  asset_refs projection and the stored style blocks that load those files, components by their
 *  stored stylesheets, so a canvas's frame html is read only where healing would change it; each is
 *  then rewritten as the swap does (annotation writes, no version, sign-off kept). A canvas counts only when something was
 *  written, so a second run counts and loads nothing. A failure is logged per canvas and
 *  never thrown. */
export async function repairStaleFaces(): Promise<{ canvases: number; published: number; failed: number }> {
  let failed = 0
  let allFonts: Awaited<ReturnType<typeof readAllFaces>> = []
  /* one scan of every font row per library for the run, not per canvas */
  const foreignByLibrary = new Map<string, Set<string>>()
  const foreignFor = (canvas: persist.LibraryCanvas) => {
    const key = canvas.workspaceId ? `ws:${canvas.workspaceId}` : `user:${canvas.ownerId ?? ''}`
    let foreign = foreignByLibrary.get(key)
    if (!foreign) foreignByLibrary.set(key, (foreign = foreignFontAssetIdsFrom(canvas, allFonts)))
    return foreign
  }
  const staleByCanvas = new Map<string, Set<string>>()
  let canvasRows: persist.LibraryCanvas[] = []
  let blocks = new Map<string, string[]>()
  let sheets = new Map<string, { css: string; rawCss: string }[]>()
  try {
    ;[allFonts, canvasRows, sheets] = await Promise.all([
      readAllFaces(),
      persist.canvasLibraries(),
      persist.componentFontSheets(),
    ])
    const loading = await persist.fontAssetsByCanvas(FONT_ASSET_EXTS)
    for (const canvas of canvasRows) {
      const ids = loading.get(canvas.id)
      if (!ids) continue
      const library = fontsForCanvasFrom(canvas, allFonts)
      if (!library.length) continue
      const listed = new Set(library.flatMap((font) => [...extractAssetIds(font.url)]))
      /* a file another library holds came with a layer pasted from it: not this library's to re-point */
      const foreign = foreignFor(canvas)
      const stale = new Set([...ids].filter((id) => !listed.has(id) && !foreign.has(id)))
      if (stale.size) staleByCanvas.set(canvas.id, stale)
    }
    const staleIds = new Set([...staleByCanvas.values()].flatMap((ids) => [...ids]))
    blocks = await persist.styleBlocksLoading([...staleByCanvas.keys()], [...staleIds])
  } catch (err) {
    failed++
    console.error('[fonts] repairing stale font rules: finding the frames that load fonts failed:', err)
  }
  let canvases = 0
  for (const canvas of canvasRows) {
    const stale = staleByCanvas.get(canvas.id)
    const carried = sheets.get(canvas.id)
    if (!stale && !carried) continue
    const library = fontsForCanvasFrom(canvas, allFonts)
    if (!library.length) continue
    const foreign = foreignFor(canvas)
    const frames = !!stale && healsStyleBlocks(blocks.get(canvas.id) ?? [], stale, library, foreign)
    const components = (carried ?? []).some((def) => componentFacesStale(def, library, foreign))
    if (!frames && !components) continue
    try {
      const written = await store.withCanvas(canvas.id, async () =>
        runOperation('fonts.repair', canvas.id, () => {
          const current = store.getCanvas(canvas.id)
          if (!current) return 0
          /* the library as it is now: a face replaced while the canvas loaded must not be undone */
          const library = fontsForCanvas(current)
          const foreign = foreignFontAssetIds(current)
          const saved = repairFacesInComponents(canvas.id, library, foreign)
          if (!stale || !frames) return saved
          return (
            saved +
            rewriteFrameFaces(
              canvas.id,
              (html) => [...stale].some((id) => html.includes(`/a/${id}.`)),
              (html) => healFaceRules(html, library, foreign, (doc) => withCanvasFaces(canvas.id, doc)),
            )
          )
        }),
      )
      if (written) canvases++
    } catch (err) {
      failed++
      console.error(`[fonts] stale font rules not repaired in canvas ${canvas.id}:`, err)
    }
  }
  let published = 0
  try {
    published = await runOperation('fonts.repair', undefined, () => repairPublishedFaces(canvasRows))
  } catch (err) {
    failed++
    console.error('[fonts] stale font rules not repaired in published library components:', err)
  }
  return { canvases, published, failed }
}

function componentFacesStale(
  def: Pick<ComponentDef, 'css' | 'rawCss'>,
  library: readonly CustomFont[],
  foreign: ReadonlySet<string>,
): boolean {
  return (
    withLibraryFaceRules(def.css, library, foreign) !== def.css ||
    withLibraryFaceRules(def.rawCss, library, foreign) !== def.rawCss
  )
}
