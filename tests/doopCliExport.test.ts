import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { parseCommandLine } from '../cli/doop/args.ts'
import { createContext } from '../cli/doop/context.ts'
import { exportFrames } from '../cli/doop/look.ts'

it('waits for a frame the renderer is busy with, then exports the rest', async ({ onTestFinished }) => {
  const work = mkdtempSync(join(tmpdir(), 'doop-cli-export-'))
  onTestFinished(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    rmSync(work, { recursive: true, force: true })
  })
  const asked: string[] = []
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url.endsWith('/mcp')) {
      const { params } = JSON.parse(String(init?.body)) as { params: { arguments: { frame_id: string } } }
      const answer = { download_url: `https://doop.test/i/${params.arguments.frame_id}.png`, width: 1, height: 1 }
      return Response.json({ result: { content: [{ type: 'text', text: JSON.stringify(answer) }] } })
    }
    asked.push(url)
    return asked.length === 1
      ? Response.json({ error: 'The renderer is busy' }, { status: 503, headers: { 'Retry-After': '10' } })
      : new Response(url)
  })
  const { flags, positionals } = parseCommandLine(['slow', 'next', '-o', 'out'])
  const env = { DOOP_CONFIG_DIR: work, DOOP_SERVER: 'https://doop.test', DOOP_API_KEY: 'dpk_test' }

  vi.useFakeTimers()
  const done = exportFrames(createContext(flags, positionals, env, work))
  await vi.advanceTimersByTimeAsync(9_999)
  expect(asked).toEqual(['https://doop.test/i/slow.png'])
  await vi.advanceTimersByTimeAsync(1)
  await done

  expect(readFileSync(join(work, 'out/slow.png'), 'utf8')).toBe('https://doop.test/i/slow.png')
  expect(readFileSync(join(work, 'out/next.png'), 'utf8')).toBe('https://doop.test/i/next.png')
})
