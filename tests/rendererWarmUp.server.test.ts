import { expect, it, vi } from 'vitest'
import { findBrowserPath } from '../server/screenshot.ts'
import { startServer, type Server } from './harness.ts'

/* a local browser, whatever the developer's shell says */
const WARM_UP = { RENDER_WARM_UP: '1', REMOTE_BROWSER_URL: '' }

const rendererCounters = async (server: Server) => (await fetch(`${server.base}/healthz/renderer`)).json()

/* These tests never ask for a render, and /healthz/renderer only reads counters, so a page served
   is the warm-up's. On a cold runner the first launch can run into puppeteer's 30 s limit, and the
   renderer then launches once more. */
const warmedUp = (server: Server) =>
  vi.waitFor(
    async () => {
      expect(await rendererCounters(server)).toMatchObject({ state: 'live', pagesServed: 1, pagesOpen: 0 })
    },
    { timeout: 45_000, interval: 100 },
  )

it.skipIf(!findBrowserPath())('starts no browser at boot outside production', { timeout: 60_000 }, async () => {
  /* empty counts as unset: the default, not the harness's 0 */
  const server = await startServer({ ...WARM_UP, RENDER_WARM_UP: '' })
  try {
    /* a browser counts here from the moment its launch begins */
    expect(await rendererCounters(server)).toMatchObject({ browsers: 0, pagesServed: 0 })
  } finally {
    await server.stop()
  }
})

/* A real signal, where server.stop() sends a message. The server's own shutdown exits with 0;
   puppeteer's SIGINT handler exits with 130, and a signal nobody handles leaves no exit code.
   On Windows `kill()` ends the process before it can catch anything. */
it.skipIf(process.platform === 'win32' || !findBrowserPath())(
  'renders a page at boot, and exits through its own shutdown on SIGINT with that browser running',
  { timeout: 90_000 },
  async () => {
    const server = await startServer(WARM_UP)
    try {
      await warmedUp(server)
      server.process.kill('SIGINT')
      /* past the shutdown's own 15 s limit */
      await vi.waitFor(() => expect(server.process.exitCode).toBe(0), { timeout: 20_000, interval: 50 })
    } finally {
      await server.stop()
    }
  },
)
