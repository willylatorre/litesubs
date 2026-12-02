import { and, eq, gte, sql } from "drizzle-orm";
import { db } from "@/app/db";
import { rateLimitEntries } from "@/app/db/schema";
import {
	RATE_LIMIT_UNIT_COST,
	RATE_LIMITED_CODE,
	RATE_WINDOW_MS,
	type RateLimitClass,
	type RateLimitVerdict,
	rateLimitVerdict,
} from "@/lib/rate-limit";
import { ServiceError } from "./principal";

/**
 * T124 — admit or refuse one request against a creator's rolling budget.
 *
 * The decision is `lib/rate-limit.ts`; this module only supplies the counters
 * and makes the write atomic with them.
 *
 * ## Why an advisory lock
 *
 * Count-then-insert is a race: two requests arrive together, both read "118 of
 * 120 used", both conclude they fit, and both insert — 120 becomes 122. The lock
 * is `pg_advisory_xact_lock`, transaction scoped, and it is the same primitive
 * `adjustCredits` and `publishPlan` already use here, so there is one
 * serialization idea in the codebase rather than a new one.
 *
 * The key is derived from the creator **and** the budget class, so two creators
 * never queue behind each other and a checkout cannot be held up by a debit.
 *
 * This lock is deliberately **not** proven by the hermetic suite: removing it
 * does not fail any unit test, because a unit test has no concurrent writers.
 * It is proven by `lib/rate-limit.integration.test.ts` with parallel callers, and
 * that test says in its own comment what it is asserting.
 *
 * ## Why a refused request writes nothing
 *
 * The row is the budget. Inserting and then refusing would charge a caller for a
 * request that never ran and make the next attempt's refusal a consequence of the
 * first one, so the check happens before the write and a refusal leaves the
 * table untouched. `lib/rate-limit.integration.test.ts` asserts the row count is
 * unchanged across a refused call.
 *
 * ## Why a request that later fails still counts
 *
 * Admission happens before the debit, the grant, or the provider call, so a
 * request that subsequently fails for a provider reason has already written its
 * row. That is deliberate: a retry loop against a broken provider is exactly the
 * abuse shape this guards against, and the money side is already handled by the
 * ledger (a debit that fails allocates nothing).
 */

const LIMIT_LOCK_NAMESPACE = 210124;

/**
 * Refuse one class of work for one creator, if the window is full.
 *
 * Throws `RATE_LIMITED` (429) rather than returning a verdict, so a route that
 * forgets to check the return value cannot proceed. The caller is a service that
 * already runs inside `errorResponse`'s discipline, which turns this into the
 * documented error body.
 */
export async function requireRateLimitBudget(input: {
	creatorId: string;
	class: RateLimitClass;
	/** Overrides the class's cost for a caller that knows its own weight. */
	units?: number;
	now?: Date;
}) {
	const outcome = await admitRateLimit(input);
	if (outcome.allowed) return;
	throw new ServiceError(
		RATE_LIMITED_CODE,
		"Too many requests. Try again later.",
		429,
		{
			// Coarse and deliberately uninformative: no counter, no creator id, no
			// provider detail. A caller gets the wait, not the accounting.
			retryAfterSeconds: outcome.retryAfterSeconds,
			budgetClass: input.class,
		},
	);
}

export type RateLimitOutcome =
	| { allowed: true; unitsRemaining: number; attemptsRemaining: number }
	| { allowed: false; retryAfterSeconds: number };

/** Apply the decision to the database. Exported so tests can inspect the row. */
export async function admitRateLimit(input: {
	creatorId: string;
	class: RateLimitClass;
	units?: number;
	now?: Date;
}): Promise<RateLimitOutcome> {
	const now = input.now ?? new Date();
	const windowStart = new Date(now.getTime() - RATE_WINDOW_MS);
	const units = input.units ?? RATE_LIMIT_UNIT_COST[input.class];

	return db.transaction(async (tx) => {
		// Serialize count-then-insert for this creator/class pair only.
		await tx.execute(
			sql`select pg_advisory_xact_lock(hashtextextended(${JSON.stringify([
				LIMIT_LOCK_NAMESPACE,
				input.creatorId,
				input.class,
			])}, 0))`,
		);

		const [usage] = await tx
			.select({
				units: sql<number>`coalesce(sum(${rateLimitEntries.units}), 0)::int`,
				attempts: sql<number>`count(*)::int`,
				oldest: sql<string | null>`min(${rateLimitEntries.createdAt})`,
			})
			.from(rateLimitEntries)
			.where(
				and(
					eq(rateLimitEntries.creatorId, input.creatorId),
					eq(rateLimitEntries.budgetClass, input.class),
					gte(rateLimitEntries.createdAt, windowStart),
				),
			);

		// A missing row from an aggregate query is a broken read, not an empty
		// window. The verdict refuses a non-finite counter, so hand it one.
		const verdict: RateLimitVerdict = rateLimitVerdict({
			class: input.class,
			unitsUsed: usage ? Number(usage.units) : Number.NaN,
			attemptsUsed: usage ? Number(usage.attempts) : Number.NaN,
			unitsRequested: units,
			oldestEntryAt: usage?.oldest ? new Date(usage.oldest).getTime() : null,
			now: now.getTime(),
		});
		if (!verdict.allowed) return verdict;

		await tx.insert(rateLimitEntries).values({
			creatorId: input.creatorId,
			budgetClass: input.class,
			units,
			createdAt: now,
		});
		return verdict;
	});
}

/**
 * Drop rows that have aged out of the window.
 *
 * ## Where this is called, and why there is no worker
 *
 * This repository has **no scheduled worker**: `docs/SUBSCRIPTIONS.md` and
 * `docs/MCP.md` both state that correctness never depends on a scheduled job,
 * and there is no cron, no task runner, and no queue worker to attach to. Adding
 * one for a table sweep would be a new always-on process whose only failure mode
 * is silent — the sweep simply stops and nothing notices, which is exactly the
 * kind of dependency the rest of this codebase avoids.
 *
 * So the sweep is opportunistically driven instead, from the one place that is
 * already an operator path: `POST /api/health` (see `handleObservabilityRequest`).
 * An operator who polls health — which is what the surface exists for — prunes
 * the table as a side effect, and a deployment that never polls it keeps stale
 * rows. That is the deliberate trade: disk, not correctness. Every query filters
 * `created_at >= windowStart`, so an unswept row can never affect a decision.
 *
 * `2 × RATE_WINDOW_MS` keeps a full window of slack, so a row that expires
 * mid-window can never be deleted while a concurrent query is still counting it.
 */
export async function sweepRateLimitEntries(
	now: Date = new Date(),
): Promise<number> {
	const cutoff = new Date(now.getTime() - RATE_WINDOW_MS * 2);
	const removed = await db.execute(
		sql`delete from ${rateLimitEntries} where ${rateLimitEntries.createdAt} < ${cutoff}`,
	);
	return removed.rowCount ?? 0;
}
