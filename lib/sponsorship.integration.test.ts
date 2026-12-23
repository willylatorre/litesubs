/**
 * T077 — platform sponsorship revision/effective-period contract on a disposable DB.
 *
 * Opt-in: set MCP_TEST_DATABASE_URL to a disposable PostgreSQL database.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { eq } from "drizzle-orm";
import { db } from "@/app/db";
import { creatorSponsorship, user } from "@/app/db/schema";
import { getEntitlement } from "@/lib/services/entitlements";
import { ServiceError } from "@/lib/services/principal";
import { setSponsorship } from "@/lib/services/sponsorship";

const FUTURE = new Date(Date.now() + 24 * 60 * 60 * 1000);
const PAST = new Date(Date.now() - 60 * 60 * 1000);

test("platform sponsorship is versioned, expires, and rejects stale updates", {
	skip: !process.env.MCP_TEST_DATABASE_URL,
}, async () => {
	assert.equal(process.env.DATABASE_URL, process.env.MCP_TEST_DATABASE_URL);
	const creatorId = randomUUID();
	const otherId = randomUUID();
	await db.insert(user).values([
		{ id: creatorId, name: "T077 creator", email: `${creatorId}@example.test` },
		{ id: otherId, name: "T077 other", email: `${otherId}@example.test` },
	]);
	try {
		const active = await setSponsorship({
			creatorId,
			source: "plannerie",
			active: true,
			revision: 200,
			expiresAt: FUTURE,
		});
		assert.equal(active.revision, 200);
		assert.equal(active.expiresAt, FUTURE.toISOString());
		assert.equal((await getEntitlement(creatorId)).tier, "premium");
		assert.equal((await getEntitlement(creatorId)).sponsoredBy, "plannerie");

		// Equal revision + identical payload is idempotent.
		const same = await setSponsorship({
			creatorId,
			source: "plannerie",
			active: true,
			revision: 200,
			expiresAt: FUTURE,
		});
		assert.equal(same.revision, 200);

		// A newer revision revokes.
		await setSponsorship({
			creatorId,
			source: "plannerie",
			active: false,
			revision: 201,
		});
		assert.equal((await getEntitlement(creatorId)).tier, "free");

		// A delayed retry of the old active revision must not re-grant.
		await assert.rejects(
			() =>
				setSponsorship({
					creatorId,
					source: "plannerie",
					active: true,
					revision: 200,
					expiresAt: FUTURE,
				}),
			(error: unknown) =>
				error instanceof ServiceError &&
				error.code === "STALE_SPONSORSHIP" &&
				error.status === 409,
		);
		assert.equal((await getEntitlement(creatorId)).tier, "free");
		// Same revision with a different state is a conflict, not an overwrite.
		await assert.rejects(
			() =>
				setSponsorship({
					creatorId,
					source: "plannerie",
					active: true,
					revision: 201,
				}),
			(error: unknown) => error instanceof ServiceError && error.status === 409,
		);

		// An active row whose effective period elapsed grants nothing, even if a
		// revocation message never arrives.
		await setSponsorship({
			creatorId,
			source: "plannerie",
			active: true,
			revision: 202,
			expiresAt: PAST,
		});
		const row = await db.query.creatorSponsorship.findFirst({
			where: eq(creatorSponsorship.creatorId, creatorId),
		});
		assert.equal(row?.active, true);
		assert.equal(row?.revision, 202);
		assert.equal((await getEntitlement(creatorId)).tier, "free");

		await setSponsorship({
			creatorId,
			source: "plannerie",
			active: true,
			revision: 203,
			expiresAt: FUTURE,
		});
		assert.equal((await getEntitlement(creatorId)).tier, "premium");

		await assert.rejects(
			() =>
				setSponsorship({
					creatorId,
					source: "plannerie",
					active: true,
					revision: 1.5,
				}),
			(error: unknown) => error instanceof ServiceError && error.status === 400,
		);
		await assert.rejects(
			() =>
				setSponsorship({
					creatorId,
					source: "plannerie",
					active: true,
					revision: 204,
					expiresAt: "not-a-date",
				}),
			(error: unknown) => error instanceof ServiceError && error.status === 400,
		);

		// A creator with no sponsorship stays on their own tier.
		assert.equal((await getEntitlement(otherId)).tier, "free");
	} finally {
		await db
			.delete(creatorSponsorship)
			.where(eq(creatorSponsorship.creatorId, creatorId));
		await db.delete(user).where(eq(user.id, creatorId));
		await db.delete(user).where(eq(user.id, otherId));
	}
});
