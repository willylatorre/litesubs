-- T071: signing-secret rotation for outgoing webhook endpoints.
--
-- Applied by hand for the same reason `0024`–`0026` were: `drizzle-kit
-- generate` cannot run on this tree (the snapshots stop at `0017`). See
-- README.md#database-migrations. Two nullable columns on an existing table; nothing
-- existing is altered, and no default backfill is needed because a null
-- previous secret simply means "never rotated".

ALTER TABLE "webhook_endpoints"
	ADD COLUMN "previous_signing_secret" text,
	ADD COLUMN "previous_secret_expires_at" timestamptz;