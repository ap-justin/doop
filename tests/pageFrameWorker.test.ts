import { afterEach, expect, it, vi } from 'vitest'
import prepare from '../server/pageFrameWorker.ts'
import type { ComponentDef } from '../shared/components.ts'
import { PARSE_LIMITS } from '../shared/parseBudget.ts'

const def = {
  id: 'cbadge0000',
  name: 'Badge',
  description: '',
  template: '<span class="badge">New</span>',
  css: '',
  rawCss: '',
  head: [],
  props: [],
  slots: [],
  rev: 1,
  mainFrameId: null,
  history: [],
  createdAt: 1,
  updatedAt: 1,
  updatedBy: 'Ada',
} satisfies ComponentDef

afterEach(() => vi.restoreAllMocks())

it('renders a stored frame on a machine that keeps every parse waiting for a CPU', () => {
  let clock = 0
  vi.spyOn(performance, 'now').mockImplementation(() => (clock += 5_000))
  const stored = '<main><doop-use component="cbadge0000" id="abc123"></doop-use></main>'

  const { view } = prepare({ canvasId: 'c', id: 'f', stored, defs: [def], limits: PARSE_LIMITS })

  expect(view).toContain('class="badge"')
})
