-- T124: an operator's hold on one creator account.
--
-- Applied by hand for the same reason `0024` and `0025` were: `drizzle-kit
-- generate` cannot run on this tree (the snapshots stop at `0017`, and diffing
-- against them re-emits migrations that already shipped). See README.md#database-migrations.
-- One new table, nothing existing is altered.
--
-- ## Why a table and not a column on `user`
--
-- `user` belongs to Better Auth and is managed by its own migration and plugin
-- machinery. A security hold is our concept with our lifecycle, and columns we
-- added to someone else's table are at the mercy of their next upgrade. It also
-- keeps the history, which a boolean column cannot.
--
-- ## Why rows are kept after a lift
--
-- `lifted_at` makes the account active again, and the row survives so "why was
-- this creator blocked last Tuesday" can be answered. A deleted row cannot, and a
-- boolean would have had to be flipped anyway — the same write, less to read later.
--
-- ## Why `code` is not free text
--
-- It is shown to the creator. An operator note could contain a customer email or a
-- Stripe id, which is the class of leak docs/OBSERVABILITY.md already refuses to
-- carry. Only allowlisted codes survive the read (lib/creator-block.ts).
--
-- ## Safe on a populated database
--
-- One new table. An empty table means "nobody is blocked", which is the correct
-- starting point for every existing creator.

CREATE TABLE "creator_blocks" (
	"id" text PRIMARY KEY NOT NULL,
	"creator_id" text NOT NULL,
	"code" text NOT NULL,
	"blocked_at" timestamp with time zone DEFAULT now() NOT NULL,
	"lifted_at" timestamp with time zone,
	CONSTRAINT "creator_blocks_code_not_empty" CHECK (length("code") > 0)
);
--> statement-breakpoint
ALTER TABLE "creator_blocks" ADD CONSTRAINT "creator_blocks_creator_id_user_id_fk" FOREIGN KEY ("creator_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "creator_blocks_active_idx" ON "creator_blocks" USING btree ("creator_id","lifted_at");
