/* Drives a running copy of the Fly image (Dockerfile.fly) through the work it does in files
   beside its bundle: worker threads, migrations and Chromium. Needs a server on a throwaway
   database that lets anyone sign up:

     node scripts/check-fly-image.mjs <origin> [-- <command that restarts the server>]

   With a restart command, the edits are read back by a server that can only have them from its
   database. Prints a line per step and exits 1 at the first one that fails. */
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'

const [origin, separator, restart, ...restartArgs] = process.argv.slice(2)
if (!origin || (separator && (separator !== '--' || !restart))) {
  console.error('usage: node scripts/check-fly-image.mjs <origin> [-- <restart command>]')
  process.exit(2)
}

const cookies = new Map()
async function send(method, pathname, body) {
  const res = await fetch(origin + pathname, {
    method,
    headers: {
      Origin: origin,
      Cookie: [...cookies].map(([name, value]) => `${name}=${value}`).join('; '),
      ...(body && { 'Content-Type': 'application/json' }),
    },
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(60_000),
  })
  for (const cookie of res.headers.getSetCookie()) {
    const [pair] = cookie.split(';')
    cookies.set(pair.slice(0, pair.indexOf('=')), pair.slice(pair.indexOf('=') + 1))
  }
  if (!res.ok) throw new Error(`${method} ${pathname}: ${res.status} ${(await res.text()).slice(0, 500)}`)
  return res
}
const json = async (...request) => (await send(...request)).json()

async function until(what, probe) {
  const deadline = Date.now() + 60_000
  for (;;) {
    const last = await probe().catch((error) => error)
    if (last === true) return
    if (Date.now() > deadline)
      throw new Error(`${what}: not within 60s${last instanceof Error ? ` (${last.message})` : ''}`)
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
}

async function step(name, run) {
  const start = Date.now()
  try {
    const result = await run()
    console.log(`ok    ${name} (${Date.now() - start} ms)`)
    return result
  } catch (error) {
    console.error(`FAIL  ${name}: ${error.message}`)
    process.exit(1)
  }
}

const healthy = () => until('/healthz', async () => (await send('GET', '/healthz')).ok)
/* the server hands a document to its worker threads from 32 KB on (WORKER_THRESHOLD) */
const filler = Array.from({ length: 800 }, (_, i) => `<p class="row">Row ${i} of a frame long enough for a worker</p>`)
const page = (title) => `<main><h1>${title}</h1><doop-use component="Badge"></doop-use>${filler.join('')}</main>`

await step('the server answers /healthz', healthy)
const canvas = await step('sign up and create a canvas', async () => {
  const id = randomUUID()
  await send('POST', '/api/auth/sign-up/email', { email: `${id}@example.test`, password: id, name: 'Image check' })
  return json('POST', '/api/canvases', { name: 'Image check' })
})
const frameHtml = async (id) =>
  (await json('GET', `/api/canvases/${canvas.id}`)).frames.find((frame) => frame.id === id)?.html ?? ''

const badge = await step('create a component', async () => {
  const html = '<span class="badge">First label</span>'
  return (await json('POST', `/api/canvases/${canvas.id}/components`, { name: 'Badge', html })).component
})
const frame = await step('create a large frame that uses it', async () => {
  const input = { name: 'Page', width: 800, height: 600, html: page('Before the edit') }
  const created = await json('POST', `/api/canvases/${canvas.id}/frames`, input)
  if (!created.html.includes('First label')) throw new Error('the component is not in the frame')
  return created
})
await step('save an edit', async () => {
  await send('PATCH', `/api/frames/${frame.id}`, { html: page('After the edit') })
  if (!(await frameHtml(frame.id)).includes('After the edit')) throw new Error('the frame does not have the edit')
})
await step('change the component and see its instance follow', async () => {
  const html = '<span class="badge">Second label</span>'
  await send('PATCH', `/api/canvases/${canvas.id}/components/${badge.id}`, { html })
  await until('the instance', async () => (await frameHtml(frame.id)).includes('Second label'))
})
if (restart)
  await step('read both back after a restart', async () => {
    execFileSync(restart, restartArgs, { stdio: ['ignore', 'ignore', 'inherit'] })
    await healthy()
    const html = await frameHtml(frame.id)
    for (const text of ['After the edit', 'Second label']) if (!html.includes(text)) throw new Error(`lost "${text}"`)
  })
await step('take a screenshot', async () => {
  const png = Buffer.from(await (await send('GET', `/api/frames/${frame.id}/screenshot.png`)).arrayBuffer())
  if (png.toString('latin1', 1, 4) !== 'PNG' || png.length < 5000)
    throw new Error(`${png.length} bytes, not a drawn PNG`)
})
