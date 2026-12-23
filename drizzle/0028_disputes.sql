-- T076: dispute audit for refunds/disputes.
--
-- Applied by hand for the same reason `0024`–`0027` were: `drizzle-kit
-- generate` cannot run on this tree (the snapshots stop at `0017`). See
-- README.md#database-migrations. One new table; nothing existing is altered.
--
-- A dispute is money taken back by the bank, not returned by the creator. The
-- row records that it happened, on which account and receipt, so the creator
-- can see and resolve it; the credit effect is deliberately zero until the
-- creator resolves it (a funds-refunded closure routes through the refund
-- path, which does revoke remaining units). Append-only by design: a dispute
-- is an audit fact, never edited.

CREATE TABLE "disputes" (
	"id" text PRIMARY KEY NOT NULL,
	"payment_id" text REFERENCES "payments" ("id") ON DELETE CASCADE,
	"creator_id" text NOT NULL REFERENCES "user" ("id") ON DELETE CASCADE,
	"user_id" text NOT NULL REFERENCES "user" ("id") ON DELETE CASCADE,
	"stripe_account_id" text NOT NULL,
	"stripe_dispute_id" text NOT NULL,
	"amount" integer NOT NULL,
	"currency" "currency" NOT NULL,
	"reason" text,
	"status" text NOT NULL DEFAULT 'open',
	"created_at" timestamptz DEFAULT now() NOT NULL,
	"resolved_at" timestamptz,
	CONSTRAINT "dispute_account_id_unique" UNIQUE ("stripe_account_id", "stripe_dispute_id"),
	CONSTRAINT "dispute_amount_positive" CHECK ("amount" > 0)
);

CREATE INDEX "dispute_payment_idx" ON "disputes" ("payment_id");
CREATE INDEX "dispute_creator_idx" ON "disputes" ("creator_id");