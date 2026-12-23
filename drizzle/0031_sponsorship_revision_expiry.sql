-- T077: monotonic revision and effective-period expiry for platform sponsorship.
--
-- Additive and safe on existing rows: existing sponsorships start at revision 0
-- with no expiry (preserving current active/inactive state until the platform
-- sends its next versioned update).

ALTER TABLE "creator_sponsorship"
	ADD COLUMN "revision" bigint DEFAULT 0 NOT NULL,
	ADD COLUMN "expires_at" timestamp with time zone;
