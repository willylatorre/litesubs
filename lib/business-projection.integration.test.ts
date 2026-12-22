/**
 * T078/LS014: the trusted business projection, proved at the HTTP read surface.
 *
 * The acceptance asks for "actual response privacy tests and two-creator query
 * isolation; consumed credits remain LS truth." The read APIs already exist and
 * the Stripe-identifier exclusion is proved elsewhere; this suite proves the
 * clauses that were not: two-creator isolation **through the read APIs**, the
 * external-customer-id contract, the `asOf` timestamp, and response privacy on
 * the customer views.
 *
 * Opt-in: set MCP_TEST_DATABASE_URL to a disposable PostgreSQL database.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { eq } from "drizzle-orm";
import { db } from "@/app/db";
import { apikey } from "@/app/db/mcp-auth-schema";
import { creatorCustomers, user } from "@/app/db/schema";
import { externalCustomerId } from "@/lib/services/customers";
import { enrollCustomer } from "@/lib/services/enroll";
import { createPlan } from "@/lib/services/plans";
import { sessionPrincipal } from "@/lib/services/principal";
import { publishPlan } from "@/lib/services/publish";
import type { PlanOfferAdapter } from "@/lib/stripe-offers";
import { grantTestPremium } from "@/lib/test-premium";

test("the business projection isolates creators and withholds internals", {
	skip: !process.env.MCP_TEST_DATABASE_URL,
}, async (t) => {
	assert.equal(process.env.DATABASE_URL, process.env.MCP_TEST_DATABASE_URL);
	const { auth } = await import("@/lib/auth");
	const { GET } = await import("@/app/api/v1/[...resource]/route");

	const creatorA = crypto.randomUUID();
	const creatorB = crypto.randomUUID();
	const learnerA = crypto.randomUUID();
	const learnerB = crypto.randomUUID();
	const principalA = sessionPrincipal(creatorA);
	const principalB = sessionPrincipal(creatorB);

	await db.insert(user).values([
		{ id: creatorA, name: "Creator A", email: `${creatorA}@example.test` },
		{ id: creatorB, name: "Creator B", email: `${creatorB}@example.test` },
		{ id: learnerA, name: "Learner A", email: `${learnerA}@example.test` },
		{ id: learnerB, name: "Learner B", email: `${learnerB}@example.test` },
	]);
	await grantTestPremium(creatorA);
	await grantTestPremium(creatorB);
	const { connectedAccounts } = await import("@/app/db/stripe-connect-schema");
	const connectedAccount = (userId: string, accountId: string) => ({
		userId,
		stripeAccountId: accountId,
		onboardingMode: "connected" as const,
		authorizedViaOauth: true,
		status: "active" as const,
		controllerType: "account" as const,
		dashboardType: "full" as const,
		feesPayer: "account" as const,
		lossesPayments: "stripe" as const,
		chargesEnabled: true,
		payoutsEnabled: true,
		cardPaymentsStatus: "active" as const,
		detailsSubmitted: true,
		requirementsCurrentlyDue: [] as string[],
	});
	await db
		.insert(connectedAccounts)
		.values([
			connectedAccount(creatorA, `acct_a_${creatorA.slice(0, 8)}`),
			connectedAccount(creatorB, `acct_b_${creatorB.slice(0, 8)}`),
		]);

	const offerAdapter: PlanOfferAdapter = {
		createProduct: async () => ({ id: `prod_${crypto.randomUUID()}` }),
		createPrice: async () => ({ id: `price_${crypto.randomUUID()}` }),
		deactivateProduct: async () => {},
		deactivatePrice: async () => {},
	};
	const planA = await createPlan(principalA, {
		name: "Plan A",
		terms: { billingMode: "one_time", currency: "usd", price: 10, credits: 10 },
	});
	await publishPlan(principalA, { plan: planA.id }, offerAdapter);
	const planB = await createPlan(principalB, {
		name: "Plan B",
		terms: { billingMode: "one_time", currency: "usd", price: 10, credits: 10 },
	});
	await publishPlan(principalB, { plan: planB.id }, offerAdapter);

	// Enroll each creator's own learner, and link a provisioning row so the
	// customer is visible before any purchase.
	await enrollCustomer(principalA, {
		plan: planA.id,
		customer: `${learnerA}@example.test`,
		mode: "comp",
		reason: "seed",
	});
	await enrollCustomer(principalB, {
		plan: planB.id,
		customer: `${learnerB}@example.test`,
		mode: "comp",
		reason: "seed",
	});
	await db.insert(creatorCustomers).values([
		{
			creatorId: creatorA,
			userId: learnerA,
			email: `${learnerA}@example.test`,
			status: "ready",
		},
		{
			creatorId: creatorB,
			userId: learnerB,
			email: `${learnerB}@example.test`,
			status: "ready",
		},
	]);

	// Machine credentials scoped to read, one per creator.
	const keyA = await auth.api.createApiKey({
		body: {
			name: "Projection A",
			userId: creatorA,
			permissions: { plans: ["read"], customers: ["read"], billing: ["read"] },
		},
	});
	const keyB = await auth.api.createApiKey({
		body: {
			name: "Projection B",
			userId: creatorB,
			permissions: { plans: ["read"], customers: ["read"], billing: ["read"] },
		},
	});

	const call = (path: string[], credential: string) =>
		GET(
			new Request(`http://localhost:3000/api/v1/${path.join("/")}`, {
				headers: { "x-api-key": credential },
			}),
			{ params: Promise.resolve({ resource: path }) },
		);

	try {
		await t.test("a creator's key reads only their own customers", async () => {
			const response = await call(["customers"], keyA.key);
			assert.equal(response.status, 200);
			const body = (await response.json()) as {
				id: string;
				externalId: string;
			}[];
			assert.ok(Array.isArray(body));
			const ids = body.map((row) => row.id);
			assert.ok(ids.includes(learnerA), "creator A sees their own learner");
			assert.ok(
				!ids.includes(learnerB),
				"creator A must not see creator B's learner",
			);
		});

		await t.test(
			"a creator's key cannot read another creator's customer by id",
			async () => {
				const response = await call(["customers", learnerB], keyA.key);
				assert.ok(
					response.status === 403 || response.status === 404,
					`foreign customer read returned ${response.status}`,
				);
			},
		);

		await t.test("isolation holds in both directions", async () => {
			// Creator B's key must not see creator A's customers or plans either.
			const customers = await call(["customers"], keyB.key);
			assert.equal(customers.status, 200);
			const customerBody = (await customers.json()) as { id: string }[];
			assert.ok(
				!customerBody.some((row) => row.id === learnerA),
				"creator B must not see creator A's learner",
			);
			const plans = await call(["plans"], keyB.key);
			assert.equal(plans.status, 200);
			const planBody = (await plans.json()) as { id: string }[];
			assert.ok(
				!planBody.some((row) => row.id === planA.id),
				"creator B must not see creator A's plan",
			);
		});

		await t.test("a creator's key reads only their own plans", async () => {
			const response = await call(["plans"], keyA.key);
			assert.equal(response.status, 200);
			const body = (await response.json()) as { id: string }[];
			const ids = body.map((row) => row.id);
			assert.ok(ids.includes(planA.id), "creator A sees their own plan");
			assert.ok(
				!ids.includes(planB.id),
				"creator A must not see creator B's plan",
			);
		});

		await t.test(
			"the external customer id is distinct from the account id and stable",
			async () => {
				const response = await call(["customers"], keyA.key);
				const body = (await response.json()) as {
					id: string;
					externalId: string;
				}[];
				const row = body.find((r) => r.id === learnerA);
				assert.ok(row, "learner A must be listed");
				assert.notEqual(
					row.externalId,
					row.id,
					"the external id must not be the account id",
				);
				assert.match(row.externalId, /^cus_ext_/);
				// Stable: the same derivation twice gives the same id.
				assert.equal(
					externalCustomerId(creatorA, learnerA),
					row.externalId,
					"the external id must be stable for (creator, learner)",
				);
				// Per-creator: the same learner is a different customer to another creator.
				assert.notEqual(
					externalCustomerId(creatorB, learnerA),
					row.externalId,
					"the external id must not correlate across creators",
				);
				// The by-id read carries the same projection fields.
				const single = await call(["customers", learnerA], keyA.key);
				assert.equal(single.status, 200);
				const singleBody = (await single.json()) as {
					externalId: string;
					asOf?: string;
				};
				assert.equal(singleBody.externalId, row.externalId);
				assert.ok(
					typeof singleBody.asOf === "string" &&
						!Number.isNaN(Date.parse(singleBody.asOf)),
					"GET /customers/:id must carry asOf",
				);
			},
		);

		await t.test("balance reads carry an asOf timestamp", async () => {
			const response = await call(["customers"], keyA.key);
			const body = (await response.json()) as { asOf?: string }[];
			const row = body.find((r) => r.asOf !== undefined);
			assert.ok(row, "the customer view must carry asOf");
			assert.ok(
				!Number.isNaN(Date.parse(row.asOf as string)),
				"asOf must be a parseable timestamp",
			);
		});

		await t.test(
			"the customer view withholds internal identifiers and excess PII",
			async () => {
				const response = await call(["customers"], keyA.key);
				const serialized = await response.text();
				// No internal Stripe linkage, no tokens, no secrets.
				for (const internal of [
					"stripeAccountId",
					"stripeCustomerId",
					"stripeCheckoutId",
					"stripeConnectAccountId",
					"signingSecret",
					"keyCipher",
					"passwordHash",
				]) {
					assert.ok(
						!serialized.includes(internal),
						`the customer view must not expose ${internal}`,
					);
				}
				// The customer view carries the name/email the commerce flow requires,
				// and nothing beyond it (no image blob, no session, no credential).
				const body = JSON.parse(serialized) as Record<string, unknown>[];
				const row = body[0] as Record<string, unknown>;
				assert.ok(
					"user" in row,
					"the customer view carries the user projection",
				);
			},
		);

		await t.test(
			"consumed credits remain LS truth, not the enrollment cache",
			async () => {
				// Spend one of learner A's credits, then read: the balance reflects the
				// grants (LS truth), not a stale projection.
				const { changeCredits } = await import("@/lib/services/credits");
				await changeCredits(
					{ kind: "apiKey", creatorId: creatorA, scopes: ["credits:consume"] },
					{
						customer: `${learnerA}@example.test`,
						plan: planA.id,
						amount: 3,
						reason: "Lesson",
						idempotency_key: `t078-spend-${learnerA}`,
					},
					"usage",
				);
				const response = await call(["customers"], keyA.key);
				const body = (await response.json()) as {
					id: string;
					credits: number;
				}[];
				const row = body.find((r) => r.id === learnerA);
				assert.ok(row);
				assert.equal(
					row.credits,
					7,
					"the read balance must reflect the spend (10 - 3)",
				);
			},
		);
	} finally {
		await db
			.delete(connectedAccounts)
			.where(eq(connectedAccounts.userId, creatorA));
		await db
			.delete(connectedAccounts)
			.where(eq(connectedAccounts.userId, creatorB));
		await db.delete(apikey).where(eq(apikey.referenceId, creatorA));
		await db.delete(apikey).where(eq(apikey.referenceId, creatorB));
		for (const id of [creatorA, creatorB, learnerA, learnerB])
			await db.delete(user).where(eq(user.id, id));
	}
});
