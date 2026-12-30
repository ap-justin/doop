import path from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { readMigrationFiles } from 'drizzle-orm/migrator'
import { drizzle } from 'drizzle-orm/pglite'
import { migrate } from 'drizzle-orm/pglite/migrator'
import { expect, it } from 'vitest'
import type { Db } from '../server/db/index.ts'
import { upgradeLegacyJournal } from '../server/db/upgradeLegacyJournal.ts'

const migrationsFolder = path.resolve('server/db/migrations')
const migrations = readMigrationFiles({ migrationsFolder })

/* Build the historical shapes from the migrations that created their tables. In particular
   0074 used to include frame_statuses without print_colors and 0076 added visitor grants.
   Drizzle reads the most recent timestamp, so a single journal row suffices for these cases. */
const preActor = [19, 44, 45, 59, 64, 76, 77, 78]
const cases = [
  { version: '0017', time: 1789786843578, end: 17, omit: [] },
  { version: '0045', time: 1793826097552, end: 46, omit: [19, 44, 45] },
  { version: '0046', time: 1793924448927, end: 46, omit: [19, 44, 45] },
  { version: '0074', time: 1797032518843, end: 79, omit: preActor },
  { version: '0076', time: 1797578052274, end: 88, omit: [19, 44, 45, 64, 83] },
  { version: '0087', time: 1797521496130, end: 87, omit: [] },
  { version: '0088', time: 1797578050440, end: 87, omit: [] },
]

it.each(cases)(
  'upgrades a $version database twice and preserves existing rows',
  async ({ version, time, end, omit }) => {
    const client = new PGlite()
    try {
      await client.exec(
        'CREATE SCHEMA drizzle; CREATE TABLE drizzle.__drizzle_migrations (id serial PRIMARY KEY, hash text NOT NULL, created_at bigint)',
      )
      await client.query("INSERT INTO drizzle.__drizzle_migrations(hash,created_at) VALUES ('baseline',$1)", [time])
      for (const [i, migration] of migrations.slice(0, end + 1).entries()) {
        if (!omit.includes(i)) await client.exec(migration.sql.join('\n'))
      }
      // These releases predate the combined migration. Neither had feedback.runner.
      const partialRunner = version === '0045' || version === '0046'
      if (partialRunner) {
        await client.exec(`
          ALTER TABLE tasks ADD COLUMN runner text;
          INSERT INTO model_accounts (user_id, kind, connected_at, updated_at) VALUES ('existing', 'first', 1, 1)
        `)
        if (version === '0046')
          await client.exec(`
            CREATE TABLE agent_defaults (user_id text PRIMARY KEY, provider text NOT NULL, updated_at bigint NOT NULL);
            ALTER TABLE model_accounts DROP CONSTRAINT model_accounts_pkey;
            ALTER TABLE model_accounts ADD CONSTRAINT model_accounts_user_id_kind_pk PRIMARY KEY (user_id, kind);
            ALTER TABLE model_accounts ADD COLUMN enabled boolean DEFAULT true NOT NULL;
            UPDATE model_accounts SET enabled = false;
            INSERT INTO agent_defaults VALUES ('existing', 'first', 1)
          `)
      }
      await client.exec(`
        INSERT INTO "user"(id, name, email) VALUES ('existing', 'Existing', 'existing@test.dev');
        INSERT INTO local_agent_preferences (user_id, enabled, model) VALUES ('existing', true, 'default');
        INSERT INTO canvases(id, name, created_at, updated_at) VALUES ('canvas', 'My canvas', 1, 1)
      `)
      // Another 0088 introduced visitor tracking and expired old tickets but had no pins.
      if (version === '0088')
        await client.exec(`
          CREATE TABLE actor_ticket_holders (
            user_id text NOT NULL, canvas_id text NOT NULL REFERENCES canvases(id) ON DELETE CASCADE,
            PRIMARY KEY (user_id, canvas_id)
          );
          CREATE INDEX actor_ticket_canvas_idx ON actor_ticket_holders (canvas_id)
        `)
      const hasPins = version !== '0087' && version !== '0088'
      if (hasPins)
        await client.exec(
          "INSERT INTO memory_references VALUES ('pin','canvas','frame','title','<div>saved</div>',30,40,'existing',1)",
        )
      const hasGrants = version === '0076' || version === '0088'
      if (hasGrants) await client.exec("INSERT INTO actor_ticket_holders VALUES ('visitor','canvas')")
      const hasActors = hasGrants || version === '0087'
      if (hasActors)
        await client.exec(`
          INSERT INTO canvases(id, name, created_at, updated_at, owner_id, frame_store, link_access, pending_actor_revoke)
          VALUES ('shared','Shared',1,1,'owner','actor','view',null),
                 ('unowned','Unowned',1,1,null,'actor','none',null),
                 ('pending','Pending',1,1,'owner','actor','edit','previous-token'),
                 ('closed','Closed',1,1,'owner','actor','none',null)
        `)
      const db = drizzle(client)
      if (version === '0076') {
        // A later diverging schema must stop before any writes instead of silently missing columns.
        await client.exec('UPDATE drizzle.__drizzle_migrations SET created_at = 1800000000000')
        await expect(upgradeLegacyJournal(db as unknown as Db, migrationsFolder)).rejects.toThrow(
          'Unrecognized migration history',
        )
        await client.query('UPDATE drizzle.__drizzle_migrations SET created_at = $1', [time])
      }
      for (let run = 0; run < 2; run++) {
        await upgradeLegacyJournal(db as unknown as Db, migrationsFolder)
        await migrate(db, { migrationsFolder })
        if (hasActors) {
          const queued = await client.query(
            'SELECT id, pending_actor_revoke FROM canvases WHERE pending_actor_revoke IS NOT NULL ORDER BY id',
          )
          const expired = hasGrants || run > 0 ? [] : ['shared', 'unowned']
          expect(queued.rows).toEqual([
            { id: 'pending', pending_actor_revoke: 'previous-token' },
            ...expired.map((id) => ({ id, pending_actor_revoke: 'actor-visitors-v1' })),
          ])
          // A completed revocation must not come back after a restart.
          await client.exec(
            "UPDATE canvases SET pending_actor_revoke = NULL WHERE pending_actor_revoke = 'actor-visitors-v1'",
          )
        }
      }

      if (partialRunner) {
        await client.exec(`
          SELECT runner FROM tasks;
          SELECT runner FROM feedback;
          INSERT INTO model_accounts (user_id, kind, connected_at, updated_at) VALUES ('existing', 'second', 2, 2)
          ON CONFLICT (user_id, kind) DO NOTHING
        `)
        expect((await client.query('SELECT kind, enabled FROM model_accounts ORDER BY kind')).rows).toEqual([
          { kind: 'first', enabled: version === '0045' },
          { kind: 'second', enabled: true },
        ])
        expect((await client.query('SELECT user_id, provider FROM agent_defaults')).rows).toEqual(
          version === '0046' ? [{ user_id: 'existing', provider: 'first' }] : [],
        )
      }
      expect((await client.query('SELECT user_id, enabled FROM local_agent_preferences')).rows).toEqual([
        { user_id: 'existing', enabled: true },
      ])
      expect((await client.query('SELECT html FROM memory_references')).rows).toEqual(
        hasPins ? [{ html: '<div>saved</div>' }] : [],
      )
      expect((await client.query('SELECT user_id FROM actor_ticket_holders')).rows).toEqual(
        hasGrants ? [{ user_id: 'visitor' }] : [],
      )
      expect(
        (
          await client.query(
            "SELECT name, print_colors, frame_store, pending_actor_revoke FROM canvases WHERE id = 'canvas'",
          )
        ).rows,
      ).toEqual([{ name: 'My canvas', print_colors: null, frame_store: null, pending_actor_revoke: null }])
      await client.exec(
        'SELECT refresh_token, api_base FROM integrations; SELECT frame_statuses FROM workspaces; SELECT role FROM onboarding_profiles',
      )
      await client.exec("DELETE FROM canvases WHERE id = 'canvas'")
      expect((await client.query('SELECT * FROM actor_ticket_holders')).rows).toEqual([])
    } finally {
      await client.close()
    }
  },
  30_000,
)

/* This deployment's own schema (consolidated into 0099 here) originally ran at earlier positions
   in the journal, before upstream's 0080–0098. */
const DEPLOYMENT_OWN = [99]
const LAST_DEPLOYED = 1797320259247

/** Every column, constraint and index, in an order that does not depend on when each was made. */
async function schemaOf(client: PGlite) {
  const { rows } = await client.query<{ line: string }>(`
    SELECT concat_ws(' ', 'column', table_name, column_name, udt_name, is_nullable, column_default) AS line
      FROM information_schema.columns WHERE table_schema = 'public'
    UNION ALL
    SELECT concat_ws(' ', 'constraint', conrelid::regclass, conname, convalidated, pg_get_constraintdef(oid))
      FROM pg_constraint WHERE connamespace = 'public'::regnamespace
    UNION ALL
    SELECT concat_ws(' ', 'index', indexdef) FROM pg_indexes WHERE schemaname = 'public'
  `)
  return rows.map((r) => r.line).sort()
}

it('upgrades a database that already ran this deployment’s own migrations, keeping every row', async () => {
  const client = new PGlite()
  const fresh = new PGlite()
  try {
    await client.exec(
      'CREATE SCHEMA drizzle; CREATE TABLE drizzle.__drizzle_migrations (id serial PRIMARY KEY, hash text NOT NULL, created_at bigint)',
    )
    await client.query("INSERT INTO drizzle.__drizzle_migrations(hash,created_at) VALUES ('baseline',$1)", [
      LAST_DEPLOYED,
    ])
    for (const [i, migration] of migrations.entries()) {
      if ((i < 80 && !preActor.includes(i)) || DEPLOYMENT_OWN.includes(i)) await client.exec(migration.sql.join('\n'))
    }
    /* simulate a pre-role canvas_invites table from before canvas invite roles shipped */
    await client.exec('ALTER TABLE "canvas_invites" DROP COLUMN "role"')
    await client.exec(`
      INSERT INTO "user"(id, name, email) VALUES ('ada', 'Ada', 'ada@test.dev');
      INSERT INTO workspaces(id, name, owner_id, created_at, updated_at) VALUES ('ws', 'Studio', 'ada', 1, 1);
      INSERT INTO workspace_invites(id, workspace_id, email, role, invited_by, created_at, token_hash, expires_at)
        VALUES ('wi', 'ws', 'bo@test.dev', 'member', 'ada', 1, 'workspace-token', 9);
      INSERT INTO folders(id, workspace_id, name, created_by, created_at, updated_at) VALUES ('fo', 'ws', 'Launch', 'ada', 1, 1);
      INSERT INTO canvases(id, name, owner_id, workspace_id, folder_id, created_at, updated_at)
        VALUES ('ca', 'Home page', 'ada', 'ws', 'fo', 1, 1);
      INSERT INTO canvas_invites(id, canvas_id, email, invited_by, created_at, token_hash, expires_at)
        VALUES ('ci', 'ca', 'cy@test.dev', 'ada', 1, 'canvas-token', 9);
      INSERT INTO frames(id, canvas_id, name, x, y, width, height, html, created_at, updated_at, updated_by)
        VALUES ('fr', 'ca', 'Hero', 0, 0, 100, 50, '<h1>Hi</h1>', 1, 1, 'ada');
      INSERT INTO components(canvas_id, id, name, description, template, css, raw_css, head, props, slots, rev, created_at, updated_at, updated_by)
        VALUES ('ca', 'co', 'Button', '', '<button>Go</button>', '', '', '[]', '[]', '[]', 1, 1, 1, 'ada');
      INSERT INTO comments(id, canvas_id, frame_id, snippet, from_name, text, at) VALUES ('cm', 'ca', 'fr', '', 'Ada', 'Bigger', 1);
      INSERT INTO comment_watches(id, canvas_id, agent_key, owner_id, created_at) VALUES ('cw', 'ca', 'ak', 'ada', 1);
      INSERT INTO agent_keys(id, secret_hash, user_id, name, start, created_at, scope, workspace_ids)
        VALUES ('ak', 'hash-a', 'ada', 'Reviewer', 'doop_a', 1, 'comment', '["ws"]'),
               ('fk', 'hash-f', 'ada', 'Builder', 'doop_f', 1, 'full', NULL);
      INSERT INTO webhooks(id, user_id, url, secret, events, created_at, workspace_ids)
        VALUES ('wh', 'ada', 'https://hooks.test.dev', 'whsec', '["comment.created"]', 1, '["ws"]');
      INSERT INTO memory_references VALUES ('pin', 'ca', 'fr', 'Hero', '<h1>Hi</h1>', 100, 50, 'ada', 1);
    `)
    const { rows: names } = await client.query<{ name: string }>(
      "SELECT tablename AS name FROM pg_tables WHERE schemaname = 'public' ORDER BY 1",
    )
    const rowsOf = async (tables: string[]) => {
      const all: Record<string, unknown[]> = {}
      for (const table of tables) all[table] = (await client.query(`SELECT * FROM "${table}" ORDER BY 1`)).rows
      return all
    }
    const seeded = await rowsOf(names.map((t) => t.name))
    const filled = Object.keys(seeded).filter((table) => seeded[table]!.length)
    expect(filled).toHaveLength(13)

    const db = drizzle(client)
    const start = async () => {
      await upgradeLegacyJournal(db as unknown as Db, migrationsFolder)
      await migrate(db, { migrationsFolder })
    }
    await start()
    const upgraded = await rowsOf(filled)
    /* a migration may add a column to a row, never change or drop what the row held */
    for (const table of filled)
      expect(upgraded[table], table).toEqual(seeded[table]!.map((row) => expect.objectContaining(row as object)))
    /* an invite from before canvas invites kept their role gets the least access */
    expect(upgraded.canvas_invites).toMatchObject([{ id: 'ci', role: 'view' }])
    await migrate(drizzle(fresh), { migrationsFolder })
    const schema = await schemaOf(client)
    expect(schema).toEqual(await schemaOf(fresh))

    const journal = async () => (await client.query('SELECT * FROM drizzle.__drizzle_migrations ORDER BY id')).rows
    const applied = await journal()
    await start()
    expect(await journal()).toEqual(applied)
    expect(await rowsOf(filled)).toEqual(upgraded)
    expect(await schemaOf(client)).toEqual(schema)

    /* moved behind upstream's at the next sync, the invite role's migration runs again and keeps saved roles */
    await client.exec("UPDATE canvas_invites SET role = 'comment'")
    const inviteRole = migrations.filter((m) =>
      /ALTER TABLE "canvas_invites" ADD COLUMN .*"role"/.test(m.sql.join('\n')),
    )
    expect(inviteRole).toHaveLength(1)
    await client.exec(inviteRole[0]!.sql.join('\n'))
    expect((await client.query('SELECT role FROM canvas_invites')).rows).toEqual([{ role: 'comment' }])
    expect(await schemaOf(client)).toEqual(schema)
  } finally {
    await client.close()
    await fresh.close()
  }
}, 30_000)

/** Shipped fork v0.20.0 migrations (0090–0094) as applied to live databases before this sync. */
const FORK_V20_MIGRATIONS = `
ALTER TABLE "agent_keys" ADD COLUMN IF NOT EXISTS "scope" text DEFAULT 'full' NOT NULL;
ALTER TABLE "agent_keys" ADD COLUMN IF NOT EXISTS "workspace_ids" jsonb;
ALTER TABLE "webhooks" ADD COLUMN IF NOT EXISTS "workspace_ids" jsonb;
DO $$ BEGIN
  ALTER TABLE "agent_keys" ADD CONSTRAINT "agent_keys_workspace_ids_nonempty" CHECK ("agent_keys"."workspace_ids" IS NULL OR (jsonb_typeof("agent_keys"."workspace_ids") = 'array' AND jsonb_array_length("agent_keys"."workspace_ids") > 0));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
DO $$ BEGIN
  ALTER TABLE "webhooks" ADD CONSTRAINT "webhooks_workspace_ids_nonempty" CHECK ("webhooks"."workspace_ids" IS NULL OR (jsonb_typeof("webhooks"."workspace_ids") = 'array' AND jsonb_array_length("webhooks"."workspace_ids") > 0));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
CREATE TABLE IF NOT EXISTS "canvas_invites" (
  "id" text PRIMARY KEY NOT NULL,
  "canvas_id" text NOT NULL,
  "email" text NOT NULL,
  "invited_by" text NOT NULL,
  "created_at" bigint NOT NULL,
  "token_hash" text NOT NULL,
  "expires_at" bigint NOT NULL
);
ALTER TABLE "workspace_invites" ADD COLUMN IF NOT EXISTS "token_hash" text;
ALTER TABLE "workspace_invites" ADD COLUMN IF NOT EXISTS "expires_at" bigint;
CREATE UNIQUE INDEX IF NOT EXISTS "canvas_invites_canvas_email_idx" ON "canvas_invites" USING btree ("canvas_id","email");
CREATE INDEX IF NOT EXISTS "canvas_invites_email_idx" ON "canvas_invites" USING btree ("email");
CREATE INDEX IF NOT EXISTS "canvas_invites_token_idx" ON "canvas_invites" USING btree ("token_hash");
CREATE INDEX IF NOT EXISTS "workspace_invites_token_idx" ON "workspace_invites" USING btree ("token_hash");
CREATE TABLE IF NOT EXISTS "comment_watches" (
  "id" text PRIMARY KEY NOT NULL,
  "canvas_id" text NOT NULL,
  "agent_key" text NOT NULL,
  "owner_id" text NOT NULL,
  "created_at" bigint NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS "comment_watches_canvas_agent_unique" ON "comment_watches" USING btree ("canvas_id","agent_key");
CREATE INDEX IF NOT EXISTS "comment_watches_agent_idx" ON "comment_watches" USING btree ("agent_key");
CREATE INDEX IF NOT EXISTS "comment_watches_owner_idx" ON "comment_watches" USING btree ("owner_id");
ALTER TABLE "canvas_invites" ADD COLUMN IF NOT EXISTS "role" text DEFAULT 'view' NOT NULL;
`

it('upgrades a live fork v0.20.0 database through upstream 0090–0098 and idempotent 0099 with schema parity', async () => {
  const client = new PGlite()
  const fresh = new PGlite()
  try {
    await client.exec(
      'CREATE SCHEMA drizzle; CREATE TABLE drizzle.__drizzle_migrations (id serial PRIMARY KEY, hash text NOT NULL, created_at bigint)',
    )
    /* 0000–0089 plus the shipped fork v0.20.0 DDL (0090–0094), recorded at the fork's last shipped
       timestamp (0094_canvas_invite_role = 1798024500995, strictly before upstream 0090_content_safety) */
    const FORK_V20_LAST = 1798024500995
    await client.query("INSERT INTO drizzle.__drizzle_migrations(hash,created_at) VALUES ('fork-v0.20.0',$1)", [
      FORK_V20_LAST,
    ])
    for (const [i, migration] of migrations.entries()) {
      if (i <= 89) await client.exec(migration.sql.join('\n'))
    }
    await client.exec(FORK_V20_MIGRATIONS)
    await client.exec(`
      INSERT INTO "user"(id, name, email) VALUES ('ada', 'Ada', 'ada@test.dev');
      INSERT INTO workspaces(id, name, owner_id, created_at, updated_at) VALUES ('ws', 'Studio', 'ada', 1, 1);
      INSERT INTO workspace_members(workspace_id, user_id, role, added_at, added_by) VALUES ('ws', 'ada', 'owner', 1, 'ada');
      INSERT INTO workspace_invites(id, workspace_id, email, role, invited_by, created_at, token_hash, expires_at)
        VALUES ('wi', 'ws', 'bo@test.dev', 'member', 'ada', 1, 'workspace-token', 9);
      INSERT INTO workspace_invites(id, workspace_id, email, role, invited_by, created_at, token_hash, expires_at)
        VALUES ('wi-orphan', 'gone-ws', 'old@test.dev', 'member', 'ada', 1, 'orphan-token', 9);
      INSERT INTO folders(id, workspace_id, name, created_by, created_at, updated_at) VALUES ('fo', 'ws', 'Launch', 'ada', 1, 1);
      INSERT INTO canvases(id, name, owner_id, workspace_id, folder_id, created_at, updated_at)
        VALUES ('ca', 'Home page', 'ada', 'ws', 'fo', 1, 1);
      INSERT INTO canvases(id, name, owner_id, workspace_id, folder_id, created_at, updated_at)
        VALUES ('ca-orphan', 'Moved board', 'ada', 'gone-ws', 'gone-fo', 1, 1);
      INSERT INTO canvas_invites(id, canvas_id, email, role, invited_by, created_at, token_hash, expires_at)
        VALUES ('ci', 'ca', 'cy@test.dev', 'comment', 'ada', 1, 'canvas-token', 9);
      INSERT INTO frames(id, canvas_id, name, x, y, width, height, html, created_at, updated_at, updated_by)
        VALUES ('fr', 'ca', 'Hero', 0, 0, 100, 50, '<h1>Hi</h1>', 1, 1, 'ada');
      INSERT INTO comments(id, canvas_id, frame_id, snippet, from_name, text, at) VALUES ('cm', 'ca', 'fr', '', 'Ada', 'Bigger', 1);
      INSERT INTO comment_watches(id, canvas_id, agent_key, owner_id, created_at) VALUES ('cw', 'ca', 'ak', 'ada', 1);
      INSERT INTO agent_keys(id, secret_hash, user_id, name, start, created_at, scope, workspace_ids)
        VALUES ('ak', 'hash-a', 'ada', 'Reviewer', 'doop_a', 1, 'comment', '["ws"]');
      INSERT INTO webhooks(id, user_id, url, secret, events, created_at, workspace_ids)
        VALUES ('wh', 'ada', 'https://hooks.test.dev', 'whsec', '["comment.created"]', 1, '["ws"]');
    `)

    const db = drizzle(client)
    await upgradeLegacyJournal(db as unknown as Db, migrationsFolder)
    await migrate(db, { migrationsFolder })

    expect((await client.query('SELECT id FROM workspace_invites ORDER BY id')).rows).toEqual([{ id: 'wi' }])
    expect((await client.query("SELECT workspace_id, folder_id FROM canvases WHERE id = 'ca-orphan'")).rows).toEqual([
      { workspace_id: null, folder_id: null },
    ])
    expect((await client.query('SELECT id, role FROM canvas_invites')).rows).toEqual([{ id: 'ci', role: 'comment' }])
    expect((await client.query('SELECT id, scope, workspace_ids FROM agent_keys')).rows).toEqual([
      { id: 'ak', scope: 'comment', workspace_ids: ['ws'] },
    ])
    expect((await client.query('SELECT id, workspace_ids FROM webhooks')).rows).toEqual([
      { id: 'wh', workspace_ids: ['ws'] },
    ])
    expect((await client.query('SELECT id, agent_key FROM comment_watches')).rows).toEqual([
      { id: 'cw', agent_key: 'ak' },
    ])

    await migrate(drizzle(fresh), { migrationsFolder })
    expect(await schemaOf(client)).toEqual(await schemaOf(fresh))

    /* second boot is a clean no-op */
    const applied = (await client.query('SELECT * FROM drizzle.__drizzle_migrations ORDER BY id')).rows
    await upgradeLegacyJournal(db as unknown as Db, migrationsFolder)
    await migrate(db, { migrationsFolder })
    expect((await client.query('SELECT * FROM drizzle.__drizzle_migrations ORDER BY id')).rows).toEqual(applied)
  } finally {
    await client.close()
    await fresh.close()
  }
}, 30_000)
