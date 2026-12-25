import { request } from 'node:http'
import { expect, it, vi } from 'vitest'
import { startServer } from './harness.ts'

/* On Windows `kill()` ends the process before it can catch anything. */
it.skipIf(process.platform === 'win32').each(['SIGINT', 'SIGTERM', 'SIGHUP'] as const)(
  'ignores a repeated %s while its shutdown waits for a request',
  { timeout: 90_000 },
  async (signal) => {
    const server = await startServer()
    /* half a body: the shutdown waits for this request until the rest arrives */
    const held = request(`${server.base}/api/held`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': '2', expect: '100-continue' },
    })
    let answered = false
    held.on('response', (res) => {
      answered = true
      res.resume()
    })
    held.on('error', () => {})
    try {
      /* node says to continue as it hands the request to the app, so the shutdown counts it */
      await new Promise<void>((resolve, reject) => {
        held.once('continue', resolve)
        held.once('error', reject)
        held.flushHeaders()
      })
      held.write('{')
      server.process.kill(signal)
      /* no new connection: the first signal has been handled */
      await vi.waitFor(() => expect(fetch(`${server.base}/healthz`)).rejects.toThrow(), {
        timeout: 10_000,
        interval: 50,
      })
      expect(answered).toBe(false)
      server.process.kill(signal)
      /* a shutdown that quit on the repeat would be gone by now */
      await new Promise((resolve) => setTimeout(resolve, 500))
      expect(server.process.exitCode).toBeNull()
      expect(server.process.signalCode).toBeNull()
      held.end('}')
      /* under the shutdown's 15 s limit, which also exits 0: this exit is the answered request's doing */
      await vi.waitFor(() => expect(server.process.exitCode).toBe(0), { timeout: 10_000, interval: 50 })
      await vi.waitFor(() => expect(answered).toBe(true))
    } finally {
      held.destroy()
      await server.stop()
    }
  },
)
