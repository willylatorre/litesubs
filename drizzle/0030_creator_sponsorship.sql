-- T289: platform-sponsored Premium grants.
--
-- Applied by hand for the same reason `0024`–`0029` were: `drizzle-kit
-- generate` cannot run on this tree (the snapshots stop at `0017`). See
-- README.md#database-migrations. One new table; nothing existing is altered.
--
-- A platform that sells its own paid plan may include liteSubs Premium in it.
-- Sponsorship is a separate table from `litesub_subscription` on purpose: that
-- row is owned by `@better-auth/stripe` and mirrors what the creator was
-- billed; a sponsored grant written there would look like a fake Stripe
-- subscription and could be overwritten by the plugin. Entitlement reads both
-- sources in one place (`lib/services/entitlements.ts`).
--
-- Additive, and safe on an existing database: no existing row is touched, and
-- a creator with no sponsorship row keeps the tier their subscription says.

CREATE TABLE "creator_sponsorship" (
	"creator_id" text PRIMARY KEY NOT NULL REFERENCES "user" ("id") ON DELETE CASCADE,
	"source" text NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "creator_sponsorship_active_idx" ON "creator_sponsorship" ("active");
