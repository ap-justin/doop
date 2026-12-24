import { firstBlock, withoutBlock } from './htmlBlocks.ts'
import { placeInHead } from './htmlSlots.ts'

/**
 * Custom fonts: font files uploaded to a library (a workspace's, or a
 * person's own for their personal canvases) and used in frames by family
 * name. A frame stays self-contained: the @font-face rules for the library
 * families it uses live in its own HTML, in one managed
 * `<style data-doop-fonts>` block, so every renderer that reads frame HTML
 * (the canvas, screenshots, PDF/PSD/Figma export, the iOS app) gets the font
 * without knowing about libraries. `withFontFaces` writes that block from the
 * library; the browser runs it on its saves, the server on every frame write.
 */

import { DOOP_ATTR } from './doopAttrs.ts'

const FONT_FORMATS = ['woff2', 'woff', 'truetype', 'opentype'] as const
export type FontFormat = (typeof FONT_FORMATS)[number]

export type FontStyle = 'normal' | 'italic'

/** One uploaded font file: a single face, or a variable font's weight range. */
export interface CustomFont {
  id: string
  family: string
  /** a CSS font-weight: `400`, or `100 900` for a variable font */
  weight: string
  style: FontStyle
  format: FontFormat
  /** the immutable /a/ asset URL the face loads from */
  url: string
  fileName: string
  size: number
  createdAt: number
}

/** Where a library lives: a workspace's, or the signed-in person's own. */
export type FontScope = { workspaceId: string } | { personal: true }

export const MAX_FONT_BYTES = 10 * 1024 * 1024

function cssString(value: string): string {
  return `"${value.replace(/["\\]/g, '\\$&').replace(/[\n\r<>]/g, '')}"`
}

/** The @font-face rule for one library file. */
export function fontFaceRule(font: Pick<CustomFont, 'family' | 'weight' | 'style' | 'format' | 'url'>): string {
  return (
    `@font-face{font-family:${cssString(font.family)};` +
    `src:url(${cssString(font.url)}) format("${font.format}");` +
    `font-weight:${font.weight};font-style:${font.style};font-display:swap}`
  )
}

/** A family stack to write into `font-family`, with a generic fallback. */
export function fontStack(family: string): string {
  return `${cssString(family)}, sans-serif`
}

const FONT_BLOCK = new RegExp(`\\b${DOOP_ATTR.fonts}\\b`, 'i')

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Entity-encoded quotes are how a style attribute carries a quoted family. */
export function decodeQuotes(html: string): string {
  return html.replace(/&quot;|&#34;|&#x22;/gi, '"').replace(/&#39;|&#x27;|&apos;/gi, "'")
}

/* the attributes holding a key or an id made up at random: one can spell a family */
const MADE_UP = `(?:${[DOOP_ATTR.part, DOOP_ATTR.id, DOOP_ATTR.slotKey].join('|')})`

/** Whether the HTML names a family in CSS: quoted, or bare as a whole value
 *  item — after `font-family:`, a comma in a stack, the size in a `font:`
 *  shorthand, or a custom property's colon — wherever it ends at a CSS
 *  delimiter. Erring wide is cheap: a face that is declared but unused is
 *  never downloaded, while a missed one renders the fallback. A component's part key is no
 *  family, in its attribute or as the name of an override (`"lato":{…}`). */
export function usesFamily(html: string, family: string): boolean {
  /* CSS treats any run of whitespace inside a bare family name as one space */
  const name = family.trim().split(/\s+/).map(escapeRegExp).join('\\s+')
  /* both patterns contain the name itself, so a text without it is settled by one quick scan:
     a restyle asks this of every frame for every hosted family, and most name none of them */
  if (!new RegExp(name, 'i').test(html)) return false
  const quoted = new RegExp(`(?<!${MADE_UP}=)(["'])\\s*${name}\\s*\\1(?!\\s*:)`, 'i')
  const bare = new RegExp(`(?<![\\w-])(?<!${MADE_UP}=["'])${name}(?![\\w-])\\s*(?!["']\\s*:)(?=[,;}"'!]|$)`, 'im')
  return quoted.test(html) || bare.test(html)
}

/** A face that was replaced in the library: the URL its rule loaded from, and
 *  the face now standing in for it. */
export interface FaceReplacement {
  from: string
  to: CustomFont
}

const FACE_RULE_RE = /@font-face\s*\{[^}]*\}/gi

/** A CSS string's text, or a bare value as written: `"O'Neil Sans"`, `'A \'B\''`, `Brand Sans`. */
const FAMILY_RE = /font-family\s*:\s*(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|([^;}]*))/i

/** What a written `@font-face` rule says about its face; null for one with no url or family. */
function readFaceRule(rule: string): { key: string; family: string; url: string } | null {
  const url = /url\(\s*(["']?)(.*?)\1\s*\)/i.exec(rule)?.[2]
  const match = FAMILY_RE.exec(rule)
  const family = (match?.[1] ?? match?.[2] ?? match?.[3] ?? '').replace(/\\(.)/g, '$1').trim()
  if (!url || !family) return null
  const weight = /font-weight\s*:\s*([^;}]*)/i.exec(rule)?.[1] ?? '400'
  const style = /font-style\s*:\s*([^;}]*)/i.exec(rule)?.[1] ?? 'normal'
  return { key: faceKey(family, weight, style), family, url }
}

function faceKey(family: string, weight: string, style: string): string {
  return [family.trim().toLowerCase(), weight.trim().replace(/\s+/g, ' '), style.trim().toLowerCase()].join('|')
}

const fontKey = (font: CustomFont) => faceKey(font.family, font.weight, font.style)

/** A written rule pointed at the face that replaced the file it loaded: the `from`
 *  source becomes `to`'s file and format, and a weight or style it states becomes
 *  `to`'s. Its family (a carried layer's scoped name) and every other descriptor
 *  (`unicode-range`, a `local()` source) stay as written. */
function retargetFaceRule(rule: string, from: string, to: CustomFont): string {
  const source = new RegExp(`url\\(\\s*(["']?)${escapeRegExp(from)}\\1\\s*\\)(\\s*format\\([^)]*\\))?`, 'gi')
  return rule
    .replace(
      source,
      (_, _quote, format?: string) => `url(${cssString(to.url)})${format ? ` format("${to.format}")` : ''}`,
    )
    .replace(/(font-weight\s*:\s*)[^;}]*/i, (_, name: string) => `${name}${to.weight}`)
    .replace(/(font-style\s*:\s*)[^;}]*/i, (_, name: string) => `${name}${to.style}`)
}

/** The stylesheet with each rule that loads a replaced face's URL pointed at the face that took its place. */
export function swapFaceRules(css: string, replaced: readonly FaceReplacement[]): string {
  if (!replaced.length || !css.includes('@font-face')) return css
  return css.replace(FACE_RULE_RE, (rule) => {
    const hit = replaced.find(({ from }) => rule.includes(from))
    return hit ? retargetFaceRule(rule, hit.from, hit.to) : rule
  })
}

/** The `…/a/` prefix a library face's URL is served under: this server's uploads. */
function uploadPrefix(url: string): string | undefined {
  return /^(.*\/a\/)[^/?#.]+\.[a-z0-9]+$/i.exec(url)?.[1]
}

/** The stylesheet with each rule that loads an upload of this server the library no
 *  longer lists, where the library has that family, weight and style from another
 *  file, pointed at that file, so a component read from a main whose own stylesheet
 *  still loads a replaced file reads the same as one already swapped. A family wearing
 *  the suffix a paste renamed it with (a carried rule, also once a component's CSS holds
 *  it) stands for the library family it was renamed from. A rule loading anything else
 *  (a hosted font, a file served elsewhere) is left as written, and so is a file named in
 *  `foreign` (the asset ids another library holds), which a layer pasted from that library brought. */
export function withLibraryFaceRules(
  css: string,
  library: readonly CustomFont[],
  foreign: ReadonlySet<string> = new Set(),
): string {
  if (!library.length || !css.includes('@font-face')) return css
  const prefixes = new Set(library.flatMap((font) => uploadPrefix(font.url) ?? []))
  const listed = new Set(library.map((font) => font.url))
  return css.replace(FACE_RULE_RE, (rule) => {
    const face = readFaceRule(rule)
    if (!face || listed.has(face.url)) return rule
    if (foreign.has(/\/a\/([^/?#.]+)\./.exec(face.url)?.[1] ?? '')) return rule
    const prefix = uploadPrefix(face.url)
    if (!prefix || !prefixes.has(prefix)) return rule
    const successor = library.find((font) => fontKey(font) === face.key) ?? carriedSuccessor(face, library)
    return successor ? retargetFaceRule(rule, face.url, successor) : rule
  })
}

/** What `withCarriedCss` (src/lib/styleCarry.ts) appends to a family the destination
 *  already defines: `-<scope>` (a `newScope()` id of at most six characters, or `carried`),
 *  then `-<n>` when that is taken too. A longer suffix ("Brand-Display") is a family of its own. */
const CARRY_RENAME_RE = /^-(?:[0-9a-z]{1,6}|carried)(?:-\d+)?$/

/** The library face a carried rule renamed `<family>-<scope>` stands for: same family, weight and style. */
function carriedSuccessor(face: { key: string; family: string }, library: readonly CustomFont[]) {
  const family = face.family.trim().toLowerCase()
  const descriptors = face.key.slice(family.length)
  return library.find((font) => {
    const name = font.family.trim().toLowerCase()
    return (
      family.startsWith(name) &&
      CARRY_RENAME_RE.test(family.slice(name.length)) &&
      fontKey(font) === `${name}${descriptors}`
    )
  })
}

/** The style blocks Doop writes when layers move or paste between frames
 *  (`CARRIED_ATTR` in src/lib/styleCarry.ts): written by Doop, so their font rules may be
 *  retargeted like the ones in the font block. */
const CARRIED_BLOCK_RE = /(<style\b[^>]*\bdata-doop-carried\b[^>]*>)([\s\S]*?)(<\/style>)/gi

/** The HTML with `rewrite` run over each carried style block's CSS; the input itself when nothing changes. */
export function rewriteCarriedCss(html: string, rewrite: (css: string) => string): string {
  if (!html.includes('data-doop-carried') || !html.includes('@font-face')) return html
  return html.replace(
    CARRIED_BLOCK_RE,
    (_, open: string, css: string, close: string) => `${open}${rewrite(css)}${close}`,
  )
}

export interface FontFacesOptions {
  /** Drop the block's rules for replaced faces: the server, whose library is
   *  current. Without it the pass only adds, so a browser holding an older
   *  library cannot take the server's new rules out. */
  rebuild?: boolean
  /** faces just replaced, dropped by URL even where no library face covers them */
  replaced?: readonly FaceReplacement[]
}

/**
 * The HTML with Doop's `<style data-doop-fonts>` block filled from the
 * library: a rule for every library font whose family the design uses and
 * that it does not already load (its URL appears nowhere in the document, and
 * the block has no rule for that family, weight and style). With `rebuild`, a
 * rule already in the block is dropped when its face was replaced: its URL is
 * in `replaced`, a library face covers the same family, weight and style from
 * another file, or it loads one of this server's uploads that the library no
 * longer lists while the library still has a face of that family (the library
 * is the source of truth for a family it has, so its own faces are written
 * instead). A rule for a family the library no longer has at all, and one
 * loading a font from another host, stays and keeps rendering. Rules outside
 * the block are never touched. Returns the input string itself when nothing
 * changes, so callers can compare by identity.
 */
export function withFontFaces(
  html: string,
  library: readonly CustomFont[],
  { rebuild = false, replaced = [] }: FontFacesOptions = {},
): string {
  if (!library.length) return html
  const decoded = decodeQuotes(html)
  const block = firstBlock(html, 'style', FONT_BLOCK)
  /* our own rules name every family; scan the design without them */
  const design = block ? withoutBlock(decoded, firstBlock(decoded, 'style', FONT_BLOCK)) : decoded
  const libraryUrls = new Set(library.map((font) => font.url))
  const covered = new Set(library.map(fontKey))
  const prefixes = new Set(library.flatMap((font) => uploadPrefix(font.url) ?? []))
  const families = new Set(library.map((font) => familyKey(font.family)))
  const stale = (rule: string): boolean => {
    const face = readFaceRule(rule)
    if (!face || libraryUrls.has(face.url)) return false
    const prefix = uploadPrefix(face.url)
    /* a font served from another host is never ours to rewrite */
    if (!prefix || !prefixes.has(prefix)) return false
    return (
      covered.has(face.key) || replaced.some(({ from }) => from === face.url) || families.has(familyKey(face.family))
    )
  }
  let base = html
  let kept = block
  if (block && rebuild) {
    const inner = block.body.replace(FACE_RULE_RE, (rule) => (stale(rule) ? '' : rule))
    if (inner !== block.body) {
      const tidy = inner.replace(/\n{2,}/g, '\n')
      base = `${html.slice(0, block.start)}${tidy.trim() ? `${block.tag}${tidy}</style>` : ''}${html.slice(block.end)}`
      kept = firstBlock(base, 'style', FONT_BLOCK)
    }
  }
  const blockFaces = new Set(
    [...(kept?.body ?? '').matchAll(FACE_RULE_RE)].flatMap(([rule]) => readFaceRule(rule)?.key ?? []),
  )
  const used = new Map<string, boolean>()
  const missing = library.filter((font) => {
    if (base.includes(font.url) || blockFaces.has(fontKey(font))) return false
    const key = font.family.toLowerCase()
    if (!used.has(key)) used.set(key, usesFamily(design, font.family))
    return used.get(key)
  })
  if (!missing.length) return base
  const rules = missing.map(fontFaceRule).join('\n')
  if (kept) {
    const end = kept.end - '</style>'.length
    return `${base.slice(0, end)}${kept.body.endsWith('\n') ? '' : '\n'}${rules}\n${base.slice(end)}`
  }
  const tag = `<style ${DOOP_ATTR.fonts}>\n${rules}\n</style>`
  return placeInHead(base, tag)
}

/** How two spellings of a family compare: CSS matches names case-insensitively. */
export function familyKey(family: string): string {
  return family.trim().toLowerCase()
}

/** Families in a library, each once, in the order they were first uploaded. */
export function libraryFamilies(library: readonly CustomFont[]): string[] {
  const seen = new Map<string, string>()
  for (const font of [...library].sort((a, b) => a.createdAt - b.createdAt)) {
    const key = familyKey(font.family)
    if (!seen.has(key)) seen.set(key, font.family)
  }
  return [...seen.values()]
}

/** "Regular", "Bold Italic", "100–900" — how a face reads in a list. */
export function faceLabel(font: Pick<CustomFont, 'weight' | 'style'>): string {
  const names: Record<string, string> = {
    '100': 'Thin',
    '200': 'ExtraLight',
    '300': 'Light',
    '400': 'Regular',
    '500': 'Medium',
    '600': 'SemiBold',
    '700': 'Bold',
    '800': 'ExtraBold',
    '900': 'Black',
  }
  const weight = font.weight.includes(' ')
    ? `Variable ${font.weight.replace(' ', '–')}`
    : (names[font.weight] ?? font.weight)
  if (font.style !== 'italic') return weight
  return weight === 'Regular' ? 'Italic' : `${weight} Italic`
}

/** The library as agents see it: each family once, with the faces it has. */
export function describeLibrary(library: readonly CustomFont[]): { family: string; faces: string[] }[] {
  return libraryFamilies(library).map((family) => ({
    family,
    faces: library
      .filter((font) => font.family.toLowerCase() === family.toLowerCase())
      .map((font) => (font.style === 'italic' ? `${font.weight} italic` : font.weight)),
  }))
}

/** What an agent needs to design with the library — one paragraph. */
export function libraryBrief(library: readonly CustomFont[]): string {
  if (!library.length) return ''
  const families = describeLibrary(library)
    .map(({ family, faces }) => `"${family}" (${faces.join(', ')})`)
    .join('; ')
  return (
    `This canvas has custom fonts uploaded by its team: ${families}. Prefer them for type — they are the brand's. ` +
    `Use one by naming it in CSS (font-family: "Family", sans-serif — a custom property works too); Doop adds the ` +
    `@font-face rules to the frame by itself. Do not load these families from Google Fonts or write their ` +
    `@font-face yourself, and keep the <style data-doop-fonts> block Doop adds. Stick to the weights listed.`
  )
}

/** The weights a library family really has, as the weight menu offers them:
 *  each static face's, and every hundred inside a variable face's range.
 *  Null when the family is not in the library, so the menu keeps its full
 *  scale for fonts it knows nothing about. */
export function familyWeights(library: readonly CustomFont[], family: string): string[] | null {
  const faces = library.filter((font) => font.family.toLowerCase() === family.trim().toLowerCase())
  if (!faces.length) return null
  const weights = new Set<number>()
  for (const { weight } of faces) {
    const [min = 400, max = min] = weight.split(' ').map(Number)
    weights.add(min)
    weights.add(max)
    for (let w = Math.ceil(min / 100) * 100; w <= max; w += 100) weights.add(w)
  }
  return [...weights].sort((a, b) => a - b).map(String)
}
