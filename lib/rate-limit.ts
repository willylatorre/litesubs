/**
 * T124 — rate limits on the paths that move money or spend provider budget.
 *
 * ## What this is, and what it is not
 *
 * Two guards already exist here and neither is a rate limit:
 *
 * - `credit_grants` refuses a debit the balance cannot cover, so a runaway loop
 *   stops when the customer's credits run out — after it has drained them.
 * - Better Auth's API-key check limits *credential verification* to 1000
 *   requests a minute per key (`lib/auth.ts`). That is a transport ceiling
 *   against key stuffing; a correctly authenticated loop sits comfortably under
 *   it while creating Stripe objects on every iteration.
 *
 * Nothing bounded the *rate* of work a caller could ask for. This module states
 * the budget, and `lib/services/rate-limit.ts` enforces it against a table so a
 * second process cannot silently double the allowance.
 *
 * ## Why a rolling window rather than a daily allowance
 *
 * A daily allowance lets a caller spend the whole day's budget at 00:01 and then
 * refuses a real user for the rest of the day. That costs an abuser nothing and
 * punishes the legitimate heavy user, which is the wrong shape for a guard whose
 * job is to bound provider spend.
 *
 * ## Why the decision is a pure function
 *
 * The interesting part is arithmetic, and a limit is always wrong at its edges.
 * Keeping the function free of imports lets the hermetic suite pin the boundary
 * cases — exactly-on-the-ceiling, the attempt cap, a non-finite counter, a
 * zero-cost request — without a database.
 *
 * ## One unit is one provider or ledger operation
 *
 * The unit cost of a class is the count of things it actually creates, read off
 * the code rather than invented:
 *
 * | Class | Units | What one request can create |
 * | --- | --- | --- |
 * | `credit_spend` | 1 | one `transactions` row (and its allocations) |
 * | `credit_grant` | 1 | one `transactions` row plus one `credit_grants` row |
 * | `checkout` | 2 | a Stripe Customer on the first purchase, then a Checkout Session |
 * | `provider_object` | 2 | a Stripe Product and a Stripe Price (publish) |
 * | `provider_account` | 2 | a Stripe Account and an Account Link |
 * | `outbound_delivery` | 1 | one outbound HTTP request to a creator-chosen URL |
 *
 * ## The ceilings
 *
 * `LEGITIMATE_BURST` is **30**, which is the largest batch this repository's own
 * documents describe: `docs/INTEGRATION.md` talks about provisioning "a whole
 * class", and the sample plan sells "10 tutoring credits, used one session at a
 * time" (`lib/sample-data.ts`), so one call per student per event is the shape a
 * healthy integration produces.
 *
 * - `credit_spend`, `credit_grant`, `outbound_delivery`: 4 × a class = **120**
 *   requests, because one student can legitimately cause a booking, a
 *   reschedule, a completion and a cancellation inside an hour.
 * - `checkout`: 2 × a class = **60**, because a class buys once and the headroom
 *   covers abandoned Checkout retries.
 * - `provider_object`: **30**, one publish per plan in a class-sized catalogue.
 *   The Premium tier removes the plan cap entirely, so a creator building out a
 *   term's offers is a real burst rather than a hypothetical one.
 * - `provider_account`: **10** is the one judgement call. It creates a connected
 *   Stripe account, the legitimate rate is "once, ever" (a second one is refused
 *   until the first is disconnected), and there is no documented burst to
 *   multiply. It is deliberately below the ledger classes so an onboarding loop
 *   cannot exhaust the budget a teacher's integration needs.
 *
 * Every ceiling is 250×–3000× *below* the transport limit the API key already
 * has (1000 requests a minute), which is what makes this a domain limit rather
 * than a second, redundant transport one.
 *
 * ## Deliberately not limited
 *
 * Reads. `GET /customers`, `GET /transactions`, and the dashboard would be
 * punished by a limit that a list-and-refresh loop legitimately produces, and
 * none of them spends money or calls a provider. The signed Stripe webhook is
 * also not limited, for a sharper reason: its rows are records of money Stripe
 * has already taken, so refusing one would strand a paid grant behind a limit
 * intended to prevent abuse. `fulfillPayment`'s `pending -> paid` claim is the
 * correct guard there, and it already exists.
 */

/** Rolling window the budget applies over. */
export const RATE_WINDOW_MS = 60 * 60 * 1000;

/** The largest legitimate batch the repository's documents describe. */
export const LEGITIMATE_BURST = 30;

/**
 * Stable error code. A caller may branch on this; the message never carries a
 * count, an identifier, or a provider detail.
 */
export const RATE_LIMITED_CODE = "RATE_LIMITED";

/** Budget classes, one per distinct abuse shape rather than per route. */
export const RATE_LIMIT_CLASSES = [
	/** Debits a customer's balance (`POST /api/v1/credits/consume`). */
	"credit_spend",
	/** Writes credits into a balance (`credits/grant`, dashboard adjustments). */
	"credit_grant",
	/** Starts a Stripe Checkout (self-service, payment request, enrollment). */
	"checkout",
	/** Creates a durable sellable Stripe object (publish: Product + Price). */
	"provider_object",
	/** Creates a connected Stripe account and its onboarding link. */
	"provider_account",
	/** Makes one outbound HTTP request to a creator-chosen URL. */
	"outbound_delivery",
] as const;
export type RateLimitClass = (typeof RATE_LIMIT_CLASSES)[number];

export type RateLimitBudget = {
	/** Provider/ledger operations allowed inside one window. */
	units: number;
	/** Requests allowed inside one window, whatever they cost. */
	attempts: number;
};

/**
 * `attempts` equals the request count the unit budget corresponds to, so for a
 * cost-1 class the two bind at the same point. They diverge for a cost-2 class
 * and for a zero-cost request, and the attempt cap is what bounds the latter: a
 * request that spends no provider budget is still work someone is looping.
 */
export const RATE_LIMIT_BUDGETS: Record<RateLimitClass, RateLimitBudget> = {
	credit_spend: { units: LEGITIMATE_BURST * 4, attempts: LEGITIMATE_BURST * 4 },
	credit_grant: { units: LEGITIMATE_BURST * 4, attempts: LEGITIMATE_BURST * 4 },
	checkout: { units: LEGITIMATE_BURST * 2 * 2, attempts: LEGITIMATE_BURST * 2 },
	provider_object: { units: LEGITIMATE_BURST * 2, attempts: LEGITIMATE_BURST },
	provider_account: { units: 10 * 2, attempts: 10 },
	outbound_delivery: {
		units: LEGITIMATE_BURST * 4,
		attempts: LEGITIMATE_BURST * 4,
	},
};

/** Units one request of each class costs; see the table at the top of the file. */
export const RATE_LIMIT_UNIT_COST: Record<RateLimitClass, number> = {
	credit_spend: 1,
	credit_grant: 1,
	checkout: 2,
	provider_object: 2,
	provider_account: 2,
	outbound_delivery: 1,
};

export type RateLimitInput = {
	class: RateLimitClass;
	/** Units already admitted inside the window. */
	unitsUsed: number;
	/** Requests already admitted inside the window. */
	attemptsUsed: number;
	/** Units this request asks for. Defaults to the class's unit cost. */
	unitsRequested?: number;
	/** When the oldest still-counted row was written. Drives `Retry-After`. */
	oldestEntryAt?: number | null;
	/** Reference instant. Defaults to `Date.now()`. */
	now?: number;
	/** Overrides for the hermetic boundary cases; production never passes these. */
	budget?: RateLimitBudget;
	windowMs?: number;
};

export type RateLimitVerdict =
	| { allowed: true; unitsRemaining: number; attemptsRemaining: number }
	| {
			allowed: false;
			code: typeof RATE_LIMITED_CODE;
			retryAfterSeconds: number;
	  };

/**
 * Decide whether another request fits inside the window.
 *
 * The ceiling is **inclusive**: a request that takes usage exactly to the stated
 * number is admitted, and one that would go past it is refused. That is the only
 * self-consistent reading of "at most N units per window" — the alternative
 * silently enforces N−1 and makes the published number wrong.
 *
 * A non-finite counter means the query produced garbage rather than a count.
 * Failing closed is the correct direction for an abuse guard: an unreadable
 * counter must never read as "nothing used yet".
 */
export function rateLimitVerdict(input: RateLimitInput): RateLimitVerdict {
	const budget = input.budget ?? RATE_LIMIT_BUDGETS[input.class];
	const windowMs = input.windowMs ?? RATE_WINDOW_MS;
	const now = input.now ?? Date.now();

	if (
		!Number.isFinite(input.unitsUsed) ||
		!Number.isFinite(input.attemptsUsed) ||
		(input.unitsRequested !== undefined &&
			!Number.isFinite(input.unitsRequested))
	)
		// A garbage counter gives no honest age to quote, so the wait is the whole
		// window rather than a number derived from an unreadable row.
		return refuse(windowMs, now, null);

	// A counter below zero cannot come from `sum`/`count`, but a negative *cost*
	// is a caller mistake that must not become free negative usage.
	const unitsUsed = Math.max(0, input.unitsUsed);
	const attemptsUsed = Math.max(0, input.attemptsUsed);
	const units = Math.max(
		0,
		input.unitsRequested ?? RATE_LIMIT_UNIT_COST[input.class],
	);

	const overUnits = unitsUsed + units > budget.units;
	const overAttempts = attemptsUsed + 1 > budget.attempts;
	if (!overUnits && !overAttempts)
		return {
			allowed: true,
			unitsRemaining: budget.units - unitsUsed - units,
			attemptsRemaining: budget.attempts - attemptsUsed - 1,
		};

	return refuse(windowMs, now, input.oldestEntryAt ?? null);
}

/**
 * How long until the window actually admits another request.
 *
 * `Retry-After` is exact when the caller knows the oldest row's age: that row is
 * the one that has to leave the window. Without it, the whole window is the only
 * honest answer, and it is what a coarse guard would return anyway. Never less
 * than one second, because `Retry-After: 0` invites an immediate retry that the
 * same guard will refuse again.
 */
function refuse(
	windowMs: number,
	now: number,
	oldestEntryAt: number | null,
): RateLimitVerdict {
	const windowSeconds = Math.ceil(windowMs / 1000);
	let seconds = windowSeconds;
	if (typeof oldestEntryAt === "number" && Number.isFinite(oldestEntryAt))
		seconds = Math.ceil((oldestEntryAt + windowMs - now) / 1000);
	return {
		allowed: false,
		code: RATE_LIMITED_CODE,
		retryAfterSeconds: Math.min(windowSeconds, Math.max(1, seconds)),
	};
}
