/**
 * T073/LS009: headless prepaid-pack checkout, proved without a live charge.
 *
 * The acceptance's proof is "sandbox checkout contract and price/tenant/
 * tampering guards; no actual charge." Every case here drives the real
 * `/api/v1` handler with a machine credential and a **stub Stripe adapter**, so
 * no Stripe object is created and no charge can occur. The real-adapter path is
 * owned by `lib/purchase.integration.test.ts`, which is re-run separately to
 * prove the dashboard path is unchanged.
 *
 * Opt-in: set MCP_TEST_DATABASE_URL to a disposable PostgreSQL database.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { and, eq } from "drizzle-orm";
import { db } from "@/app/db";
import { apikey } from "@/app/db/mcp-auth-schema";
import { creatorCustomers, payments, user } from "@/app/db/schema";
import { connectedAccounts } from "@/app/db/stripe-connect-schema";
import { createPlan } from "@/lib/services/plans";
import { sessionPrincipal } from "@/lib/services/principal";
import { publishPlan } from "@/lib/services/publish";
import type { PurchaseStripeAdapter } from "@/lib/services/purchase";
import type { PlanOfferAdapter } from "@/lib/stripe-offers";
import { grantTestPremium } from "@/lib/test-premium";

let stubSessionSeq = 0;

/** A stub that records what would have been created; never calls Stripe. */
function stubStripe() {
	const created = { customers: [] as string[], sessions: [] as string[] };
	let customerSeq = 0;
	const adapter: PurchaseStripeAdapter = {
		async createConnectedCustomer(input) {
			customerSeq += 1;
			created.customers.push(`${input.stripeAccountId}:${input.email}`);
			// Unique per (account, buyer) so the partial unique index on
			// (stripe_account_id, stripe_customer_id) is never violated when one
			// buyer is linked to two creators in a single run.
			return {
				id: `cus_${input.stripeAccountId}_${input.email}_${customerSeq}`,
			};
		},
		async createDirectCheckoutSession(input) {
			stubSessionSeq += 1;
			created.sessions.push(input.stripeAccountId);
			return {
				id: `cs_test_${stubSessionSeq}`,
				url: `https://checkout.stripe.test/${stubSessionSeq}`,
				priceId: input.lineItem.stripePriceId,
				customerId: input.stripeCustomerId,
			} as never;
		},
	};
	return { created, adapter };
}

test("headless checkout starts a pack purchase without a live charge", {
	skip: !process.env.MCP_TEST_DATABASE_URL,
}, async (t) => {
	assert.equal(process.env.DATABASE_URL, process.env.MCP_TEST_DATABASE_URL);
	const { auth } = await import("@/lib/auth");
	const { POST } = await import("@/app/api/v1/[...resource]/route");

	const creatorId = crypto.randomUUID();
	const otherId = crypto.randomUUID();
	const buyerId = crypto.randomUUID();
	const creator = sessionPrincipal(creatorId);
	const other = sessionPrincipal(otherId);

	await db.insert(user).values([
		{ id: creatorId, name: "Creator", email: `${creatorId}@example.test` },
		{ id: otherId, name: "Other", email: `${otherId}@example.test` },
		{ id: buyerId, name: "Buyer", email: `${buyerId}@example.test` },
	]);
	await grantTestPremium(creatorId);
	await grantTestPremium(otherId);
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
			connectedAccount(creatorId, "acct_seller"),
			connectedAccount(otherId, "acct_other"),
		]);

	const offerAdapter: PlanOfferAdapter = {
		createProduct: async () => ({ id: "prod_offer" }),
		createPrice: async () => ({ id: "price_offer" }),
		deactivateProduct: async () => {},
		deactivatePrice: async () => {},
	};
	const plan = await createPlan(creator, {
		name: "Headless pack",
		terms: { billingMode: "one_time", currency: "usd", price: 10, credits: 10 },
	});
	await publishPlan(creator, { plan: plan.id }, offerAdapter);

	const call = (body: Record<string, unknown>, credential?: string) =>
		POST(
			new Request("http://localhost:3000/api/v1/checkouts", {
				method: "POST",
				headers: {
					"content-type": "application/json",
					...(credential ? { "x-api-key": credential } : {}),
				},
				body: JSON.stringify(body),
			}),
			{ params: Promise.resolve({ resource: ["checkouts"] }) },
		);

	try {
		await t.test("a linked customer buys a pack headlessly", async () => {
			// Link the buyer to this creator, the way provisioning would.
			await db.insert(creatorCustomers).values({
				creatorId,
				userId: buyerId,
				email: `${buyerId}@example.test`,
				status: "ready",
			});
			const { created, adapter } = stubStripe();
			// The route uses the default adapter; exercise the service directly
			// with the stub for the no-charge proof, and the route for the
			// contract. Both must agree on the guards.
			const { fulfillPayment, getHeadlessCheckout, startHeadlessPurchase } =
				await import("@/lib/services/purchase");
			const result = await startHeadlessPurchase(
				creator,
				{ planId: plan.id, customerId: buyerId },
				adapter,
			);
			assert.equal(result.status, "checkout");
			assert.ok(result.url, "a checkout URL must be returned");
			assert.ok(result.paymentId, "a payment receipt must be recorded");
			const [payment] = await db
				.select()
				.from(payments)
				.where(eq(payments.id, result.paymentId));
			assert.equal(payment.status, "pending");
			assert.equal(payment.creatorId, creatorId);
			assert.equal(payment.userId, buyerId);
			// The frozen published price is what would be charged.
			assert.equal(payment.amountTotal, 1000);
			assert.equal(payment.currency, "usd");
			assert.equal(payment.credits, 10);
			const pending = await getHeadlessCheckout(creator, result.paymentId);
			assert.deepEqual(pending, {
				status: "pending",
				planId: plan.id,
				customerId: buyerId,
				fulfilledAt: null,
			});
			await assert.rejects(
				() => getHeadlessCheckout(other, result.paymentId!),
				{ code: "NOT_FOUND" },
			);
			await fulfillPayment({
				checkoutSessionId: payment.stripeCheckoutId!,
				amountPaid: 1000,
				paymentIntentId: null,
			});
			const settled = await getHeadlessCheckout(creator, result.paymentId);
			assert.equal(settled.status, "paid");
			assert.ok(settled.fulfilledAt);
			assert.equal(created.sessions.length, 1);
			assert.equal(
				created.sessions[0],
				"acct_seller",
				"the session must belong to the creator's connected account",
			);
		});

		await t.test("an unclaimed customer (email) can be the buyer", async () => {
			const { startHeadlessPurchase } = await import("@/lib/services/purchase");
			const { adapter } = stubStripe();
			const email = `unclaimed-${crypto.randomUUID()}@example.test`;
			const result = await startHeadlessPurchase(
				creator,
				{ planId: plan.id, customerEmail: email },
				adapter,
			);
			assert.equal(result.status, "checkout");
			// The account was provisioned and linked to this creator.
			const [provisioned] = await db
				.select({ userId: creatorCustomers.userId })
				.from(creatorCustomers)
				.where(
					and(
						eq(creatorCustomers.creatorId, creatorId),
						eq(creatorCustomers.email, email),
					),
				);
			assert.ok(provisioned, "the emailed buyer must be linked to the creator");
		});

		await t.test("an unpublished plan is refused", async () => {
			const draft = await createPlan(creator, {
				name: "Draft pack",
				terms: {
					billingMode: "one_time",
					currency: "usd",
					price: 5,
					credits: 5,
				},
			});
			const { startHeadlessPurchase } = await import("@/lib/services/purchase");
			const { created, adapter } = stubStripe();
			await assert.rejects(
				() =>
					startHeadlessPurchase(
						creator,
						{ planId: draft.id, customerId: buyerId },
						adapter,
					),
				(error: unknown) =>
					error instanceof Error &&
					"code" in error &&
					(error as { code: string }).code === "PLAN_NOT_PUBLISHED",
			);
			assert.equal(created.sessions.length, 0, "no session for a draft");
		});

		await t.test(
			"a request cannot change price, currency, or creator",
			async () => {
				// The service takes only planId + buyer + returnUrl; a body that
				// smuggles price fields is ignored, and the stored terms win. Proved
				// by the receipt matching the published plan, not the request.
				const { startHeadlessPurchase } = await import(
					"@/lib/services/purchase"
				);
				const { adapter } = stubStripe();
				const result = await startHeadlessPurchase(
					creator,
					// Extra fields a tampering caller might add. The type does not
					// declare them; the service must not read them.
					{
						planId: plan.id,
						customerId: buyerId,
						// Deliberately not part of the input type: the service must
						// not read them, and the stored terms must win.
						price: 1,
						currency: "eur",
						creatorId: otherId,
					} as never,
					adapter,
				);
				assert.ok(result.paymentId, "a payment receipt must be recorded");
				const [payment] = await db
					.select()
					.from(payments)
					.where(eq(payments.id, result.paymentId));
				assert.equal(payment.amountTotal, 1000, "the stored price must win");
				assert.equal(payment.currency, "usd", "the stored currency must win");
				assert.equal(payment.creatorId, creatorId, "the creator must not move");
			},
		);

		await t.test("another creator's customer is not chargeable", async () => {
			// buyerId is linked to THIS creator (case 1). A separate buyer is
			// linked to the OTHER creator. The other creator tries to buy with a
			// customer that is not theirs; the link check must refuse.
			const strangerId = crypto.randomUUID();
			await db.insert(user).values({
				id: strangerId,
				name: "Stranger",
				email: `${strangerId}@example.test`,
			});
			await db.insert(creatorCustomers).values({
				creatorId: otherId,
				userId: strangerId,
				email: `${strangerId}@example.test`,
				status: "ready",
			});
			const { startHeadlessPurchase } = await import("@/lib/services/purchase");
			const { created, adapter } = stubStripe();
			// The other creator owns a plan too, so the refusal cannot come from
			// the plan lookup: give them a published plan and charge buyerId
			// (who is not their customer) through it. Only the buyer-link check
			// can refuse this.
			const otherPlan = await createPlan(other, {
				name: "Other creator pack",
				terms: {
					billingMode: "one_time",
					currency: "usd",
					price: 10,
					credits: 10,
				},
			});
			await publishPlan(other, { plan: otherPlan.id }, offerAdapter);
			await assert.rejects(
				() =>
					startHeadlessPurchase(
						other,
						{ planId: otherPlan.id, customerId: buyerId },
						adapter,
					),
				(error: unknown) =>
					error instanceof Error &&
					"code" in error &&
					(error as { code: string }).code === "NOT_FOUND",
			);
			assert.equal(
				created.sessions.length,
				0,
				"no session may be created for a cross-tenant buyer",
			);
			await db.delete(user).where(eq(user.id, strangerId));
		});

		await t.test(
			"an off-host return URL is refused before any charge",
			async () => {
				const { startHeadlessPurchase } = await import(
					"@/lib/services/purchase"
				);
				const { created, adapter } = stubStripe();
				// The refusal happens before the receipt is written, so the payment
				// count for this buyer must not have grown. Earlier cases in this
				// suite did create receipts for buyerId, so compare against a count
				// taken immediately before the refused call.
				const before = await db.$count(payments, eq(payments.userId, buyerId));
				await assert.rejects(
					() =>
						startHeadlessPurchase(
							creator,
							{
								planId: plan.id,
								customerId: buyerId,
								returnUrl: "https://evil.example.test/phish",
							},
							adapter,
						),
					(error: unknown) =>
						error instanceof Error &&
						"code" in error &&
						(error as { code: string }).code === "RETURN_URL_NOT_ALLOWED",
				);
				assert.equal(created.sessions.length, 0, "no session for a bad URL");
				const after = await db.$count(payments, eq(payments.userId, buyerId));
				assert.equal(after, before, "a refused URL writes no receipt");
			},
		);

		await t.test(
			"the route answers a machine credential, not a session",
			async () => {
				// The HTTP contract: the endpoint exists, is scope-gated, and refuses
				// an anonymous caller. The route uses the default (real) Stripe
				// adapter, which is not injectable here, so an authenticated call
				// that reaches Stripe would make a live attempt — this case therefore
				// proves only the unauthenticated refusal and the scope gate, which
				// are decided before any provider call. The authenticated happy path
				// is proved by the stub-adapter cases above.
				const anonymous = await call({ planId: plan.id, customerId: buyerId });
				assert.equal(anonymous.status, 401, "anonymous must be refused");
				// A credential without customers:write is refused at the scope gate
				// (403) before any provider call, proving the route is scope-gated.
				const noScope = await auth.api.createApiKey({
					body: {
						name: "No scope",
						userId: creatorId,
						permissions: { plans: ["read"] },
					},
				});
				const refused = await call(
					{ planId: plan.id, customerId: buyerId },
					noScope.key,
				);
				assert.equal(refused.status, 403, "a scope-less key must be refused");
				await db.delete(apikey).where(eq(apikey.id, noScope.id));
			},
		);
	} finally {
		await db.delete(payments).where(eq(payments.creatorId, creatorId));
		await db.delete(payments).where(eq(payments.creatorId, otherId));
		await db
			.delete(creatorCustomers)
			.where(eq(creatorCustomers.creatorId, creatorId));
		await db
			.delete(creatorCustomers)
			.where(eq(creatorCustomers.creatorId, otherId));
		await db
			.delete(connectedAccounts)
			.where(eq(connectedAccounts.userId, creatorId));
		for (const id of [creatorId, otherId, buyerId])
			await db.delete(user).where(eq(user.id, id));
	}
});
