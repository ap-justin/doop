-- Databases that ran this before the journal was reordered already have it, so every step can run again.
ALTER TABLE "agent_keys" ADD COLUMN IF NOT EXISTS "workspace_ids" jsonb;--> statement-breakpoint
ALTER TABLE "webhooks" ADD COLUMN IF NOT EXISTS "workspace_ids" jsonb;--> statement-breakpoint
DO $$ BEGIN
	ALTER TABLE "agent_keys" ADD CONSTRAINT "agent_keys_workspace_ids_nonempty" CHECK ("agent_keys"."workspace_ids" IS NULL OR (jsonb_typeof("agent_keys"."workspace_ids") = 'array' AND jsonb_array_length("agent_keys"."workspace_ids") > 0));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;--> statement-breakpoint
DO $$ BEGIN
	ALTER TABLE "webhooks" ADD CONSTRAINT "webhooks_workspace_ids_nonempty" CHECK ("webhooks"."workspace_ids" IS NULL OR (jsonb_typeof("webhooks"."workspace_ids") = 'array' AND jsonb_array_length("webhooks"."workspace_ids") > 0));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
