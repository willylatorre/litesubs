import { and, count, desc, eq, gt, isNull, or } from "drizzle-orm";
import { db } from "@/app/db";
import {
	type creatorTierEnum,
	FREE_PLAN_LIMIT,
	creatorSponsorship,
	plans,
	subscription,
} from "@/app/db/schema";
import {
	refreshPaidThrough,
	shouldRefreshPaidThrough,
} from "./platform-billing";
import { ServiceError } from "./principal";

type Tier = (typeof creatorTierEnum.enumValues)[number];

/**
 * What a creator is entitled to, decided in one place.
 *
 * Two gates exist and they are deliberately different in kind:
 *
 * - **A hard cap** (plan count) is a billing rule: exceeding it must be refused,
 *   because the free tier's whole value proposition is that it is small.
 * - **A feature switch** (recurring plans, machine credentials) is also refused
 *   rather than hidden, because a UI-only gate is not a gate.
 *
 * Downgrading never destroys anything. A creator who published five packs on
 * premium and drops to free keeps all five selling; only creating a sixth is
 * refused. Deleting a customer's live offer to enforce a pricing change would be
 * taking money out of their hands.
 *
 * The tier itself is **derived, never stored**: it is a function of the platform
 * subscription row (`litesub_subscription`) that `@better-auth/stripe` keeps in
 * sync with Stripe. Storing a second copy would let entitlement drift from what
 * was actually billed.
 */
export type Entitlement = {
	tier: Tier;
	isPremium: boolean;
	/** `null` means unlimited. */
	planLimit: number | null;
	/** Plans the creator owns right now, drafts included. */
	planCount: number;
	canCreatePlan: boolean;
	canUseRecurring: boolean;
	canUseDeveloperFeatures: boolean;
	status: EntitlementStatus;
	cancelAtPeriodEnd: boolean;
	paidThroughAt: Date | null;
	/**
	 * T289 — the platform whose sponsorship makes this creator Premium without a
	 * Stripe subscription of their own. `null` unless a sponsorship is active.
	 */
	sponsoredBy: string | null;
};

export type EntitlementStatus =
	| "free"
	| "active"
	| "past_due"
	| "canceling"
	| "ended";

/** Plan name the plugin is configured with. */
export const PREMIUM_PLAN = "premium";

export type StoredSubscription = {
	plan: string;
	status: string;
	periodEnd: Date | null;
	/** The end of the latest PAID invoice; see `2022_platform_paid_through`. */
	paidThroughAt: Date | null;
	cancelAtPeriodEnd: boolean | null;
};

/**
 * Premium access follows the paid-through instant, not Stripe's status string
 * and not Stripe's `period_end`.
 *
 * A failed renewal must not revoke access the creator already paid for, and a
 * `canceled` subscription whose period has not ended is still paid up. This is
 * the same rule customer subscriptions use, so the two cannot disagree about
 * what "paid" means.
 *
 * The distinction between `periodEnd` and `paidThroughAt` is the whole point of
 * this function. Stripe advances `period_end` to the *next* period when a
 * renewal begins and leaves it advanced if the charge then fails, so a rule
 * reading `period_end` grants the unpaid period. `paidThroughAt` only moves on
 * a paid invoice.
 */
/**
 * Statuses that can never imply a paid period. Everything else is judged by
 * `paidThroughAt` alone.
 *
 * This is a **blacklist on purpose.** Whitelisting `active`/`past_due` would
 * cancel a creator the moment Stripe reports a status we did not think of (a new
 * status, a retry state, a `canceled` row whose period has not passed yet). The
 * rule the product promises is "you keep what you paid for", and that is a fact
 * about the period, not about Stripe's vocabulary.
 */
const NEVER_PAID = new Set(["incomplete", "incomplete_expired"]);

function isPremiumNow(
	row: StoredSubscription | undefined,
	now: number,
): boolean {
	if (!row) return false;
	if (row.plan !== PREMIUM_PLAN) return false;
	if (NEVER_PAID.has(row.status)) return false;
	// No resolved boundary yet: the creator has not been charged, or the row
	// predates the column and has not been refreshed. Either way nothing is
	// demonstrably paid, so do not grant on `periodEnd`'s word.
	if (row.paidThroughAt === null) return false;
	return row.paidThroughAt.getTime() > now;
}

function statusFor(
	row: StoredSubscription | undefined,
	premium: boolean,
): EntitlementStatus {
	if (!premium) return row ? "ended" : "free";
	if (row?.cancelAtPeriodEnd) return "canceling";
	if (row?.status === "past_due") return "past_due";
	return "active";
}

/**
 * The whole tier decision, with no I/O.
 *
 * Kept pure so the one rule a reviewer cannot eyeball — "is this creator premium
 * right now" — is testable without a database or a clock. `now` is a parameter
 * rather than `Date.now()` for the same reason.
 */
export function deriveEntitlement(
	row: StoredSubscription | undefined,
	planCount: number,
	now: number,
	sponsoredBy: string | null = null,
): Entitlement {
	// T289 — a platform-sponsored Premium is an OR with the creator's own paid
	// subscription: either makes the creator premium, and neither can take away
	// what the other grants.
	const premium = isPremiumNow(row, now) || sponsoredBy !== null;
	const limit = premium ? null : FREE_PLAN_LIMIT;

	return {
		tier: premium ? "premium" : "free",
		isPremium: premium,
		planLimit: limit,
		planCount,
		canCreatePlan: limit === null || planCount < limit,
		canUseRecurring: premium,
		canUseDeveloperFeatures: premium,
		// A sponsored creator with a lapsed subscription has no renewal to cancel;
		// report `active`, not the subscription's stale `canceling`.
		status: sponsoredBy !== null ? "active" : statusFor(row, premium),
		cancelAtPeriodEnd: row?.cancelAtPeriodEnd ?? false,
		// The date the dashboard shows as "paid through" must be the date that was
		// actually paid, not Stripe's advanced `period_end`.
		paidThroughAt: row?.paidThroughAt ?? null,
		sponsoredBy,
	};
}

export async function getEntitlement(creatorId: string): Promise<Entitlement> {
	const [row, sponsor, [{ value: planCount }]] = await Promise.all([
		// `referenceId` is the plugin's name for the creator; it defaults to the
		// session user id, which is also our `user.id`.
		db.query.subscription.findFirst({
			where: eq(subscription.referenceId, creatorId),
			orderBy: [desc(subscription.periodEnd)],
		}),
		// T289 — an active platform sponsorship is a second source of Premium.
		db.query.creatorSponsorship.findFirst({
			where: and(
				eq(creatorSponsorship.creatorId, creatorId),
				eq(creatorSponsorship.active, true),
				or(
					isNull(creatorSponsorship.expiresAt),
					gt(creatorSponsorship.expiresAt, new Date()),
				),
			),
		}),
		db
			.select({ value: count() })
			.from(plans)
			.where(eq(plans.creatorId, creatorId)),
	]);
	const sponsoredBy = sponsor?.source ?? null;

	// A row whose paid boundary was never resolved cannot be judged from
	// `periodEnd`: that column advances before payment. Try to resolve it once
	// from invoice history, then re-read so the caller gets the stored value.
	//
	// `shouldRefreshPaidThrough` keeps this from becoming a Stripe call on every
	// page load: `paidThroughCheckedAt` records that a look happened even when it
	// found nothing, so an abandoned checkout is not re-queried forever, and the
	// webhook remains the primary repair path in between.
	//
	// This is a read path used by every dashboard page, so a Stripe outage must
	// degrade to "nothing provably paid" rather than failing the page.
	if (
		row &&
		row.paidThroughAt === null &&
		row.stripeSubscriptionId &&
		shouldRefreshPaidThrough(row.paidThroughCheckedAt, Date.now())
	) {
		try {
			await refreshPaidThrough(creatorId);
		} catch (error) {
			console.error("Platform billing: could not resolve paid-through", {
				creatorId,
				error: error instanceof Error ? error.message : "UnknownError",
			});
			return deriveEntitlement(row, planCount, Date.now(), sponsoredBy);
		}
		const refreshed = await db.query.subscription.findFirst({
			where: eq(subscription.referenceId, creatorId),
		});
		return deriveEntitlement(refreshed, planCount, Date.now(), sponsoredBy);
	}

	return deriveEntitlement(row, planCount, Date.now(), sponsoredBy);
}

/** Refuse a plan creation the tier does not allow. */
export function assertCanCreatePlan(entitlement: Entitlement) {
	if (entitlement.canCreatePlan) return;
	throw new ServiceError(
		"PLAN_LIMIT_REACHED",
		`The free tier includes ${FREE_PLAN_LIMIT} plans. Upgrade to Premium for unlimited plans.`,
		402,
		{ tier: entitlement.tier, planLimit: entitlement.planLimit },
	);
}

/** Refuse a recurring plan on a tier that does not include it. */
export function assertCanUseRecurring(entitlement: Entitlement) {
	if (entitlement.canUseRecurring) return;
	throw new ServiceError(
		"PREMIUM_REQUIRED",
		"Monthly plans are a Premium feature. Upgrade to publish recurring plans.",
		402,
		{ feature: "recurring" },
	);
}

/** Refuse API keys, webhooks, and MCP registration on a free tier. */
export function assertCanUseDeveloperFeatures(entitlement: Entitlement) {
	if (entitlement.canUseDeveloperFeatures) return;
	throw new ServiceError(
		"PREMIUM_REQUIRED",
		"API keys and webhooks are a Premium feature. Upgrade to connect your own app.",
		402,
		{ feature: "developer" },
	);
}
