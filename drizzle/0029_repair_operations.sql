-- T079: the audit trail for reconciliation repairs.
--
-- Applied by hand for the same reason `0024`–`0028` were: `drizzle-kit
-- generate` cannot run on this tree (the snapshots stop at `0017`). See
-- README.md#database-migrations. One new table; nothing existing is altered.
--
-- ## One row is one repair operation, not one finding
--
-- The caller supplies `operationId`, and the unique index on
-- (creator_id, operation_id) is the idempotency boundary: a replayed repair is
-- refused by the constraint instead of running twice. The row records who ran
-- it (principal kind — never a credential value), what it targeted (a finding
-- kind and the row id), whether it was a dry run, and the outcome as a stable
-- word. No row values and no payloads: the ticket's report clause applies to
-- the audit as much as to the report.
--
-- ## Why dry runs are recorded too
--
-- A dry run that leaves no trace is indistinguishable from one that never
-- happened. Recording it proves the operator asked, what would have run, and
-- that nothing did — which is the acceptance's "dry-run first" clause made
-- observable.

CREATE TABLE "repair_operations" (
	"id" text PRIMARY KEY NOT NULL,
	"creator_id" text NOT NULL REFERENCES "user" ("id") ON DELETE CASCADE,
	"operation_id" text NOT NULL,
	"finding_kind" text NOT NULL,
	"target_id" text NOT NULL,
	"dry_run" boolean DEFAULT true NOT NULL,
	"outcome" text NOT NULL,
	"principal_kind" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "repair_operations_creator_operation_idx" ON "repair_operations" ("creator_id","operation_id");
--> statement-breakpoint
CREATE INDEX "repair_operations_creator_idx" ON "repair_operations" ("creator_id");