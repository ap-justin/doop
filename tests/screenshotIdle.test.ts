import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const puppeteerMocks = vi.hoisted(() => ({ launch: vi.fn(), connect: vi.fn() }))
vi.mock('puppeteer-core', () => ({ default: puppeteerMocks }))

const IDLE_MS = 1000

interface FakeBrowser {
  connected: boolean
  close: ReturnType<typeof vi.fn>
  createBrowserContext: ReturnType<typeof vi.fn>
  process: () => null
  disconnect: ReturnType<typeof vi.fn>
  contexts: Array<{ close: ReturnType<typeof vi.fn> }>
  /** the page every context of this browser opens */
  page: { setContent: ReturnType<typeof vi.fn>; screenshot: ReturnType<typeof vi.fn> }
}

function fakeBrowser(): FakeBrowser {
  const page = { setContent: vi.fn(async () => {}), screenshot: vi.fn(async () => {}) }
  const browser: FakeBrowser = {
    connected: true,
    contexts: [],
    page,
    process: () => null,
    disconnect: vi.fn(async () => {}),
    close: vi.fn(async () => {
      browser.connected = false
    }),
    createBrowserContext: vi.fn(async () => {
      const context = { close: vi.fn(async () => {}), newPage: vi.fn(async () => page) }
      browser.contexts.push(context)
      return context
    }),
  }
  return browser
}

let root: string
let screenshot: typeof import('../server/render/screenshot.ts')
let browsers: FakeBrowser[]

beforeEach(async () => {
  vi.useFakeTimers()
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'doop-idle-'))
  const chrome = path.join(root, 'chrome')
  fs.writeFileSync(chrome, '')
  fs.chmodSync(chrome, 0o755)
  vi.stubEnv('CHROME_PATH', chrome)
  vi.stubEnv('RENDER_IDLE_CLOSE_MS', String(IDLE_MS))
  browsers = []
  puppeteerMocks.launch.mockReset()
  puppeteerMocks.launch.mockImplementation(async () => {
    const browser = fakeBrowser()
    browsers.push(browser)
    return browser
  })
  vi.resetModules()
  screenshot = await import('../server/render/screenshot.ts')
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  fs.rmSync(root, { recursive: true, force: true })
})

describe('closing the browser when idle', () => {
  it('closes the browser once the last page has been idle for the set time', async () => {
    const isolated = await screenshot.openIsolatedPage()
    await isolated.close()

    await vi.advanceTimersByTimeAsync(IDLE_MS - 1)
    expect(browsers[0]?.close).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(browsers[0]?.close).toHaveBeenCalledOnce()
  })

  it('waits for every open page, not just the first to finish', async () => {
    const first = await screenshot.openIsolatedPage()
    const second = await screenshot.openIsolatedPage()
    await first.close()

    await vi.advanceTimersByTimeAsync(IDLE_MS * 5)
    expect(browsers[0]?.close).not.toHaveBeenCalled()

    await second.close()
    await vi.advanceTimersByTimeAsync(IDLE_MS)
    expect(browsers[0]?.close).toHaveBeenCalledOnce()
  })

  it('restarts the idle period when a page opens before it runs out', async () => {
    const first = await screenshot.openIsolatedPage()
    await first.close()
    await vi.advanceTimersByTimeAsync(IDLE_MS - 1)

    const second = await screenshot.openIsolatedPage()
    await vi.advanceTimersByTimeAsync(IDLE_MS * 5)
    expect(browsers[0]?.close).not.toHaveBeenCalled()

    await second.close()
    await vi.advanceTimersByTimeAsync(IDLE_MS)
    expect(browsers[0]?.close).toHaveBeenCalledOnce()
    expect(puppeteerMocks.launch).toHaveBeenCalledOnce()
  })

  it('counts a page once however many times it is closed', async () => {
    const first = await screenshot.openIsolatedPage()
    const second = await screenshot.openIsolatedPage()
    await first.close()
    await first.close()

    await vi.advanceTimersByTimeAsync(IDLE_MS * 5)
    expect(browsers[0]?.close).not.toHaveBeenCalled()
    await second.close()
  })

  it('does not close the browser while a launch is still in flight', async () => {
    let finishLaunch: (browser: FakeBrowser) => void = () => {}
    puppeteerMocks.launch.mockImplementationOnce(
      () =>
        new Promise<FakeBrowser>((resolve) => {
          finishLaunch = (browser) => {
            browsers.push(browser)
            resolve(browser)
          }
        }),
    )

    const opening = screenshot.openIsolatedPage()
    await vi.advanceTimersByTimeAsync(IDLE_MS * 5)
    const browser = fakeBrowser()
    finishLaunch(browser)

    const isolated = await opening
    await vi.advanceTimersByTimeAsync(IDLE_MS * 5)
    expect(browser.close).not.toHaveBeenCalled()

    await isolated.close()
    await vi.advanceTimersByTimeAsync(IDLE_MS)
    expect(browser.close).toHaveBeenCalledOnce()
  })

  it('releases the lease when the page cannot be opened', async () => {
    const browser = fakeBrowser()
    browser.createBrowserContext.mockRejectedValueOnce(new Error('context refused'))
    puppeteerMocks.launch.mockResolvedValueOnce(browser)
    browsers.push(browser)

    await expect(screenshot.openIsolatedPage()).rejects.toThrow('context refused')
    await vi.advanceTimersByTimeAsync(IDLE_MS)
    expect(browser.close).toHaveBeenCalledOnce()
  })

  it('launches again on the next request after an idle close', async () => {
    const first = await screenshot.openIsolatedPage()
    await first.close()
    await vi.advanceTimersByTimeAsync(IDLE_MS)
    expect(puppeteerMocks.launch).toHaveBeenCalledOnce()

    const second = await screenshot.openIsolatedPage()
    expect(puppeteerMocks.launch).toHaveBeenCalledTimes(2)
    expect(browsers[1]?.contexts).toHaveLength(1)
    expect(browsers[1]?.close).not.toHaveBeenCalled()
    await second.close()
  })

  it('starts a fresh browser for a page that opens while the old one shuts down', async () => {
    const first = await screenshot.openIsolatedPage()
    let finishClose: () => void = () => {}
    const old = browsers[0]!
    old.close.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishClose = () => {
            old.connected = false
            resolve()
          }
        }),
    )
    await first.close()
    await vi.advanceTimersByTimeAsync(IDLE_MS)
    expect(old.close).toHaveBeenCalledOnce()

    const second = await screenshot.openIsolatedPage()
    expect(browsers).toHaveLength(2)
    finishClose()
    await vi.advanceTimersByTimeAsync(IDLE_MS - 1)
    expect(browsers[1]?.close).not.toHaveBeenCalled()
    await second.close()
    await vi.advanceTimersByTimeAsync(IDLE_MS - 1)
    expect(browsers[1]?.close).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(browsers[1]?.close).toHaveBeenCalledOnce()
    expect(old.close).toHaveBeenCalledOnce()
  })

  it('keeps the browser for good when the idle time is 0', async () => {
    vi.stubEnv('RENDER_IDLE_CLOSE_MS', '0')
    vi.resetModules()
    screenshot = await import('../server/render/screenshot.ts')
    const isolated = await screenshot.openIsolatedPage()
    await isolated.close()
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000)
    expect(browsers[0]?.close).not.toHaveBeenCalled()
  })

  it('closes after two minutes when no time is set', async () => {
    vi.stubEnv('RENDER_IDLE_CLOSE_MS', '')
    vi.resetModules()
    screenshot = await import('../server/render/screenshot.ts')
    const isolated = await screenshot.openIsolatedPage()
    await isolated.close()
    await vi.advanceTimersByTimeAsync(119_999)
    expect(browsers[0]?.close).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(browsers[0]?.close).toHaveBeenCalledOnce()
  })
})

describe('warming up the browser', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('renders a page, and closes the browser again when no render follows', async () => {
    await screenshot.warmUpRenderer()
    expect(browsers[0]?.page.setContent).toHaveBeenCalledWith(expect.stringContaining('<p'))
    expect(browsers[0]?.page.screenshot).toHaveBeenCalledOnce()
    expect(console.warn).not.toHaveBeenCalled()
    expect(browsers[0]?.contexts[0]?.close).toHaveBeenCalledOnce()

    await vi.advanceTimersByTimeAsync(IDLE_MS)
    expect(browsers[0]?.close).toHaveBeenCalledOnce()
  })

  it('hands its browser to a render that arrives while it is still launching', async () => {
    let finishLaunch = () => {}
    puppeteerMocks.launch.mockImplementationOnce(
      () =>
        new Promise<FakeBrowser>((resolve) => {
          finishLaunch = () => {
            const browser = fakeBrowser()
            browsers.push(browser)
            resolve(browser)
          }
        }),
    )
    const warming = screenshot.warmUpRenderer()
    await vi.advanceTimersByTimeAsync(0)
    expect(puppeteerMocks.launch).toHaveBeenCalledOnce()

    const opening = screenshot.openIsolatedPage()
    await vi.advanceTimersByTimeAsync(0)
    finishLaunch()
    const isolated = await opening
    await warming

    expect(puppeteerMocks.launch).toHaveBeenCalledOnce()
    expect(browsers[0]?.contexts).toHaveLength(2)
    await isolated.close()
  })

  it('leaves the next render to launch the browser when the warm-up fails', async () => {
    puppeteerMocks.launch.mockRejectedValueOnce(new Error('no browser today'))
    await expect(screenshot.warmUpRenderer()).resolves.toBeUndefined()
    expect(console.warn).toHaveBeenCalledWith(
      expect.stringContaining('browser warm-up failed'),
      expect.objectContaining({ message: 'no browser today' }),
    )

    const isolated = await screenshot.openIsolatedPage()
    expect(puppeteerMocks.launch).toHaveBeenCalledTimes(2)
    await isolated.close()
  })

  it('stays quiet on a server with no local browser', async () => {
    vi.spyOn(fs, 'accessSync').mockImplementation(() => {
      throw new Error('ENOENT')
    })
    await screenshot.warmUpRenderer()

    expect(console.warn).not.toHaveBeenCalled()
    expect(puppeteerMocks.launch).not.toHaveBeenCalled()
  })

  it('opens no session on a remote browser', async () => {
    vi.stubEnv('REMOTE_BROWSER_URL', 'ws://browser.test')
    vi.resetModules()
    screenshot = await import('../server/render/screenshot.ts')
    await screenshot.warmUpRenderer()

    expect(puppeteerMocks.connect).not.toHaveBeenCalled()
    expect(puppeteerMocks.launch).not.toHaveBeenCalled()
  })
})

/* A process with no shutdown of its own (a test worker, a script) needs puppeteer's handlers, or a
   signal leaves its Chromium running. In the server, puppeteer's SIGINT handler would exit before
   server/shutdown.ts has stored what is waiting. */
it('lets puppeteer close the browser on a signal until a shutdown takes signals over', async () => {
  const signals = (handled: boolean) =>
    expect.objectContaining({ handleSIGINT: handled, handleSIGTERM: handled, handleSIGHUP: handled })
  const first = await screenshot.openIsolatedPage()
  expect(puppeteerMocks.launch).toHaveBeenLastCalledWith(signals(true))
  await first.close()
  await vi.advanceTimersByTimeAsync(IDLE_MS)

  screenshot.leaveSignalsToShutdown()
  const second = await screenshot.openIsolatedPage()
  expect(puppeteerMocks.launch).toHaveBeenLastCalledWith(signals(false))
  await second.close()
})

describe('failures and concurrency', () => {
  it('launches again after a failed launch, and the new browser still idle-closes', async () => {
    puppeteerMocks.launch.mockRejectedValueOnce(new Error('cold start timed out'))
    await expect(screenshot.openIsolatedPage()).rejects.toThrow('cold start timed out')

    const isolated = await screenshot.openIsolatedPage()
    expect(puppeteerMocks.launch).toHaveBeenCalledTimes(2)
    await isolated.close()
    await vi.advanceTimersByTimeAsync(IDLE_MS)
    expect(browsers).toHaveLength(1)
    expect(browsers[0]?.close).toHaveBeenCalledOnce()
  })

  it('shares one launch between concurrent cold-start opens and counts both leases', async () => {
    const [first, second] = await Promise.all([screenshot.openIsolatedPage(), screenshot.openIsolatedPage()])
    expect(puppeteerMocks.launch).toHaveBeenCalledOnce()
    expect(browsers[0]?.contexts).toHaveLength(2)

    await first.close()
    await vi.advanceTimersByTimeAsync(IDLE_MS * 5)
    expect(browsers[0]?.close).not.toHaveBeenCalled()
    await second.close()
    await vi.advanceTimersByTimeAsync(IDLE_MS)
    expect(browsers[0]?.close).toHaveBeenCalledOnce()
  })

  it('relaunches a browser that disconnected between requests, and closes the new one when idle', async () => {
    const first = await screenshot.openIsolatedPage()
    await first.close()
    browsers[0]!.connected = false

    const second = await screenshot.openIsolatedPage()
    expect(puppeteerMocks.launch).toHaveBeenCalledTimes(2)
    expect(browsers[1]?.contexts).toHaveLength(1)
    await second.close()
    await vi.advanceTimersByTimeAsync(IDLE_MS)
    expect(browsers[1]?.close).toHaveBeenCalledOnce()
  })

  it('shares one relaunch between concurrent opens that find the browser dead', async () => {
    const held = await screenshot.openIsolatedPage()
    browsers[0]!.connected = false

    const [first, second] = await Promise.all([screenshot.openIsolatedPage(), screenshot.openIsolatedPage()])
    expect(puppeteerMocks.launch).toHaveBeenCalledTimes(2)
    expect(browsers[1]?.contexts).toHaveLength(2)

    await Promise.all([held.close(), first.close()])
    await vi.advanceTimersByTimeAsync(IDLE_MS * 5)
    expect(browsers[1]?.close).not.toHaveBeenCalled()
    await second.close()
    await vi.advanceTimersByTimeAsync(IDLE_MS)
    expect(browsers[1]?.close).toHaveBeenCalledOnce()
  })

  it('survives browser.close() rejecting and launches fresh on the next open', async () => {
    const first = await screenshot.openIsolatedPage()
    await first.close()
    browsers[0]!.close.mockRejectedValueOnce(new Error('chrome already gone'))
    await vi.advanceTimersByTimeAsync(IDLE_MS)
    expect(browsers[0]?.close).toHaveBeenCalledOnce()

    const second = await screenshot.openIsolatedPage()
    expect(puppeteerMocks.launch).toHaveBeenCalledTimes(2)
    await second.close()
  })

  it('closes the context and releases the lease when newPage rejects', async () => {
    const browser = fakeBrowser()
    const context = { close: vi.fn(async () => {}), newPage: vi.fn().mockRejectedValue(new Error('no page')) }
    browser.createBrowserContext.mockResolvedValueOnce(context)
    browsers.push(browser)
    puppeteerMocks.launch.mockResolvedValueOnce(browser)

    await expect(screenshot.openIsolatedPage()).rejects.toThrow('no page')
    expect(context.close).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(IDLE_MS)
    expect(browser.close).toHaveBeenCalledOnce()
  })

  it('releases the lease even when closing the page context rejects', async () => {
    const isolated = await screenshot.openIsolatedPage()
    browsers[0]!.contexts[0]!.close.mockRejectedValueOnce(new Error('context already gone'))

    await isolated.close()
    await vi.advanceTimersByTimeAsync(IDLE_MS)
    expect(browsers[0]?.close).toHaveBeenCalledOnce()
  })
})

describe('a machine short of CPU', () => {
  const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

  it('waits for a browser that is only slow to launch and to open and close a page, and launches no other', async () => {
    const slow = fakeBrowser()
    slow.createBrowserContext.mockImplementation(async () => {
      await wait(40_000)
      return { close: () => wait(8_000), newPage: async () => slow.page }
    })
    /* like puppeteer, gives up at the `timeout` it is handed, 30 s without one */
    puppeteerMocks.launch.mockImplementationOnce(async ({ timeout = 30_000 }: { timeout?: number }) => {
      await wait(Math.min(40_000, timeout))
      if (timeout < 40_000) throw new Error('launch timed out')
      return slow
    })

    const opening = screenshot.openIsolatedPage()
    await vi.advanceTimersByTimeAsync(80_000)
    const isolated = await opening
    expect(isolated.page).toBe(slow.page)

    const closing = isolated.close()
    await vi.advanceTimersByTimeAsync(8_000)
    await closing
    expect(puppeteerMocks.launch).toHaveBeenCalledOnce()
    expect(slow.close).not.toHaveBeenCalled()
  })

  it('holds a finished caller for 10 s at most when its page never closes', async () => {
    const isolated = await screenshot.openIsolatedPage()
    browsers[0]!.contexts[0]!.close.mockReturnValueOnce(new Promise(() => {}))
    const closed = vi.fn()

    void isolated.close().then(closed)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(closed).toHaveBeenCalledOnce()
  })

  it('keeps a browser whose render timed out when its health probe is only slow', async () => {
    vi.stubEnv('RENDER_IDLE_CLOSE_MS', '0')
    vi.resetModules()
    screenshot = await import('../server/render/screenshot.ts')
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const slow = fakeBrowser()
    slow.createBrowserContext.mockImplementation(async () => {
      await wait(40_000)
      const page = { setContent: () => new Promise(() => {}), evaluate: async () => 1 }
      return { close: async () => {}, newPage: async () => page }
    })
    puppeteerMocks.launch.mockResolvedValueOnce(slow)

    const rendering = screenshot.warmUpRenderer()
    /* 40 s to open, the render's own 45 s, 40 s for the probe, and some to spare */
    await vi.advanceTimersByTimeAsync(180_000)
    await rendering
    expect(slow.createBrowserContext).toHaveBeenCalledTimes(2)

    expect(slow.close).not.toHaveBeenCalled()
    expect(puppeteerMocks.launch).toHaveBeenCalledOnce()
  })

  it('leaves a slot for a waiting caller when only two pages render at once', async () => {
    vi.stubEnv('RENDER_CONCURRENCY', '2')
    vi.resetModules()
    screenshot = await import('../server/render/screenshot.ts')

    const thumbnail = await screenshot.openIsolatedPage({ priority: 'background' })
    const nextThumbnail = screenshot.openIsolatedPage({ priority: 'background' })
    const asked = await screenshot.openIsolatedPage()
    expect(screenshot.rendererStatus()).toMatchObject({ active: 2, queued: 1 })

    await Promise.all([thumbnail.close(), asked.close()])
    await (await nextThumbnail).close()
  })

  it('still replaces a browser that never opens a page', async () => {
    const wedged = fakeBrowser()
    wedged.createBrowserContext.mockImplementation(() => new Promise(() => {}))
    puppeteerMocks.launch.mockResolvedValueOnce(wedged)

    const opening = screenshot.openIsolatedPage()
    await vi.advanceTimersByTimeAsync(120_000)
    const isolated = await opening

    expect(isolated.page).toBe(browsers[0]?.page)
    expect(wedged.close).toHaveBeenCalled()
    await isolated.close()
  })
})
