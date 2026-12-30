# What this repository adds to upstream Doop

Behaviour notes, read on demand (not auto-imported). Each entry says how the feature works now: when a change
alters it, edit the entry in place rather than appending, and leave dates and PR numbers to git. Index of every
page: [INDEX.md](INDEX.md).

Where an entry here and another page disagree, this page is right.

## Access

- Invite links (`server/lib/inviteToken.ts`, `server/workspaces/routes/inviteLinks.ts`, `shared/inviteLinks.ts`): inviting an
  email with no account (`POST /api/workspaces/:id/members`, `POST /api/canvases/:id/members`) makes a
  pending invite with a single-use token, 7 days to live, stored as its sha256 only (workspace invites in
  `workspace_invites`, canvas invites in `canvas_invites`, migration 0099) and returns
  `${BETTER_AUTH_URL}/invite/<token>`. With a mailer the link goes by email alone (the inviter's response has no
  `link`), so opening it proves the address; a failed send answers 502 and withdraws only that request's change (a re-invite keeps the earlier invite). Without one the inviter
  gets the link once and holds it too, so it proves nothing: an account made that way stays unverified. An expired invite
  is not pending: listing, resolving or honouring invites deletes the expired rows first, so none is hidden
  from the people who manage them yet still honoured (workspace invites from before links have no expiry and stay). A canvas invite
  carries the role it gives (`canvas_invites.role`, migration 0099); one made before that column, or by an older
  version running on the newer database, gives view when this version accepts it, because its role was never saved
  (an invite an older version issues again keeps the role it had). Whoever may invite to a canvas (`canManageCanvas`:
  its owner, its workspace's admins) sees and cancels its pending invites. Adding an address that has an account by now
  ends its pending invite, so the old link cannot bring the person back after a removal. The public
  `/api/invite-links/:token` routes (`GET` for what the page shows, `POST …/accept` with a name and password,
  `POST …/join` for an account that already exists and is signed in as the invited address) answer one
  `invalid` (404) for an unknown, expired, used or revoked token; the other codes are `InviteLinkError` in
  `shared/inviteLinks.ts`. Accepting runs better-auth's own `signUpEmail`
  inside `withInviteSignup`, a per-request async-local bypass for that one address of the
  `SIGNUP_EMAIL_DOMAINS` check and the verification email in `server/accounts/auth.ts`; unless the user id it returns
  names a row it just made for the address (when verification is required, better-auth answers an existing
  address with a made-up one), the answer is 409 `account-exists` and nothing is honoured. With a mailer it then
  marks the address verified (the only place an invite makes an account verified); either way it signs the
  person in and only then spends this link's invite, no other (the member row
  and the invite's deletion in one transaction for both kinds), so a failed step leaves the link for
  `join`, which needs the session's address to equal the invite's. With a mailer it then joins the default
  workspace (after the invite, so the invite's role stands), as the verification hook would have. A second accept of a link already being accepted gets 409 `in-progress`, and the account that spent a
  link may `join` with it again and land, for as long as this process remembers it. Accept and join share a
  3-per-10-seconds budget per invited address (not per IP) like better-auth's sign-in. A token never
  reaches PostHog: `before_send` runs `src/lib/inviteRedaction.ts` over every event, replay included. The page is
  `src/pages/InviteAccept.tsx`, the link and its Copy button `InviteLinkNotice.tsx`. Tests:
  `inviteLinks.server.test.ts` (the mailer case reads the emailed link from `tests/smtpSink.ts`), `inviteLinksLifecycle.server.test.ts` (expiry and the attempt window on a shifted
  clock), `inviteToken.test.ts`, `inviteAccept.test.tsx`, `shareModalInvites.test.tsx`, `inviteRedaction.test.ts`.
- Workspace limits (`server/workspaces/workspaceLimit.ts`): an agent key (fixed at creation) and an account
  webhook (changeable, `null` lifts it) may carry `workspace_ids` (migration 0099; null is no
  limit, `[]` is refused by a CHECK). A canvas is inside a limit only when it lives in a listed
  workspace the owner still belongs to, so personal, invited and share-link canvases are outside
  every limit. Over /mcp the gate is `roleOn` in `createToolContext` (`server/agents/mcp/context.ts`; a `comment` key's tool
  allowlist, `COMMENT_SCOPE_TOOLS`, is in `server/agents/mcp/scope.ts`): an out-of-limit canvas has no
  role, so every tool answers it exactly as a made-up id. For a canvas id the role and the limit
  are read together from Postgres (`canvasRoleWithin`, `limitFilter` in `server/workspaces/access.ts`), so a
  canvas that was just moved is judged by where it is now; workspace ids named directly
  (`create_canvas`, `create_folder`, `list_folders`) are checked against Postgres workspace membership,
  and so is a webhook's limit at delivery.
  The folder tools (`server/agents/mcp/tools/folders.ts`, and `list_folders` in `server/agents/mcp/tools/canvases.ts`) and
  `create_canvas`'s `folder_id` take the limit too: a workspace or folder outside it answers as an
  unknown id. A `move_canvas` to personal space, or a `duplicate_canvas` whose copy would land outside
  the limit, is refused with the reason. Over /api/v1 (`allowed` in `server/agents/routes/agentApi.ts`, the same database read) a canvas outside the
  limit, or its frame, is a 404 `not_found`, and a read-and-comment key
  gets 403 `forbidden` on anything but a read; `list_canvases` lists only in-limit
  canvases and `create_canvas` defaults to the one workspace a key can still reach. A limited key
  gets no tools of an extension that reaches an account outside Doop (`reachesOutsideDoop`: Linear,
  Slack and PostHog read the whole account, which a workspace cannot bound): `registerExtensionTools`
  (`server/agents/mcp/tools/extensions.ts`) does not register them, so they are absent from `tools/list`
  and a call fails like any unknown tool. A limited hook
  hears only its workspaces' canvases, retries included. The API lists the limit as
  `workspaces` (id and name of each workspace the owner can still reach, `[]` when none is left,
  null for no limit); both create routes and the webhook PATCH refuse an unknown body field.
  Tests: `agentKeyWorkspaceLimit.server.test.ts`, the limit cases in `webhooks.test.ts` and `webhookRoutes.test.ts`, `workspaceLimitColumns.test.ts`.

## Lean mode

- Lean mode (`server/lib/lean.ts`, `DOOP_LEAN=1` or `true`, any case, surrounding whitespace ignored; any other value is off, and one that is neither an on nor an off spelling is named in a boot warning):
  Doop as a canvas for MCP agents. `leanGate`, mounted right after `/healthz`, sends the routes of
  the in-app Doop Agent and model accounts (custom agents `/api/agents` and custom providers
  included), the image-model pick (`/api/image-model`), billing (the Stripe webhook,
  `/api/billing`, workspace checkout / portal / sync / seats), Slack and Linear, automations, GitHub and
  Meta import, Community, the desktop connect relay, live activities, the local-agent and Gemini
  cloud MCP endpoints and the PostHog relay out of the router, so they answer Express's own 404.
  The code stays. `resident.onFeedback` returns early, so no resident run starts, and
  `residentMention` makes an @mention a plain comment (not queued, metered or refused);
  `commentNotifications.onCanvasEvent` queues no comment digest email, whatever a person's switch
  says, and Settings → Your account hides the Notifications card (`useLean()`); verification,
  password reset, invite and canvas-share emails are unchanged;
  the onboarding questionnaire never opens (`useOnboardingAsk`), and Your account hides the card that redoes it;
  `activeExtensions` keeps only the extensions marked `keptInLean`, which is the Storybook import: its canvas routes,
  MCP tools and guide line ([import-export.md](import-export.md)) work as with lean off. The other extensions lose their webhooks, workers, canvas routes (PostHog's
  `/api/canvases/:id/posthog`, also in the gate's path list so production answers 404), MCP tools (Linear's and
  PostHog's) and guide lines. `get_guide` (`doopGuide()` for the main guide, `guideFor` for the comments topic) and
  the `reply_to_comment` description read the same way: no in-app agent, board cards or metering, and @Doop comments are the MCP agents'.
  `POST /api/tasks/:id/feedback` stays open, unmetered, to carry human replies to MCP agents'
  tasks; `addTaskFeedback` addresses a reply to no resident role, so any MCP agent claims it. `generate_image` draws on the server's image keys only, never a connected model
  account (`payerAccounts`), and the boot log keeps its image-generation line so a missing key
  shows; with no usable server key the refusal names the operator, and a saved image-model pick is ignored. `billingEnabled()` is false, so workspace writes never wait on a plan and the plan
  pane and upgrade modal stay hidden; `stripeConfigured()` still lets a deleted workspace cancel a subscription already on file, and member changes sync its seats. `unlessLean` skips the automations scheduler,
  live-activity delivery, the queued-card pickup at boot and the boot log's Doop Agent and
  Stripe lines. The comment composer, thread and panel offer no @doop role chips or hints. The client reads `lean` from `GET /api/locale-config`
  (`initLocale` settles `src/lib/lean.ts`, `useLean()`, before the first render: at once from the
  value cached in `localStorage` (`doop-lean`) when a language is picked, refreshed from the answer,
  otherwise after the request, keeping the cached value when it gives none, or with none cached
  asking again in the background after 2s, 5s and 15s, stopping at the first answer) and hides the entry points to what the server refused: the Settings Doop Agent pane
  (`?pane=agent` falls back to General) and Show Prompt Box switch, the canvas `PromptBar` (the
  Agents tab's empty state points at MCP instead), the ⌘K palette's Ask agent row, the Workspace
  page's Agents pane (`workspacePanesFor`) and the home hero composer, the rail's Community /
  Automations / Integrations, the Components tab's Browse Community, the share dialog's community listing and the
  GitHub import card. The import picker keeps the website, the live app and the integrations marked `keptInLean`
  (Storybook). Tests: `lean.test.ts`, `leanHttp.server.test.ts`, `leanFlag.test.tsx`, `leanHides.test.tsx`,
  `leanPolish.test.tsx`, `leanPolishServer.test.ts`, `leanBilling.test.ts`, `leanImportPicker.test.tsx`, `optionalImport.test.tsx`, `leanTaskFeedback.test.ts`,
  `accountSettingsLean.test.tsx`, the lean cases in `commentNotifications.test.ts`.

## Fonts and assets

- Font weight and style on upload (`server/assets/fontFile.ts`): a weight class that is not a multiple of 100 falls back to a
  weight word in the subfamily name (Regular, Normal and Book name none); Italic or Oblique as a word of the subfamily
  or file name marks italic when the flags say normal. `upload_font` takes `weight` / `style` overrides on every input,
  and its result reports `weight_from` / `style_from` (file, name or override). The same file (byte for byte) uploaded
  again under another weight or style replaces its face.
- Font replacement (`shared/fonts.ts`, `server/canvas/actions/fonts.ts`): on the server `withFontFaces` rebuilds a frame's
  `<style data-doop-fonts>` block from the library (`rebuild`): the library is the source of truth for a family it still
  has, so a rule loading one of this server's uploads that the library no longer lists is dropped (replaced by name,
  covered by a library face of the same family, weight and style, or simply gone while the library holds another face of
  that family) and the library's own faces are written instead; a rule for a family the library no longer has at all, a
  font from another host and rules outside the block are never touched; the browser's pass only adds, so a stale library
  there cannot undo a swap. A replacing upload announces it (`server/assets/fontReplaced.ts`, a listener's failure is logged
  and never fails the upload) and `actions` rewrites the block in the frames that load the old file on the canvases
  using that library (loaded canvases at once; idle ones after the response, read only when a stored frame or
  component names the file), plus the component and published-library copies that carry the face, as annotation writes (no version, no undo
  step); the instance stylesheets inside those frames get the same in-place URL swap, never a rebuild from the
  definitions; so do the `<style data-doop-carried>` blocks a moved or pasted layer brings (`rewriteCarriedCss`; the
  rule keeps its family, `unicode-range` and `local()` sources, and takes the successor's weight and style; a family a
  paste renamed `<family>-<scope>` counts as its library family, in a component's CSS too), and the instance frames of a
  canvas that designs with another library but holds a copy of the component. Faces replaced before the swap existed, or
  removed from a library that keeps their family, are healed by `actions.repairStaleFaces`, run at every boot
  (`server/background.ts`): `persist.fontAssetsByCanvas` names, from `asset_refs`, the canvases whose frames load a font
  file their library lacks, `persist.styleBlocksLoading` cuts out the stylesheets that do, and
  `persist.componentFontSheets` reads the stored stylesheets of components with font rules, so a canvas is read only
  where healing would change something; their font blocks, carried and component stylesheets, the canvas's components
  (library copies included) and published copies (`repairPublishedFaces`) are rewritten as annotation writes, a failure
  is logged per canvas, and a second run changes nothing. A file another library's `fonts` row holds
  (`foreignFontAssetIds`: what a layer pasted from that library brought) is left as written; a file no row holds any
  more has no record of its library and is treated as this one's. A component or published rule is pointed at the new
  file in place, keeping its family and descriptors. A main's stylesheet is read with each rule loading an upload the
  library no longer lists pointed at the library's file for that face (`withLibraryFaceRules`, which `prepareMains`
  reaches through `faceRules` of the server's store in `server/canvas/components/components.ts`; hosted fonts and files on another host
  are left alone), so its next write files no revision. A canvas actor's store has no `faceRules`, so there the rules
  are derived as written. Tests:
  `fontRepair.server.test.ts`, `fontSwapFailures.test.ts`, `fontSwapIdle.server.test.ts`,
  `fontSwapScopes.server.test.ts`.
- Cross-origin assets: the asset route (`/a/`, `server/assets/routes/assets.ts`) sends `Access-Control-Allow-Origin: *` for
  fonts only, so sandboxed frames can load them while a frame cannot `fetch()` any other upload. In a frame an upload
  therefore displays as a plain `<img>` or `background` url() and fails in cors-mode uses such as an image loaded with
  `crossOrigin` or a CSS `mask`, `clip-path` or `shape-outside` url(); a plain `<img>` drawn onto a canvas taints it, so
  pixel reads and WebGL textures fail too. Tests: `assetCors.server.test.ts`.
- Image export of an upload on another origin (`src/lib/frameRaster.ts`): an upload (`/a/<id>.<ext>`) that frame HTML
  names on another origin (the server's `BETTER_AUTH_URL`, while the editor runs on an alias) is read from the page's
  own origin first (`localAssetCopy`), since only fonts are served cross-origin.

## Components

- Component class isolation (`shared/componentClasses.ts`, run by `prepareMains` in
  `shared/framePipeline.ts`): a frame's own `.sl` rule must not match the `sl` element inside a placed
  component. When a main is read into its definition, the classes its stylesheet styles, on the
  root and below it, are renamed `<name>__in-<componentId>` in the template, `css` and `rawCss` alike.
  A class the designer puts on a placed instance (`<doop-use class>`, or one the frame adds to the
  root) is not in the template and stays as written, so the frame places and sizes the instance with
  its own classes (the engine appends a `<doop-use>`'s classes after the root's, and `useMarkup`
  writes them back as `class`). A class override is stored whole against the revision it was read
  at; `reconcileInstance` carries it onto a newer one as what the instance changed
  (`rebasedClassOverrides`: added classes stay, removed ones stay gone, `card` and `card__in-<id>`
  are one class), so an upgrade never drops the root's renamed class. A parent's rule that
  ends at a nested component's root (`.plan .btn`) is read as naming that root's renamed class
  (`withNestedRootNames`, in `prepareMains` and the not-kept report), so it still reaches the nested
  instance. In the parent's own main frame the author's rule stays in natural names and so misses the
  nested root, which wears its renamed class there too: `prepareMains` writes a managed
  `<style data-doop-main-css="<parentId>">` block (`nestedRootRules`, `withMainCssBlock`; in
  `MANAGED_STYLE_ATTRS`, so never read back as the author's CSS) at the head of that frame, holding only
  the rules that end at a nested root, renamed and scoped to `[data-doop-component="<parentId>"]` (a
  nested rule such as `.plan { & .btn {} }` is kept alone under its scoped parent, and a block that
  carries an `@layer` first restates the sheet's layer order so the author's order stands). A
  whole-frame write drops the block once the frame no longer holds its main (moved or deleted, turned
  into an instance in a copied frame, a deleted component's removed main; `holdsMain` reads the
  attribute, never the block's scope); `get_frame` leaves it out, and the next write of the main frame
  puts it back. A save that renames a main's root class also returns a
  `root_class_renamed` note naming the frames whose own rule for a class the root already wore
  (old-guide placement, `.card { grid-column: span 2 }`) no longer reaches its instances, and where
  it belongs now (a class on `<doop-use class>`); a frame whose rule still styles its own elements
  with the class is told so, and to keep the rule and style the instance's class too; frames on
  pages not loaded cannot be read then, so the note counts them as not checked (and is given even
  when no loaded frame is named); a write run by a canvas actor gives no note; nothing is migrated. Classes a nested
  `<doop-use>` or instance root wears, classes the stylesheet never names (utilities), classes a script, style, inline `on*`
  handler or prototype attribute inside the template reads, and nested instances (their own
  component's) stay. The renamed names live in the definition and its instances only: a main in its
  frame wears natural names, which its frame's stylesheet styles. `prepareMains` strips this
  component's suffix from the main and the sheet before deriving (`withNaturalClasses`,
  `naturalCss`) and writes the main and the frame's own `<style>` blocks back that way
  (`withNaturalFrameStyles`; the component, detached-copy, token and font blocks, `MANAGED_STYLE_ATTRS`, keep their names; carried and imported ones are read as the definition reads them), and every write of a main from stored or agent text (`update_component`'s `html`,
  find/replace and `css`, restores, `writeNewMain`, library import) writes natural names, so either
  vocabulary derives the same definition and a re-save makes no new revision. `update_component`'s
  find/replace reads the template with natural names when the stored text has no match.
  It is the one derivation point: library snapshots, imports, `sync_component`,
  `update_library_everywhere` and detached copies (`withDetachedCss` keeps the renamed classes; its
  `__<id>` keyframe rewrite does not match the `__in-` suffix) all copy the renamed fields.
  Definitions saved earlier are migrated by the same path: the next write of their main frame derives
  the renamed template and css, a new revision that upgrades instances; until then they render as
  before. A propagation into the main's frame (`propagateIntoFrame`) counts as that write. After it,
  a frame's own rule on a component's inner class (`.hero .sl`) no longer reaches its instances. A
  library's consumers keep the old fields until the main is written, `publish_library` runs and
  each consumer pulls (`sync_component` or `update_library_everywhere`). Tests:
  `componentClassIsolation.server.test.ts`.
- Props on the instance root (`markRoot`, `variantAttrs` in `shared/componentEngine.ts`): an enum
  prop shows as `data-<name>="<option>"` and a boolean prop as a bare `data-<name>` while it is true
  (absent when false), so a component's CSS styles variants with `[data-<name>]`. An instance that
  does not override a boolean takes its default: a boolean a `data-doop-if` names defaults to true
  unless declared otherwise, and a declared boolean with no default and no condition renders absent.
  Both kinds are kept by `derivePropsAndSlots` when the template binds nothing to them, and their
  `data-<name>` selectors pass `extractComponentCss`. Editing an instance root's `data-<name>`
  records the override (presence is true, absence false), except that a root wearing none of its
  booleans' attributes (rendered before they were marked) records no false from the absence. A root
  that binds `data-<name>` itself (`data-doop-prop="data-<name>:<name>"`) keeps that binding in charge:
  an instance that sets the prop wears its value there (`"true"` / `"false"`, and `"true"` for a bare
  or `""` value), one that sets none keeps what the main wears, and an edit there is read as the
  value. A boolean is true unless `"false"`: `update_instances` stores `""` as `"true"`, while
  `<doop-use>` and insert keep the `""` and read it as true; `null` in `update_instances` clears a
  prop back to the main. A main stands for a default instance: `prepareMains` writes `data-<name>`
  on its root for each unbound boolean that defaults to on (`markMainBooleans`; `templateFromMain`
  strips it again, so it is never part of the template or a revision). A boolean made up from a
  `data-doop-if` condition is stored with `derived: true` and goes once no condition names it; one
  declared through `create_component` / `update_component` stays (`update_component` keeps `derived` on
  a boolean handed back unchanged in every field, so an unchanged list files no revision; restoring a
  revision and pulling an imported original read the flag from that revision or original, through the
  internal `derivedFrom`). A boolean assigned on the
  instance stays even when it reads the same as its default; one read off an edited root is pruned
  when it does (`""` and `"true"` alike, no default counts as false). Known gap:
  an edit that removes the only true boolean from an instance root reads as markup written before
  booleans were marked, so it records no false override. Tests: `booleanPropAttr.test.ts`, `booleanPropConsistency.test.ts`.

## Agent guidance

- Design base (`DESIGN_BASE`, `DESIGN_BASE_BRIEF` in `server/agents/guide.ts`): a style guide named `design-base` sets its
  canvas's look and replaces the agent guide's mood, exemplar and typeface advice there. The name is the whole mark, so
  `set_guidelines` or the Memory panel sets it, and a duplicated canvas keeps it. `get_guide` takes no canvas id and
  serves every canvas the same text, so the note goes out where the canvas is known: the `get_canvas` notes (full
  view, unless a Doop Agent reads the canvas as a reference), a second text block after the style guide in MCP's
  `get_guidelines`, the `set_guidelines` result that saves the base, and a Doop Agent run's kickoff, after the redesign
  strategy. A canvas without a design base gets none of them. Tests: `sharedToolHandlers.test.ts`,
  `residentChecks.test.ts`.
- Handing over a design: what the MCP server and the `doop` CLI tell an agent (the guide, the server instructions, tool
  descriptions, `reviewNudge` in `server/agents/mcp/responses.ts`, `cli/doop/primer.ts`) is to check its HTML against the
  review checkpoints and give whoever asked for the design its link. Screenshots, `inspect_frame` and exports render on
  the server, so a text here never makes one a routine step; upstream asks for a screenshot after every write, so a sync
  can bring that back. The Doop Agent still looks at what it changed (`server/agents/changeChecks.ts`): notes it shares with
  MCP name no picture tool for that. Tests, for the links only: `lazyFrameHtml.server.test.ts`,
  `sharedToolHandlers.test.ts`, `doopCli.server.test.ts`.

## Comments and typing

- The Comment tool a canvas opens on: canvases open in Comment mode, Escape keeps it (`toolAfterEscape`), and hidden pins
  still show under a Comment tool the person picked (not the one a canvas opens on) and for a thread that is open.
- Typed text on the canvas: a press on comment UI commits the text being typed, like a blur, but leaves the tool and the
  selection as they were.

## Rendering

- Browser warm-up (`warmUpRenderer` in `server/render/screenshot.ts`, called by `startBackgroundJobs`): a server with a local
  browser renders one small page as soon as it listens, so Chromium's files are in memory before the first real render.
  Without it, the first screenshot, inspection or fitted `update_frame` after each machine start, autostop wakes
  included, waits about 20 s while 200 to 350 MB come off a disk that smaller Fly machines limit to 16 MiB/s. A render
  that arrives during the warm-up shares the browser being launched and waits only for what is left. The idle timer
  closes the browser as usual; its files stay in the page cache while memory allows. `RENDER_WARM_UP` is on in
  production and off elsewhere, and a remote browser is skipped. A failed warm-up is only logged. Tests:
  `rendererWarmUp.server.test.ts`, `screenshotIdle.test.ts`.
- In the server, the shared browser is launched without puppeteer's signal handlers (`leaveSignalsToShutdown` in
  `server/render/screenshot.ts`, called by `installShutdown`), so SIGINT, SIGTERM and SIGHUP reach only `server/shutdown.ts`,
  which ignores a repeat while it is finishing. Puppeteer's own SIGINT handler exits at once, which would lose the
  writes still waiting. A process without `installShutdown` (a test worker, a script) keeps puppeteer's handlers, so a
  signal still closes its Chromium. Tests: `screenshotIdle.test.ts`, `rendererWarmUp.server.test.ts`,
  `shutdownSignals.server.test.ts`.
- A local Chromium shares the machine's CPU, so on a throttled machine it is slow, not stuck, and replacing it costs
  more CPU than the render that was waiting. `LOCAL_PATIENCE` in `server/render/screenshot.ts` gives it 60 s for each step of
  opening a page (15 s for a remote browser; puppeteer itself gives up on a new page's target after 30 s), 60 s for the
  health probe and 10 s to close a page before it is killed; a launch gets 90 s. A caller waiting for a frame image gets
  `RendererBusyError` after 25 s (`IMAGE_WAIT_MS` in `server/render/previews.ts`) while a render that has its page goes on into
  the image cache, so asking again joins it or finds it done; the web app's image exports and copies and `doop export`
  ask up to three times (`shared/fetchImage.ts`). A capture with `delay_ms` or `finish_animations: false` is
  kept only until a caller has it, and each `GET /api/frames/:id/screenshot.png` starts a render of its own.
  Keep `RENDER_CONCURRENCY` at 2 or more: a frame that embeds another frame's `/i/` image waits for a second render
  while holding its own slot. Tests: `screenshotIdle.test.ts`, `previews.test.ts`,
  `frameExport.test.ts`, `doopCliExport.test.ts`.

## Migrations and CI

- Agent key scope, workspace limits, invite links, comment watches and canvas invite roles are consolidated into
  idempotent migration `0099_fork_schema.sql`, after upstream's `0098_frame_imported_from.sql`.
  Databases from before that numbering ran them as 0049 to 0051 or 0090 to 0094, and upstream's later ones under shifted
  numbers. `server/db/upgradeLegacyJournal.ts` runs what such a database lacks before drizzle's migrator starts, and
  `0099_fork_schema.sql` is written to change nothing where its tables, columns, indexes and constraints already exist.
  The next upstream migration numbered 0099 or above needs the fork schema moved behind it again, with a later `when`:
  drizzle skips a journal entry dated at or before the newest one a database has run. For the same reason a new
  migration of ours takes a `when` one second after the last entry's, not the time it was generated, or an upstream
  migration made in between would never run.
  Tests: `syncMigrations.test.ts`.
- Workflow runners are GitHub-hosted: `ubuntu-24.04` for CI and the Linux desktop build, `macos-latest` for the macOS
  desktop build, GitHub's Xcode 27 macOS image for iOS, `macos-15` for Android and `windows-latest` for Windows.
- The Fly image (`Dockerfile.fly`) runs one bundled file, so the bundle has to bring along what the server opens by
  path. `scripts/bundle-server.mjs` finds each `new URL('./x', import.meta.url)` in the server's TypeScript, puts that
  file beside `server.mjs` (a `.ts` module bundled, anything else copied as it is) and points the URL at it, so a new
  worker pool needs no edit there. Any other use of `import.meta` in that TypeScript fails the build until the script
  accounts for the file it opens (`COPIED_FOR` lists the two modules whose files it copies by hand), as does a pool
  worker the image's Node cannot load. A thread started outside a pool, like `stallWatcher.mjs`, goes on the list that
  `Dockerfile.fly`'s load check skips. `.github/workflows/fly-image.yml` builds the image and runs
  `scripts/check-fly-image.mjs` against it on Postgres 16: an edit and a component change on a frame of over 32 KB,
  where the server hands the work to its threads, read back after a restart, and a screenshot. It runs when a pull
  request that touches one of the workflow's `paths` is opened ready or marked ready. Those leave out other files the
  image is built from, such as the client's sources, `generated/` and `.dockerignore`: after a change to one of them, or
  a later push, start it by hand.
