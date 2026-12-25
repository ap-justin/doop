-- The fork's migrations move behind upstream's at each sync and run again, so this changes nothing the second time.
ALTER TABLE "canvas_invites" ADD COLUMN IF NOT EXISTS "role" text DEFAULT 'view' NOT NULL;
