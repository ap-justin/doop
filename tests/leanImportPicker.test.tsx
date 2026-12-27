// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ImportModal } from '../src/components/import/ImportModal'
import { setLean } from '../src/lib/lean'

/* The canvas page's import picker. Lean keeps the website, Storybook and the live app. */

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const nothing = () => {}

let container: HTMLDivElement
let root: Root

beforeEach(async () => {
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  await act(async () =>
    root.render(
      <ImportModal
        canvasId="c1"
        installPass={null}
        installError={null}
        onClose={nothing}
        onDone={nothing}
        onImporting={nothing}
        onQueued={nothing}
        onConnectAgent={nothing}
      />,
    ),
  )
})

afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
  setLean(false)
})

describe('the import picker', () => {
  it('offers the website, Storybook, live app and GitHub sources when lean is off', () => {
    expect(document.body.textContent).toContain('Website')
    expect(document.body.textContent).toContain('Live app')
    expect(document.body.textContent).toContain('Storybook')
    expect(document.body.textContent).toContain('GitHub repo')
  })

  it('drops GitHub as soon as a late lean answer arrives, keeping the website, Storybook and live app', async () => {
    await act(async () => setLean(true))
    expect(document.body.textContent).not.toContain('GitHub repo')
    expect(document.body.textContent).toContain('Website')
    expect(document.body.textContent).toContain('Storybook')
    expect(document.body.textContent).toContain('Live app')
  })

  it('brings the sources back when lean goes off again', async () => {
    await act(async () => setLean(true))
    await act(async () => setLean(false))
    expect(document.body.textContent).toContain('GitHub repo')
  })
})
