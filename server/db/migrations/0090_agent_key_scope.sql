-- Databases that ran this before the journal was reordered already have it, so every step can run again.
ALTER TABLE "agent_keys" ADD COLUMN IF NOT EXISTS "scope" text DEFAULT 'full' NOT NULL;
