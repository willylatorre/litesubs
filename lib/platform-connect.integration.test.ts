import assert from "node:assert/strict";
import { test } from "node:test";
import { eq } from "drizzle-orm";
import { db } from "@/app/db";
import { apikey } from "@/app/db/mcp-auth-schema";
import { creatorSponsorship, session, user } from "@/app/db/schema";

/**
 * T296: the platform channel, proved through the real route and the real
 * credential boundary — not a re-implementation of either.
 *
 * What a teacher's "Enable liteSubs" click in Plannerie must guarantee:
 *
 *   1. No secret, no connection: the shared-secret gate refuses anonymous and
 *      wrong-secret calls, and reports NOT_CONFIGURED honestly when unset.
 *   2. One click provisions everything: an unknown email gets a liteSubs
 *      account, sponsored Premium (granted by this same call — the teacher
 *      never touches a second product) and a scoped API key that actually
 *      works against `/api/v1/me` and `/api/v1/plans`.
 *   3. Reuse, not duplication: an existing same-email account is connected to
 *      its own data, and its password/name are never rewritten.
 *   4. Rotation, not accumulation: a second connect disables the previous
 *      platform key and the old secret stops working.
 *   5. Disconnect revokes: keys stop working and browser sessions are deleted.
 *   6. The browser handoff is a real Better Auth session cookie: it resolves
 *      through `auth.api.getSession`, so "Open liteSubs" lands signed in.
 *
 * Opt-in: set MCP_TEST_DATABASE_URL to a disposable PostgreSQL database.
 */

const SECRET = "platform-connect-test-secret-0123456789abcdef";

function platformRequest(body: unknown, secret: string | null = SECRET) {
	return new Request("http://localhost:3000/api/platform/connect", {
		method: "POST",
		headers: {
			"content-type": "application/json",
			...(secret ? { authorization: `Bearer ${secret}` } : {}),
		},
		body: JSON.stringify(body),
	});
}

test("the platform channel provisions, rotates and revokes a connection", {
	skip: !process.env.MCP_TEST_DATABASE_URL,
}, async (t) => {
	assert.equal(process.env.DATABASE_URL, process.env.MCP_TEST_DATABASE_URL);
	process.env.PLATFORM_SPONSORSHIP_SECRET = SECRET;
	process.env.BETTER_AUTH_SECRET ??= "test-better-auth-secret-0123456789abcdef";
	process.env.BETTER_AUTH_URL ??= "http://localhost:3000";

	const { POST } = await import("@/app/api/platform/connect/route");
	const { GET: v1GET } = await import("@/app/api/v1/[...resource]/route");
	const { auth } = await import("@/lib/auth");

	const v1 = (path: string, key: string) =>
		v1GET(
			new Request(`http://localhost:3000${path}`, {
				headers: { "x-api-key": key },
			}),
			{ params: Promise.resolve({ resource: path.replace("/api/v1/", "").split("/") }) },
		);

	// A dedicated email for the lifecycle cases below, so the no-sponsorship
	// refusal (which provisions no credential) cannot collide with them.
	const email = `${crypto.randomUUID()}@example.test`;
	let apiKey = "";
	let creatorId = "";

	await t.test("the shared-secret gate refuses anonymous and wrong-secret calls", async () => {
		const anonymous = await POST(platformRequest({ email }, null));
		assert.equal(anonymous.status, 401);
		const wrong = await POST(platformRequest({ email }, "not-the-secret"));
		assert.equal(wrong.status, 401);
		const configured = process.env.PLATFORM_SPONSORSHIP_SECRET;
		delete process.env.PLATFORM_SPONSORSHIP_SECRET;
		const unconfigured = await POST(platformRequest({ email }));
		assert.equal(unconfigured.status, 503);
		process.env.PLATFORM_SPONSORSHIP_SECRET = configured;
	});

	await t.test("one click provisions the account, Premium and a working key", async () => {
		const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
		const response = await POST(
			platformRequest({ email, name: "Teacher One", revision: 100, expiresAt }),
		);
		assert.equal(response.status, 200, await response.clone().text());
		const result = await response.json();
		creatorId = result.creatorId;
		apiKey = result.apiKey;
		assert.equal(result.created, true);
		assert.equal(result.tier, "premium");
		assert.ok(apiKey.startsWith("ls_"));
		assert.equal(result.session, undefined, "no browser session unless asked");
		const sponsorship = await db.query.creatorSponsorship.findFirst({
			where: eq(creatorSponsorship.creatorId, creatorId),
		});
		assert.equal(sponsorship?.revision, 100);
		assert.equal(sponsorship?.expiresAt?.toISOString(), expiresAt);

		// The raw key works against the real credential boundary, and carries the
		// scopes Plannerie needs — read plans, not just identify itself.
		const me = await v1("/api/v1/me", apiKey);
		assert.equal(me.status, 200, await me.clone().text());
		const identity = await me.json();
		assert.equal(identity.creatorId, creatorId);
		assert.equal(identity.tier, "premium");
		assert.deepEqual(identity.scopes.sort(), [
			"billing:read",
			"credits:consume",
			"customers:read",
			"customers:write",
			"plans:read",
			"plans:write",
		]);
		const plans = await v1("/api/v1/plans", apiKey);
		assert.equal(plans.status, 200);

		// The stored row is a hash, never the raw key.
		const stored = await db.query.apikey.findFirst({ where: eq(apikey.id, result.apiKeyId) });
		assert.ok(stored);
		assert.notEqual(stored.key, apiKey);
		assert.equal(stored.enabled, true);
	});

	await t.test("an existing same-email account is reused, not overwritten", async () => {
		const otherEmail = `${crypto.randomUUID()}@example.test`;
		const existingId = crypto.randomUUID();
		await db.insert(user).values({
			id: existingId,
			name: "Existing Name",
			email: otherEmail,
			emailVerified: false,
		});
		const response = await POST(platformRequest({ email: otherEmail, name: "New Name" }));
		assert.equal(response.status, 200);
		const result = await response.json();
		assert.equal(result.creatorId, existingId);
		assert.equal(result.created, false);
		const account = await db.query.user.findFirst({ where: eq(user.id, existingId) });
		assert.equal(account?.name, "Existing Name", "name is never rewritten");
		assert.equal(account?.emailVerified, true, "platform asserts the address it owns");
	});

	await t.test("reconnecting rotates the key: the old secret stops working", async () => {
		const response = await POST(platformRequest({ email }));
		assert.equal(response.status, 200);
		const rotated = await response.json();
		assert.equal(rotated.creatorId, creatorId);
		assert.notEqual(rotated.apiKey, apiKey);

		const oldKey = apiKey;
		const refused = await v1("/api/v1/me", oldKey);
		assert.equal(refused.status, 401, "the previous platform key is disabled");
		const fresh = await v1("/api/v1/me", rotated.apiKey);
		assert.equal(fresh.status, 200);

		const keys = await db.query.apikey.findMany({ where: eq(apikey.referenceId, creatorId) });
		assert.equal(keys.filter((k) => k.enabled).length, 1, "no accumulation of live keys");
		apiKey = rotated.apiKey;
	});

	await t.test("the browser handoff resolves as a real Better Auth session", async () => {
		const response = await POST(platformRequest({ email, session: true }));
		assert.equal(response.status, 200);
		const result = await response.json();
		assert.ok(result.session?.cookieValue);
		const cookieName = result.session.cookieName;
		assert.ok(cookieName.endsWith("better-auth.session_token"));

		const resolved = await auth.api.getSession({
			headers: new Headers({
				cookie: `${cookieName}=${encodeURIComponent(result.session.cookieValue)}`,
			}),
		});
		assert.ok(resolved?.user, "the signed cookie resolves to the provisioned creator");
		assert.equal(resolved.user.id, creatorId);
	});

	await t.test("disconnect revokes keys and deletes browser sessions", async () => {
		const response = await POST(platformRequest({ action: "disconnect", email }));
		assert.equal(response.status, 200);
		const result = await response.json();
		assert.equal(result.creatorId, creatorId);
		assert.ok(result.revoked >= 1);

		const refused = await v1("/api/v1/me", apiKey);
		assert.equal(refused.status, 401);
		const sessions = await db.query.session.findMany({ where: eq(session.userId, creatorId) });
		assert.equal(sessions.length, 0);
		// The account itself is left alone — disconnect is not a deletion.
		const account = await db.query.user.findFirst({ where: eq(user.id, creatorId) });
		assert.ok(account);
	});
});
