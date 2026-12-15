/**
 * Monthly subscription fulfillment is exercised through the real services and
 * PostgreSQL transaction boundary. Only Stripe's HTTP adapter is substituted;
 * the contract under test is one pending subscription, followed by one paid,
 * period-bound grant even when invoice and Checkout events arrive out of order.
 *
 * Stripe/portal HTTP adapters are substituted; DB-backed coverage is opt-in via
 * MCP_TEST_DATABASE_URL against a disposable, migrated PostgreSQL database.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { and, eq } from "drizzle-orm";
import { db } from "@/app/db";
import {
	creatorCustomers,
	creditGrants,
	enrollments,
	subscriptionInvoices,
	subscriptions,
	transactions,
	user,
} from "@/app/db/schema";
import { connectedAccounts } from "@/app/db/stripe-connect-schema";
import {
	type BillingPortalAdapter,
	createCustomerBillingPortalSession,
} from "@/lib/services/billing-portal";
import { usableBalance } from "@/lib/services/credits";
import { getCustomer, listCustomers } from "@/lib/services/customers";
import { createPlan, updatePlan } from "@/lib/services/plans";
import { grantTestPremium } from "@/lib/test-premium";
import { sessionPrincipal } from "@/lib/services/principal";
import { publishPlan } from "@/lib/services/publish";
import {
	attachStripeSubscription,
	fulfillSubscriptionInvoice,
	getHeadlessCheckout,
	markSubscriptionInvoiceFailed,
	type SubscriptionStripeAdapter,
	startSubscription,
} from "@/lib/services/purchase";
import {
	type SubscriptionManagementAdapter,
	syncSubscriptionFromStripe,
	updateCustomerSubscriptionCancellation,
} from "@/lib/services/subscriptions";
import type { PlanOfferAdapter } from "@/lib/stripe-offers";
import { isSubscriptionOverdue } from "@/lib/subscription-state";

test("monthly renewals grant paid periods once and failed/late invoices do not extend access", {
	skip: !process.env.MCP_TEST_DATABASE_URL,
}, async () => {
	assert.equal(process.env.DATABASE_URL, process.env.MCP_TEST_DATABASE_URL);
	const creatorId = crypto.randomUUID();
	const secondCreatorId = crypto.randomUUID();
	const buyerId = crypto.randomUUID();
	const strangerId = crypto.randomUUID();
	const creator = sessionPrincipal(creatorId);
	await db.insert(user).values([
		{ id: creatorId, name: "Creator", email: `${creatorId}@example.test` },
		{
			id: secondCreatorId,
			name: "Second creator",
			email: `${secondCreatorId}@example.test`,
		},
		{ id: buyerId, name: "Buyer", email: `${buyerId}@example.test` },
		{ id: strangerId, name: "Stranger", email: `${strangerId}@example.test` },
	]);
	// Recurring plans are Premium-only; this fixture says so explicitly.
	await grantTestPremium(creatorId);
	await grantTestPremium(secondCreatorId);

	await db.insert(connectedAccounts).values({
		userId: creatorId,
		stripeAccountId: `acct_${creatorId}`,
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
	await db.insert(connectedAccounts).values({
		userId: secondCreatorId,
		stripeAccountId: `acct_${secondCreatorId}`,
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
		stripeAccountId: `acct_${creatorId}`,
		stripeCustomerId: `cus_${buyerId}`,
		status: "ready",
		email: `${buyerId}@example.test`,
	});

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
		name: "Monthly sessions",
		terms: {
			billingMode: "recurring",
			interval: "month",
			currency: "usd",
			price: 20,
			credits: 12,
		},
	});
	const firstVersionId = plan.terms?.id;
	assert.ok(firstVersionId);
	await publishPlan(creator, { plan: plan.id }, planAdapter);

	const idempotentSessions = new Map<string, { id: string; url: string }>();
	const checkoutInputs: Parameters<
		SubscriptionStripeAdapter["createDirectSubscriptionCheckoutSession"]
	>[0][] = [];
	const adapter: SubscriptionStripeAdapter = {
		createConnectedCustomer: async () => ({ id: `cus_${buyerId}` }),
		async createDirectSubscriptionCheckoutSession(input) {
			const key = input.idempotencyKey as string;
			const existing = idempotentSessions.get(key);
			if (existing) return existing as never;
			const session = {
				id: `cs_${creatorId}_${idempotentSessions.size + 1}`,
				url: `https://checkout.stripe.test/${idempotentSessions.size + 1}`,
			};
			checkoutInputs.push(input);
			idempotentSessions.set(key, session);
			return session as never;
		},
	};

	// A live connected account sells monthly plans too: the live-release gate has
	// been lifted, so mode must no longer block the flow.
	await db
		.update(connectedAccounts)
		.set({ livemode: true })
		.where(eq(connectedAccounts.userId, creatorId));
	const liveStart = await startSubscription(
		creator,
		{ planId: plan.id, userId: buyerId },
		adapter,
	).catch((error: { code?: string }) => error);
	assert.notEqual(
		(liveStart as { code?: string }).code,
		"SUBSCRIPTIONS_SANDBOX_ONLY",
		"a live account must not be blocked by the removed sandbox gate",
	);
	await db
		.update(connectedAccounts)
		.set({ livemode: false })
		.where(eq(connectedAccounts.userId, creatorId));

	const starts = await Promise.all(
		Array.from({ length: 3 }, () =>
			startSubscription(creator, { planId: plan.id, userId: buyerId }, adapter),
		),
	);
	assert.ok(starts.every((result) => result.paymentId === starts[0].paymentId));
	assert.ok(starts.every((result) => result.url === starts[0].url));
	assert.equal(
		checkoutInputs.length,
		1,
		"Stripe idempotency reuses one Checkout",
	);
	// No fee is attached to a creator's own subscription checkout any more.
	assert.equal("applicationFeePercent" in checkoutInputs[0], false);
	assert.equal(
		checkoutInputs[0].lineItem.stripePriceId,
		`price_${firstVersionId}`,
	);
	const subscriptionId = starts[0].paymentId as string;
	const localSubscription = await db.query.subscriptions.findFirst({
		where: eq(subscriptions.id, subscriptionId),
	});
	assert.equal(localSubscription?.status, "pending");
	assert.equal(localSubscription?.applicationFeePercent, 0);
	assert.ok(localSubscription?.stripeCheckoutId);
	const enrollmentBeforePayment = await db.query.enrollments.findFirst({
		where: and(
			eq(enrollments.userId, buyerId),
			eq(enrollments.planId, plan.id),
		),
	});
	assert.equal(enrollmentBeforePayment?.credits, 0);
	assert.equal(
		await db.query.creditGrants.findFirst({
			where: eq(creditGrants.planId, plan.id),
		}),
		undefined,
		"Checkout completion cannot itself grant credits",
	);

	const periodStart = new Date(Date.now() - 60_000);
	const periodEnd = new Date(Date.now() + 28 * 24 * 60 * 60 * 1000);
	const invoiceInput = {
		subscriptionId,
		stripeSubscriptionId: `sub_${creatorId}`,
		stripeAccountId: `acct_${creatorId}`,
		stripeInvoiceId: `in_${creatorId}`,
		billingReason: "subscription_create" as const,
		amountPaid: 0,
		currency: "usd",
		periodStart,
		periodEnd,
		paidAt: new Date(),
	};

	const pendingReceipt = await getHeadlessCheckout(creator, subscriptionId);
	assert.equal(pendingReceipt.status, "pending");
	assert.equal(pendingReceipt.fulfilledAt, null);
	// invoice.paid is allowed to win the race with checkout.session.completed.
	const fulfilled = await Promise.all([
		fulfillSubscriptionInvoice(invoiceInput),
		fulfillSubscriptionInvoice(invoiceInput),
	]);
	assert.equal(
		fulfilled.filter((result) => result.status === "fulfilled").length,
		1,
	);
	assert.equal(
		fulfilled.filter((result) => result.status === "already_fulfilled").length,
		1,
	);
	await attachStripeSubscription({
		subscriptionId,
		checkoutSessionId: localSubscription?.stripeCheckoutId as string,
		stripeSubscriptionId: `sub_${creatorId}`,
		stripeAccountId: `acct_${creatorId}`,
	});

	const enrollment = await db.query.enrollments.findFirst({
		where: and(
			eq(enrollments.userId, buyerId),
			eq(enrollments.planId, plan.id),
		),
	});
	assert.equal(enrollment?.credits, 12);
	const grants = await db.query.creditGrants.findMany({
		where: eq(creditGrants.planId, plan.id),
	});
	assert.equal(grants.length, 1);
	assert.equal(grants[0].kind, "period");
	assert.equal(grants[0].amount, 12);
	assert.equal(grants[0].expiresAt?.getTime(), periodEnd.getTime());
	const receipts = await db.query.subscriptionInvoices.findMany({
		where: eq(subscriptionInvoices.subscriptionId, subscriptionId),
	});
	assert.equal(receipts.length, 1);
	assert.equal(receipts[0].amountPaid, 0);
	assert.ok(receipts[0].creditedAt);
	const paidReceipt = await getHeadlessCheckout(creator, subscriptionId);
	assert.equal(paidReceipt.status, "paid");
	assert.equal(
		paidReceipt.fulfilledAt?.getTime(),
		receipts[0].creditedAt.getTime(),
	);
	const ledger = await db.query.transactions.findMany({
		where: and(
			eq(transactions.planId, plan.id),
			eq(transactions.type, "purchase"),
		),
	});
	assert.equal(ledger.length, 1);
	const finalSubscription = await db.query.subscriptions.findFirst({
		where: eq(subscriptions.id, subscriptionId),
	});
	assert.equal(finalSubscription?.status, "active");
	assert.equal(
		finalSubscription?.paidThroughAt?.getTime(),
		periodEnd.getTime(),
	);
	await updatePlan(creator, plan.id, {
		terms: {
			billingMode: "recurring",
			interval: "month",
			currency: "usd",
			price: 30,
			credits: 99,
		},
	});
	await publishPlan(creator, { plan: plan.id }, planAdapter);

	const renewalStart = periodEnd;
	const renewalEnd = new Date(periodEnd.getTime() + 28 * 24 * 60 * 60 * 1000);
	const renewal = {
		...invoiceInput,
		stripeInvoiceId: `in_renewal_${creatorId}`,
		billingReason: "subscription_cycle" as const,
		amountPaid: 2000,
		periodStart: renewalStart,
		periodEnd: renewalEnd,
		paidAt: new Date(),
	};
	const failedState = await markSubscriptionInvoiceFailed({
		subscriptionId,
		stripeSubscriptionId: renewal.stripeSubscriptionId,
		stripeAccountId: renewal.stripeAccountId,
		stripeInvoiceId: renewal.stripeInvoiceId,
		billingReason: renewal.billingReason,
		periodStart: renewal.periodStart,
		periodEnd: renewal.periodEnd,
	});
	assert.equal(failedState, "past_due");
	const overdue = await db.query.subscriptions.findFirst({
		where: eq(subscriptions.id, subscriptionId),
	});
	assert.equal(overdue?.status, "past_due");
	assert.equal(overdue?.paidThroughAt?.getTime(), periodEnd.getTime());
	assert.equal(
		isSubscriptionOverdue(
			overdue?.status ?? "active",
			overdue?.paidThroughAt ?? null,
		),
		true,
	);
	assert.equal(await usableBalance(db, enrollment?.id as string), 12);

	const retried = await Promise.all([
		fulfillSubscriptionInvoice(renewal),
		fulfillSubscriptionInvoice(renewal),
	]);
	assert.equal(
		retried.filter((result) => result.status === "fulfilled").length,
		1,
	);
	assert.equal(
		retried.filter((result) => result.status === "already_fulfilled").length,
		1,
	);
	assert.equal(
		await markSubscriptionInvoiceFailed({
			subscriptionId,
			stripeSubscriptionId: renewal.stripeSubscriptionId,
			stripeAccountId: renewal.stripeAccountId,
			stripeInvoiceId: renewal.stripeInvoiceId,
			billingReason: renewal.billingReason,
			periodStart: renewal.periodStart,
			periodEnd: renewal.periodEnd,
		}),
		"already_paid",
	);

	// An older, delayed invoice is recorded financially but cannot reopen a
	// period or overwrite the newer paid-through boundary.
	const outOfOrder = await fulfillSubscriptionInvoice({
		...renewal,
		stripeInvoiceId: `in_old_${creatorId}`,
		amountPaid: 2000,
		periodStart: new Date(periodEnd.getTime() + 1000),
		periodEnd: new Date(periodEnd.getTime() + 14 * 24 * 60 * 60 * 1000),
		paidAt: new Date(),
	});
	assert.equal(outOfOrder.status, "fulfilled");
	assert.equal(outOfOrder.credits, 0);
	const latePeriod = await fulfillSubscriptionInvoice({
		...renewal,
		stripeInvoiceId: `in_late_${creatorId}`,
		periodStart: new Date(Date.now() - 60 * 24 * 60 * 60 * 1000),
		periodEnd: new Date(Date.now() - 32 * 24 * 60 * 60 * 1000),
		paidAt: new Date(),
	});
	assert.equal(latePeriod.credits, 0);
	const finalBalance = await usableBalance(db, enrollment?.id as string);
	assert.equal(finalBalance, 24);
	const latestSubscription = await db.query.subscriptions.findFirst({
		where: eq(subscriptions.id, subscriptionId),
	});
	assert.equal(latestSubscription?.status, "active");
	assert.equal(
		latestSubscription?.paidThroughAt?.getTime(),
		renewalEnd.getTime(),
	);
	assert.equal(
		isSubscriptionOverdue(
			latestSubscription?.status ?? "pending",
			latestSubscription?.paidThroughAt ?? null,
		),
		false,
	);
	const allGrants = await db.query.creditGrants.findMany({
		where: eq(creditGrants.planId, plan.id),
	});
	assert.equal(allGrants.length, 2);
	assert.ok(allGrants.every((grant) => grant.amount === 12));
	const allReceipts = await db.query.subscriptionInvoices.findMany({
		where: eq(subscriptionInvoices.subscriptionId, subscriptionId),
	});
	assert.equal(allReceipts.length, 4);
	assert.equal(allReceipts.filter((receipt) => receipt.creditedAt).length, 2);
	const allLedger = await db.query.transactions.findMany({
		where: and(
			eq(transactions.planId, plan.id),
			eq(transactions.type, "purchase"),
		),
	});
	assert.equal(allLedger.length, 4);
	assert.equal(allLedger.filter((row) => row.amount === 0).length, 2);
	assert.ok(allLedger.every((row) => row.planVersionId === firstVersionId));
	assert.equal(
		allLedger.reduce((total, row) => total + (row.amountMoney ?? 0), 0),
		6000,
	);

	// A delayed lifecycle event cannot make expired units look spendable: API
	// summaries derive balance and overdue from grant expiry and paid-through.
	const expiredAt = new Date(Date.now() - 1000);
	await db
		.update(creditGrants)
		.set({ expiresAt: expiredAt })
		.where(eq(creditGrants.planId, plan.id));
	await db
		.update(subscriptions)
		.set({ paidThroughAt: expiredAt, status: "active" })
		.where(eq(subscriptions.id, subscriptionId));
	const [creatorSummary] = await listCustomers(creator);
	assert.equal(creatorSummary.credits, 0);
	assert.equal(creatorSummary.enrollments[0].credits, 0);
	assert.ok(creatorSummary.enrollments[0].billingSubscription);
	assert.equal(creatorSummary.enrollments[0].billingSubscription.overdue, true);
	const apiCustomer = await getCustomer(creator, buyerId);
	assert.equal(apiCustomer.enrollments[0].credits, 0);
	assert.ok(apiCustomer.enrollments[0].billingSubscription);
	assert.equal(apiCustomer.enrollments[0].billingSubscription.overdue, true);

	// Restore a currently paid period before exercising customer cancellation.
	await db
		.update(creditGrants)
		.set({ expiresAt: renewalEnd })
		.where(eq(creditGrants.planId, plan.id));
	await db
		.update(subscriptions)
		.set({
			status: "active",
			paidThroughAt: renewalEnd,
			cancelAtPeriodEnd: false,
			cancelAt: null,
		})
		.where(eq(subscriptions.id, subscriptionId));

	const cancelRequests: Parameters<
		SubscriptionManagementAdapter["update"]
	>[0][] = [];
	const managementAdapter: SubscriptionManagementAdapter = {
		async update(input) {
			cancelRequests.push(input);
			return {
				id: input.stripeSubscriptionId,
				customer: `cus_${buyerId}`,
				status: "active",
				cancel_at_period_end: input.cancelAtPeriodEnd,
				cancel_at: input.cancelAtPeriodEnd
					? Math.floor(renewalEnd.getTime() / 1000)
					: null,
				items: {
					data: [
						{ current_period_end: Math.floor(renewalEnd.getTime() / 1000) },
					],
				},
			} as never;
		},
	};

	await assert.rejects(
		updateCustomerSubscriptionCancellation(
			{
				userId: strangerId,
				subscriptionId,
				cancelAtPeriodEnd: true,
			},
			managementAdapter,
		),
		{ code: "NOT_FOUND" },
	);
	await db
		.update(connectedAccounts)
		.set({ disconnectedAt: new Date() })
		.where(eq(connectedAccounts.userId, creatorId));
	await assert.rejects(
		updateCustomerSubscriptionCancellation(
			{ userId: buyerId, subscriptionId, cancelAtPeriodEnd: true },
			managementAdapter,
		),
		{ code: "ACCOUNT_UNAVAILABLE" },
	);
	assert.equal(cancelRequests.length, 0);
	await db
		.update(connectedAccounts)
		.set({ disconnectedAt: null })
		.where(eq(connectedAccounts.userId, creatorId));

	const scheduled = await updateCustomerSubscriptionCancellation(
		{ userId: buyerId, subscriptionId, cancelAtPeriodEnd: true },
		managementAdapter,
	);
	assert.equal(scheduled.status, "scheduled");
	assert.equal(scheduled.cancelAtPeriodEnd, true);
	assert.equal(scheduled.paidThroughAt?.getTime(), renewalEnd.getTime());
	assert.equal(cancelRequests[0].stripeAccountId, `acct_${creatorId}`);
	assert.equal(cancelRequests[0].stripeSubscriptionId, `sub_${creatorId}`);
	assert.equal(cancelRequests[0].cancelAtPeriodEnd, true);
	assert.equal(
		scheduled.cancelAt?.getTime(),
		Math.floor(renewalEnd.getTime() / 1000) * 1000,
	);
	assert.equal(
		(
			await updateCustomerSubscriptionCancellation(
				{ userId: buyerId, subscriptionId, cancelAtPeriodEnd: true },
				managementAdapter,
			)
		).status,
		"already_scheduled",
	);
	assert.equal(cancelRequests.length, 1);
	assert.equal(
		(
			await db.query.enrollments.findFirst({
				where: eq(enrollments.id, enrollment?.id as string),
			})
		)?.credits,
		24,
	);
	assert.notEqual(cancelRequests[0].idempotencyKey, "");

	const resumed = await updateCustomerSubscriptionCancellation(
		{ userId: buyerId, subscriptionId, cancelAtPeriodEnd: false },
		managementAdapter,
	);
	assert.equal(resumed.status, "resumed");
	assert.equal(resumed.cancelAtPeriodEnd, false);
	assert.equal(resumed.cancelAt, null);
	assert.equal(resumed.paidThroughAt?.getTime(), renewalEnd.getTime());
	assert.equal(
		(
			await updateCustomerSubscriptionCancellation(
				{ userId: buyerId, subscriptionId, cancelAtPeriodEnd: false },
				managementAdapter,
			)
		).status,
		"already_resumed",
	);
	assert.notEqual(
		cancelRequests[0].idempotencyKey,
		cancelRequests[1].idempotencyKey,
	);
	assert.equal(await usableBalance(db, enrollment?.id as string), 24);
	assert.equal(
		(
			await db.query.creditGrants.findMany({
				where: eq(creditGrants.planId, plan.id),
			})
		).length,
		2,
	);

	await syncSubscriptionFromStripe({
		subscriptionId,
		stripeSubscriptionId: `sub_${creatorId}`,
		stripeAccountId: `acct_${creatorId}`,
		stripeCustomerId: `cus_${buyerId}`,
		stripeStatus: "active",
		cancelAtPeriodEnd: true,
		cancelAt: renewalEnd,
	});
	const scheduledFromStripe = await db.query.subscriptions.findFirst({
		where: eq(subscriptions.id, subscriptionId),
	});
	assert.equal(scheduledFromStripe?.cancelAtPeriodEnd, true);
	assert.equal(
		scheduledFromStripe?.paidThroughAt?.getTime(),
		renewalEnd.getTime(),
	);

	await syncSubscriptionFromStripe({
		subscriptionId,
		stripeSubscriptionId: `sub_${creatorId}`,
		stripeAccountId: `acct_${creatorId}`,
		stripeCustomerId: `cus_${buyerId}`,
		stripeStatus: "canceled",
		cancelAtPeriodEnd: true,
		cancelAt: renewalEnd,
	});
	const ended = await db.query.subscriptions.findFirst({
		where: eq(subscriptions.id, subscriptionId),
	});
	assert.equal(ended?.status, "canceled");
	assert.equal(ended?.paidThroughAt?.getTime(), renewalEnd.getTime());

	const portalRequests: Parameters<BillingPortalAdapter["createSession"]>[0][] =
		[];
	const portalAdapter: BillingPortalAdapter = {
		async ensureConfiguration() {
			return { id: "bpc_platform" } as never;
		},
		async createSession(input) {
			portalRequests.push(input);
			return {
				id: "bps_short_lived",
				url: "https://billing.stripe.com/session/test-session",
			} as never;
		},
	};
	const portalSession = await createCustomerBillingPortalSession(
		buyerId,
		subscriptionId,
		portalAdapter,
	);
	assert.equal(
		portalSession.url,
		"https://billing.stripe.com/session/test-session",
	);
	assert.equal(portalRequests[0].stripeAccountId, `acct_${creatorId}`);
	assert.equal(portalRequests[0].stripeCustomerId, `cus_${buyerId}`);
	assert.equal(portalRequests[0].configurationId, "bpc_platform");
	const safeReturnUrl = new URL(portalRequests[0].returnUrl);
	assert.equal(
		safeReturnUrl.pathname,
		`/dashboard/enrollments/${enrollment?.id}`,
	);
	await assert.rejects(
		createCustomerBillingPortalSession(
			strangerId,
			subscriptionId,
			portalAdapter,
		),
		{ code: "NOT_FOUND" },
	);
	await db
		.update(connectedAccounts)
		.set({ disconnectedAt: new Date() })
		.where(eq(connectedAccounts.userId, creatorId));
	await assert.rejects(
		createCustomerBillingPortalSession(buyerId, subscriptionId, portalAdapter),
		{ code: "ACCOUNT_UNAVAILABLE" },
	);
	await db
		.update(connectedAccounts)
		.set({ disconnectedAt: null })
		.where(eq(connectedAccounts.userId, creatorId));

	// The same customer has a distinct Stripe Customer and account for a second
	// creator. Portal sessions must never reuse the first creator's mapping.
	const secondCreator = sessionPrincipal(secondCreatorId);
	const secondPlan = await createPlan(secondCreator, {
		name: "Second creator plan",
		terms: {
			billingMode: "recurring",
			interval: "month",
			currency: "eur",
			price: 2500,
			credits: 5,
		},
	});
	await publishPlan(secondCreator, { plan: secondPlan.id }, planAdapter);
	const secondSubscriptionId = crypto.randomUUID();
	await db.insert(creatorCustomers).values({
		creatorId: secondCreatorId,
		userId: buyerId,
		stripeAccountId: `acct_${secondCreatorId}`,
		stripeCustomerId: `cus_${secondCreatorId}_${buyerId}`,
		status: "ready",
		email: `${buyerId}@example.test`,
	});
	await db.insert(enrollments).values({
		creatorId: secondCreatorId,
		userId: buyerId,
		planId: secondPlan.id,
	});
	await db.insert(subscriptions).values({
		id: secondSubscriptionId,
		creatorId: secondCreatorId,
		userId: buyerId,
		planId: secondPlan.id,
		planVersionId: secondPlan.terms?.id as string,
		stripeAccountId: `acct_${secondCreatorId}`,
		stripeCustomerId: `cus_${secondCreatorId}_${buyerId}`,
		stripeSubscriptionId: `sub_${secondCreatorId}`,
		status: "active",
		applicationFeePercent: 2,
		paidThroughAt: renewalEnd,
	});
	await createCustomerBillingPortalSession(
		buyerId,
		secondSubscriptionId,
		portalAdapter,
	);
	assert.equal(portalRequests[1].stripeAccountId, `acct_${secondCreatorId}`);
	assert.equal(portalRequests[1].configurationId, "bpc_platform");
	assert.equal(
		portalRequests[1].stripeCustomerId,
		`cus_${secondCreatorId}_${buyerId}`,
	);

	const replacement = await startSubscription(
		creator,
		{ planId: plan.id, userId: buyerId },
		adapter,
	);
	assert.notEqual(replacement.paymentId, subscriptionId);
	assert.equal(checkoutInputs.length, 2);
	const replacementSubscription = await db.query.subscriptions.findFirst({
		where: eq(subscriptions.id, replacement.paymentId as string),
	});
	assert.ok(replacementSubscription);
	assert.notEqual(replacementSubscription.planVersionId, ended?.planVersionId);
	assert.equal(
		(
			await db.query.subscriptionInvoices.findMany({
				where: eq(subscriptionInvoices.subscriptionId, subscriptionId),
			})
		).length,
		4,
	);

	await db.delete(user).where(eq(user.id, creatorId));
	await db.delete(user).where(eq(user.id, buyerId));
	await db.delete(user).where(eq(user.id, strangerId));
	await db.delete(user).where(eq(user.id, secondCreatorId));
});
