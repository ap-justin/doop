import { createServer, type Server as HttpServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { COMMENT_SCOPE_TOOLS } from '../server/agents/mcp/scope.ts'
import { Client, startServer, type Server } from './harness.ts'

/**
 * Agent keys limited to chosen workspaces, against the real server: the REST
 * surface that mints them, and every /mcp tool that takes a canvas, frame or
 * comment id answering a canvas outside the limit exactly as it answers an id
 * that does not exist.
 */

/* The server is a child process, so a test cannot stub its fetch. This module
   is preloaded into it (NODE_OPTIONS --import) and answers the search tools'
   upstreams with fixed bodies, so a limited key's answer on another
   workspace's canvas is compared with a made-up id's without the live web.
   Webhook deliveries to 8.8.4.4 (a public address, so the URL check passes
   without DNS) go to this test's receiver instead. Hosts it does not know go
   through to the real fetch. */
const STUB_UPSTREAMS = `
const realFetch = globalThis.fetch
const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
const gone = () => new Response('', { status: 404 })
globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input))
  switch (url.hostname) {
    case 'api.iconify.design':
      return url.pathname.endsWith('/search') ? json({ icons: ['stub:arrow-right', 'stub:arrow-left'] }) : gone()
    case 'api.pexels.com':
      return json({ photos: [{ src: { large: 'https://images.pexels.com/l.jpg', tiny: 'https://images.pexels.com/t.jpg' }, alt: 'office', photographer: 'Stub', width: 4, height: 3, avg_color: '#000000' }] })
    case 'api.onepagelove.com':
      return json({ results: { items: [{ title: 'Stub Site', slug: 'stub-site', url: 'https://stub.example', screenshot: { hero: 'https://assets.onepagelove.com/h.png' } }] } })
    case '8.8.4.4':
      return realFetch(process.env.TEST_HOOK_RECEIVER + url.pathname, init)
    case 'icons.duckduckgo.com':
    case 'images.pexels.com':
    case 'assets.onepagelove.com':
      return gone()
    default:
      return realFetch(input, init)
  }
}
`
const withStubbedUpstreams = () =>
  `${process.env.NODE_OPTIONS ?? ''} --import=data:text/javascript,${encodeURIComponent(STUB_UPSTREAMS)}`.trim()

let server: Server
let owner: Client
let stranger: Client
let wsA: string
let wsB: string
let wsStranger: string
let receiver: HttpServer
/** Paths of the webhook deliveries the receiver has taken, in arrival order. */
const delivered: string[] = []

beforeAll(async () => {
  receiver = createServer((req, res) => {
    delivered.push(req.url ?? '')
    req.resume()
    req.on('end', () => res.end())
  })
  await new Promise<void>((resolve) => receiver.listen(0, '127.0.0.1', resolve))
  /* a resident allowance lets the owner leave task feedback; no model keys, so no resident run takes it */
  server = await startServer({
    RESIDENT_TASK_LIMIT: '5',
    ANTHROPIC_API_KEY: '',
    OPENAI_API_KEY: '',
    /* keys so search_images and search_inspiration run (upstreams stubbed); room for the searches below.
       No Brandfetch id, so search_logos stays on the stubbed DuckDuckGo and Iconify hosts whatever the shell sets */
    PEXELS_API_KEY: 'stub',
    ONEPAGELOVE_API_KEY: 'stub',
    BRANDFETCH_CLIENT_ID: '',
    MCP_SEARCHES_PER_MIN: '1000',
    NODE_OPTIONS: withStubbedUpstreams(),
    TEST_HOOK_RECEIVER: `http://127.0.0.1:${(receiver.address() as AddressInfo).port}`,
  })
  owner = await new Client(server).signUp('limit-owner@test.dev', 'Limit Owner')
  stranger = await new Client(server).signUp('limit-stranger@test.dev', 'Limit Stranger')
  wsA = (await (await owner.post('/api/workspaces', { name: 'Alpha' })).json()).id
  wsB = (await (await owner.post('/api/workspaces', { name: 'Beta' })).json()).id
  wsStranger = (await (await stranger.post('/api/workspaces', { name: 'Elsewhere' })).json()).id
}, 70_000)

afterAll(async () => {
  await server?.stop()
  receiver?.close()
})

describe('minting a limited key', () => {
  it('lists the workspaces a key is limited to, and null for an unlimited one', async () => {
    const limited = await owner.post('/api/agent-keys', { name: 'only-a', workspaceIds: [wsA, wsA] })
    expect(limited.status).toBe(200)
    expect((await limited.json()).workspaces).toEqual([{ id: wsA, name: 'Alpha' }])
    await owner.post('/api/agent-keys', { name: 'everywhere' })
    const listed = (await (await owner.get('/api/agent-keys')).json()) as { name: string; workspaces: unknown }[]
    expect(listed.find((k) => k.name === 'only-a')?.workspaces).toEqual([{ id: wsA, name: 'Alpha' }])
    expect(listed.find((k) => k.name === 'everywhere')?.workspaces).toBeNull()
  })

  it.each([
    ['an empty list', () => []],
    ['an unknown workspace', () => ['no-such-workspace']],
    ['a workspace the caller is not a member of', () => [wsStranger]],
    ['something that is not a list of ids', () => 'everything'],
  ])('refuses %s', async (_label, workspaceIds) => {
    const res = await owner.post('/api/agent-keys', { name: 'bad', workspaceIds: workspaceIds() })
    expect(res.status).toBe(400)
    const listed = (await (await owner.get('/api/agent-keys')).json()) as { name: string }[]
    expect(listed.some((k) => k.name === 'bad')).toBe(false)
  })

  it('refuses a field it does not know, so a misspelled limit never mints an unlimited key', async () => {
    const res = await owner.post('/api/agent-keys', { name: 'typo', workspace_ids: [wsA] })
    expect(res.status).toBe(400)
    expect((await res.json()).error).toContain('workspace_ids')
    const listed = (await (await owner.get('/api/agent-keys')).json()) as { name: string }[]
    expect(listed.some((k) => k.name === 'typo')).toBe(false)
  })

  it('answers an unknown workspace and a stranger’s workspace the same way', async () => {
    const unknown = await (await owner.post('/api/agent-keys', { name: 'bad', workspaceIds: ['ws-x'] })).json()
    const foreign = await (await owner.post('/api/agent-keys', { name: 'bad', workspaceIds: [wsStranger] })).json()
    expect(foreign.error.replace(wsStranger, '<id>')).toBe(unknown.error.replace('ws-x', '<id>'))
  })
})

/** One stateless `tools/call` with an agent key, parsed to the tool result. */
async function callTool(secret: string, name: string, args: Record<string, unknown>) {
  const res = await fetch(`${server.base}/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${secret}`,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  })
  const body = (await res.json()) as { result?: { isError?: boolean; content: { text?: string }[] } }
  const text = (body.result?.content ?? []).map((c) => c.text ?? '').join('\n')
  return { isError: body.result?.isError ?? false, text }
}

const mint = async (body: Record<string, unknown>) =>
  ((await (await owner.post('/api/agent-keys', body)).json()) as { secret: string }).secret

/** A canvas with one frame and one canvas comment, made by `who`. */
async function seedCanvas(who: Client, name: string, workspaceId?: string) {
  const canvas = await (await who.post('/api/canvases', { name, workspaceId })).json()
  const frame = await (await who.post(`/api/canvases/${canvas.id}/frames`, { name: `${name} frame` })).json()
  const pageId = canvas.pages?.[0]?.id ?? `${canvas.id}:page1`
  const comment = await (
    await who.post(`/api/canvases/${canvas.id}/comments`, { pageId, x: 10, y: 10, text: `${name} note` })
  ).json()
  return { canvasId: canvas.id as string, frameId: frame.id as string, commentId: comment.id as string }
}

type Target = {
  canvasId: string
  frameId: string
  frameVersion: string
  commentId: string
  /** an earlier version of the frame, for restore_frame_version */
  versionId: string
  /** the canvas's pages as get_canvas lists them, for set_canvas_pages */
  pages: { id: string; name: string }[]
}

/** Gives a seeded canvas what the id-taking tools need to succeed on it: a
 *  frame with a history, a guide and its page list. `secret` is a
 *  key that reaches the canvas. */
async function withToolInputs(who: Client, secret: string, seeded: Awaited<ReturnType<typeof seedCanvas>>) {
  const bot = { agent_name: 'Seeder' }
  await callTool(secret, 'set_guidelines', { canvas_id: seeded.canvasId, name: 'brand', markdown: '# Seed', ...bot })
  await callTool(secret, 'set_frame_html', { frame_id: seeded.frameId, html: '<p>first</p>', ...bot })
  await callTool(secret, 'set_frame_html', { frame_id: seeded.frameId, html: '<p>second</p>', ...bot })
  /* a component with two revisions, and one deleted, for the component tools */
  const button = { canvas_id: seeded.canvasId, component: 'Button', ...bot }
  await callTool(secret, 'create_component', { canvas_id: seeded.canvasId, name: 'Button', html: '<b>Go</b>', ...bot })
  await callTool(secret, 'update_component', { ...button, find: 'Go', replace: 'Run' })
  await callTool(secret, 'create_component', { canvas_id: seeded.canvasId, name: 'Gone', html: '<i>x</i>', ...bot })
  await callTool(secret, 'delete_component', { canvas_id: seeded.canvasId, component: 'Gone', ...bot })
  const versions = JSON.parse((await callTool(secret, 'list_frame_versions', { frame_id: seeded.frameId })).text) as {
    versions: { id: string }[]
  }
  const canvas = await (await who.get(`/api/canvases/${seeded.canvasId}`)).json()
  const frame = (canvas.frames as { id: string; updatedAt: number }[]).find((f) => f.id === seeded.frameId)
  const target: Target = {
    ...seeded,
    frameVersion: String(frame?.updatedAt ?? 0),
    versionId: versions.versions[0]!.id,
    pages: canvas.pages.map((p: { id: string; name: string }) => ({ id: p.id, name: p.name })),
  }
  return target
}

describe('a key limited to one workspace over /mcp', () => {
  let a: Target
  let b: Target
  let personal: Target
  let linked: Target
  let limitedFull: string
  let limitedComment: string
  let unlimited: string
  let inboxCommentId: string

  const inboxAgent = { agent_name: 'Inbox Limit Bot' }

  beforeAll(async () => {
    limitedFull = await mint({ name: 'a-full', workspaceIds: [wsA] })
    limitedComment = await mint({ name: 'a-comment', scope: 'comment', workspaceIds: [wsA] })
    unlimited = await mint({ name: 'all' })
    a = await withToolInputs(owner, unlimited, await seedCanvas(owner, 'In A', wsA))
    b = await withToolInputs(owner, unlimited, await seedCanvas(owner, 'In B', wsB))
    personal = await withToolInputs(owner, unlimited, await seedCanvas(owner, 'Personal'))
    const byLink = await seedCanvas(stranger, 'By link')
    await stranger.patch(`/api/canvases/${byLink.canvasId}`, { linkAccess: 'edit' })
    linked = await withToolInputs(owner, unlimited, byLink)
    /* Same account and display name means the same watch identity for the limited keys, but the
       watch must never widen their readable canvas ids. */
    expect((await callTool(unlimited, 'watch_canvas', { canvas_id: b.canvasId, ...inboxAgent })).isError).toBe(false)
    const inboxComment = await owner.post(`/api/canvases/${a.canvasId}/comments`, {
      pageId: a.pages[0]!.id,
      x: 20,
      y: 20,
      text: '@Inbox Limit Bot review A',
    })
    expect(inboxComment.status).toBe(200)
    inboxCommentId = (await inboxComment.json()).id
    /* open human feedback on B, addressed to the agent the search probes call as (feedback on an
       agent's task is that agent's first, so a probe under another name would never see it): a call
       that reached B would claim it or announce it */
    await callTool(unlimited, 'set_status', { canvas_id: b.canvasId, status: 'Seeded B', agent_name: 'Seeder' })
    const task = await activeTask(b.canvasId, 'Seeder')
    expect((await owner.post(`/api/tasks/${task?.id}/feedback`, { text: 'warmer accent' })).status).toBe(200)
  })

  const activeTask = async (canvasId: string, agentName: string) => {
    const canvases = (await (await owner.get('/api/canvases')).json()) as {
      id: string
      activeTasks: { id: string; agentName: string; status: string }[]
    }[]
    return canvases.find((c) => c.id === canvasId)?.activeTasks.find((t) => t.agentName === agentName)
  }

  const listed = async (secret: string) =>
    (JSON.parse((await callTool(secret, 'list_canvases', {})).text) as { id: string; name: string }[]).map(
      (c) => c.name,
    )

  it('lists only the canvases in its workspaces', async () => {
    const outside = ['In B', 'Personal', "Limit's first canvas", 'By link']
    for (const key of [limitedFull, limitedComment]) {
      const names = await listed(key)
      expect(names).toContain('In A')
      for (const name of outside) expect(names).not.toContain(name)
    }
    const all = await listed(unlimited)
    expect(all).toEqual(expect.arrayContaining(['In A', 'In B', 'Personal', "Limit's first canvas"]))
    /* listing covers own, shared and workspace canvases; one open only by link is never listed, limit or not */
    expect(all).not.toContain('By link')
  })

  it.each([
    ['full', () => limitedFull],
    ['comment', () => limitedComment],
  ])('keeps an out-of-limit watch out of get_comment_inbox (%s scope)', async (_scope, key) => {
    const watched = await callTool(unlimited, 'get_comment_inbox', {
      canvas_ids: [b.canvasId],
      ...inboxAgent,
    })
    expect(JSON.parse(watched.text)).toEqual([expect.objectContaining({ canvasId: b.canvasId, why: 'watch' })])
    for (const canvasIds of [undefined, [a.canvasId, b.canvasId]]) {
      const result = await callTool(key(), 'get_comment_inbox', {
        ...(canvasIds ? { canvas_ids: canvasIds } : {}),
        ...inboxAgent,
      })
      expect(result.isError).toBe(false)
      expect(JSON.parse(result.text)).toEqual([
        expect.objectContaining({ id: inboxCommentId, canvasId: a.canvasId, why: 'mention' }),
      ])
    }
  })

  it('clears a mention only for the agent who replies on a shared account', async () => {
    const posted = await owner.post(`/api/canvases/${a.canvasId}/comments`, {
      pageId: a.pages[0]!.id,
      x: 30,
      y: 30,
      text: '@Review Partner and @Design Partner check this',
    })
    expect(posted.status).toBe(200)
    const { id } = await posted.json()
    const inbox = async (agent_name: string) =>
      JSON.parse((await callTool(limitedComment, 'get_comment_inbox', { agent_name, canvas_ids: [a.canvasId] })).text)
    expect(await inbox('Review Partner')).toMatchObject([{ id, why: 'mention' }])
    const reply = await callTool(limitedComment, 'reply_to_comment', {
      canvas_id: a.canvasId,
      comment_id: id,
      text: 'Checked',
      agent_name: 'Review Partner',
    })
    expect(reply.isError).toBe(false)
    expect(await inbox('Review Partner')).toEqual([])
    expect(await inbox('Design Partner')).toMatchObject([{ id, why: 'mention' }])
  })

  const bot = { agent_name: 'Limit Bot' }
  /* the agent whose task B's seeded feedback is on: the search probes call as it */
  const seeder = { agent_name: 'Seeder' }
  /* every tool that takes a canvas, frame or comment id, with arguments that
     succeed on a canvas the key may reach (the positive control below runs
     them there), so a refusal on another workspace's canvas is the gate's */
  const toolCalls: [string, (t: Target) => Record<string, unknown>][] = [
    ['get_canvas', (t) => ({ canvas_id: t.canvasId, ...bot })],
    ['list_guidelines', (t) => ({ canvas_id: t.canvasId })],
    ['get_guidelines', (t) => ({ canvas_id: t.canvasId, name: 'brand' })],
    ['set_guidelines', (t) => ({ canvas_id: t.canvasId, name: 'brand', markdown: '# Brand', ...bot })],
    ['get_tokens', (t) => ({ canvas_id: t.canvasId })],
    [
      'create_tokens',
      (t) => ({ canvas_id: t.canvasId, tokens: [{ name: '--x', type: 'color', value: '#000' }], ...bot }),
    ],
    ['set_tokens', (t) => ({ canvas_id: t.canvasId, tokens: [{ name: '--x', value: '#fff' }], ...bot })],
    ['set_token_themes', (t) => ({ canvas_id: t.canvasId, themes: ['dark'], ...bot })],
    ['save_decision', (t) => ({ canvas_id: t.canvasId, decision: 'rounder corners', ...bot })],
    ['set_status', (t) => ({ canvas_id: t.canvasId, status: 'Working', ...bot })],
    ['get_comments', (t) => ({ canvas_id: t.canvasId })],
    ['watch_canvas', (t) => ({ canvas_id: t.canvasId, ...bot })],
    ['reply_to_comment', (t) => ({ canvas_id: t.canvasId, comment_id: t.commentId, text: 'On it', ...bot })],
    ['resolve_comment', (t) => ({ canvas_id: t.canvasId, comment_id: t.commentId, ...bot })],
    ['get_feedback', (t) => ({ canvas_id: t.canvasId, ...bot })],
    ['report_issue', (t) => ({ category: 'bug', message: 'x', canvas_id: t.canvasId, ...bot })],
    ['share_feedback', (t) => ({ category: 'idea', message: 'x', canvas_id: t.canvasId, ...bot })],
    [
      'set_canvas_pages',
      (t) => ({
        canvas_id: t.canvasId,
        expectedPages: t.pages,
        pages: t.pages.map((p) => ({ ...p, name: 'Renamed' })),
        ...bot,
      }),
    ],
    ['create_canvas_page', (t) => ({ canvas_id: t.canvasId, name: 'Second', ...bot })],
    ['set_page_background', (t) => ({ canvas_id: t.canvasId, color: '#111111', ...bot })],
    ['get_prototype', (t) => ({ canvas_id: t.canvasId, ...bot })],
    ['set_prototype_start', (t) => ({ canvas_id: t.canvasId, frame_id: t.frameId, ...bot })],
    ['create_frame', (t) => ({ canvas_id: t.canvasId, name: 'New', html: '<p>x</p>', ...bot })],
    ['upload_asset', (t) => ({ canvas_id: t.canvasId, local_file: true, ...bot })],
    ['generate_image', (t) => ({ canvas_id: t.canvasId, prompt: 'a cat', ...bot })],
    ['import_webpage', (t) => ({ canvas_id: t.canvasId, url: 'example.com', ...bot })],
    ['get_frame', (t) => ({ frame_id: t.frameId, ...bot })],
    ['set_frame_html', (t) => ({ frame_id: t.frameId, html: '<p>x</p>', version: t.frameVersion, ...bot })],
    [
      'append_frame_html',
      (t) => ({ frame_id: t.frameId, html_chunk: '<p>x</p>', start: true, version: t.frameVersion, ...bot }),
    ],
    ['edit_frame_html', (t) => ({ frame_id: t.frameId, old_str: 'second', new_str: 'edited', ...bot })],
    ['update_frame', (t) => ({ frame_id: t.frameId, name: 'Renamed', ...bot })],
    ['export_frame', (t) => ({ frame_id: t.frameId })],
    ['export_frame', (t) => ({ frame_id: t.frameId, format: 'pdf' })],
    ['get_frame_screenshot', (t) => ({ frame_id: t.frameId, ...bot })],
    ['list_frame_versions', (t) => ({ frame_id: t.frameId, ...bot })],
    ['restore_frame_version', (t) => ({ frame_id: t.frameId, version_id: t.versionId, ...bot })],
    ['delete_frame', (t) => ({ frame_id: t.frameId, ...bot })],
    ['set_frame_approval', (t) => ({ frame_id: t.frameId, status: 'draft', ...bot })],
    ['export_layer', (t) => ({ frame_id: t.frameId, element_id: 'abc123' })],
    ['upload_font', (t) => ({ canvas_id: t.canvasId, source_url: 'https://example.com/a.ttf', ...bot })],
    ['list_components', (t) => ({ canvas_id: t.canvasId, libraries: true })],
    ['get_component', (t) => ({ canvas_id: t.canvasId, component: 'Button' })],
    ['get_component_preview', (t) => ({ canvas_id: t.canvasId, component: 'Button' })],
    ['create_component', (t) => ({ canvas_id: t.canvasId, name: 'Chip', html: '<span>x</span>', ...bot })],
    [
      'create_components',
      (t) => ({ canvas_id: t.canvasId, components: [{ name: 'Chip', html: '<span>x</span>' }], ...bot }),
    ],
    ['update_component', (t) => ({ canvas_id: t.canvasId, component: 'Button', name: 'Renamed', ...bot })],
    ['insert_instance', (t) => ({ canvas_id: t.canvasId, frame_id: t.frameId, component: 'Button', ...bot })],
    [
      'update_instances',
      (t) => ({ canvas_id: t.canvasId, frame_id: t.frameId, instances: [{ instance_id: 'x' }], ...bot }),
    ],
    ['delete_component', (t) => ({ canvas_id: t.canvasId, component: 'Button', ...bot })],
    ['restore_component', (t) => ({ canvas_id: t.canvasId, component: 'Gone', ...bot })],
    ['restore_component_version', (t) => ({ canvas_id: t.canvasId, component: 'Button', rev: 1, ...bot })],
    ['import_component', (t) => ({ canvas_id: t.canvasId, source_canvas_id: a.canvasId, component: 'Button', ...bot })],
    ['sync_component', (t) => ({ canvas_id: t.canvasId, ...bot })],
    ['publish_library', (t) => ({ canvas_id: t.canvasId, dry_run: true, ...bot })],
    ['update_library_everywhere', (t) => ({ canvas_id: t.canvasId, dry_run: true, ...bot })],
    ['update_canvas', (t) => ({ canvas_id: t.canvasId, name: 'Renamed canvas', ...bot })],
    ['set_canvas_thumbnail', (t) => ({ canvas_id: t.canvasId, frame_id: t.frameId, ...bot })],
    ['duplicate_canvas', (t) => ({ canvas_id: t.canvasId })],
    ['move_canvas', (t) => ({ canvas_id: t.canvasId, folder_id: null })],
    ['delete_canvas', (t) => ({ canvas_id: t.canvasId, name: 'Not its name' })],
    [
      'create_webhook',
      (t) => ({ canvas_id: t.canvasId, url: 'https://8.8.8.8/doop-hook', events: ['comment.created'], ...bot }),
    ],
    ['list_webhooks', (t) => ({ canvas_id: t.canvasId, ...bot })],
    ['test_webhook', (t) => ({ canvas_id: t.canvasId, webhook_id: 'none', ...bot })],
    ['delete_webhook', (t) => ({ canvas_id: t.canvasId, webhook_id: 'none', ...bot })],
    ['inspect_frame', (t) => ({ frame_id: t.frameId, ...bot })],
    ['take_repo_cards', (t) => ({ canvas_id: t.canvasId, ...bot })],
    ['read_repo_files', (t) => ({ canvas_id: t.canvasId, card_id: 'card-x', paths: ['README.md'], ...bot })],
    ['finish_repo_card', (t) => ({ canvas_id: t.canvasId, card_id: 'card-x', failed_reason: 'no', ...bot })],
  ]
  /* the Storybook tools are an extension's: a limited key is never given them (see the extension
     describe below), so they have no row to run against another workspace's canvas */
  const extensionToolsTakingACanvas = ['list_storybook_components', 'import_storybook', 'sync_storybook']
  const madeUp: Target = {
    canvasId: 'zz-no-canvas',
    frameId: 'zz-no-frame',
    frameVersion: '0',
    commentId: 'zz-no-comment',
    versionId: 'zz-no-version',
    pages: [{ id: 'zz-no-page', name: 'No page' }],
  }
  const masked = (text: string, t: Target) =>
    t.pages
      .reduce((out, p) => out.replaceAll(p.id, '<page>'), text)
      .replaceAll(t.canvasId, '<canvas>')
      .replaceAll(t.frameId, '<frame>')
      .replaceAll(t.commentId, '<comment>')
      .replaceAll(t.versionId, '<version>')

  /* tools whose canvas_id is optional and only lets human feedback reach the agent */
  const optionalCanvasCalls: [string, Record<string, unknown>][] = [
    ['search_inspiration', { query: 'saas landing page' }],
    ['search_images', { query: 'office' }],
    ['list_backgrounds', { count: 1 }],
    ['search_icons', { query: 'arrow right', limit: 1 }],
    ['search_logos', { query: 'example.com', count: 1 }],
  ]

  /* a comment key refuses a tool outside COMMENT_SCOPE_TOOLS before its handler
     runs, the same for every id, so only the tools it may call say anything
     about the limit */
  const rowsFor = (scope: string) =>
    toolCalls
      .map(([tool, args], i) => [`${tool} #${i}`, tool, args] as const)
      .filter(([, tool]) => scope === 'full' || COMMENT_SCOPE_TOOLS.has(tool))

  describe.each([
    ['full', () => limitedFull],
    ['comment', () => limitedComment],
  ])('with %s scope', (scope, key) => {
    it.each(rowsFor(scope))(
      '%s answers a canvas in another workspace as it answers a made-up id',
      async (_label, tool, args) => {
        const outside = await callTool(key(), tool, args(b))
        const missing = await callTool(key(), tool, args(madeUp))
        expect(outside.isError).toBe(true)
        expect(masked(outside.text, b)).toBe(masked(missing.text, madeUp))
      },
    )

    it.each([
      ['personal', () => personal],
      ['shared by link', () => linked],
    ])('answers a %s canvas as it answers a made-up id', async (_label, target) => {
      for (const [tool, args] of toolCalls.filter(([tool]) => tool === 'get_canvas' || tool === 'get_frame')) {
        const outside = await callTool(key(), tool, args(target()))
        const missing = await callTool(key(), tool, args(madeUp))
        expect(masked(outside.text, target())).toBe(masked(missing.text, madeUp))
      }
    })

    /* none of these is a comment-scope tool: that key's refusal of them is
       asserted below, and says nothing about the limit */
    if (scope === 'full')
      it.each(optionalCanvasCalls)(
        '%s with a canvas in another workspace answers as with a made-up id',
        async (tool, args) => {
          const outside = await callTool(key(), tool, { ...args, canvas_id: b.canvasId, ...seeder })
          const missing = await callTool(key(), tool, { ...args, canvas_id: madeUp.canvasId, ...seeder })
          expect(outside.isError).toBe(false)
          expect(outside.text).not.toContain('HUMAN FEEDBACK')
          expect(masked(outside.text, b)).toBe(masked(missing.text, madeUp))
        },
      )
  })

  it('has comment-scope rows to run, and a comment key refuses every other tool as outside its scope', async () => {
    expect(rowsFor('comment').length).toBeGreaterThan(0)
    expect(rowsFor('comment').length).toBeLessThan(rowsFor('full').length)
    const others = [
      ...toolCalls.filter(([tool]) => !COMMENT_SCOPE_TOOLS.has(tool)).map(([tool, args]) => [tool, args(a)] as const),
      ...optionalCanvasCalls.map(([tool, args]) => [tool, { ...args, canvas_id: a.canvasId, ...bot }] as const),
    ]
    expect(others.length).toBeGreaterThan(0)
    for (const [tool, args] of others) {
      const res = await callTool(limitedComment, tool, args)
      expect(res.isError, tool).toBe(true)
      expect(res.text, tool).toContain('limited to reading and comments')
    }
  }, 30_000)

  /* calls that cannot finish inside the test rig (no image model, no network,
     no Chrome, no published library): on a canvas the key reaches they still answer something other
     than a missing canvas, which is as far as the control can go */
  const needsOutsideWorld = (tool: string, args: Record<string, unknown>) =>
    [
      'generate_image',
      'import_webpage',
      'get_frame_screenshot',
      'get_component_preview',
      'export_layer',
      'upload_font',
      'update_library_everywhere',
      'inspect_frame',
      'read_repo_files',
      'finish_repo_card',
      /* there is no webhook to ping or remove on a fresh canvas */
      'test_webhook',
      'delete_webhook',
      /* a wrong name deletes nothing, so the control stops at the name check */
      'delete_canvas',
    ].includes(tool) || args.format === 'pdf'

  /* what each of those answers when it gets past the access check but cannot finish here; any other
     failure (a scope refusal, a missing canvas, a bad argument) is a control gone red for the wrong reason */
  const reachedButUnfinished: Record<string, RegExp> = {
    generate_image: /image generation is not available/,
    import_webpage: /No Chrome\/Chromium found|fetch failed/,
    get_frame_screenshot: /No Chrome\/Chromium found/,
    get_component_preview: /No Chrome\/Chromium found/,
    inspect_frame: /No Chrome\/Chromium found/,
    export_frame: /PDF export is unavailable/,
    export_layer: /no element in frame \S+ carries data-doop-id/,
    upload_font: /fetch failed/,
    update_library_everywhere: /has not published a library/,
    test_webhook: /no webhook none on canvas/,
    delete_webhook: /no webhook none on canvas/,
    /* the wrong-name refusal only: the owner-or-admin refusal also says nothing was deleted, and a
       control refused for permission has not reached the name check */
    delete_canvas: /is named ".*", not "Not its name"\. Nothing was deleted/,
    read_repo_files: /you hold no open repo import card/,
    finish_repo_card: /you hold no open repo import card/,
  }
  const expectReached = (tool: string, call: Record<string, unknown>, inside: { isError: boolean; text: string }) => {
    expect(inside.text, tool).not.toContain('limited to reading and comments')
    if (!needsOutsideWorld(tool, call)) return expect(inside, inside.text).toMatchObject({ isError: false })
    if (inside.isError) expect(inside.text, tool).toMatch(reachedButUnfinished[tool]!)
  }

  it.each(toolCalls.map(([tool, args], i) => [`${tool} #${i}`, tool, args] as const))(
    'positive control: %s with valid arguments works on a canvas in its workspace',
    async (_label, tool, args) => {
      /* a canvas of its own, since several tools change the pages, frames and versions the others read */
      const own = await withToolInputs(owner, unlimited, await seedCanvas(owner, `Control ${tool}`, wsA))
      const call = args(own)
      const inside = await callTool(limitedFull, tool, call)
      const missing = await callTool(limitedFull, tool, args(madeUp))
      expect(masked(inside.text, own)).not.toBe(masked(missing.text, madeUp))
      expectReached(tool, call, inside)
    },
    /* seeds a canvas (about ten requests) and some rows drive Chromium or the network */
    30_000,
  )

  /* the read-only tools COMMENT_SCOPE_TOOLS lets a comment key call, named here so shrinking the set fails this */
  it.each([
    'inspect_frame',
    'export_frame',
    'export_layer',
    'list_components',
    'get_component',
    'get_component_preview',
  ])(
    'positive control: a comment key calls %s on a canvas in its workspace',
    async (tool) => {
      const own = await withToolInputs(owner, unlimited, await seedCanvas(owner, `Comment control ${tool}`, wsA))
      const call = toolCalls.find(([name]) => name === tool)![1](own)
      const inside = await callTool(limitedComment, tool, call)
      const missing = await callTool(limitedComment, tool, toolCalls.find(([name]) => name === tool)![1](madeUp))
      expect(masked(inside.text, own)).not.toBe(masked(missing.text, madeUp))
      expectReached(tool, call, inside)
    },
    30_000,
  )

  /* a value only STUB_UPSTREAMS produces, so a preload that failed to load (the
     tools then answer from the live web) fails here; list_backgrounds is local
     and carries none */
  const stubMarkers: Record<string, string | null> = {
    search_inspiration: 'Stub Site',
    search_images: 'images.pexels.com/l.jpg',
    list_backgrounds: null,
    search_icons: 'stub:arrow-right',
    search_logos: 'stub:arrow-right',
  }

  it.each(optionalCanvasCalls)(
    'announces feedback on a canvas it may reach, so the %s probe can tell',
    async (tool, args) => {
      const res = await callTool(unlimited, tool, { ...args, canvas_id: b.canvasId, ...seeder })
      expect(res.isError, res.text).toBe(false)
      expect(res.text).toContain('HUMAN FEEDBACK')
      const marker = stubMarkers[tool]
      if (marker) expect(res.text, `${tool} should answer from the stubbed upstream`).toContain(marker)
    },
  )

  it('has a stub marker entry for every optional-canvas tool', () => {
    expect(Object.keys(stubMarkers).sort()).toEqual(optionalCanvasCalls.map(([tool]) => tool).sort())
  })

  /* a canvas the key may reach, carrying an id that belongs to B */
  const crossIdCalls: [string, (t: Target) => Record<string, unknown>][] = [
    ['reply_to_comment', toolCalls.find(([t]) => t === 'reply_to_comment')![1]],
    ['resolve_comment', toolCalls.find(([t]) => t === 'resolve_comment')![1]],
    ['get_comments', (t) => ({ canvas_id: t.canvasId, frame_id: t.frameId })],
    ['set_prototype_start', (t) => ({ canvas_id: t.canvasId, frame_id: t.frameId, ...bot })],
    ['export_frame', (t) => ({ frame_id: a.frameId, frame_ids: [t.frameId], format: 'pdf' })],
  ]
  it.each([
    ['full', () => limitedFull],
    ['comment', () => limitedComment],
  ])(
    'answers a comment or frame from another workspace on its own canvas as a made-up id (%s scope)',
    async (scope, key) => {
      const onA = (t: Target) => ({ ...t, canvasId: a.canvasId })
      for (const [tool, args] of crossIdCalls.filter(([tool]) => scope === 'full' || COMMENT_SCOPE_TOOLS.has(tool))) {
        const outside = await callTool(key(), tool, args(onA(b)))
        const missing = await callTool(key(), tool, args(onA(madeUp)))
        expect(outside.isError).toBe(true)
        expect(masked(outside.text, b)).toBe(masked(missing.text, madeUp))
      }
    },
    30_000,
  )

  /* B holds the seeded Button component, so it is a library candidate for A */
  it('leaves a canvas outside its limit out of the libraries list_components offers', async () => {
    const listFor = (key: string) => callTool(key, 'list_components', { canvas_id: a.canvasId, libraries: true })
    const open = await listFor(unlimited)
    expect(open.isError, open.text).toBe(false)
    expect(open.text).toContain(b.canvasId)
    const limited = await listFor(limitedFull)
    expect(limited.isError, limited.text).toBe(false)
    expect(limited.text).not.toContain(b.canvasId)
    expect(limited.text).not.toContain('In B')
  })

  it('answers import_component from a canvas outside its limit as from a made-up one', async () => {
    const call = (source: string) =>
      callTool(limitedFull, 'import_component', {
        canvas_id: a.canvasId,
        source_canvas_id: source,
        component: 'Button',
        ...bot,
      })
    const outside = await call(b.canvasId)
    const missing = await call(madeUp.canvasId)
    expect(outside.isError).toBe(true)
    expect(outside.text.replaceAll(b.canvasId, '<canvas>')).toBe(missing.text.replaceAll(madeUp.canvasId, '<canvas>'))
    /* import_component's positive control imports from a readable canvas under this same key, so this refusal is the limit's */
  })

  it('leaves no trace on a canvas outside its limit', async () => {
    const framesOfB = async () =>
      (
        (await (await owner.get(`/api/canvases/${b.canvasId}`)).json()) as {
          frames: { id: string; name: string }[]
        }
      ).frames.map((f) => [f.id, f.name])
    /* the frames B was seeded with, components' mains included */
    const seededFrames = await framesOfB()
    expect(seededFrames).toContainEqual([b.frameId, 'In B frame'])
    /* try every tool on B first, so the check holds whatever ran before it */
    for (const key of [limitedFull, limitedComment]) {
      for (const [tool, args] of toolCalls) await callTool(key, tool, args(b))
      for (const [tool, args] of optionalCanvasCalls) {
        await callTool(key, tool, { ...args, canvas_id: b.canvasId, ...seeder })
      }
    }
    expect(await framesOfB()).toEqual(seededFrames)
    expect((await activeTask(b.canvasId, 'Seeder'))?.status).toBe('Seeded B')
    expect(await activeTask(b.canvasId, bot.agent_name)).toBeUndefined()
    const comments = await callTool(unlimited, 'get_comments', { canvas_id: b.canvasId })
    expect(comments.text).toContain('In B note')
    expect(comments.text).not.toContain('On it')
    expect(comments.text).not.toContain('resolvedBy')
    /* still unclaimed: the first agent that may act on B gets it */
    const feedback = await callTool(unlimited, 'get_feedback', { canvas_id: b.canvasId, agent_name: 'Seeder' })
    expect(feedback.text).toContain('warmer accent')
  }, 60_000)

  it('still reads and comments on a canvas in its workspace', async () => {
    for (const key of [limitedFull, limitedComment]) {
      expect((await callTool(key, 'get_canvas', { canvas_id: a.canvasId, ...bot })).text).toContain('In A frame')
      expect((await callTool(key, 'get_frame', { frame_id: a.frameId, ...bot })).isError).toBe(false)
      const comments = await callTool(key, 'get_comments', { canvas_id: a.canvasId })
      expect(comments.text).toContain('In A note')
    }
    const reply = await callTool(limitedComment, 'reply_to_comment', {
      canvas_id: a.canvasId,
      comment_id: a.commentId,
      text: 'Seen',
      ...bot,
    })
    expect(reply.isError).toBe(false)
  })

  it('keeps the comment-scope refusals for a limited comment key', async () => {
    const res = await callTool(limitedComment, 'create_frame', {
      canvas_id: a.canvasId,
      name: 'x',
      html: '<p>x</p>',
      ...bot,
    })
    expect(res.isError).toBe(true)
    expect(res.text).toContain('limited to reading and comments')
  })

  it('covers every tool that takes a canvas or frame id', async () => {
    const res = await fetch(`${server.base}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${unlimited}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    })
    const { result } = (await res.json()) as {
      result: { tools: { name: string; inputSchema: { properties?: Record<string, unknown> } }[] }
    }
    const takesId = result.tools
      .filter(({ inputSchema }) => ['canvas_id', 'frame_id'].some((id) => id in (inputSchema.properties ?? {})))
      .map((t) => t.name)
      .sort()
    const covered = new Set([
      ...[...toolCalls, ...optionalCanvasCalls].map(([tool]) => tool),
      ...extensionToolsTakingACanvas,
    ])
    expect(takesId).toEqual([...covered].sort())
  })

  it('leaves an unlimited key reaching every canvas it could before', async () => {
    for (const target of [a, b, personal, linked]) {
      const res = await callTool(unlimited, 'get_canvas', { canvas_id: target.canvasId, ...bot })
      expect(res.isError).toBe(false)
    }
  })
})

describe('create_canvas with a limited key', () => {
  const created = async (secret: string, args: Record<string, unknown>) => {
    const res = await callTool(secret, 'create_canvas', { name: 'Made by agent', ...args })
    if (res.isError) return res
    const { id } = JSON.parse(res.text) as { id: string }
    const canvas = await (await owner.get(`/api/canvases/${id}`)).json()
    return { ...res, workspaceId: canvas.workspaceId as string | undefined }
  }

  it('lands in the one workspace of a single-workspace key', async () => {
    const key = await mint({ name: 'create-a', workspaceIds: [wsA] })
    expect(await created(key, {})).toMatchObject({ isError: false, workspaceId: wsA })
    expect(await created(key, { workspace_id: wsA })).toMatchObject({ isError: false, workspaceId: wsA })
  })

  it('refuses a workspace outside the limit with the unknown-workspace answer', async () => {
    const key = await mint({ name: 'create-a-only', workspaceIds: [wsA] })
    const outside = await created(key, { workspace_id: wsB })
    const unknown = await created(key, { workspace_id: 'zz-no-workspace' })
    expect(outside.isError).toBe(true)
    expect(outside.text.replace(wsB, '<id>')).toBe(unknown.text.replace('zz-no-workspace', '<id>'))
  })

  it('needs workspace_id when the key spans several workspaces, and never makes a personal canvas', async () => {
    const key = await mint({ name: 'create-ab', workspaceIds: [wsA, wsB] })
    const res = await created(key, {})
    expect(res.isError).toBe(true)
    expect(res.text).toContain('workspace_id')
    expect(await created(key, { workspace_id: wsB })).toMatchObject({ isError: false, workspaceId: wsB })
  })

  describe('after the owner leaves one of its workspaces', () => {
    let wsShared: string
    let ownerId: string
    const keyNamed = async (name: string) =>
      ((await (await owner.get('/api/agent-keys')).json()) as { name: string; workspaces: unknown }[]).find(
        (k) => k.name === name,
      )

    beforeAll(async () => {
      ownerId = (await (await owner.get('/api/me')).json()).id
      wsShared = (await (await stranger.post('/api/workspaces', { name: 'Shared' })).json()).id
      const added = await stranger.post(`/api/workspaces/${wsShared}/members`, { email: 'limit-owner@test.dev' })
      expect(added.status).toBe(200)
    })

    it('lists and defaults to the one workspace it can still reach', async () => {
      const key = await mint({ name: 'a-and-shared', workspaceIds: [wsA, wsShared] })
      const onlyShared = await mint({ name: 'only-shared', workspaceIds: [wsShared] })
      expect((await stranger.delete(`/api/workspaces/${wsShared}/members/${ownerId}`)).status).toBe(200)

      expect((await keyNamed('a-and-shared'))?.workspaces).toEqual([{ id: wsA, name: 'Alpha' }])
      expect(await created(key, {})).toMatchObject({ isError: false, workspaceId: wsA })

      expect((await keyNamed('only-shared'))?.workspaces).toEqual([])
      const none = await created(onlyShared, {})
      expect(none.isError).toBe(true)
      expect(none.text).toMatch(/no longer available/)
      expect(none.text).not.toMatch(/:\s*$/)
    })
  })

  it('still makes a personal canvas for an unlimited key', async () => {
    const key = await mint({ name: 'create-anywhere' })
    expect(await created(key, {})).toMatchObject({ isError: false, workspaceId: undefined })
  })
})

describe('a limited key whose owner leaves a listed workspace', () => {
  /* the owner also holds an invite on the other workspace's canvas, so the
     canvas stays reachable to them: only the key's limit can keep it out */
  let wsShared: string
  let ownerId: string
  let inA: Awaited<ReturnType<typeof seedCanvas>>
  let inShared: Awaited<ReturnType<typeof seedCanvas>>
  let limited: string
  let unlimited: string

  const listed = async (secret: string) =>
    (JSON.parse((await callTool(secret, 'list_canvases', {})).text) as { name: string }[]).map((c) => c.name)

  beforeAll(async () => {
    ownerId = (await (await owner.get('/api/me')).json()).id
    wsShared = (await (await stranger.post('/api/workspaces', { name: 'Left later' })).json()).id
    expect((await stranger.post(`/api/workspaces/${wsShared}/members`, { email: 'limit-owner@test.dev' })).status).toBe(
      200,
    )
    inA = await seedCanvas(owner, 'Still in A', wsA)
    inShared = await seedCanvas(stranger, 'Left behind', wsShared)
    expect(
      (await stranger.post(`/api/canvases/${inShared.canvasId}/members`, { email: 'limit-owner@test.dev' })).status,
    ).toBe(200)
    limited = await mint({ name: 'a-and-left-later', workspaceIds: [wsA, wsShared] })
    unlimited = await mint({ name: 'all-left-later' })
  })

  it('loses that workspace’s canvases, and keeps the ones in a workspace it still belongs to', async () => {
    expect(await listed(limited)).toEqual(expect.arrayContaining(['Still in A', 'Left behind']))
    expect((await callTool(limited, 'get_canvas', { canvas_id: inShared.canvasId, agent_name: 'Bot' })).isError).toBe(
      false,
    )

    expect((await stranger.delete(`/api/workspaces/${wsShared}/members/${ownerId}`)).status).toBe(200)

    const names = await listed(limited)
    expect(names).toContain('Still in A')
    expect(names).not.toContain('Left behind')
    const gone = await callTool(limited, 'get_canvas', { canvas_id: inShared.canvasId, agent_name: 'Bot' })
    const missing = await callTool(limited, 'get_canvas', { canvas_id: 'zz-no-canvas', agent_name: 'Bot' })
    expect(gone.isError).toBe(true)
    expect(gone.text.replace(inShared.canvasId, '<id>')).toBe(missing.text.replace('zz-no-canvas', '<id>'))
    const frame = await callTool(limited, 'get_frame', { frame_id: inShared.frameId, agent_name: 'Bot' })
    expect(frame.isError).toBe(true)
    expect((await callTool(limited, 'get_canvas', { canvas_id: inA.canvasId, agent_name: 'Bot' })).isError).toBe(false)

    /* the owner still reaches it through the invite: the limit alone held it back */
    expect(await listed(unlimited)).toContain('Left behind')
    expect((await callTool(unlimited, 'get_canvas', { canvas_id: inShared.canvasId, agent_name: 'Bot' })).isError).toBe(
      false,
    )
  })
})

describe('a webhook a limited key creates', () => {
  it('stops hearing from its canvas once the canvas leaves the key’s workspaces', async () => {
    const seeded = await seedCanvas(owner, 'Hooked', wsA)
    const pageId = `${seeded.canvasId}:page1`
    const limitedPath = `/limit-hook/limited-${seeded.canvasId}`
    const controlPath = `/limit-hook/control-${seeded.canvasId}`
    const hook = (secret: string, path: string) =>
      callTool(secret, 'create_webhook', {
        canvas_id: seeded.canvasId,
        url: `https://8.8.4.4${path}`,
        events: ['comment.created'],
        agent_name: 'Bot',
      })
    expect((await hook(await mint({ name: 'hook-a', workspaceIds: [wsA] }), limitedPath)).isError).toBe(false)
    /* an unlimited key's hook on the same canvas: its delivery marks when the limited one's would have landed */
    expect((await hook(await mint({ name: 'hook-all' }), controlPath)).isError).toBe(false)
    const count = (path: string) => delivered.filter((p) => p === path).length

    await owner.post(`/api/canvases/${seeded.canvasId}/comments`, { pageId, x: 1, y: 1, text: 'inside A' })
    await vi.waitFor(() => expect([count(limitedPath), count(controlPath)]).toEqual([1, 1]), { timeout: 10_000 })

    expect((await owner.put(`/api/canvases/${seeded.canvasId}/workspace`, { workspaceId: null })).status).toBe(200)
    await owner.post(`/api/canvases/${seeded.canvasId}/comments`, { pageId, x: 2, y: 2, text: 'now personal' })
    await vi.waitFor(() => expect(count(controlPath)).toBe(2), { timeout: 10_000 })
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(count(limitedPath)).toBe(1)
  })
})

describe('extension tools under a workspace limit', () => {
  /* Linear and PostHog reach whatever the account connected, so a limited key loses them; Storybook's tools act on
     a canvas and check access to it themselves, so a limited key keeps them */
  const outsideTools = ['list_linear_issues', 'get_linear_issue', 'list_posthog_pages', 'get_page_insights']
  const storybookTools = ['list_storybook_components', 'import_storybook', 'sync_storybook']

  const rpc = async (secret: string, method: string, params?: Record<string, unknown>) => {
    const res = await fetch(`${server.base}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${secret}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    })
    return (await res.json()) as { result?: { tools?: { name: string }[] } }
  }
  const toolNames = async (secret: string) => ((await rpc(secret, 'tools/list')).result?.tools ?? []).map((t) => t.name)

  it('leaves the outside ones out of the guide for a limited key, and keeps Storybook’s', async () => {
    const guideFor = async (secret: string) =>
      (await callTool(secret, 'get_guide', { topic: 'doop-instructions' })).text
    const limited = await guideFor(await mint({ name: 'limited', workspaceIds: [wsA] }))
    expect(limited).not.toContain('list_linear_issues')
    expect(limited).toContain('list_storybook_components')
    expect(await guideFor(await mint({ name: 'all' }))).toContain('list_linear_issues')
    /* a read-and-comment key cannot call any extension tool, so its guide names none */
    const commenting = await guideFor(await mint({ name: 'comments', scope: 'comment' }))
    expect(commenting).not.toContain('list_storybook_components')
    expect(commenting).not.toContain('list_linear_issues')
  })

  it('leaves the outside ones out of tools/list for a limited key of either scope, and keeps Storybook’s', async () => {
    for (const body of [{ workspaceIds: [wsA] }, { scope: 'comment', workspaceIds: [wsA] }]) {
      const names = await toolNames(await mint({ name: 'limited', ...body }))
      expect(names).toContain('list_canvases')
      for (const tool of outsideTools) expect(names).not.toContain(tool)
      for (const tool of storybookTools) expect(names).toContain(tool)
    }
  })

  it('answers a call to one exactly as it answers a tool that does not exist', async () => {
    const limited = await mint({ name: 'limited', workspaceIds: [wsA] })
    const missing = await callTool(limited, 'no_such_tool', { id: 'ENG-1' })
    expect(missing.isError).toBe(true)
    expect(missing.text).toContain('not found')
    for (const tool of outsideTools) {
      const call = await callTool(limited, tool, { id: 'ENG-1' })
      expect(call.isError).toBe(true)
      expect(call.text.replace(tool, '<tool>')).toBe(missing.text.replace('no_such_tool', '<tool>'))
    }
  })

  /* a host the server's address check refuses before any lookup, so "no Storybook index" never rests on the network
     (the importer reads through undici with pinned DNS, which the preloaded fetch stub cannot reach) */
  const UNREACHABLE_STORYBOOK = 'https://storybook.internal'

  it('answers a Storybook call on a canvas outside the limit as a made-up canvas', async () => {
    const limited = await mint({ name: 'limited', workspaceIds: [wsA] })
    const outside = await seedCanvas(owner, 'Storybook outside', wsB)
    const calls: [string, Record<string, unknown>][] = [
      ['list_storybook_components', { url: UNREACHABLE_STORYBOOK }],
      ['import_storybook', { url: UNREACHABLE_STORYBOOK, components: ['Components/Button'] }],
      ['sync_storybook', {}],
    ]
    for (const [tool, args] of calls) {
      const refused = await callTool(limited, tool, { canvas_id: outside.canvasId, agent_name: 'Limit Bot', ...args })
      const missing = await callTool(limited, tool, { canvas_id: 'no-such-canvas', agent_name: 'Limit Bot', ...args })
      expect(refused.isError, tool).toBe(true)
      expect(refused.text, tool).toContain('no canvas with id')
      expect(refused.text.replace(outside.canvasId, '<id>'), tool).toBe(missing.text.replace('no-such-canvas', '<id>'))
    }
    /* control: on a canvas inside the limit the same call gets past the access check, so the equality above
       is the limit's doing and not a failure every call shares */
    const own = await seedCanvas(owner, 'Storybook inside', wsA)
    const listed = await callTool(limited, 'list_storybook_components', {
      canvas_id: own.canvasId,
      url: UNREACHABLE_STORYBOOK,
      agent_name: 'Limit Bot',
    })
    expect(listed.isError).toBe(true)
    expect(listed.text).toContain('no Storybook index')
    const imported = await callTool(limited, 'import_storybook', {
      canvas_id: own.canvasId,
      url: UNREACHABLE_STORYBOOK,
      components: ['Components/Button'],
      agent_name: 'Limit Bot',
    })
    expect(imported.text).toContain('no Storybook index')
    const bare = await seedCanvas(owner, 'Storybook sync inside', wsA)
    const synced = await callTool(limited, 'sync_storybook', { canvas_id: bare.canvasId, agent_name: 'Limit Bot' })
    expect(synced.text).toContain('imports from no Storybook yet')
  })

  it('refuses a comment-scoped limited key every Storybook tool as outside its scope, inside its workspace too', async () => {
    const limitedComment = await mint({ name: 'limited-comment', scope: 'comment', workspaceIds: [wsA] })
    const own = await seedCanvas(owner, 'Storybook comment scope', wsA)
    for (const tool of storybookTools) {
      const res = await callTool(limitedComment, tool, {
        canvas_id: own.canvasId,
        url: UNREACHABLE_STORYBOOK,
        components: ['Components/Button'],
        agent_name: 'Limit Bot',
      })
      expect(res.isError, tool).toBe(true)
      expect(res.text, tool).toContain('limited to reading and comments')
    }
    const sources = await owner.get(`/api/canvases/${own.canvasId}/storybook/sources`)
    expect(((await sources.json()) as { sources: unknown[] }).sources).toEqual([])
  })

  it('keeps them for an unlimited key', async () => {
    const names = await toolNames(await mint({ name: 'all' }))
    for (const tool of [...outsideTools, ...storybookTools]) expect(names).toContain(tool)
  })
})

/* the account above has used up its agent keys, so what follows has an account and two workspaces of its own */
describe('workspace folders and moves under a limited key', () => {
  let owner: Client
  let wsA: string
  let wsB: string
  const mint = async (body: Record<string, unknown>) =>
    ((await (await owner.post('/api/agent-keys', body)).json()) as { secret: string }).secret

  beforeAll(async () => {
    owner = await new Client(server).signUp('folder-owner@test.dev', 'Folder Owner')
    wsA = (await (await owner.post('/api/workspaces', { name: 'Folders Alpha' })).json()).id
    wsB = (await (await owner.post('/api/workspaces', { name: 'Folders Beta' })).json()).id
  }, 30_000)

  describe('the folder tools under a workspace limit', () => {
    const bot = { agent_name: 'Folder Bot' }
    const noWorkspace = 'zz-no-workspace'
    const noFolder = 'zz-no-folder'
    let limited: string
    let limitedComment: string
    let unlimited: string
    let inA: string
    let inB: string

    const folderOf = async (secret: string, name: string, workspace: string) => {
      const made = await callTool(secret, 'create_folder', { name, workspace_id: workspace })
      expect(made.isError, made.text).toBe(false)
      return (JSON.parse(made.text) as { id: string }).id
    }
    const folderNames = async (secret: string, args: Record<string, unknown> = {}) =>
      (JSON.parse((await callTool(secret, 'list_folders', args)).text) as { name: string }[]).map((f) => f.name)
    /** a refusal with the ids it names masked, so two ids compare as one */
    const said = (res: { isError: boolean; text: string }, ...ids: string[]) =>
      ids.reduce((text, id, i) => text.replaceAll(id, `<id${i}>`), res.text)

    beforeAll(async () => {
      limited = await mint({ name: 'folders-a', workspaceIds: [wsA] })
      limitedComment = await mint({ name: 'folders-a-comment', scope: 'comment', workspaceIds: [wsA] })
      unlimited = await mint({ name: 'folders-all' })
      inA = await folderOf(unlimited, 'Folder in A', wsA)
      inB = await folderOf(unlimited, 'Folder in B', wsB)
    }, 30_000)

    it('answers create_folder in another workspace as it answers an unknown workspace', async () => {
      const outside = await callTool(limited, 'create_folder', { name: 'Sneaky', workspace_id: wsB })
      const missing = await callTool(limited, 'create_folder', { name: 'Sneaky', workspace_id: noWorkspace })
      expect(outside.isError).toBe(true)
      expect(said(outside, wsB)).toBe(said(missing, noWorkspace))
      expect(outside.text).toContain(`no workspace with id ${wsB}`)
      expect(await folderNames(unlimited, { workspace_id: wsB })).not.toContain('Sneaky')
    })

    it('lists only its workspaces’ folders, and answers another workspace as it answers an unknown one', async () => {
      const all = await folderNames(limited)
      expect(all).toContain('Folder in A')
      expect(all).not.toContain('Folder in B')
      const outside = await callTool(limited, 'list_folders', { workspace_id: wsB })
      const missing = await callTool(limited, 'list_folders', { workspace_id: noWorkspace })
      expect(outside).toEqual(missing)
      expect(await folderNames(unlimited, { workspace_id: wsB })).toContain('Folder in B')
    })

    it('answers update_folder and delete_folder on another workspace’s folder as on an unknown folder', async () => {
      const rename = (folder_id: string) => callTool(limited, 'update_folder', { folder_id, name: 'Taken over' })
      const remove = (folder_id: string) => callTool(limited, 'delete_folder', { folder_id })
      for (const call of [rename, remove]) {
        const outside = await call(inB)
        const missing = await call(noFolder)
        expect(outside.isError).toBe(true)
        expect(said(outside, inB)).toBe(said(missing, noFolder))
      }
      expect(await folderNames(unlimited, { workspace_id: wsB })).toContain('Folder in B')
    })

    it.each([
      [
        'a parent in another workspace under its own workspace',
        () => [
          { parent_id: inB, workspace_id: wsA },
          { parent_id: noFolder, workspace_id: wsA },
        ],
      ],
      [
        'a parent in its workspace under another workspace',
        () => [
          { parent_id: inA, workspace_id: wsB },
          { parent_id: inA, workspace_id: noWorkspace },
        ],
      ],
      ['a parent in another workspace with no workspace named', () => [{ parent_id: inB }, { parent_id: noFolder }]],
    ])('refuses create_folder with %s as it refuses made-up ids', async (_label, args) => {
      const [call, madeUp] = args()
      const outside = await callTool(limited, 'create_folder', { name: 'Mixed', ...call })
      const missing = await callTool(limited, 'create_folder', { name: 'Mixed', ...madeUp })
      expect(outside.isError).toBe(true)
      expect(said(outside, inB, wsB)).toBe(said(missing, noFolder, noWorkspace))
      expect(await folderNames(unlimited)).not.toContain('Mixed')
    })

    it('answers create_canvas into a folder of another workspace as into an unknown folder', async () => {
      const make = (folder_id: string) =>
        callTool(limited, 'create_canvas', { name: 'Sneaky canvas', workspace_id: wsA, folder_id, ...bot })
      const outside = await make(inB)
      const missing = await make(noFolder)
      expect(outside.isError).toBe(true)
      expect(said(outside, inB)).toBe(said(missing, noFolder))
    })

    it('move_canvas accepts only folders of the key’s workspaces', async () => {
      const own = await seedCanvas(owner, 'Filed in A', wsA)
      const outside = await callTool(limited, 'move_canvas', { canvas_id: own.canvasId, folder_id: inB })
      const missing = await callTool(limited, 'move_canvas', { canvas_id: own.canvasId, folder_id: noFolder })
      expect(outside.isError).toBe(true)
      expect(said(outside, inB)).toBe(said(missing, noFolder))
      const inside = await callTool(limited, 'move_canvas', { canvas_id: own.canvasId, folder_id: inA })
      expect(inside.isError, inside.text).toBe(false)
    })

    it('move_canvas keeps a canvas in the key’s workspaces', async () => {
      const own = await seedCanvas(owner, 'Stays in A', wsA)
      const move = (secret: string, workspace_id: string | null) =>
        callTool(secret, 'move_canvas', { canvas_id: own.canvasId, workspace_id })
      const outside = await move(limited, wsB)
      const missing = await move(limited, noWorkspace)
      expect(outside.isError).toBe(true)
      expect(said(outside, wsB)).toBe(said(missing, noWorkspace))
      const personal = await move(limited, null)
      expect(personal.isError).toBe(true)
      expect(personal.text).toContain('cannot move a canvas to personal space')
      const canvas = async () => (await owner.get(`/api/canvases/${own.canvasId}`)).json()
      expect((await canvas()).workspaceId).toBe(wsA)
      const both = await mint({ name: 'folders-a-b', workspaceIds: [wsA, wsB] })
      const between = await move(both, wsB)
      expect(between.isError, between.text).toBe(false)
      expect((await canvas()).workspaceId).toBe(wsB)
    })

    it('duplicate_canvas copies only into the key’s workspaces', async () => {
      const own = await seedCanvas(owner, 'Copied in A', wsA)
      const beside = await callTool(limited, 'duplicate_canvas', { canvas_id: own.canvasId })
      expect(beside.isError, beside.text).toBe(false)
      expect(JSON.parse(beside.text)).toMatchObject({ workspace_id: wsA })

      /* invited to one canvas in a folder closed to them, the owner's own copy of it is a personal one */
      const host = await new Client(server).signUp('folder-host@test.dev', 'Folder Host')
      const wsHost = (await (await host.post('/api/workspaces', { name: 'Hosted' })).json()).id
      const added = await host.post(`/api/workspaces/${wsHost}/members`, { email: 'folder-owner@test.dev' })
      expect(added.status).toBe(200)
      const folder = await (await host.post(`/api/workspaces/${wsHost}/folders`, { name: 'Closed' })).json()
      const closed = await host.patch(`/api/workspaces/${wsHost}/folders/${folder.id}`, { access: 'none' })
      expect(closed.status).toBe(200)
      const made = await host.post('/api/canvases', { name: 'Hosted', workspaceId: wsHost, folderId: folder.id })
      const canvas_id = (await made.json()).id
      const invited = await host.post(`/api/canvases/${canvas_id}/members`, {
        email: 'folder-owner@test.dev',
        role: 'edit',
      })
      expect(invited.status).toBe(200)
      const names = async () =>
        ((await (await owner.get('/api/canvases')).json()) as { name: string }[]).map((c) => c.name)
      const refused = await callTool(await mint({ name: 'hosted', workspaceIds: [wsHost] }), 'duplicate_canvas', {
        canvas_id,
      })
      expect(refused.isError).toBe(true)
      expect(refused.text).toContain('works only in its workspaces')
      expect(await names()).not.toContain('Hosted copy')
      const open = await callTool(unlimited, 'duplicate_canvas', { canvas_id })
      expect(open.isError, open.text).toBe(false)
      expect(JSON.parse(open.text)).not.toHaveProperty('workspace_id')
    })

    it('still creates, lists, renames and deletes folders in its workspace, and creates and lists in every workspace with no limit', async () => {
      const made = await callTool(limited, 'create_folder', { name: 'Made by key', workspace_id: wsA })
      expect(made.isError, made.text).toBe(false)
      const id = (JSON.parse(made.text) as { id: string }).id
      const child = await callTool(limited, 'create_folder', { name: 'Child', parent_id: id })
      expect(child.isError, child.text).toBe(false)
      expect(await folderNames(limited, { workspace_id: wsA })).toEqual(
        expect.arrayContaining(['Made by key', 'Child']),
      )
      const renamed = await callTool(limited, 'update_folder', { folder_id: id, name: 'Renamed by key' })
      expect(renamed.isError, renamed.text).toBe(false)
      const childId = (JSON.parse(child.text) as { id: string }).id
      for (const folder_id of [childId, id]) {
        const gone = await callTool(limited, 'delete_folder', { folder_id })
        expect(gone.isError, gone.text).toBe(false)
      }
      const everywhere = await callTool(unlimited, 'create_folder', { name: 'Unlimited in B', workspace_id: wsB })
      expect(everywhere.isError, everywhere.text).toBe(false)
      expect(await folderNames(unlimited)).toEqual(expect.arrayContaining(['Folder in A', 'Folder in B']))
    })

    it('refuses a comment key every folder tool, inside its workspace and outside it', async () => {
      const own = await seedCanvas(owner, 'Comment key folders', wsA)
      const calls: [string, Record<string, unknown>][] = [
        ['list_folders', {}],
        ['list_folders', { workspace_id: wsB }],
        ['create_folder', { name: 'No', workspace_id: wsA }],
        ['create_folder', { name: 'No', workspace_id: wsB }],
        ['update_folder', { folder_id: inA, name: 'No' }],
        ['update_folder', { folder_id: inB, name: 'No' }],
        ['delete_folder', { folder_id: inA }],
        ['delete_folder', { folder_id: inB }],
        ['move_canvas', { canvas_id: own.canvasId, folder_id: inA }],
        ['move_canvas', { canvas_id: own.canvasId, workspace_id: wsB }],
        ['duplicate_canvas', { canvas_id: own.canvasId }],
        ['delete_canvas', { canvas_id: own.canvasId, name: 'Comment key folders' }],
        ['set_canvas_thumbnail', { canvas_id: own.canvasId, frame_id: own.frameId, ...bot }],
      ]
      for (const [tool, args] of calls) {
        const res = await callTool(limitedComment, tool, args)
        expect(res.isError, tool).toBe(true)
        expect(res.text, tool).toContain('limited to reading and comments')
      }
      expect(await folderNames(unlimited)).toEqual(expect.arrayContaining(['Folder in A', 'Folder in B']))
      expect((await callTool(unlimited, 'get_canvas', { canvas_id: own.canvasId, ...bot })).isError).toBe(false)
    })
  })

  describe('a canvas its owner moves between workspaces under a limited key', () => {
    it.each([
      ['another workspace', () => wsB],
      ['a personal space', () => null],
    ])('is lost to the key at once when moved to %s', async (_label, target) => {
      const key = await mint({ name: 'moves-a', workspaceIds: [wsA] })
      const own = await seedCanvas(owner, 'About to move', wsA)
      const call = (canvas_id: string) => callTool(key, 'get_canvas', { canvas_id, agent_name: 'Mover' })
      expect((await call(own.canvasId)).isError).toBe(false)
      const moved = await owner.put(`/api/canvases/${own.canvasId}/workspace`, { workspaceId: target() })
      expect(moved.status).toBe(200)
      const after = await call(own.canvasId)
      const missing = await call('zz-no-canvas')
      expect(after.isError).toBe(true)
      expect(after.text.replaceAll(own.canvasId, '<id>')).toBe(missing.text.replaceAll('zz-no-canvas', '<id>'))
      const listed = JSON.parse((await callTool(key, 'list_canvases', {})).text) as { id: string }[]
      expect(listed.map((c) => c.id)).not.toContain(own.canvasId)
      const write = await callTool(key, 'update_canvas', {
        canvas_id: own.canvasId,
        name: 'Taken',
        agent_name: 'Mover',
      })
      expect(write.isError).toBe(true)
    })

    it('stays with the key when moved to another workspace the key lists', async () => {
      const key = await mint({ name: 'moves-both', workspaceIds: [wsA, wsB] })
      const own = await seedCanvas(owner, 'Moves within', wsA)
      expect((await owner.put(`/api/canvases/${own.canvasId}/workspace`, { workspaceId: wsB })).status).toBe(200)
      const after = await callTool(key, 'get_canvas', { canvas_id: own.canvasId, agent_name: 'Mover' })
      expect(after.isError, after.text).toBe(false)
    })
  })
})
