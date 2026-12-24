-- Databases that ran this before the journal was reordered already have it, so every step can run again.
CREATE TABLE IF NOT EXISTS "comment_watches" (
	"id" text PRIMARY KEY NOT NULL,
	"canvas_id" text NOT NULL,
	"agent_key" text NOT NULL,
	"owner_id" text NOT NULL,
	"created_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "comment_watches_canvas_agent_unique" ON "comment_watches" USING btree ("canvas_id","agent_key");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "comment_watches_agent_idx" ON "comment_watches" USING btree ("agent_key");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "comment_watches_owner_idx" ON "comment_watches" USING btree ("owner_id");
