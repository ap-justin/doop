-- The fork's migrations move behind upstream's at each sync and run again on databases
-- that already applied them, so every step is a safe no-op and DDL on existing tables
-- checks the catalog before taking a table lock.
CREATE TABLE IF NOT EXISTS "canvas_invites" (
	"id" text PRIMARY KEY NOT NULL,
	"canvas_id" text NOT NULL,
	"email" text NOT NULL,
	"role" text DEFAULT 'view' NOT NULL,
	"invited_by" text NOT NULL,
	"created_at" bigint NOT NULL,
	"token_hash" text NOT NULL,
	"expires_at" bigint NOT NULL
);
--> statement-breakpoint
DO $$ BEGIN
	IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'canvas_invites' AND column_name = 'role') THEN
		ALTER TABLE "canvas_invites" ADD COLUMN "role" text DEFAULT 'view' NOT NULL;
	END IF;
END $$;--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "comment_watches" (
	"id" text PRIMARY KEY NOT NULL,
	"canvas_id" text NOT NULL,
	"agent_key" text NOT NULL,
	"owner_id" text NOT NULL,
	"created_at" bigint NOT NULL
);
--> statement-breakpoint
DO $$ BEGIN
	IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'agent_keys' AND column_name = 'scope') THEN
		ALTER TABLE "agent_keys" ADD COLUMN "scope" text DEFAULT 'full' NOT NULL;
	END IF;
END $$;--> statement-breakpoint
DO $$ BEGIN
	IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'agent_keys' AND column_name = 'workspace_ids') THEN
		ALTER TABLE "agent_keys" ADD COLUMN "workspace_ids" jsonb;
	END IF;
END $$;--> statement-breakpoint
DO $$ BEGIN
	IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'webhooks' AND column_name = 'workspace_ids') THEN
		ALTER TABLE "webhooks" ADD COLUMN "workspace_ids" jsonb;
	END IF;
END $$;--> statement-breakpoint
DO $$ BEGIN
	IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'workspace_invites' AND column_name = 'token_hash') THEN
		ALTER TABLE "workspace_invites" ADD COLUMN "token_hash" text;
	END IF;
END $$;--> statement-breakpoint
DO $$ BEGIN
	IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'workspace_invites' AND column_name = 'expires_at') THEN
		ALTER TABLE "workspace_invites" ADD COLUMN "expires_at" bigint;
	END IF;
END $$;--> statement-breakpoint
DO $$ BEGIN
	IF NOT EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relname = 'canvas_invites_canvas_email_idx') THEN
		CREATE UNIQUE INDEX "canvas_invites_canvas_email_idx" ON "canvas_invites" USING btree ("canvas_id","email");
	END IF;
END $$;--> statement-breakpoint
DO $$ BEGIN
	IF NOT EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relname = 'canvas_invites_email_idx') THEN
		CREATE INDEX "canvas_invites_email_idx" ON "canvas_invites" USING btree ("email");
	END IF;
END $$;--> statement-breakpoint
DO $$ BEGIN
	IF NOT EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relname = 'canvas_invites_token_idx') THEN
		CREATE INDEX "canvas_invites_token_idx" ON "canvas_invites" USING btree ("token_hash");
	END IF;
END $$;--> statement-breakpoint
DO $$ BEGIN
	IF NOT EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relname = 'comment_watches_canvas_agent_unique') THEN
		CREATE UNIQUE INDEX "comment_watches_canvas_agent_unique" ON "comment_watches" USING btree ("canvas_id","agent_key");
	END IF;
END $$;--> statement-breakpoint
DO $$ BEGIN
	IF NOT EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relname = 'comment_watches_agent_idx') THEN
		CREATE INDEX "comment_watches_agent_idx" ON "comment_watches" USING btree ("agent_key");
	END IF;
END $$;--> statement-breakpoint
DO $$ BEGIN
	IF NOT EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relname = 'comment_watches_owner_idx') THEN
		CREATE INDEX "comment_watches_owner_idx" ON "comment_watches" USING btree ("owner_id");
	END IF;
END $$;--> statement-breakpoint
DO $$ BEGIN
	IF NOT EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relname = 'workspace_invites_token_idx') THEN
		CREATE INDEX "workspace_invites_token_idx" ON "workspace_invites" USING btree ("token_hash");
	END IF;
END $$;--> statement-breakpoint
DO $$ BEGIN
	IF NOT EXISTS (SELECT 1 FROM pg_constraint c JOIN pg_namespace n ON n.oid = c.connamespace WHERE n.nspname = 'public' AND c.conname = 'agent_keys_workspace_ids_nonempty') THEN
		ALTER TABLE "agent_keys" ADD CONSTRAINT "agent_keys_workspace_ids_nonempty" CHECK ("agent_keys"."workspace_ids" IS NULL OR (jsonb_typeof("agent_keys"."workspace_ids") = 'array' AND jsonb_array_length("agent_keys"."workspace_ids") > 0));
	END IF;
END $$;--> statement-breakpoint
DO $$ BEGIN
	IF NOT EXISTS (SELECT 1 FROM pg_constraint c JOIN pg_namespace n ON n.oid = c.connamespace WHERE n.nspname = 'public' AND c.conname = 'webhooks_workspace_ids_nonempty') THEN
		ALTER TABLE "webhooks" ADD CONSTRAINT "webhooks_workspace_ids_nonempty" CHECK ("webhooks"."workspace_ids" IS NULL OR (jsonb_typeof("webhooks"."workspace_ids") = 'array' AND jsonb_array_length("webhooks"."workspace_ids") > 0));
	END IF;
END $$;
