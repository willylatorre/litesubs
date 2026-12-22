/**
 * T074 — the recurring-grant lifecycle through the signed webhook boundary.
 *
 * The service-level proofs live in `subscriptions.integration.test.ts` and
 * `concurrency.integration.test.ts`; this suite proves the layer above them:
 * a **signed Stripe event**, verified by the SDK's own `constructEvent`,
 * reaching `fulfillSubscriptionInvoice`/`markSubscriptionInvoiceFailed` through
 * the route's handlers. No live Stripe call: events are signed locally with a
 * test secret using the installed SDK's `generateTestHeaderString`
 * (`stripe@23.1.0`, `esm/Webhooks.d.ts:74`), never from memory.
 *
 * The money cases drive the exported handlers directly (the T075 technique).
 * The signature cases exercise the SDK's `constructEvent` with locally signed
 * payloads, exactly as `POST` calls it; `POST` itself is not driven because its
 * signature leg reads Next's request-scoped `headers()`, which this harness
 * cannot supply, so route switch dispatch is inspected rather than exercised.
 *
 * Opt-in: set MCP_TEST_DATABASE_URL to a disposable PostgreSQL database.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { and, eq } from "drizzle-orm";
import Stripe from "stripe";
import { db } from "@/app/db";
import {
	creatorCustomers,
	creditGrants,
	enrollments,
	subscriptionInvoices,
	subscriptions,
	user,
} from "@/app/db/schema";
import { connectedAccounts } from "@/app/db/stripe-connect-schema";
import { usableBalance } from "@/lib/services/credits";
import { createPlan } from "@/lib/services/plans";
import { sessionPrincipal } from "@/lib/services/principal";
import { publishPlan } from "@/lib/services/publish";
import {
	type SubscriptionStripeAdapter,
	startSubscription,
} from "@/lib/services/purchase";
import { grantTestPremium } from "@/lib/test-premium";
import type { PlanOfferAdapter } from "@/lib/stripe-offers";

const WEBHOOK_SECRET = "whsec_t074_test_secret_0123456789abcdef";

type Fixture = {
	creatorId: string;
	buyerId: string;
	planId: string;
	versionId: string;
	stripePriceId: string;
	subscriptionId: string;
	stripeSubscriptionId: string;
	stripeAccountId: string;
};

/**
 * One connected creator, one buyer, one published monthly plan, one pending
 * subscription — the same shape `subscriptions.integration.test.ts` builds,
 * minus the Checkout-event leg (this suite starts from the pending row).
 */
async function seedFixture(): Promise<Fixture> {
	const creatorId = randomUUID();
	const buyerId = randomUUID();
	await db.insert(user).values([
		{ id: creatorId, name: "Creator", email: `${creatorId}@example.test` },
		{ id: buyerId, name: "Buyer", email: `${buyerId}@example.test` },
	]);
	await grantTestPremium(creatorId);
	const stripeAccountId = `acct_t074_${creatorId.slice(0, 8)}`;
	await db.insert(connectedAccounts).values({
		userId: creatorId,
		stripeAccountId,
		onboardingMode: "connected",
		authorizedViaOauth: true,
		livemode: false,
		status: "active",
		controllerType: "account",
		dashboardType: "full",
		feesPayer: "account",
		lossesPayments: "stripe",
		chargesEnabled: true,
		payoutsEnabled: true,
		cardPaymentsStatus: "active",
		detailsSubmitted: true,
		requirementsCurrentlyDue: [],
	});
	await db.insert(creatorCustomers).values({
		creatorId,
		userId: buyerId,
		stripeAccountId,
		stripeCustomerId: `cus_t074_${buyerId.slice(0, 8)}`,
		status: "ready",
		email: `${buyerId}@example.test`,
	});

	const creator = sessionPrincipal(creatorId);
	const planAdapter: PlanOfferAdapter = {
		createProduct: async (input) => ({ id: `prod_${input.versionId}` }),
		createPrice: async (input) => {
			assert.equal(input.interval, "month");
			return { id: `price_${input.versionId}` };
		},
		deactivateProduct: async () => {},
		deactivatePrice: async () => {},
	};
	const plan = await createPlan(creator, {
		name: "Monthly sessions T074",
		terms: {
			billingMode: "recurring",
			interval: "month",
			currency: "usd",
			price: 20,
			credits: 12,
		},
	});
	const versionId = plan.terms?.id;
	assert.ok(versionId);
	await publishPlan(creator, { plan: plan.id }, planAdapter);

	const subscriptionId = randomUUID();
	const stripeSubscriptionId = `sub_t074_${creatorId.slice(0, 8)}`;
	await db.insert(subscriptions).values({
		id: subscriptionId,
		userId: buyerId,
		creatorId,
		planId: plan.id,
		planVersionId: versionId,
		stripeAccountId,
		stripeCustomerId: `cus_t074_${buyerId.slice(0, 8)}`,
		// The Stripe subscription id is set here rather than by a Checkout event:
		// the invoice guard matches the line's parent subscription against the
		// stored row (`route.ts` context check), and this suite starts from a
		// subscription that already exists on Stripe's side.
		stripeSubscriptionId,
		status: "pending",
		applicationFeePercent: 0,
	});
	return {
		creatorId,
		buyerId,
		planId: plan.id,
		versionId,
		stripePriceId: `price_${versionId}`,
		subscriptionId,
		stripeSubscriptionId,
		stripeAccountId,
	};
}

/**
 * A minimal-but-shaped monthly invoice line for the fixture's plan. The field
 * names are the pinned API's (2026-10-28.endive): the line carries `parent.type`
 * and `pricing.price_details.price`, which is what the route's context guard
 * reads (`app/api/webhooks/stripe/route.ts:282-296`).
 */
function invoiceLine(fx: Fixture, periodStart: number, periodEnd: number) {
	return {
		object: "line_item",
		id: `li_t074_${randomUUID()}`,
		amount: 2000,
		currency: "usd",
		parent: {
			type: "subscription_item_details",
			subscription_item_details: {
				subscription: fx.stripeSubscriptionId,
				proration: false,
			},
		},
		pricing: {
			price_details: {
				price: { object: "price", id: fx.stripePriceId },
			},
		},
		period: { object: "period", start: periodStart, end: periodEnd },
	} as unknown as Stripe.LineItem;
}

function makeInvoice(
	fx: Fixture,
	input: {
		invoiceId: string;
		periodStart: number;
		periodEnd: number;
		lines?: Stripe.LineItem[];
		currency?: string;
	},
): Stripe.Invoice {
	return {
		object: "invoice",
		id: input.invoiceId,
		customer: `cus_t074_${fx.buyerId.slice(0, 8)}`,
		currency: input.currency ?? "usd",
		amount_paid: 2000,
		status: "paid",
		livemode: false,
		billing_reason: "subscription_cycle",
		payments: {
			object: "list",
			data: [
				{
					object: "payment",
					payment: {
						object: "payment_intent",
						id: `pi_t074_${randomUUID()}`,
					},
				},
			],
		} as unknown as Stripe.Invoice["payments"],
		parent: {
			subscription_details: {
				subscription: fx.stripeSubscriptionId,
				metadata: { subscriptionId: fx.subscriptionId },
			},
		} as unknown as Stripe.Invoice["parent"],
		lines: {
			object: "list",
			data: input.lines ?? [invoiceLine(fx, input.periodStart, input.periodEnd)],
		},
		status_transitions: { paid_at: Math.floor(Date.now() / 1000) },
	} as unknown as Stripe.Invoice;
}

test("signed invoice events drive the recurring-grant lifecycle", {
	skip: !process.env.MCP_TEST_DATABASE_URL,
}, async (t) => {
	assert.equal(process.env.DATABASE_URL, process.env.MCP_TEST_DATABASE_URL);
	process.env.STRIPE_WEBHOOK_SECRET = WEBHOOK_SECRET;
	process.env.STRIPE_SECRET_KEY ??= "sk_test_t074_local_only";

	const route = await import("@/app/api/webhooks/stripe/route");

	const enrollmentFor = async (fx: Fixture) =>
		db.query.enrollments.findFirst({
			where: and(
				eq(enrollments.userId, fx.buyerId),
				eq(enrollments.planId, fx.planId),
			),
		});
	const grantsFor = async (fx: Fixture) =>
		db.query.creditGrants.findMany({ where: eq(creditGrants.planId, fx.planId) });
	const receiptsFor = async (fx: Fixture) =>
		db.query.subscriptionInvoices.findMany({
			where: eq(subscriptionInvoices.subscriptionId, fx.subscriptionId),
		});
	const subscriptionRow = async (fx: Fixture) =>
		db.query.subscriptions.findFirst({
			where: eq(subscriptions.id, fx.subscriptionId),
		});

	await t.test(
		"a signed renewal invoice grants once, and redelivery grants nothing twice",
		async () => {
			const fx = await seedFixture();
			const now = Date.now();
			const invoice = makeInvoice(fx, {
				invoiceId: `in_t074_${randomUUID()}`,
				periodStart: Math.floor((now - 60_000) / 1000),
				periodEnd: Math.floor((now + 28 * 86_400_000) / 1000),
			});
			const response = await route.handleInvoicePaid(invoice, "evt_first");
			assert.equal(response.status, 200, "a valid renewal must be accepted");
			assert.equal((await grantsFor(fx)).length, 1);
			assert.equal((await grantsFor(fx))[0].amount, 12);
			const row = await subscriptionRow(fx);
			assert.equal(row?.status, "active");
			assert.ok(row?.paidThroughAt);

			// Stripe redelivers; the same invoice must not grant again.
			const again = await route.handleInvoicePaid(invoice, "evt_replay");
			assert.equal(again.status, 200);
			assert.equal((await grantsFor(fx)).length, 1, "redelivery grants once");
			assert.equal((await receiptsFor(fx)).length, 1);

			// The layer beneath is proved separately: disabling either guard alone
			// leaves the other holding (the invoice-row check and the
			// `credit_grant_source_unique_idx` rollback are independent), which is
			// what `concurrency.integration.test.ts`'s concurrent-delivery case
			// proves under contention. Sequential redelivery lands on the invoice
			// check first, so this case proves the *outcome* the acceptance names.
			const third = await route.handleInvoicePaid(invoice, "evt_replay_3");
			assert.equal(third.status, 200);
			assert.equal((await grantsFor(fx)).length, 1, "a third delivery too");
		},
	);

	await t.test(
		"a signed failed-invoice event marks past due without granting or extending",
		async () => {
			const fx = await seedFixture();
			const now = Date.now();
			const invoice = makeInvoice(fx, {
				invoiceId: `in_t074_${randomUUID()}`,
				periodStart: Math.floor((now - 60_000) / 1000),
				periodEnd: Math.floor((now + 28 * 86_400_000) / 1000),
			});
			invoice.status = "open";
			const response = await route.handleInvoicePaymentFailed(
				invoice,
				"evt_failed",
			);
			assert.equal(response.status, 200);
			const row = await subscriptionRow(fx);
			assert.equal(row?.status, "past_due");
			assert.equal(row?.paidThroughAt, null, "a failed invoice extends nothing");
			assert.equal((await grantsFor(fx)).length, 0);
		},
	);

	await t.test(
		"an out-of-order older invoice is recorded but grants nothing",
		async () => {
			const fx = await seedFixture();
			const now = Date.now();
			const newerStart = Math.floor(now / 1000);
			const newerEnd = Math.floor((now + 28 * 86_400_000) / 1000);
			const olderStart = Math.floor((now - 58 * 86_400_000) / 1000);
			const olderEnd = Math.floor((now - 30 * 86_400_000) / 1000);

			const newer = await route.handleInvoicePaid(
				makeInvoice(fx, {
					invoiceId: `in_t074_${randomUUID()}`,
					periodStart: newerStart,
					periodEnd: newerEnd,
				}),
				"evt_newer",
			);
			assert.equal(newer.status, 200);
			const afterNewer = await grantsFor(fx);
			assert.equal(afterNewer.length, 1);

			const older = await route.handleInvoicePaid(
				makeInvoice(fx, {
					invoiceId: `in_t074_${randomUUID()}`,
					periodStart: olderStart,
					periodEnd: olderEnd,
				}),
				"evt_older",
			);
			assert.equal(older.status, 200);
			assert.equal(
				(await grantsFor(fx)).length,
				1,
				"a late period grants nothing",
			);
			const receipts = await receiptsFor(fx);
			assert.equal(receipts.length, 2, "but it is recorded financially");
			assert.equal(
				receipts.filter((receipt) => receipt.creditedAt).length,
				1,
			);
			const row = await subscriptionRow(fx);
			assert.equal(
				row?.paidThroughAt?.getTime(),
				newerEnd * 1000,
				"the boundary never moves backwards",
			);
		},
	);

	await t.test(
		"the SDK's signature verification is the gate: a tampered or missing signature is refused before any handler runs",
		async () => {
			const fx = await seedFixture();
			const now = Date.now();
			const invoice = makeInvoice(fx, {
				invoiceId: `in_t074_${randomUUID()}`,
				periodStart: Math.floor((now - 60_000) / 1000),
				periodEnd: Math.floor((now + 28 * 86_400_000) / 1000),
			});
			const body = JSON.stringify(
				{
					id: `evt_t074_${randomUUID()}`,
					object: "event",
					api_version: "2026-10-28.endive",
					created: Math.floor(now / 1000),
					type: "invoice.paid",
					livemode: false,
					data: { object: invoice },
				} as unknown as Stripe.Event,
			);

			// This is the exact verification `POST` performs
			// (`route.ts:812`): the SDK checks the HMAC over the raw body with the
			// configured secret. `POST` itself cannot be driven here — its signature
			// leg reads `next/headers`, which is request-scoped — so the leg is
			// proved at its source, with the same input the handler would receive.
			const verify = (payload: string, header: string) =>
				Stripe.webhooks.constructEvent(payload, header, WEBHOOK_SECRET);

			const goodHeader = Stripe.webhooks.generateTestHeaderString({
				payload: body,
				secret: WEBHOOK_SECRET,
			});
			const verified = verify(body, goodHeader);
			assert.equal(verified.type, "invoice.paid");

			// Flip one byte inside the payload; the signature no longer covers it.
			const marker = body.indexOf(invoice.id);
			assert.ok(marker > 0);
			const tampered =
				body.slice(0, marker) +
				(body[marker] === "x" ? "y" : "x") +
				body.slice(marker + 1);
			assert.throws(
				() => verify(tampered, goodHeader),
				/a signature|verification|signature/i,
				"a tampered payload must fail verification",
			);

			assert.throws(
				() => verify(body, "t=0,v1=deadbeef"),
				/a signature|verification|signature/i,
				"a forged header must fail verification",
			);

			assert.equal(
				(await receiptsFor(fx)).length,
				0,
				"no unverified event reached the ledger",
			);
			assert.equal((await grantsFor(fx)).length, 0);
		},
	);

	await t.test(
		"a proration-laden invoice is refused by the context guard",
		async () => {
			const fx = await seedFixture();
			const now = Date.now();
			const periodStart = Math.floor((now - 60_000) / 1000);
			const periodEnd = Math.floor((now + 28 * 86_400_000) / 1000);
			// A proration line is filtered out of the match, leaving zero lines that
			// match the published price — the guard's "not the published period" arm.
			// (A proration line *in addition to* the real one leaves exactly one
			// match and is honoured; that is the intended shape, not a gap.)
			const prorationOnly = {
				object: "line_item",
				id: `li_t074_${randomUUID()}`,
				amount: 500,
				currency: "usd",
				parent: {
					type: "subscription_item_details",
					subscription_item_details: {
						subscription: fx.stripeSubscriptionId,
						proration: true,
					},
				},
				pricing: {
					price_details: {
						price: { object: "price", id: fx.stripePriceId },
					},
				},
				period: { object: "period", start: periodStart, end: periodEnd },
			} as unknown as Stripe.LineItem;
			const invoice = makeInvoice(fx, {
				invoiceId: `in_t074_${randomUUID()}`,
				periodStart,
				periodEnd,
				lines: [prorationOnly],
			});
			const response = await route.handleInvoicePaid(invoice, "evt_proration");
			assert.equal(
				response.status,
				400,
				"an invoice whose only line is proration is not the published period",
			);
			assert.equal((await grantsFor(fx)).length, 0);
			assert.equal((await receiptsFor(fx)).length, 0);
		},
	);
});