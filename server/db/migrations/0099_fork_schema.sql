-- The fork's migrations move behind upstream's at each sync and run again on databases
-- that already applied them, so every step is a safe no-op when already present.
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
ALTER TABLE "canvas_invites" ADD COLUMN IF NOT EXISTS "role" text DEFAULT 'view' NOT NULL;--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "comment_watches" (
	"id" text PRIMARY KEY NOT NULL,
	"canvas_id" text NOT NULL,
	"agent_key" text NOT NULL,
	"owner_id" text NOT NULL,
	"created_at" bigint NOT NULL
);
--> statement-breakpoint
ALTER TABLE "agent_keys" ADD COLUMN IF NOT EXISTS "scope" text DEFAULT 'full' NOT NULL;--> statement-breakpoint
ALTER TABLE "agent_keys" ADD COLUMN IF NOT EXISTS "workspace_ids" jsonb;--> statement-breakpoint
ALTER TABLE "webhooks" ADD COLUMN IF NOT EXISTS "workspace_ids" jsonb;--> statement-breakpoint
ALTER TABLE "workspace_invites" ADD COLUMN IF NOT EXISTS "token_hash" text;--> statement-breakpoint
ALTER TABLE "workspace_invites" ADD COLUMN IF NOT EXISTS "expires_at" bigint;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "canvas_invites_canvas_email_idx" ON "canvas_invites" USING btree ("canvas_id","email");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "canvas_invites_email_idx" ON "canvas_invites" USING btree ("email");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "canvas_invites_token_idx" ON "canvas_invites" USING btree ("token_hash");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "comment_watches_canvas_agent_unique" ON "comment_watches" USING btree ("canvas_id","agent_key");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "comment_watches_agent_idx" ON "comment_watches" USING btree ("agent_key");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "comment_watches_owner_idx" ON "comment_watches" USING btree ("owner_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "workspace_invites_token_idx" ON "workspace_invites" USING btree ("token_hash");--> statement-breakpoint
DO $$ BEGIN
	ALTER TABLE "agent_keys" ADD CONSTRAINT "agent_keys_workspace_ids_nonempty" CHECK ("agent_keys"."workspace_ids" IS NULL OR (jsonb_typeof("agent_keys"."workspace_ids") = 'array' AND jsonb_array_length("agent_keys"."workspace_ids") > 0));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;--> statement-breakpoint
DO $$ BEGIN
	ALTER TABLE "webhooks" ADD CONSTRAINT "webhooks_workspace_ids_nonempty" CHECK ("webhooks"."workspace_ids" IS NULL OR (jsonb_typeof("webhooks"."workspace_ids") = 'array' AND jsonb_array_length("webhooks"."workspace_ids") > 0));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
