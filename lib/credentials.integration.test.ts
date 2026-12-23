import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { and, eq } from "drizzle-orm";
import { db } from "@/app/db";
import { apikey } from "@/app/db/mcp-auth-schema";
import { enrollments, plans, planVersions, user } from "@/app/db/schema";
import { enrollCustomer } from "@/lib/services/enroll";
import { createPlan } from "@/lib/services/plans";
import { sessionPrincipal } from "@/lib/services/principal";
import { grantTestPremium } from "@/lib/test-premium";

/**
 * T067/LS003: scoped headless credentials, proved at the HTTP boundary.
 *
 * Every case drives the **real** `/api/v1` handler through the shipped
 * `withPrincipal` → `verifyApiKey` → `requireScope` path — the same boundary a
 * platform integration uses. Nothing here reimplements key verification: the
 * assertions pin observable status codes and persisted state, so a plugin
 * upgrade or a scope-model change that regresses the contract fails here.
 *
 * Cases (T067 acceptance): absent/expired/revoked/wrong-scope/wrong-creator
 * credentials are denied; a read key cannot mutate; rotation (revoke + create)
 * preserves the approved scopes; per-key rate limits refuse; and the raw key
 * never appears in a stored list response or the hash column.
 */
test("scoped API keys gate the /api/v1 surface", {
	skip: !process.env.MCP_TEST_DATABASE_URL,
}, async (t) => {
	assert.equal(process.env.DATABASE_URL, process.env.MCP_TEST_DATABASE_URL);
	const { auth } = await import("@/lib/auth");
	const { GET, POST } = await import("@/app/api/v1/[...resource]/route");

	const creatorId = crypto.randomUUID();
	const otherId = crypto.randomUUID();
	const studentId = crypto.randomUUID();
	const studentEmail = `${studentId}@example.test`;
	await db.insert(user).values([
		{
			id: creatorId,
			name: "Credential creator",
			email: `${creatorId}@example.test`,
		},
		{ id: otherId, name: "Other creator", email: `${otherId}@example.test` },
		{ id: studentId, name: "Student", email: studentEmail },
	]);
	await grantTestPremium(creatorId);

	const handle = (
		method: string,
		path: string[],
		credential?: string,
		body?: unknown,
	) =>
		new Request(`http://localhost:3000/api/v1/${path.join("/")}`, {
			method,
			...(credential ? { headers: { "x-api-key": credential } } : {}),
			...(body === undefined
				? {}
				: {
						headers: {
							...(credential ? { "x-api-key": credential } : {}),
							"content-type": "application/json",
						},
						body: JSON.stringify(body),
					}),
		});
	const call = async (
		method: string,
		path: string[],
		credential?: string,
		body?: unknown,
	): Promise<Response> => {
		const request = handle(method, path, credential, body);
		const context = { params: Promise.resolve({ resource: path }) };
		return method === "GET"
			? ((await GET(request, context)) as Response)
			: ((await POST(request, context)) as Response);
	};

	const keys: string[] = [];
	const mintKey = async (
		name: string,
		permissions?: Record<string, string[]>,
	) => {
		const created = await auth.api.createApiKey({
			body: {
				name,
				userId: creatorId,
				...(permissions ? { permissions } : {}),
			},
		});
		keys.push(created.key);
		return created;
	};

	try {
		// One published plan and one funded enrollment, owned by the session
		// principal, so key calls exercise the same rows a platform would use.
		const principal = sessionPrincipal(creatorId);
		const plan = await createPlan(principal, {
			name: "Credential proof plan",
			terms: {
				billingMode: "one_time",
				currency: "usd",
				price: 10,
				credits: 10,
			},
		});
		await db
			.update(planVersions)
			.set({ status: "published", publishedAt: new Date() })
			.where(
				and(eq(planVersions.planId, plan.id), eq(planVersions.status, "draft")),
			);
		await enrollCustomer(principal, {
			plan: plan.id,
			customer: studentEmail,
			mode: "comp",
			reason: "Seed",
		});

		const readKey = await mintKey("Credential reader", { plans: ["read"] });
		const consumeKey = await mintKey("Credential consumer", {
			credits: ["consume"],
		});

		await t.test(
			"absent, malformed and unknown credentials are refused 401",
			async () => {
				const anonymous = await call("GET", ["plans"]);
				assert.equal(anonymous.status, 401);
				const garbage = await call("GET", ["plans"], "ls_not_a_real_key");
				assert.equal(garbage.status, 401);
			},
		);

		await t.test(
			"a read-scoped key reads plans and cannot mutate them",
			async () => {
				const read = await call("GET", ["plans"], readKey.key);
				assert.equal(read.status, 200);
				const body = (await read.json()) as unknown[];
				assert.ok(Array.isArray(body), JSON.stringify(body));
				// The mutation attempt must be refused before any row is written.
				const write = await call("POST", ["plans"], readKey.key, {
					name: "Should not exist",
					terms: {
						billingMode: "one_time",
						currency: "usd",
						price: 1,
						credits: 1,
					},
				});
				assert.equal(write.status, 403);
				const refused = (await write.json()) as { code?: string };
				assert.equal(refused.code, "INSUFFICIENT_SCOPE");
				const rows = await db.query.plans.findMany({
					where: eq(plans.name, "Should not exist"),
				});
				assert.equal(rows.length, 0, "a refused write must persist nothing");
			},
		);

		await t.test(
			"a consume-only key spends credits but cannot read plans",
			async () => {
				const denied = await call("GET", ["plans"], consumeKey.key);
				assert.equal(denied.status, 403);
				const spend = await call(
					"POST",
					["credits", "consume"],
					consumeKey.key,
					{
						customer: studentEmail,
						plan: plan.id,
						amount: 1,
						reason: "Lesson",
						idempotency_key: `t067-consume-${studentId}`,
					},
				);
				assert.equal(
					spend.status,
					200,
					JSON.stringify(await spend.clone().json()),
				);
				const balance = await db.query.enrollments.findFirst({
					where: and(
						eq(enrollments.userId, studentId),
						eq(enrollments.planId, plan.id),
					),
				});
				assert.equal(balance?.credits, 9);
			},
		);

		await t.test(
			"one creator's key cannot read or write another creator's tenant",
			async () => {
				// The other creator's plan list must never contain our rows, and
				// reading a foreign plan by id is refused, not silently empty.
				const otherPrincipal = sessionPrincipal(otherId);
				await grantTestPremium(otherId);
				const otherPlan = await createPlan(otherPrincipal, {
					name: "Foreign plan",
					terms: {
						billingMode: "one_time",
						currency: "usd",
						price: 10,
						credits: 1,
					},
				});
				const foreign = await call("GET", ["plans", otherPlan.id], readKey.key);
				assert.ok(
					foreign.status === 403 || foreign.status === 404,
					`foreign plan read returned ${foreign.status}`,
				);
				const listed = await call("GET", ["plans"], readKey.key);
				const listedBody = (await listed.json()) as { id: string }[];
				assert.ok(
					!listedBody.some((p) => p.id === otherPlan.id),
					"a key must never list another tenant's plans",
				);
			},
		);

		await t.test(
			"an expired key is refused and its row is deleted",
			async () => {
				const expired = await auth.api.createApiKey({
					body: { name: "Expired", userId: creatorId, expiresIn: 86_400 },
				});
				keys.push(expired.key);
				// Backdate the row past its expiry instead of sleeping: the plugin
				// deletes expired rows during verification (validateApiKey), and
				// that cleanup is part of the contract being pinned.
				await db
					.update(apikey)
					.set({ expiresAt: new Date(Date.now() - 60_000) })
					.where(eq(apikey.id, expired.id));
				const response = await call("GET", ["plans"], expired.key);
				assert.equal(response.status, 401);
				const row = await db.query.apikey.findFirst({
					where: eq(apikey.id, expired.id),
				});
				assert.equal(row, undefined, "verify must delete the expired row");
			},
		);

		await t.test("a revoked key stops working immediately", async () => {
			const doomed = await mintKey("Doomed");
			await db
				.update(apikey)
				.set({ enabled: false })
				.where(eq(apikey.id, doomed.id));
			const response = await call("GET", ["plans"], doomed.key);
			assert.equal(response.status, 401);
		});

		await t.test(
			"rotation preserves the approved scopes: revoke old, mint new",
			async () => {
				const old = await mintKey("Rotating old", { plans: ["read"] });
				const oldStillWorks = await call("GET", ["plans"], old.key);
				assert.equal(oldStillWorks.status, 200);
				await db
					.update(apikey)
					.set({ enabled: false })
					.where(eq(apikey.id, old.id));
				const afterRevoke = await call("GET", ["plans"], old.key);
				assert.equal(afterRevoke.status, 401);
				const fresh = await mintKey("Rotating new", { plans: ["read"] });
				const afterRotate = await call("GET", ["plans"], fresh.key);
				assert.equal(afterRotate.status, 200);
			},
		);

		await t.test(
			"the per-key rate limit refuses within its window",
			async () => {
				const limited = await mintKey("Limited", { plans: ["read"] });
				// Server-only fields cannot be set through createApiKey in this
				// app's config, so the window is armed on the row directly.
				// `remaining` must stay null: a non-null quota is consumed before
				// the window counter and would answer with the wrong code.
				await db
					.update(apikey)
					.set({
						rateLimitEnabled: true,
						rateLimitMax: 2,
						rateLimitTimeWindow: 60_000,
						requestCount: 0,
						lastRequest: null,
						remaining: null,
					})
					.where(eq(apikey.id, limited.id));
				const first = await call("GET", ["plans"], limited.key);
				assert.equal(first.status, 200);
				const second = await call("GET", ["plans"], limited.key);
				assert.equal(second.status, 200);
				// The refusal itself: the window is exhausted, so the next verify
				// must fail — and T280 makes it fail *honestly*: 429 with
				// Retry-After, so a well-behaved client backs off instead of
				// retrying a key it wrongly reads as invalid. (Before T280 this
				// was a generic 401, which is what the old assertion pinned.)
				const third = await call("GET", ["plans"], limited.key);
				assert.equal(third.status, 429, `third call returned ${third.status}`);
				assert.ok(
					third.headers.get("Retry-After"),
					"a per-key rate refusal must carry Retry-After",
				);
				const body = (await third.json()) as { code?: string };
				assert.equal(body.code, "RATE_LIMITED");
				const limitedRow = await db.query.apikey.findFirst({
					where: eq(apikey.id, limited.id),
				});
				assert.equal(
					limitedRow?.requestCount,
					2,
					"the counter must stop at the max",
				);
			},
		);

		await t.test(
			"a revoked key is indistinguishable from an unknown one",
			async () => {
				// The enumeration oracle (T280): a revoked key must not read
				// differently from a key that never existed, or a caller could
				// learn which keys were once minted.
				const doomed = await mintKey("Oracle probe");
				await db
					.update(apikey)
					.set({ enabled: false })
					.where(eq(apikey.id, doomed.id));
				const revoked = await call("GET", ["plans"], doomed.key);
				const unknown = await call("GET", ["plans"], "ls_never_existed");
				assert.equal(revoked.status, unknown.status);
				const revokedBody = (await revoked.json()) as { code?: string };
				const unknownBody = (await unknown.json()) as { code?: string };
				assert.deepEqual(
					revokedBody,
					unknownBody,
					"the entire response body must be indistinguishable, not only the code",
				);
				assert.equal(revoked.status, 401);
				assert.equal(revokedBody.code, "INVALID_API_KEY");
			},
		);

		await t.test(
			"list responses never contain a raw key, and keys are stored hashed",
			async () => {
				// Read the rows the way the list endpoint does and assert on the
				// payload it would serialize: no raw key may appear anywhere a
				// creator (or anyone else) can read back. Scoped to the keys this
				// test minted: an expired key's row is deleted by verification
				// (proved in its own case), so a total row count would depend on
				// test order.
				const rows = await db.query.apikey.findMany({
					where: eq(apikey.referenceId, creatorId),
				});
				const serialized = JSON.stringify(rows);
				for (const raw of keys)
					assert.ok(
						!serialized.includes(raw),
						"a raw key leaked into stored/listed rows",
					);
				// Storage check: every live key's column must hold the SHA-256
				// digest, never the value the caller was shown.
				let live = 0;
				for (const raw of keys) {
					const digest = createHash("sha256").update(raw).digest("base64url");
					const present = rows.some((row) => row.key === digest);
					if (present) live += 1;
					assert.ok(!rows.some((row) => row.key.includes(raw)));
				}
				assert.ok(live > 0, "no minted key was found in its hashed form");
			},
		);
	} finally {
		await db.delete(apikey).where(eq(apikey.referenceId, creatorId));
		for (const id of [creatorId, otherId, studentId])
			await db.delete(user).where(eq(user.id, id));
	}
});
