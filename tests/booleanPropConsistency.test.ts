import { describe, expect, it, vi } from 'vitest'

vi.mock('../server/db/persist.ts', async () => (await import('./support/persistStandIn.ts')).persistStandIn())
vi.mock('../server/assets/fonts.ts', () => ({ fontsForCanvas: () => [], foreignFontAssetIds: () => new Set<string>() }))

import { store } from '../server/canvas/store.ts'
import * as actions from '../server/canvas/actions.ts'
import * as propagation from '../server/canvas/frames/propagation.ts'
import { blankComponent } from '../server/canvas/components/components.ts'
import { compactFrameHtml, importComponent, syncComponent } from '../server/canvas/components/componentActions.ts'
import { restoreComponentVersion, updateComponent } from '../server/canvas/frames/frameComponents.ts'
import { changeInstances } from '../server/canvas/frames/frameInstances.ts'
import type { ComponentProp } from '../shared/components.ts'
import { DOOP_ATTR } from '../shared/doopAttrs.ts'
import type { Actor } from '../shared/types.ts'

const BIND_ATTR = DOOP_ATTR.prop
const COMPONENT_ATTR = DOOP_ATTR.component
const DETACHED_ATTR = DOOP_ATTR.detachedFrom
const INSTANCE_ATTR = DOOP_ATTR.instance
const PROPS_ATTR = DOOP_ATTR.props

const actor = { name: 'Tester', kind: 'user', color: '#000', clientId: 'x' } as unknown as Actor

const doc = (body: string, css = '') =>
  `<!doctype html><html><head><style>${css}</style></head><body>${body}</body></html>`

const TABS_CSS = `.tabs { display: block }
.tabs[data-stretch] { display: flex }
.tabs[data-scroll] { overflow-x: auto }`

const TABS_PROPS: ComponentProp[] = [
  { name: 'stretch', type: 'boolean', default: 'false' },
  { name: 'scroll', type: 'boolean', default: 'true' },
]

/** A canvas with a Tabs main (two booleans) and an empty page to place instances on. */
function setup(props: ComponentProp[] = TABS_PROPS, name = 'Tabs') {
  const canvas = store.createCanvas(`boolean props ${name}`)
  const def = blankComponent({ name, by: 'Tester', props })
  store.saveComponent(canvas.id, def)
  const mainFrame = actions.createFrame(canvas.id, { name: 'Main', html: '' }, actor)!
  const main = `<nav class="tabs" ${COMPONENT_ATTR}="${def.id}"><a href="#">One</a></nav>`
  actions.updateFrame(mainFrame.id, { html: doc(main, TABS_CSS) }, actor)
  const page = actions.createFrame(canvas.id, { name: 'Page', html: '' }, actor)!
  return { canvas, def, mainFrame, page }
}

const current = (canvasId: string, id: string) => store.getComponents(canvasId).find((d) => d.id === id)!
const framed = (id: string) => store.getFrame(id)!.html
const roots = (html: string, tag = 'nav') =>
  [...html.matchAll(new RegExp(`<${tag}\\b[^>]*>`, 'g'))].map((match) => match[0])
const mainRoot = (html: string, tag = 'nav') => roots(html, tag).find((root) => root.includes(COMPONENT_ATTR)) ?? ''
const instanceRoots = (html: string, tag = 'nav') => roots(html, tag).filter((root) => root.includes(INSTANCE_ATTR))
const wears = (root: string, name: string) => new RegExp(` data-${name}(?=[\\s>=])`).test(root)
const markerProps = (root: string): Record<string, string> => {
  const raw = root.match(new RegExp(`${PROPS_ATTR}="([^"]*)"`))?.[1]
  return raw ? (JSON.parse(raw.replace(/&quot;/g, '"').replace(/&amp;/g, '&')) as Record<string, string>) : {}
}
const idOf = (root: string) => root.match(/ data-doop-id="([^"]+)"/)?.[1] ?? ''

describe('the main of a component with boolean props', () => {
  it('wears data-<name> for each boolean that defaults to on, as a default instance does', () => {
    const { mainFrame } = setup()
    const root = mainRoot(framed(mainFrame.id))
    expect(wears(root, 'scroll')).toBe(true)
    expect(wears(root, 'stretch')).toBe(false)
  })

  it('does not store the attribute in the template, and files no revision when saved again', () => {
    const { canvas, def, mainFrame } = setup()
    const before = current(canvas.id, def.id)
    expect(before.template).not.toMatch(/data-scroll/)
    actions.updateFrame(mainFrame.id, { html: framed(mainFrame.id) }, actor)
    actions.updateFrame(mainFrame.id, { html: framed(mainFrame.id) }, actor)
    const after = current(canvas.id, def.id)
    expect(after.rev).toBe(before.rev)
    expect(after.template).toBe(before.template)
    expect(wears(mainRoot(framed(mainFrame.id)), 'scroll')).toBe(true)
  })

  it('follows a changed default', async () => {
    const { canvas, def, mainFrame } = setup()
    await updateComponent(
      canvas.id,
      def.id,
      {
        props: [
          { name: 'stretch', type: 'boolean', default: 'true' },
          { name: 'scroll', type: 'boolean', default: 'false' },
        ],
      },
      actor,
    )
    await propagation.whenIdle()
    const root = mainRoot(framed(mainFrame.id))
    expect(wears(root, 'stretch')).toBe(true)
    expect(wears(root, 'scroll')).toBe(false)
  })

  it('leaves a boolean whose attribute the root binds itself as written', () => {
    const canvas = store.createCanvas('bound main')
    const def = blankComponent({ name: 'Card', by: 'Tester', props: [{ name: 'x', type: 'boolean', default: 'true' }] })
    store.saveComponent(canvas.id, def)
    const frame = actions.createFrame(canvas.id, { name: 'Main', html: '' }, actor)!
    const main = `<section class="card" ${COMPONENT_ATTR}="${def.id}" data-x="true" ${BIND_ATTR}="data-x:x">Card</section>`
    actions.updateFrame(frame.id, { html: doc(main) }, actor)
    /* the binding is in charge of data-x: the main and its template keep the value as written */
    expect(mainRoot(framed(frame.id), 'section')).toContain('data-x="true"')
    expect(current(canvas.id, def.id).template).toContain('data-x="true"')
  })

  it('leaves a bound boolean that defaults to off wearing the value it was written with', () => {
    const canvas = store.createCanvas('bound main, default off')
    const def = blankComponent({
      name: 'Card',
      by: 'Tester',
      props: [{ name: 'x', type: 'boolean', default: 'false' }],
    })
    store.saveComponent(canvas.id, def)
    const frame = actions.createFrame(canvas.id, { name: 'Main', html: '' }, actor)!
    const main = `<section class="card" ${COMPONENT_ATTR}="${def.id}" data-x="true" ${BIND_ATTR}="data-x:x">Card</section>`
    actions.updateFrame(frame.id, { html: doc(main) }, actor)
    /* an unbound off boolean would lose its attribute here; the binding keeps it in charge */
    expect(mainRoot(framed(frame.id), 'section')).toContain('data-x="true"')
    expect(current(canvas.id, def.id).template).toContain('data-x="true"')
  })
})

describe('a boolean a condition made up', () => {
  const BADGE = (inner: string, id: string) => `<span class="badge" ${COMPONENT_ATTR}="${id}">${inner}</span>`

  it('goes from the stored props once no condition names it', () => {
    const canvas = store.createCanvas('stale boolean')
    const def = blankComponent({ name: 'Badge', by: 'Tester' })
    store.saveComponent(canvas.id, def)
    const frame = actions.createFrame(canvas.id, { name: 'Main', html: '' }, actor)!
    actions.updateFrame(frame.id, { html: doc(BADGE('<i data-doop-if="icon">★</i>New', def.id)) }, actor)
    expect(current(canvas.id, def.id).props.map((prop) => prop.name)).toEqual(['icon'])

    actions.updateFrame(frame.id, { html: doc(BADGE('New', def.id)) }, actor)
    expect(current(canvas.id, def.id).props).toEqual([])
    expect(wears(mainRoot(framed(frame.id), 'span'), 'icon')).toBe(false)
  })

  it('stays made up for as long as a condition names it, however often the main is saved', () => {
    const canvas = store.createCanvas('derived boolean kept')
    const def = blankComponent({ name: 'Badge', by: 'Tester' })
    store.saveComponent(canvas.id, def)
    const frame = actions.createFrame(canvas.id, { name: 'Main', html: '' }, actor)!
    actions.updateFrame(frame.id, { html: doc(BADGE('<i data-doop-if="icon">★</i>New', def.id)) }, actor)
    actions.updateFrame(frame.id, { html: framed(frame.id).replace('New</span>', 'Newer</span>') }, actor)
    expect(current(canvas.id, def.id).template).toContain('Newer')
    expect(current(canvas.id, def.id).props.map((prop) => prop.derived)).toEqual([true])

    const withoutCondition = framed(frame.id).replace(/<i\b[^>]*data-doop-if="icon"[^>]*>★<\/i>/, '')
    expect(withoutCondition).not.toContain('data-doop-if')
    actions.updateFrame(frame.id, { html: withoutCondition }, actor)
    expect(current(canvas.id, def.id).props).toEqual([])
  })

  it('takes its mark off the main root once the condition goes, though the save still carries it', () => {
    const canvas = store.createCanvas('derived boolean mark')
    const def = blankComponent({ name: 'Badge', by: 'Tester' })
    store.saveComponent(canvas.id, def)
    const frame = actions.createFrame(canvas.id, { name: 'Main', html: '' }, actor)!
    actions.updateFrame(frame.id, { html: doc(BADGE('<i data-doop-if="icon">★</i>New', def.id)) }, actor)
    expect(wears(mainRoot(framed(frame.id), 'span'), 'icon')).toBe(true)

    const withoutCondition = framed(frame.id).replace(/<i\b[^>]*data-doop-if="icon"[^>]*>★<\/i>/, '')
    expect(withoutCondition).not.toContain('data-doop-if')
    actions.updateFrame(frame.id, { html: withoutCondition }, actor)
    expect(current(canvas.id, def.id).props).toEqual([])
    expect(wears(mainRoot(framed(frame.id), 'span'), 'icon')).toBe(false)
  })

  it('stays when it was declared on its own, with the condition gone', () => {
    const canvas = store.createCanvas('declared boolean')
    const def = blankComponent({
      name: 'Badge',
      by: 'Tester',
      props: [{ name: 'icon', type: 'boolean', default: 'true' }],
    })
    store.saveComponent(canvas.id, def)
    const frame = actions.createFrame(canvas.id, { name: 'Main', html: '' }, actor)!
    actions.updateFrame(frame.id, { html: doc(BADGE('<i data-doop-if="icon">★</i>New', def.id)) }, actor)
    actions.updateFrame(frame.id, { html: doc(BADGE('New', def.id)) }, actor)
    expect(current(canvas.id, def.id).props.map((prop) => prop.name)).toEqual(['icon'])
    expect(wears(mainRoot(framed(frame.id), 'span'), 'icon')).toBe(true)
  })
})

describe('props handed back to update_component as get_component returned them', () => {
  const BADGE = (inner: string, id: string) => `<span class="badge" ${COMPONENT_ATTR}="${id}">${inner}</span>`
  const WITH_ICON = '<i data-doop-if="icon">★</i>New'

  /** A Badge whose only prop, `icon`, a condition made up, placed once on a page. */
  function badge() {
    const canvas = store.createCanvas('round trip')
    const def = blankComponent({ name: 'Badge', by: 'Tester' })
    store.saveComponent(canvas.id, def)
    const frame = actions.createFrame(canvas.id, { name: 'Main', html: '' }, actor)!
    actions.updateFrame(frame.id, { html: doc(BADGE(WITH_ICON, def.id)) }, actor)
    const page = actions.createFrame(canvas.id, { name: 'Page', html: '' }, actor)!
    actions.updateFrame(page.id, { html: doc('<doop-use component="Badge"></doop-use>') }, actor)
    return { canvas, def, frame, page }
  }

  /** The same props with their keys in another order, as a jsonb column hands them back. */
  const reloaded = (props: ComponentProp[]) => props.map((prop) => Object.fromEntries(Object.entries(prop).reverse()))

  it('files no revision, queues nothing and leaves the instances alone', async () => {
    const { canvas, def, page } = badge()
    await propagation.whenIdle()
    const before = current(canvas.id, def.id)
    const placed = framed(page.id)
    expect(placed).toContain(INSTANCE_ATTR)
    const result = await updateComponent(canvas.id, def.id, { props: structuredClone(before.props) }, actor)
    expect(result.propagation?.status).toBe('none')
    expect(actions.propagationPending(canvas.id, def.id)).toBe(false)
    await propagation.whenIdle()
    const after = current(canvas.id, def.id)
    expect(after.rev).toBe(before.rev)
    expect(after.props).toEqual(before.props)
    expect(framed(page.id)).toBe(placed)
  })

  it('files no revision after a save and reload, whatever order the store returns the keys in', async () => {
    const { canvas, def } = badge()
    const stored = current(canvas.id, def.id)
    store.saveComponent(canvas.id, { ...stored, props: reloaded(stored.props) as ComponentProp[] })
    const before = current(canvas.id, def.id)
    expect(Object.keys(before.props[0]!)).not.toEqual(Object.keys(stored.props[0]!))
    await updateComponent(canvas.id, def.id, { props: reloaded(before.props) as ComponentProp[] }, actor)
    expect(current(canvas.id, def.id).rev).toBe(before.rev)
    expect(current(canvas.id, def.id).props[0]?.derived).toBe(true)
  })

  it('still drops the boolean once its condition goes', async () => {
    const { canvas, def, frame } = badge()
    await updateComponent(canvas.id, def.id, { props: structuredClone(current(canvas.id, def.id).props) }, actor)
    expect(current(canvas.id, def.id).props.map((prop) => prop.derived)).toEqual([true])

    actions.updateFrame(frame.id, { html: doc(BADGE('New', def.id)) }, actor)
    expect(current(canvas.id, def.id).props).toEqual([])
  })

  /** The flag is kept only for a boolean handed back unchanged: a changed default declares it. */
  it('declares the boolean when its default is changed, and that change is a revision', async () => {
    const { canvas, def, frame } = badge()
    const before = current(canvas.id, def.id)
    const result = await updateComponent(
      canvas.id,
      def.id,
      { props: [{ name: 'icon', type: 'boolean', default: 'false' }] },
      actor,
    )
    expect(result.propagation?.status).toBe('queued')
    await propagation.whenIdle()
    expect(current(canvas.id, def.id).rev).toBe(before.rev + 1)
    expect(current(canvas.id, def.id).props).toEqual([{ name: 'icon', type: 'boolean', default: 'false' }])

    actions.updateFrame(frame.id, { html: doc(BADGE('New', def.id)) }, actor)
    expect(current(canvas.id, def.id).props.map((prop) => prop.name)).toEqual(['icon'])
  })

  it('declares the boolean when it is handed back as another type', async () => {
    const { canvas, def } = badge()
    await updateComponent(canvas.id, def.id, { props: [{ name: 'icon', type: 'text', default: 'true' }] }, actor)
    const [icon] = current(canvas.id, def.id).props
    expect(icon?.type).toBe('text')
    expect(icon?.derived).toBeUndefined()
  })

  it('declares the boolean when it is handed back with a description of its own', async () => {
    const { canvas, def, frame } = badge()
    await updateComponent(
      canvas.id,
      def.id,
      { props: [{ name: 'icon', type: 'boolean', default: 'true', description: 'Shows the star' }] },
      actor,
    )
    actions.updateFrame(frame.id, { html: doc(BADGE('New', def.id)) }, actor)
    expect(current(canvas.id, def.id).props).toEqual([
      { name: 'icon', type: 'boolean', default: 'true', description: 'Shows the star' },
    ])
  })

  it('declares the boolean when it is handed back without its default', async () => {
    const { canvas, def, frame } = badge()
    await updateComponent(canvas.id, def.id, { props: [{ name: 'icon', type: 'boolean' }] }, actor)
    expect(current(canvas.id, def.id).props[0]?.derived).toBeUndefined()
    actions.updateFrame(frame.id, { html: doc(BADGE('New', def.id)) }, actor)
    expect(current(canvas.id, def.id).props.map((prop) => prop.name)).toEqual(['icon'])
  })

  it('keeps the flag a restored revision carried, though the component has no such prop now', async () => {
    const { canvas, def } = badge()
    await updateComponent(canvas.id, def.id, { html: BADGE('New', def.id) }, actor)
    expect(current(canvas.id, def.id).props).toEqual([])
    await restoreComponentVersion(canvas.id, def.id, 1, actor)
    expect(current(canvas.id, def.id).props.map((prop) => prop.derived)).toEqual([true])
  })

  it('keeps the flag a pulled original carried on a boolean the local copy lacks', async () => {
    const { canvas: source, def } = badge()
    const target = store.createCanvas('pull target')
    importComponent(target.id, source.id, 'Badge', actor)
    expect(current(target.id, def.id).props.map((prop) => prop.derived)).toEqual([true])

    const named = current(source.id, def.id)
    await updateComponent(
      source.id,
      named.id,
      { html: BADGE(`${WITH_ICON}<b data-doop-if="bold">!</b>`, def.id) },
      actor,
    )
    expect(current(source.id, def.id).props.map((prop) => prop.name)).toEqual(['icon', 'bold'])
    syncComponent(target.id, 'Badge', actor, () => true)
    expect(current(target.id, def.id).props.map((prop) => [prop.name, prop.derived])).toEqual([
      ['icon', true],
      ['bold', true],
    ])
  })
})

/** A value the page wrote stays until it is reset, so a later change to the default does not reach it. */
describe('an override equal to the default', () => {
  const place = (page: string, use: string) => actions.updateFrame(page, { html: doc(use) }, actor)

  it('stays when a boolean with no default is set to false', () => {
    const { page } = setup([{ name: 'icon', type: 'boolean' }])
    place(page.id, '<doop-use component="Tabs" icon="true"></doop-use>')
    /* an instance whose marker records "false" for a prop that was never on */
    const recorded = framed(page.id)
      .replace('&quot;true&quot;', '&quot;false&quot;')
      .replace(/ data-icon(="")?(?=[\s>])/, '')
    expect(markerProps(instanceRoots(recorded)[0]!)).toEqual({ icon: 'false' })
    actions.updateFrame(page.id, { html: recorded }, actor)
    expect(markerProps(instanceRoots(framed(page.id))[0]!)).toEqual({ icon: 'false' })
  })

  it('stays when a boolean defaults to something that is not a literal true', () => {
    const { page } = setup([{ name: 'icon', type: 'boolean', default: 'yes' }])
    place(page.id, '<doop-use component="Tabs" icon="true"></doop-use>')
    actions.updateFrame(page.id, { html: framed(page.id) }, actor)
    expect(markerProps(instanceRoots(framed(page.id))[0]!)).toEqual({ icon: 'true' })
  })

  it('stays when a boolean that defaults to on is set to the empty string, which reads as on', () => {
    const { page } = setup()
    place(page.id, '<doop-use component="Tabs" scroll=""></doop-use>')
    actions.updateFrame(page.id, { html: framed(page.id) }, actor)
    expect(markerProps(instanceRoots(framed(page.id))[0]!)).toEqual({ scroll: '' })
  })

  it('stays when a boolean that defaults to on is set to false', () => {
    const { page } = setup()
    place(page.id, '<doop-use component="Tabs" scroll="false"></doop-use>')
    actions.updateFrame(page.id, { html: framed(page.id) }, actor)
    expect(markerProps(instanceRoots(framed(page.id))[0]!)).toEqual({ scroll: 'false' })
  })

  it('stays when it differs from the default', () => {
    const { page } = setup([{ name: 'icon', type: 'boolean' }])
    place(page.id, '<doop-use component="Tabs" icon="true"></doop-use>')
    actions.updateFrame(page.id, { html: framed(page.id) }, actor)
    expect(markerProps(instanceRoots(framed(page.id))[0]!)).toEqual({ icon: 'true' })
  })
})

describe('boolean overrides on instances', () => {
  const place = (page: string, use = '<doop-use component="Tabs" stretch="true"></doop-use>') =>
    actions.updateFrame(page, { html: doc(use) }, actor)

  it('survive a new revision of the main', async () => {
    const { canvas, def, mainFrame, page } = setup()
    place(page.id)
    await updateComponent(
      canvas.id,
      def.id,
      { html: `<nav class="tabs"><a href="#">One</a><a href="#">Two</a></nav>` },
      actor,
    )
    await propagation.whenIdle()
    expect(current(canvas.id, def.id).rev).toBe(2)
    expect(wears(mainRoot(framed(mainFrame.id)), 'scroll')).toBe(true)
    const [root] = instanceRoots(framed(page.id))
    expect(framed(page.id)).toContain('Two')
    expect(wears(root!, 'stretch')).toBe(true)
    expect(markerProps(root!).stretch).toBe('true')
  })

  it('are removed again by clearing the prop', async () => {
    const { canvas, page } = setup()
    place(page.id)
    const id = idOf(instanceRoots(framed(page.id))[0]!)
    await changeInstances(canvas.id, {
      frameId: page.id,
      changes: [{ instanceId: id, props: { stretch: null } }],
      actor,
    })
    const [root] = instanceRoots(framed(page.id))
    expect(wears(root!, 'stretch')).toBe(false)
    expect(root).not.toContain(PROPS_ATTR)
  })

  it('are removed again by taking the attribute off the root', () => {
    const { page } = setup()
    place(page.id)
    actions.updateFrame(page.id, { html: framed(page.id).replace(/ data-stretch(="")?(?=[\s>])/, '') }, actor)
    const [root] = instanceRoots(framed(page.id))
    expect(wears(root!, 'stretch')).toBe(false)
    expect(root).not.toContain(PROPS_ATTR)
  })

  it('read "" as on, and anything but "false" as on, such as "0"', () => {
    const { page } = setup()
    place(
      page.id,
      '<doop-use component="Tabs" stretch=""></doop-use><doop-use component="Tabs" stretch="0"></doop-use>' +
        '<doop-use component="Tabs" scroll="false"></doop-use>',
    )
    const [bare, zero, off] = instanceRoots(framed(page.id))
    expect(wears(bare!, 'stretch')).toBe(true)
    expect(wears(zero!, 'stretch')).toBe(true)
    expect(wears(off!, 'scroll')).toBe(false)
  })

  it('read back in the short form and come out unchanged', () => {
    const { page } = setup()
    place(page.id)
    const full = framed(page.id)
    const compact = compactFrameHtml(store.getFrame(page.id)!)
    expect(compact).toContain('<doop-use')
    expect(compact).toMatch(/stretch/)
    expect(compact).not.toContain(INSTANCE_ATTR)
    actions.updateFrame(page.id, { html: compact }, actor)
    expect(framed(page.id)).toBe(full)
  })

  it('are carried by a nested instance', () => {
    const { canvas, page } = setup()
    const panel = blankComponent({ name: 'Panel', by: 'Tester' })
    store.saveComponent(canvas.id, panel)
    const frame = actions.createFrame(canvas.id, { name: 'Panel main', html: '' }, actor)!
    const inner = '<doop-use component="Tabs" stretch="true"></doop-use>'
    actions.updateFrame(
      frame.id,
      { html: doc(`<section class="panel" ${COMPONENT_ATTR}="${panel.id}">${inner}</section>`) },
      actor,
    )
    actions.updateFrame(page.id, { html: doc('<doop-use component="Panel"></doop-use>') }, actor)
    const [nested] = instanceRoots(framed(page.id)).filter((root) => root.startsWith('<nav'))
    expect(wears(nested!, 'stretch')).toBe(true)
    expect(wears(nested!, 'scroll')).toBe(true)
    /* the outer instance reads the nested state back from its own markup */
    actions.updateFrame(page.id, { html: framed(page.id) }, actor)
    expect(
      wears(
        instanceRoots(framed(page.id)).find((root) => root.startsWith('<nav'))!,
        'stretch',
      ),
    ).toBe(true)
  })

  it('apply to an instance of a library component, which has no main', () => {
    const { canvas, def } = setup()
    const library = current(canvas.id, def.id)
    const consumer = store.createCanvas('library consumer')
    store.saveComponent(consumer.id, {
      ...library,
      mainFrameId: null,
      source: { canvasId: canvas.id, componentId: library.id, rev: library.rev, library: true },
    })
    const page = actions.createFrame(consumer.id, { name: 'Page', html: '' }, actor)!
    place(page.id)
    const [root] = instanceRoots(framed(page.id))
    expect(wears(root!, 'stretch')).toBe(true)
    expect(wears(root!, 'scroll')).toBe(true)
    actions.updateFrame(page.id, { html: framed(page.id).replace(/ data-scroll(="")?(?=[\s>])/, '') }, actor)
    expect(markerProps(instanceRoots(framed(page.id))[0]!)).toEqual({ scroll: 'false', stretch: 'true' })
  })

  it('stay on a detached copy as the attributes it looked with', async () => {
    const { canvas, page } = setup()
    place(page.id)
    const id = idOf(instanceRoots(framed(page.id))[0]!)
    await changeInstances(canvas.id, { frameId: page.id, changes: [{ instanceId: id, detach: true }], actor })
    const html = framed(page.id)
    const copy = roots(html).find((root) => root.includes(DETACHED_ATTR))!
    expect(copy).not.toContain(INSTANCE_ATTR)
    expect(copy).not.toContain(PROPS_ATTR)
    expect(wears(copy, 'stretch')).toBe(true)
    expect(wears(copy, 'scroll')).toBe(true)
  })
})

describe('an enum prop beside the booleans', () => {
  const TONE: ComponentProp[] = [
    { name: 'tone', type: 'enum', options: ['solid', 'ghost'], default: 'solid' },
    { name: 'wide', type: 'boolean', default: 'true' },
  ]

  it('keeps an enum prop the template does not use', () => {
    const { canvas, def, mainFrame } = setup([{ name: 'tone', type: 'enum', options: ['a', 'b'], default: 'a' }])
    actions.updateFrame(mainFrame.id, { html: framed(mainFrame.id) }, actor)
    expect(current(canvas.id, def.id).props.map((prop) => prop.name)).toEqual(['tone'])
  })

  it('still shows its option on the instance root, and not on the main', () => {
    const { mainFrame, page } = setup(TONE)
    actions.updateFrame(
      page.id,
      { html: doc('<doop-use component="Tabs"></doop-use><doop-use component="Tabs" tone="ghost"></doop-use>') },
      actor,
    )
    const [plain, ghost] = instanceRoots(framed(page.id))
    expect(plain).toContain('data-tone="solid"')
    expect(ghost).toContain('data-tone="ghost"')
    expect(mainRoot(framed(mainFrame.id))).not.toContain('data-tone')
    expect(wears(mainRoot(framed(mainFrame.id)), 'wide')).toBe(true)
  })

  it('keeps an option set to the default, and one that differs', () => {
    const { page } = setup(TONE)
    actions.updateFrame(
      page.id,
      {
        html: doc(
          '<doop-use component="Tabs" tone="solid"></doop-use><doop-use component="Tabs" tone="ghost"></doop-use>',
        ),
      },
      actor,
    )
    actions.updateFrame(page.id, { html: framed(page.id) }, actor)
    const [plain, ghost] = instanceRoots(framed(page.id))
    expect(markerProps(plain!)).toEqual({ tone: 'solid' })
    expect(markerProps(ghost!)).toEqual({ tone: 'ghost' })
  })
})
