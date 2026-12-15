import { createHash } from "node:crypto";
import { and, asc, eq, gt, inArray, isNull, sql } from "drizzle-orm";
import { db } from "@/app/db";
import {
	checkoutTokens,
	creatorCustomers,
	enrollments,
	payments,
	planVersions,
	subscriptionInvoices,
	subscriptions,
	transactions,
	user as userTable,
} from "@/app/db/schema";
import { connectedAccounts } from "@/app/db/stripe-connect-schema";
import { appUrl, getAppUrl } from "@/lib/app-url";
import {
	createConnectedCustomer,
	createDirectCheckoutSession,
	createDirectSubscriptionCheckoutSession,
} from "@/lib/stripe-direct-charges";
import { getPaymentReadiness } from "./connect";
import { requireCreatorActive } from "./creator-block";
import { grantCredits, usableBalance } from "./credits";
import { resolvePublishedPlan } from "./plans";
import { type Principal, requireScope, ServiceError } from "./principal";
import { provisionCustomer } from "./provisioning";
import { requireRateLimitBudget } from "./rate-limit";
import { emitWebhookEvent } from "./webhooks";

/**
 * The one purchase path. Self-service buying and creator-requested purchase
 * links both end up here, so the fee, the Customer mapping, the receipt, and
 * the fulfillment rules cannot drift apart between transports.
 *
 * Ordering matters: the receipt row is written *before* the Stripe session so a
 * charge can never exist without a local record of what it was for.
 */

export type PurchaseInput = {
	planId: string;
	/** The buyer. Resolved by the caller from the authenticated session. */
	userId: string;
};

/**
 * The Stripe calls this service depends on. Production uses the real adapter;
 * tests substitute it at the service boundary instead of depending on Stripe's
 * HTTP behaviour. Nothing here is exposed to application callers.
 */
export type PurchaseStripeAdapter = {
	createConnectedCustomer: typeof createConnectedCustomer;
	createDirectCheckoutSession: typeof createDirectCheckoutSession;
};

export type SubscriptionStripeAdapter = {
	createConnectedCustomer: typeof createConnectedCustomer;
	createDirectSubscriptionCheckoutSession: typeof createDirectSubscriptionCheckoutSession;
};

export const defaultPurchaseAdapter: PurchaseStripeAdapter = {
	createConnectedCustomer,
	createDirectCheckoutSession,
};

export const defaultSubscriptionAdapter: SubscriptionStripeAdapter = {
	createConnectedCustomer,
	createDirectSubscriptionCheckoutSession,
};

export type PurchaseResult = {
	status: "checkout" | "needs_account";
	paymentId?: string;
	url?: string;
};

/**
 * Resolve (or claim) the buyer's Stripe Customer on this creator's account.
 *
 * The claim row exists before the Stripe call, so two concurrent first
 * purchases resolve to one intended Customer: one attempts, the other waits on
 * the row and reuses the result. A failed attempt releases the claim so a retry
 * is possible instead of permanently wedging the buyer.
 */
export async function ensureCreatorCustomer(
	input: {
		creatorId: string;
		userId: string;
		email: string;
		name?: string | null;
		stripeAccountId: string;
	},
	adapter: Pick<
		PurchaseStripeAdapter,
		"createConnectedCustomer"
	> = defaultPurchaseAdapter,
) {
	const find = () =>
		db.query.creatorCustomers.findFirst({
			where: and(
				eq(creatorCustomers.creatorId, input.creatorId),
				eq(creatorCustomers.userId, input.userId),
			),
		});

	const existing = await find();
	if (
		existing?.stripeCustomerId &&
		existing.stripeAccountId === input.stripeAccountId
	)
		return existing;
	if (
		existing?.stripeAccountId &&
		existing.stripeAccountId !== input.stripeAccountId
	)
		throw new ServiceError(
			"CUSTOMER_ACCOUNT_MISMATCH",
			"This customer belongs to a different Stripe account",
			409,
		);
	if (existing?.status === "provisioning") {
		// A concurrent purchase owns the claim. Let Stripe's idempotency key make
		// a duplicate attempt harmless rather than creating a second Customer.
		const waited = await find();
		if (waited?.stripeCustomerId) return waited;
	}

	if (!existing) {
		await db
			.insert(creatorCustomers)
			.values({
				creatorId: input.creatorId,
				userId: input.userId,
				stripeAccountId: input.stripeAccountId,
				email: input.email,
				status: "provisioning",
			})
			// A concurrent insert wins; this call then falls through to reuse it.
			.onConflictDoNothing({
				target: [creatorCustomers.creatorId, creatorCustomers.userId],
			});
	}

	let customerId: string;
	try {
		const customer = await adapter.createConnectedCustomer({
			stripeAccountId: input.stripeAccountId,
			email: input.email,
			name: input.name,
			metadata: {
				litesubsUserId: input.userId,
				litesubsCreatorId: input.creatorId,
			},
			// Keyed per (account, buyer) so a retried provisioning reuses the
			// Customer Stripe already created.
			idempotencyKey: `litesubs:customer:${input.stripeAccountId}:${input.userId}`,
		});
		customerId = customer.id;
	} catch (error) {
		await db
			.update(creatorCustomers)
			.set({ status: "failed" })
			.where(
				and(
					eq(creatorCustomers.creatorId, input.creatorId),
					eq(creatorCustomers.userId, input.userId),
					isNull(creatorCustomers.stripeCustomerId),
				),
			);
		throw error instanceof ServiceError
			? error
			: new ServiceError(
					"PAYMENTS_NOT_READY",
					"Could not prepare the Stripe customer",
					502,
				);
	}

	const [saved] = await db
		.update(creatorCustomers)
		.set({
			stripeCustomerId: customerId,
			stripeAccountId: input.stripeAccountId,
			status: "ready",
		})
		.where(
			and(
				eq(creatorCustomers.creatorId, input.creatorId),
				eq(creatorCustomers.userId, input.userId),
			),
		)
		.returning();
	return saved;
}

/**
 * Start a direct-charge Checkout for one published plan.
 *
 * Only the *published* version is sold, and its own Stripe Price is used, so a
 * creator editing their draft can never change what an open checkout charges.
 */
export async function startPurchase(
	principal: Principal,
	input: PurchaseInput,
	adapter: PurchaseStripeAdapter = defaultPurchaseAdapter,
): Promise<PurchaseResult> {
	return runPurchase(
		principal,
		input,
		adapter,
		// The dashboard path's own URLs, unchanged. `runPurchase` is the single
		// implementation both this and the headless path call, so the fee, the
		// Customer mapping, the receipt, and the fulfillment rules cannot drift.
		{
			successUrl: appUrl(`/dashboard?success=true&planId=${input.planId}`),
			cancelUrl: appUrl(`/dashboard?canceled=true`),
		},
	);
}

/**
 * The one purchase implementation. `startPurchase` (dashboard) and
 * `startHeadlessPurchase` (platform API) both call this; they differ only in
 * how the buyer is resolved and which return URLs are passed.
 */
async function runPurchase(
	principal: Principal,
	input: PurchaseInput,
	adapter: PurchaseStripeAdapter,
	urls: {
		successUrl: string;
		cancelUrl: string;
		expectedPlanVersionId?: string;
	},
): Promise<PurchaseResult> {
	requireScope(principal, "customers:write");
	const { plan, terms } = await resolvePublishedPlan(
		principal.creatorId,
		input.planId,
	);
	if (urls.expectedPlanVersionId && terms.id !== urls.expectedPlanVersionId)
		throw new ServiceError(
			"INVALID_INPUT",
			"The published offer changed; choose the lesson again",
			409,
		);
	if (terms.billingMode !== "one_time")
		throw new ServiceError(
			"UNSUPPORTED_BILLING_MODE",
			"Monthly plans must be started as a subscription",
			409,
		);
	// A published version always carries the objects it sells; a row without
	// them predates publication or was tampered with, and must not be charged.
	if (!terms.stripePriceId || !terms.stripeAccountId)
		throw new ServiceError(
			"PLAN_NOT_PROVISIONED",
			"This plan is not ready to sell. Republish it.",
			409,
		);

	const readiness = await getPaymentReadiness(principal.creatorId);
	if (!readiness.canSell || !readiness.stripeAccountId)
		throw new ServiceError(
			"PAYMENTS_NOT_READY",
			"This creator cannot accept payments yet",
			409,
		);
	if (readiness.stripeAccountId !== terms.stripeAccountId)
		throw new ServiceError(
			"ACCOUNT_MISMATCH",
			"This plan was published on a different Stripe account",
			409,
		);

	const user = await db.query.user.findFirst({
		where: eq(userTable.id, input.userId),
		columns: { id: true, email: true, name: true },
	});
	if (!user)
		throw new ServiceError("NOT_FOUND", "Customer account not found", 404);

	/**
	 * T124 — the creator's rolling budget, before the first provider call.
	 *
	 * This is the path that spends the most of it: `ensureCreatorCustomer` can
	 * create a Stripe Customer on the connected account and the next call creates
	 * a Checkout Session, so a loop here generates real objects in the creator's
	 * Stripe Dashboard even when every Checkout is abandoned. Nothing has been
	 * written locally at this point, so a refusal leaves no receipt behind.
	 *
	 * After the plan/readiness checks on purpose: those are local reads whose
	 * failures are the caller's own bad input, and charging them would let a
	 * caller burn a legitimate buyer's budget with requests that were never going
	 * to charge anyone.
	 */
	// T124 — the creator must not be under an operator hold.
	// Same call site as the rate limit, so a path that is
	// budget-guarded is also block-guarded.
	await requireCreatorActive(principal.creatorId);
	await requireRateLimitBudget({
		creatorId: principal.creatorId,
		class: "checkout",
	});

	const customer = await ensureCreatorCustomer(
		{
			creatorId: principal.creatorId,
			userId: user.id,
			email: user.email,
			name: user.name,
			stripeAccountId: terms.stripeAccountId,
		},
		adapter,
	);

	const [payment] = await db
		.insert(payments)
		.values({
			creatorId: principal.creatorId,
			userId: user.id,
			planId: plan.id,
			planVersionId: terms.id,
			stripeAccountId: terms.stripeAccountId,
			stripeCustomerId: customer?.stripeCustomerId ?? null,
			status: "pending",
			credits: terms.credits,
			amountTotal: terms.price,
			currency: terms.currency,
			applicationFee: 0,
		})
		.returning();

	let session: Awaited<ReturnType<typeof createDirectCheckoutSession>>;
	try {
		session = await adapter.createDirectCheckoutSession({
			stripeAccountId: terms.stripeAccountId,
			lineItem: {
				name: plan.name,
				description: plan.description,
				unitAmount: terms.price,
				currency: terms.currency,
				stripePriceId: terms.stripePriceId,
			},
			stripeCustomerId: customer?.stripeCustomerId ?? null,
			customerEmail: user.email,
			successUrl: urls.successUrl,
			cancelUrl: urls.cancelUrl,
			expiresAt: urls.expectedPlanVersionId
				? Math.floor(Date.now() / 1000) + 35 * 60
				: undefined,
			metadata: {
				paymentId: payment.id,
				userId: user.id,
				planId: plan.id,
				planVersionId: terms.id,
				creatorId: principal.creatorId,
				credits: String(terms.credits),
				type: "credit_purchase",
				stripeConnectAccountId: terms.stripeAccountId,
			},
			// A retried request for the same receipt returns the original session.
			idempotencyKey: `litesubs:checkout:${payment.id}`,
		});
	} catch {
		await db
			.update(payments)
			.set({ status: "failed" })
			.where(eq(payments.id, payment.id));
		throw new ServiceError(
			"CHECKOUT_UNAVAILABLE",
			"Stripe could not start this checkout",
			502,
		);
	}

	if (!session.url) {
		await db
			.update(payments)
			.set({ status: "failed" })
			.where(eq(payments.id, payment.id));
		throw new ServiceError(
			"CHECKOUT_UNAVAILABLE",
			"No checkout URL was returned",
			502,
		);
	}
	await db
		.update(payments)
		.set({ stripeCheckoutId: session.id })
		.where(eq(payments.id, payment.id));

	return { status: "checkout", paymentId: payment.id, url: session.url };
}

/**
 * T073 — headless checkout for a platform credential.
 *
 * A platform (Plannerie) starts a prepaid-pack checkout through the API with a
 * machine credential, with no browser session involved. It differs from the
 * dashboard path in exactly two ways, and **reuses every guard of
 * `startPurchase`** rather than restating them:
 *
 * 1. **The buyer is a customer reference, not a session user.** `customerId`
 *    names an existing liteSubs account linked to this creator; `customerEmail`
 *    provisions or links one per the existing `provisionCustomer` rules (an
 *    unclaimed account is a valid buyer — the ledger is keyed by enrollment,
 *    not by the learner being signed in). At most one may be given.
 * 2. **The return URL is caller-supplied but allowlisted.** Arbitrary return
 *    URLs on a money path are an open-redirect/phishing surface, so a return
 *    URL must be same-origin with the app or on an explicitly configured
 *    allowlist; anything else is refused before any provider call.
 *
 * Price, currency, credits, and the Stripe account are **never** taken from the
 * request: they come from the stored published plan version, exactly as in
 * `startPurchase`. A request that tries to set them is ignored, not honored.
 */
export type HeadlessPurchaseInput = {
	planId: string;
	/** An existing liteSubs account linked to this creator. */
	customerId?: string;
	/** Or an email to provision/link. At most one of customerId/customerEmail. */
	customerEmail?: string;
	/** Where Stripe sends the buyer after payment. Must pass the allowlist. */
	returnUrl?: string;
	/** Pin the displayed offer and use the shorter reservation checkout window. */
	expectedPlanVersionId?: string;
};

/**
 * Return URLs this deployment trusts for a headless checkout: same-origin as
 * the app, plus any explicitly configured hosts. Configured through
 * `HEADLESS_CHECKOUT_RETURN_HOSTS` (comma-separated hostnames), because a
 * platform integrating checkout knows its own return host and only it should be
 * able to name one.
 */
function allowedReturnHosts(): Set<string> {
	const hosts = new Set<string>([new URL(getAppUrl()).host]);
	const configured = process.env.HEADLESS_CHECKOUT_RETURN_HOSTS?.trim();
	if (configured)
		for (const host of configured.split(",")) {
			const trimmed = host.trim().toLowerCase();
			if (trimmed) hosts.add(trimmed);
		}
	return hosts;
}

function assertSafeReturnUrl(returnUrl: string | undefined): string {
	// No return URL means the app's own dashboard, the safe default.
	if (!returnUrl) return appUrl(`/dashboard?success=true`);
	let parsed: URL;
	try {
		parsed = new URL(returnUrl);
	} catch {
		throw new ServiceError(
			"INVALID_INPUT",
			"returnUrl is not a valid URL",
			400,
		);
	}
	if (parsed.protocol !== "https:" && parsed.protocol !== "http:")
		throw new ServiceError(
			"INVALID_INPUT",
			"returnUrl must be an http(s) URL",
			400,
		);
	if (!allowedReturnHosts().has(parsed.host.toLowerCase()))
		throw new ServiceError(
			"RETURN_URL_NOT_ALLOWED",
			"returnUrl is not on this deployment's allowlist",
			400,
		);
	return parsed.toString();
}

export async function startHeadlessPurchase(
	principal: Principal,
	input: HeadlessPurchaseInput,
	adapter: PurchaseStripeAdapter = defaultPurchaseAdapter,
): Promise<PurchaseResult> {
	requireScope(principal, "customers:write");
	if (input.customerId && input.customerEmail)
		throw new ServiceError(
			"INVALID_INPUT",
			"Provide customerId or customerEmail, not both",
			400,
		);
	// Validate the return URL before anything is written or charged, so a bad
	// one fails without creating a receipt.
	const successUrl = assertSafeReturnUrl(input.returnUrl);
	const cancelUrl = appUrl(`/dashboard?canceled=true`);

	// Resolve the buyer to a liteSubs user id this creator may charge.
	let buyerId: string;
	if (input.customerId) {
		const link = await db.query.creatorCustomers.findFirst({
			where: and(
				eq(creatorCustomers.creatorId, principal.creatorId),
				eq(creatorCustomers.userId, input.customerId),
			),
			columns: { userId: true },
		});
		if (!link)
			throw new ServiceError(
				"NOT_FOUND",
				"That customer is not linked to this creator",
				404,
			);
		buyerId = link.userId;
	} else if (input.customerEmail) {
		const provisioned = await provisionCustomer(principal, {
			email: input.customerEmail,
		});
		buyerId = provisioned.customerId;
	} else {
		throw new ServiceError(
			"INVALID_INPUT",
			"customerId or customerEmail is required",
			400,
		);
	}

	// The money path is `runPurchase`, the same implementation the dashboard
	// uses: same published-plan resolution, same readiness/account guards, same
	// T124 budget, same receipt ordering, same idempotency anchor. The only
	// difference is that the buyer was resolved here and the return URL is the
	// allowlisted one.
	if (input.expectedPlanVersionId) {
		const { terms } = await resolvePublishedPlan(
			principal.creatorId,
			input.planId,
		);
		if (terms.billingMode === "recurring")
			return startSubscription(
				principal,
				{ planId: input.planId, userId: buyerId },
				defaultSubscriptionAdapter,
				{
					returnUrl: successUrl,
					expectedPlanVersionId: input.expectedPlanVersionId,
				},
			);
	}
	return runPurchase(
		principal,
		{ planId: input.planId, userId: buyerId },
		adapter,
		{
			successUrl,
			cancelUrl: input.expectedPlanVersionId ? successUrl : cancelUrl,
			expectedPlanVersionId: input.expectedPlanVersionId,
		},
	);
}

/**
 * Start a monthly Checkout on the plan owner's connected account. Sales work in
 * both Stripe modes; the subscription is created on the creator's account and
 * each confirmed paid invoice grants a non-rolling allowance. A partial unique
 * index and a creator/customer/plan lock ensure duplicate requests reuse one
 * pending Checkout instead of creating multiple subscriptions.
 */
export async function startSubscription(
	principal: Principal,
	input: PurchaseInput,
	adapter: SubscriptionStripeAdapter = defaultSubscriptionAdapter,
	booking?: { returnUrl: string; expectedPlanVersionId: string },
): Promise<PurchaseResult> {
	requireScope(principal, "customers:write");
	const { plan, terms } = await resolvePublishedPlan(
		principal.creatorId,
		input.planId,
	);
	if (booking && terms.id !== booking.expectedPlanVersionId)
		throw new ServiceError(
			"INVALID_INPUT",
			"The published offer changed; choose the lesson again",
			409,
		);
	if (terms.billingMode !== "recurring" || terms.interval !== "month")
		throw new ServiceError(
			"UNSUPPORTED_BILLING_MODE",
			"This plan is not a monthly subscription",
			409,
		);
	if (!terms.stripePriceId || !terms.stripeAccountId)
		throw new ServiceError(
			"PLAN_NOT_PROVISIONED",
			"This plan is not ready to sell. Republish it.",
			409,
		);
	const stripePriceId = terms.stripePriceId;
	const stripeAccountId = terms.stripeAccountId;

	const readiness = await getPaymentReadiness(principal.creatorId);
	if (!readiness.canSell || readiness.stripeAccountId !== stripeAccountId)
		throw new ServiceError(
			"PAYMENTS_NOT_READY",
			"This creator cannot accept payments yet",
			409,
		);
	const account = await db.query.connectedAccounts.findFirst({
		where: and(
			eq(connectedAccounts.userId, principal.creatorId),
			eq(connectedAccounts.stripeAccountId, stripeAccountId),
			isNull(connectedAccounts.disconnectedAt),
		),
		columns: { livemode: true },
	});
	// Monthly sales are allowed in both Stripe modes. The account must be in a
	// consistent mode for its own events to be trustworthy, which the webhook
	// enforces per event; the subscription is created on the creator's account
	// with their payment methods, so live billing is the same code path.
	if (!account)
		throw new ServiceError(
			"PAYMENTS_NOT_READY",
			"This creator cannot accept payments yet",
			409,
		);

	const user = await db.query.user.findFirst({
		where: eq(userTable.id, input.userId),
		columns: { id: true, email: true, name: true },
	});
	if (!user)
		throw new ServiceError("NOT_FOUND", "Customer account not found", 404);

	// T124 — same budget as the one-time path. A monthly Checkout creates a
	// Customer and a Checkout Session on the creator's account, and it is the
	// subscription path that can leave a `pending` row behind on a provider
	// failure, so a loop here is more expensive than a one-time one.
	// T124 — the creator must not be under an operator hold.
	// Same call site as the rate limit, so a path that is
	// budget-guarded is also block-guarded.
	await requireCreatorActive(principal.creatorId);
	await requireRateLimitBudget({
		creatorId: principal.creatorId,
		class: "checkout",
	});

	const customer = await ensureCreatorCustomer(
		{
			creatorId: principal.creatorId,
			userId: user.id,
			email: user.email,
			name: user.name,
			stripeAccountId,
		},
		adapter,
	);

	const state = await db.transaction(async (tx) => {
		await tx.execute(
			sql`select pg_advisory_xact_lock(hashtextextended(${JSON.stringify([principal.creatorId, user.id, plan.id, "subscription"])}, 0))`,
		);
		let existing = await tx.query.subscriptions.findFirst({
			where: and(
				eq(subscriptions.creatorId, principal.creatorId),
				eq(subscriptions.userId, user.id),
				eq(subscriptions.planId, plan.id),
				inArray(subscriptions.status, [
					"pending",
					"incomplete",
					"active",
					"past_due",
				]),
			),
		});
		// A Checkout session expires after 24 hours. Allow a fresh attempt after a
		// safety margin if its `checkout.session.expired` webhook was missed; the
		// old Checkout can no longer create a second live Stripe subscription.
		if (
			existing?.status === "pending" &&
			existing.createdAt.getTime() < Date.now() - 25 * 60 * 60 * 1000
		) {
			await tx
				.update(subscriptions)
				.set({ status: "canceled" })
				.where(eq(subscriptions.id, existing.id));
			existing = undefined;
		}
		if (existing) {
			if (
				booking ||
				existing.status !== "pending" ||
				existing.stripeSubscriptionId
			)
				throw new ServiceError(
					"SUBSCRIPTION_EXISTS",
					"A subscription for this plan is already being processed or is active",
					409,
				);
			return existing;
		}
		const subscriptionValues = {
			creatorId: principal.creatorId,
			userId: user.id,
			planId: plan.id,
			planVersionId: terms.id,
			stripeAccountId,
			stripeCustomerId: customer.stripeCustomerId as string,
			status: "pending" as const,
		} satisfies typeof subscriptions.$inferInsert;
		const [created] = await tx
			.insert(subscriptions)
			.values(subscriptionValues)
			.returning();
		await tx
			.insert(enrollments)
			.values({
				creatorId: principal.creatorId,
				userId: user.id,
				planId: plan.id,
			})
			.onConflictDoNothing({
				target: [enrollments.userId, enrollments.planId],
			});
		return created;
	});

	let session: Awaited<
		ReturnType<typeof createDirectSubscriptionCheckoutSession>
	>;
	try {
		session = await adapter.createDirectSubscriptionCheckoutSession({
			stripeAccountId,
			lineItem: {
				name: plan.name,
				description: plan.description,
				unitAmount: terms.price,
				currency: terms.currency,
				stripePriceId,
			},
			stripeCustomerId: customer.stripeCustomerId,
			customerEmail: user.email,
			successUrl:
				booking?.returnUrl ??
				appUrl(`/dashboard?subscriptionSuccess=true&planId=${plan.id}`),
			cancelUrl:
				booking?.returnUrl ?? appUrl("/dashboard?subscriptionCanceled=true"),
			expiresAt: booking ? Math.floor(Date.now() / 1000) + 35 * 60 : undefined,
			metadata: {
				subscriptionId: state.id,
				creatorId: principal.creatorId,
				userId: user.id,
				planId: plan.id,
				planVersionId: terms.id,
				stripeAccountId,
			},
			idempotencyKey: `litesubs:subscription-checkout:${state.id}`,
		});
	} catch {
		// Keep the pending row: if Stripe created the session but its response was
		// lost, a retry with the same key must recover that exact Checkout.
		throw new ServiceError(
			"CHECKOUT_UNAVAILABLE",
			"Stripe could not start this subscription checkout",
			502,
		);
	}
	if (!session.url)
		throw new ServiceError(
			"CHECKOUT_UNAVAILABLE",
			"No checkout URL was returned",
			502,
		);
	await db
		.update(subscriptions)
		.set({ stripeCheckoutId: session.id })
		.where(eq(subscriptions.id, state.id));
	return { status: "checkout", paymentId: state.id, url: session.url };
}

/** Bind Checkout to the Stripe subscription without granting any credits. */
export async function attachStripeSubscription(input: {
	subscriptionId: string;
	checkoutSessionId: string;
	stripeSubscriptionId: string;
	stripeAccountId: string;
}) {
	const [updated] = await db
		.update(subscriptions)
		.set({
			stripeSubscriptionId: input.stripeSubscriptionId,
			status: "incomplete",
		})
		.where(
			and(
				eq(subscriptions.id, input.subscriptionId),
				eq(subscriptions.stripeCheckoutId, input.checkoutSessionId),
				eq(subscriptions.stripeAccountId, input.stripeAccountId),
				eq(subscriptions.status, "pending"),
			),
		)
		.returning();
	if (updated) return updated;

	const existing = await db.query.subscriptions.findFirst({
		where: eq(subscriptions.id, input.subscriptionId),
	});
	if (
		existing?.stripeAccountId === input.stripeAccountId &&
		existing?.stripeCheckoutId === input.checkoutSessionId &&
		existing?.stripeSubscriptionId === input.stripeSubscriptionId
	)
		return existing;
	throw new ServiceError(
		"SUBSCRIPTION_MISMATCH",
		"Checkout does not match the expected subscription",
		409,
	);
}

export async function closeSubscriptionCheckout(checkoutSessionId: string) {
	await db
		.update(subscriptions)
		.set({ status: "canceled" })
		.where(
			and(
				eq(subscriptions.stripeCheckoutId, checkoutSessionId),
				eq(subscriptions.status, "pending"),
			),
		);
}

/**
 * Fulfil a paid subscription invoice exactly once. Metadata links can recover
 * the subscription if invoice.paid beats checkout.session.completed; account
 * scope, immutable plan version, and the invoice line's Price are validated by
 * the webhook before it calls this transaction.
 */
export async function fulfillSubscriptionInvoice(input: {
	subscriptionId: string;
	stripeSubscriptionId: string;
	stripeAccountId: string;
	stripeInvoiceId: string;
	/** Resolves a later refund on this invoice's charge to its receipt. */
	stripePaymentIntentId?: string | null;
	billingReason: "subscription_create" | "subscription_cycle";
	amountPaid: number;
	currency: string;
	periodStart: Date;
	periodEnd: Date;
	paidAt: Date;
}): Promise<{ status: "fulfilled" | "already_fulfilled"; credits: number }> {
	if (
		input.billingReason !== "subscription_create" &&
		input.billingReason !== "subscription_cycle"
	)
		throw new ServiceError(
			"UNSUPPORTED_INVOICE",
			"This invoice does not represent a monthly billing period",
			409,
		);
	if (input.periodEnd <= input.periodStart || input.amountPaid < 0)
		throw new ServiceError("INVALID_INVOICE", "Invoice period is invalid", 400);
	return db.transaction(async (tx) => {
		const [subscription] = await tx
			.select()
			.from(subscriptions)
			.where(
				and(
					eq(subscriptions.id, input.subscriptionId),
					eq(subscriptions.stripeAccountId, input.stripeAccountId),
				),
			)
			.for("update");
		if (!subscription)
			throw new ServiceError("NOT_FOUND", "Subscription not found", 404);
		if (
			subscription.stripeSubscriptionId &&
			subscription.stripeSubscriptionId !== input.stripeSubscriptionId
		)
			throw new ServiceError(
				"SUBSCRIPTION_MISMATCH",
				"Invoice belongs to a different Stripe subscription",
				409,
			);

		const existing = await tx.query.subscriptionInvoices.findFirst({
			where: and(
				eq(subscriptionInvoices.stripeAccountId, input.stripeAccountId),
				eq(subscriptionInvoices.stripeInvoiceId, input.stripeInvoiceId),
			),
		});
		if (existing) {
			if (existing.subscriptionId !== subscription.id)
				throw new ServiceError(
					"INVOICE_SUBSCRIPTION_MISMATCH",
					"Invoice was already recorded for another subscription",
					409,
				);
			return {
				status: "already_fulfilled" as const,
				credits: existing.creditedAt
					? ((
							await tx.query.planVersions.findFirst({
								where: eq(planVersions.id, subscription.planVersionId),
								columns: { credits: true },
							})
						)?.credits ?? 0)
					: 0,
			};
		}
		const version = await tx.query.planVersions.findFirst({
			where: eq(planVersions.id, subscription.planVersionId),
		});
		if (version?.billingMode !== "recurring" || version.interval !== "month")
			throw new ServiceError(
				"INVALID_SUBSCRIPTION_TERMS",
				"Subscription does not reference a monthly plan version",
				409,
			);
		if (input.currency !== version.currency)
			throw new ServiceError(
				"INVOICE_CURRENCY_MISMATCH",
				"Invoice currency does not match the purchased plan",
				409,
			);
		const periodReceipt = await tx.query.subscriptionInvoices.findFirst({
			where: and(
				eq(subscriptionInvoices.subscriptionId, subscription.id),
				eq(subscriptionInvoices.periodStart, input.periodStart),
				eq(subscriptionInvoices.periodEnd, input.periodEnd),
			),
		});
		if (periodReceipt)
			return {
				status: "already_fulfilled" as const,
				credits: periodReceipt.creditedAt ? version.credits : 0,
			};

		const now = new Date();
		// A disconnect ends the ability to serve credits. A renewal Stripe still
		// collects because cancellation did not reach it must not become spendable
		// units, and it must not pretend to extend a paid-through entitlement the
		// customer was never given. The account's own connection state is therefore
		// part of the grant rule, checked inside the same transaction.
		const account = await tx.query.connectedAccounts.findFirst({
			where: eq(connectedAccounts.stripeAccountId, input.stripeAccountId),
			columns: { disconnectedAt: true },
		});
		const accountServesCredits = !account?.disconnectedAt;
		const startsAfterPaidBoundary =
			!subscription.paidThroughAt ||
			input.periodStart >= subscription.paidThroughAt;
		const advancesPaidBoundary =
			accountServesCredits &&
			startsAfterPaidBoundary &&
			(!subscription.paidThroughAt ||
				input.periodEnd > subscription.paidThroughAt);
		const canGrant = advancesPaidBoundary && input.periodEnd > now;
		const [invoice] = await tx
			.insert(subscriptionInvoices)
			.values({
				subscriptionId: subscription.id,
				stripeAccountId: input.stripeAccountId,
				stripeInvoiceId: input.stripeInvoiceId,
				stripePaymentIntentId: input.stripePaymentIntentId ?? null,
				amountPaid: input.amountPaid,
				currency: version.currency,
				periodStart: input.periodStart,
				periodEnd: input.periodEnd,
				paidAt: input.paidAt,
				creditedAt: canGrant ? now : null,
			})
			.returning();
		if (!invoice)
			throw new ServiceError(
				"INVOICE_CONFLICT",
				"Invoice was already recorded",
				409,
			);

		const [enrollment] = await tx
			.insert(enrollments)
			.values({
				userId: subscription.userId,
				planId: subscription.planId,
				creatorId: subscription.creatorId,
			})
			.onConflictDoUpdate({
				target: [enrollments.userId, enrollments.planId],
				set: { updatedAt: now },
			})
			.returning();
		const balanceBefore = await usableBalance(tx, enrollment.id);
		await tx
			.update(enrollments)
			.set({ credits: balanceBefore })
			.where(eq(enrollments.id, enrollment.id));
		const [entry] = await tx
			.insert(transactions)
			.values({
				userId: subscription.userId,
				creatorId: subscription.creatorId,
				planId: subscription.planId,
				planVersionId: subscription.planVersionId,
				amount: canGrant ? version.credits : 0,
				amountMoney: input.amountPaid,
				currency: version.currency,
				type: "purchase",
				status: "completed",
				description: canGrant
					? `Monthly allowance: ${version.credits} credits`
					: accountServesCredits
						? "Paid monthly invoice; no credits granted (period expired or superseded)"
						: "Paid monthly invoice; no credits granted because the creator's Stripe account is disconnected",
				stripeCheckoutId: null,
				subscriptionInvoiceId: invoice.id,
				usesStripeConnect: true,
				stripeApplicationFee: null,
				stripeConnectAccountId: input.stripeAccountId,
				balanceBefore,
				balanceAfter: canGrant
					? balanceBefore + version.credits
					: balanceBefore,
			})
			.returning({ id: transactions.id });

		if (canGrant) {
			const granted = await grantCredits(tx, {
				enrollmentId: enrollment.id,
				creatorId: subscription.creatorId,
				userId: subscription.userId,
				planId: subscription.planId,
				planVersionId: subscription.planVersionId,
				sourceTransactionId: entry.id,
				kind: "period",
				amount: version.credits,
				expiresAt: input.periodEnd,
			});
			// The invoice insert is this path's idempotency boundary, so a duplicate
			// here means the ledger already granted this period. Roll back rather than
			// record a second allowance for one paid invoice.
			if (granted.duplicate)
				throw new ServiceError(
					"GRANT_ALREADY_RECORDED",
					"This invoice has already been granted",
					409,
				);
		}

		await tx
			.update(subscriptions)
			.set({
				stripeSubscriptionId: input.stripeSubscriptionId,
				...(advancesPaidBoundary
					? {
							status:
								subscription.status === "canceled" ? "canceled" : "active",
							paidThroughAt: input.periodEnd,
						}
					: {}),
			})
			.where(eq(subscriptions.id, subscription.id));
		return {
			status: "fulfilled" as const,
			credits: canGrant ? version.credits : 0,
		};
	});
}

/** Record an unpaid renewal state without changing the paid-through boundary. */
export async function markSubscriptionInvoiceFailed(input: {
	subscriptionId: string;
	stripeSubscriptionId: string;
	stripeAccountId: string;
	stripeInvoiceId: string;
	billingReason: "subscription_create" | "subscription_cycle";
	periodStart: Date;
	periodEnd: Date;
}): Promise<"past_due" | "incomplete" | "already_paid" | "stale"> {
	if (input.periodEnd <= input.periodStart)
		throw new ServiceError("INVALID_INVOICE", "Invoice period is invalid", 400);
	return db.transaction(async (tx) => {
		const [subscription] = await tx
			.select()
			.from(subscriptions)
			.where(
				and(
					eq(subscriptions.id, input.subscriptionId),
					eq(subscriptions.stripeAccountId, input.stripeAccountId),
				),
			)
			.for("update");
		if (!subscription)
			throw new ServiceError("NOT_FOUND", "Subscription not found", 404);
		if (
			subscription.stripeSubscriptionId &&
			subscription.stripeSubscriptionId !== input.stripeSubscriptionId
		)
			throw new ServiceError(
				"SUBSCRIPTION_MISMATCH",
				"Invoice belongs to a different Stripe subscription",
				409,
			);
		const paidInvoice = await tx.query.subscriptionInvoices.findFirst({
			where: and(
				eq(subscriptionInvoices.stripeAccountId, input.stripeAccountId),
				eq(subscriptionInvoices.stripeInvoiceId, input.stripeInvoiceId),
			),
			columns: { id: true },
		});
		if (paidInvoice) return "already_paid";
		if (subscription.status === "canceled") return "stale";
		if (
			subscription.paidThroughAt &&
			input.periodEnd <= subscription.paidThroughAt
		)
			return "stale";

		const status =
			input.billingReason === "subscription_create" ? "incomplete" : "past_due";
		await tx
			.update(subscriptions)
			.set({ stripeSubscriptionId: input.stripeSubscriptionId, status })
			.where(eq(subscriptions.id, subscription.id));
		return status;
	});
}

/**
 * Fulfil a confirmed payment exactly once.
 *
 * This runs from the signed, account-bound webhook, never from the success
 * page. The payment row's status transition is the idempotency boundary: only
 * the delivery that flips `pending` to `paid` grants credits, so duplicate and
 * concurrent events cannot produce duplicate units or receipts.
 */
export async function fulfillPayment(input: {
	checkoutSessionId: string;
	amountPaid: number;
	paymentIntentId?: string | null;
}): Promise<{
	status: "fulfilled" | "already_fulfilled";
	credits: number;
	/** Present only when this call actually granted; used to emit the webhook. */
	event?: {
		creatorId: string;
		customerId: string;
		planId: string;
		transactionId: string;
		balance: number;
		amountMoney: number;
		currency: string;
	};
}> {
	const result = await db.transaction(async (tx) => {
		const [claimed] = await tx
			.update(payments)
			.set({
				status: "paid",
				amountPaid: input.amountPaid,
				stripePaymentIntentId: input.paymentIntentId ?? null,
				fulfilledAt: new Date(),
			})
			.where(
				and(
					eq(payments.stripeCheckoutId, input.checkoutSessionId),
					eq(payments.status, "pending"),
				),
			)
			.returning();
		if (!claimed) {
			const existing = await tx.query.payments.findFirst({
				where: eq(payments.stripeCheckoutId, input.checkoutSessionId),
			});
			if (!existing)
				throw new ServiceError("NOT_FOUND", "Payment not found", 404);
			// Already granted (or explicitly failed); report without writing again.
			return {
				status: "already_fulfilled" as const,
				credits: existing.credits,
			};
		}

		const [enrollment] = await tx
			.insert(enrollments)
			.values({
				userId: claimed.userId,
				planId: claimed.planId,
				creatorId: claimed.creatorId,
			})
			.onConflictDoUpdate({
				target: [enrollments.userId, enrollments.planId],
				set: { updatedAt: new Date() },
			})
			.returning();

		// Read the balance the customer can actually spend while holding the row.
		// `enrollment.credits` is a projection that expired grants leave behind, so
		// recording it as `balanceBefore` would put a number in the audit that never
		// matched what the customer could use.
		const balanceBefore = await usableBalance(tx, enrollment.id);

		// A purchase is a grant, so it is spendable, attributable to its version,
		// and expirable by the same engine as every other credit movement.
		const [entry] = await tx
			.insert(transactions)
			.values({
				userId: claimed.userId,
				creatorId: claimed.creatorId,
				planId: claimed.planId,
				planVersionId: claimed.planVersionId,
				amount: claimed.credits,
				amountMoney: input.amountPaid,
				currency: claimed.currency,
				type: "purchase",
				description: `Purchase of ${claimed.credits} credits`,
				stripeCheckoutId: input.checkoutSessionId,
				status: "completed",
				usesStripeConnect: true,
				stripeConnectAccountId: claimed.stripeAccountId,
				balanceBefore,
				balanceAfter: balanceBefore + claimed.credits,
			})
			.returning({ id: transactions.id });

		const granted = await grantCredits(tx, {
			enrollmentId: enrollment.id,
			creatorId: claimed.creatorId,
			userId: claimed.userId,
			planId: claimed.planId,
			planVersionId: claimed.planVersionId,
			sourceTransactionId: entry.id,
			kind: "purchase",
			amount: claimed.credits,
		});
		// The payment claim above is the primary idempotency boundary, so reaching
		// this means a ledger row already existed for this source with a payment
		// that was still pending. Throwing rolls the whole transaction back: no
		// second ledger row, no second grant, and the payment stays as it was.
		if (granted.duplicate)
			throw new ServiceError(
				"GRANT_ALREADY_RECORDED",
				"This payment has already been granted",
				409,
			);

		return {
			status: "fulfilled" as const,
			credits: claimed.credits,
			event: {
				creatorId: claimed.creatorId,
				customerId: claimed.userId,
				planId: claimed.planId,
				transactionId: entry.id,
				// The spendable balance after this grant, not the stale projection.
				balance: await usableBalance(tx, enrollment.id),
				amountMoney: input.amountPaid,
				currency: claimed.currency,
			},
		};
	});

	// Emitted after commit: a failed notification must never undo a paid grant,
	// and the transaction result is the only evidence the grant happened.
	if (result.status === "fulfilled" && result.event) {
		const { event, ...rest } = result;
		await emitWebhookEvent({
			creatorId: event.creatorId,
			type: "purchase.completed",
			eventId: `evt_purchase_${event.transactionId}`,
			data: {
				creatorId: event.creatorId,
				customerId: event.customerId,
				planId: event.planId,
				transactionId: event.transactionId,
				amount: rest.credits,
				balance: event.balance,
				amountMoney: event.amountMoney,
				currency: event.currency,
			},
		}).catch((error) => {
			// The grant is committed; notification failures are recorded on each
			// delivery row and never propagate as a webhook-processing error.
			console.error("Failed to emit purchase webhook", {
				type: error instanceof Error ? error.name : "UnknownError",
			});
		});
		return rest;
	}
	return result;
}

/** A Checkout that expired or failed grants nothing; it only records the fact. */
export async function closePayment(
	checkoutSessionId: string,
	status: "expired" | "failed",
) {
	await db
		.update(payments)
		.set({ status })
		.where(
			and(
				eq(payments.stripeCheckoutId, checkoutSessionId),
				eq(payments.status, "pending"),
			),
		);
}

/**
 * Issue a single-use purchase request token.
 *
 * Only the hash is stored: the raw token travels in a URL, so a database dump
 * must not be replayable. `consumedAt` makes the link work exactly once.
 */
export async function issueCheckoutToken(input: {
	creatorId: string;
	userId: string;
	planId: string;
	/** Requests are short-lived; the default matches invite expiry behaviour. */
	ttlMs?: number;
}) {
	const token = crypto.randomUUID();
	const tokenHash = createHash("sha256").update(token).digest("hex");
	await db.insert(checkoutTokens).values({
		tokenHash,
		creatorId: input.creatorId,
		userId: input.userId,
		planId: input.planId,
		expiresAt: new Date(Date.now() + (input.ttlMs ?? 14 * 24 * 60 * 60 * 1000)),
	});
	return token;
}

/**
 * Consume a purchase-request token for the signed-in buyer.
 *
 * The token must belong to *this* signed-in user, be unexpired, and be unused.
 * Consumption is a conditional update so two concurrent uses cannot both
 * succeed, and a forwarded link fails because the buyer no longer matches.
 */
export async function redeemCheckoutToken(input: {
	token: string;
	userId: string;
}): Promise<{ planId: string; creatorId: string }> {
	const tokenHash = createHash("sha256").update(input.token).digest("hex");
	const consumed = await db
		.update(checkoutTokens)
		.set({ consumedAt: new Date() })
		.where(
			and(
				eq(checkoutTokens.tokenHash, tokenHash),
				eq(checkoutTokens.userId, input.userId),
				isNull(checkoutTokens.consumedAt),
				gt(checkoutTokens.expiresAt, new Date()),
			),
		)
		.returning();
	const token = consumed[0];
	if (!token)
		throw new ServiceError(
			"CHECKOUT_TOKEN_INVALID",
			"This payment request is no longer valid. Ask the creator for a new link.",
			400,
		);
	return { planId: token.planId, creatorId: token.creatorId };
}

/** Read a payment for the creator/customer views, scoped to its owner. */
export async function getPayment(paymentId: string) {
	return db.query.payments.findFirst({
		where: eq(payments.id, paymentId),
		with: { plan: true },
	});
}

export async function getHeadlessCheckout(
	principal: Principal,
	paymentId: string,
) {
	requireScope(principal, "customers:write");
	const receipt = await db.query.payments.findFirst({
		where: and(
			eq(payments.id, paymentId),
			eq(payments.creatorId, principal.creatorId),
		),
		columns: {
			status: true,
			userId: true,
			planId: true,
			fulfilledAt: true,
			amountRefunded: true,
		},
	});
	if (receipt)
		return {
			status: receipt.amountRefunded > 0 ? "refunded" : receipt.status,
			customerId: receipt.userId,
			planId: receipt.planId,
			fulfilledAt: receipt.fulfilledAt,
		};
	const subscription = await db.query.subscriptions.findFirst({
		where: and(
			eq(subscriptions.id, paymentId),
			eq(subscriptions.creatorId, principal.creatorId),
		),
		columns: { status: true, userId: true, planId: true },
	});
	if (!subscription)
		throw new ServiceError("NOT_FOUND", "Checkout not found", 404);
	const invoice = await db.query.subscriptionInvoices.findFirst({
		where: eq(subscriptionInvoices.subscriptionId, paymentId),
		orderBy: [asc(subscriptionInvoices.periodStart)],
		columns: { creditedAt: true, amountRefunded: true },
	});
	return {
		status: invoice
			? invoice.amountRefunded > 0
				? "refunded"
				: "paid"
			: subscription.status === "canceled"
				? "expired"
				: "pending",
		customerId: subscription.userId,
		planId: subscription.planId,
		fulfilledAt: invoice?.creditedAt ?? null,
	};
}
