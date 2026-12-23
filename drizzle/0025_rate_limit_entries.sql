-- T124: a creator-scoped rolling rate-limit ledger for the paid paths.
--
-- Applied by hand for the same reason `0024` was: `drizzle-kit generate` cannot
-- run on this tree (the snapshots stop at `0017` and diffing against them
-- re-emits migrations that already shipped). See README.md#database-migrations. This
-- change adds one table and two indexes and alters nothing, so a generated
-- migration would have emitted exactly these statements.
--
-- ## One row is one admitted request
--
-- Not one row per unit of cost: `units` carries the cost, so a class whose
-- requests cost two units writes two, and `COUNT(*)` is the attempt count in the
-- same scan. Splitting them into two tables would let the two answers disagree.
--
-- A refused request writes no row. Writing one and then refusing would charge a
-- caller for work that never ran, and the following attempt would be refused by
-- a number the first one invented.
--
-- ## Why `creator_id` and not a key id
--
-- The budget is a creator's, not a credential's. A creator who mints a second
-- API key, or who calls the same path from the dashboard, must draw from the
-- same allowance; keying by credential would make minting keys the way to reset
-- the limit. The FK cascades, so deleting a creator does not leave unattributable
-- counts behind.
--
-- ## The index is the window query, not a convenience
--
-- Every admission is `WHERE creator_id = $1 AND budget_class = $2 AND
-- created_at >= $3`, ordered ascending for the oldest row that `Retry-After`
-- quotes. `(creator_id, budget_class, created_at)` answers it from one index
-- range, and the timestamp ordering serves both the aggregate and the `LIMIT 1`.
--
-- ## Safe on a populated database
--
-- One new table, nothing existing is read, written, or retyped. An empty table
-- means "no requests this window", which is the correct starting point for every
-- pre-existing creator: counting begins with their first request after deploy.

CREATE TABLE "rate_limit_entries" (
	"id" text PRIMARY KEY NOT NULL,
	"creator_id" text NOT NULL,
	"budget_class" text NOT NULL,
	"units" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "rate_limit_entries_units_non_negative" CHECK ("units" >= 0)
);
--> statement-breakpoint
ALTER TABLE "rate_limit_entries" ADD CONSTRAINT "rate_limit_entries_creator_id_user_id_fk" FOREIGN KEY ("creator_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "rate_limit_entries_window_idx" ON "rate_limit_entries" USING btree ("creator_id","budget_class","created_at");--> statement-breakpoint
CREATE INDEX "rate_limit_entries_created_at_idx" ON "rate_limit_entries" USING btree ("created_at");
