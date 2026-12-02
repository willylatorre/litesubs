import { and, asc, desc, eq, gt, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/app/db";
import {
	creditAllocations,
	creditGrants,
	enrollments,
	planVersions,
	subscriptions,
	transactions,
} from "@/app/db/schema";
import { requireCreatorActive } from "./creator-block";
import { usableBalance, usableGrantFilter } from "./credit-balance";
import { resolveCustomer } from "./customers";
import { resolvePublishedPlan } from "./plans";
import { type Principal, requireScope, ServiceError } from "./principal";
import { requireRateLimitBudget } from "./rate-limit";
import { emitWebhookEvent } from "./webhooks";

export { usableBalance, usableBalances } from "./credit-balance";

/**
 * The credit ledger: the only code allowed to change a balance.
 *
 * Credits are tracked as **grants** (purchases, comps, adjustments) that hold
 * their own remaining amount and expiry, rather than one undifferentiated
 * enrollment counter. That buys three things this slice needs:
 *
 * - Spending is attributable: each debit records which grants it consumed.
 * - Expiry is enforceable on read. A grant past its boundary is simply not
 *   usable, so no scheduled job has to run for correctness.
 * - Monthly periods can later grant and expire allowances without a second
 *   balance concept.
 *
 * The enrollment `credits` column is a projection of the usable grants and is
 * updated in the same transaction. It is never the source of truth for what may
 * be spent.
 */

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

export const creditInput = z.object({
	customer: z.string().trim().min(1),
	plan: z.string().trim().min(1),
	amount: z.number().int().min(1).max(1000000),
	reason: z.string().trim().min(1).max(1000),
	idempotency_key: z.string().trim().min(1).max(200).optional(),
	/**
	 * ISO-8601 string, not a Date: this schema is also served as MCP tool input
	 * JSON Schema, and a Date has no JSON Schema representation.
	 */
	expires_at: z.iso.datetime().optional(),
	dry_run: z.boolean().default(false),
});

export type GrantKind = "purchase" | "comp" | "adjustment" | "period";

export type AllocationView = {
	grantId: string;
	amount: number;
	expiresAt: string | null;
};

/**
 * End of the customer's currently paid period on a monthly plan, if any.
 *
 * This is the only correct boundary an extra grant may inherit: the paid-through
 * date of a live subscription, never a fresh "now + one month".
 */
export async function currentPaidThrough(
	client: Pick<typeof db, "query">,
	input: { creatorId: string; userId: string; planId: string },
): Promise<Date | null> {
	const subscription = await client.query.subscriptions.findFirst({
		where: and(
			eq(subscriptions.creatorId, input.creatorId),
			eq(subscriptions.userId, input.userId),
			eq(subscriptions.planId, input.planId),
			inArray(subscriptions.status, ["active", "past_due"]),
			gt(subscriptions.paidThroughAt, new Date()),
		),
		orderBy: [desc(subscriptions.paidThroughAt)],
		columns: { paidThroughAt: true },
	});
	return subscription?.paidThroughAt ?? null;
}

/**
 * Expiry rule for credits a creator adds by hand (comp or manual increase).
 *
 * One-time packs never expire. A recurring enrollment inherits the current paid
 * period's end, so a bonus cannot outlive the month it was granted for. Without
 * a paid period there is nothing to inherit, so the caller must state a future
 * expiry instead of silently creating a permanent free allowance.
 */
export async function resolveGrantExpiry(
	client: Pick<typeof db, "query">,
	input: {
		creatorId: string;
		userId: string;
		planId: string;
		expiresAt?: Date | null;
	},
): Promise<Date | null> {
	if (input.expiresAt) {
		if (input.expiresAt.getTime() <= Date.now())
			throw new ServiceError(
				"INVALID_INPUT",
				"A credit expiry must be in the future",
			);
		return input.expiresAt;
	}

	const terms = await client.query.planVersions.findFirst({
		where: and(
			eq(planVersions.planId, input.planId),
			eq(planVersions.status, "published"),
		),
		columns: { billingMode: true },
	});
	if (terms?.billingMode !== "recurring") return null;

	const paidThrough = await currentPaidThrough(client, input);
	if (!paidThrough)
		throw new ServiceError(
			"EXPIRY_REQUIRED",
			"Recurring credits need an explicit expiry when there is no current paid period",
			409,
		);
	return paidThrough;
}

/**
 * Deterministic spend order, stated once so every caller agrees:
 *
 * 1. grants with an expiry, soonest expiry first;
 * 2. then grants without an expiry, oldest first.
 *
 * Burning the credit that is about to disappear protects the customer's value.
 */
function spendOrder() {
	return [
		// Non-expiring grants sort last regardless of age.
		sql`${creditGrants.expiresAt} nulls last`,
		asc(creditGrants.expiresAt),
		asc(creditGrants.createdAt),
		asc(creditGrants.id),
	];
}

/**
 * Record a positive credit movement as a grant.
 *
 * Every balance increase goes through here so no path can create credits that
 * are unattributable or unexpirable.
 *
 * `credit_grant_source_unique_idx` is the idempotency boundary: one ledger row
 * may grant once. When a concurrent delivery already inserted the grant for this
 * source, `ON CONFLICT DO NOTHING` makes the losing insert a no-op and this
 * returns `{ duplicate: true }`, so a replay stays a replay and the surrounding
 * transaction is **not** aborted.
 *
 * `DO NOTHING` is chosen over catching `23505` deliberately: a failed statement
 * aborts the whole Postgres transaction, so a catch would leave every later write
 * in the same transaction silently discarded at COMMIT. The conflict target is
 * omitted because a partial index cannot be inferred from `(source_transaction_id)`
 * alone — drizzle drops `targetWhere` for `onConflictDoNothing` (verified in
 * `drizzle-orm@0.45.4`, `pg-core/query-builders/insert.js:100-110`), so a targeted
 * clause would emit SQL that does not match the index.
 */
export async function createGrant(
	tx: Tx,
	input: {
		enrollmentId: string;
		creatorId: string;
		userId: string;
		planId: string;
		planVersionId?: string | null;
		sourceTransactionId?: string | null;
		kind: GrantKind;
		amount: number;
		expiresAt?: Date | null;
	},
): Promise<
	| { grant: typeof creditGrants.$inferSelect; duplicate: false }
	| { grant: undefined; duplicate: true }
> {
	if (!Number.isSafeInteger(input.amount) || input.amount <= 0)
		throw new ServiceError("INVALID_INPUT", "A grant must be positive");
	const inserted = tx
		.insert(creditGrants)
		.values({
			enrollmentId: input.enrollmentId,
			creatorId: input.creatorId,
			userId: input.userId,
			planId: input.planId,
			planVersionId: input.planVersionId ?? null,
			sourceTransactionId: input.sourceTransactionId ?? null,
			kind: input.kind,
			amount: input.amount,
			remaining: input.amount,
			expiresAt: input.expiresAt ?? null,
		})
		.returning();
	// Only a grant that names a source has an idempotency boundary. Without one
	// there is nothing to conflict on, and a conflicting unique value would be a
	// real error the caller must see.
	const [grant] = input.sourceTransactionId
		? await inserted.onConflictDoNothing()
		: await inserted;
	return grant
		? { grant, duplicate: false }
		: { grant: undefined, duplicate: true };
}

/**
 * Apply a positive delta by creating a grant and raising the projection.
 * Used by comps, creator increases, and purchase fulfillment.
 *
 * Returns `duplicate: true` when this ledger row already produced a grant. The
 * projection is left untouched in that case: the units were added by the writer
 * that won the insert, and raising it again would inflate a balance whose grant
 * does not exist.
 */
export async function grantCredits(
	tx: Tx,
	input: {
		enrollmentId: string;
		creatorId: string;
		userId: string;
		planId: string;
		planVersionId?: string | null;
		sourceTransactionId?: string | null;
		kind: GrantKind;
		amount: number;
		expiresAt?: Date | null;
	},
) {
	const created = await createGrant(tx, input);
	if (created.duplicate) return created;
	// Derive, do not increment: the projection is a cache of the grants, and an
	// incremental write would preserve any drift already in it.
	await syncProjection(tx, input.enrollmentId);
	return created;
}

/**
 * Split a debit across usable grants in the documented order.
 *
 * All-or-nothing: if the grants cannot cover the whole amount, nothing is
 * allocated and the caller gets INSUFFICIENT_CREDITS. Partial spending would
 * leave a caller believing a debit succeeded while half of it did not.
 */
export async function allocateDebit(
	tx: Tx,
	input: {
		enrollmentId: string;
		creatorId: string;
		amount: number;
		transactionId: string;
	},
) {
	// Lock the grants this debit may consume so concurrent debits serialize
	// instead of both reading the same `remaining`.
	const grants = await tx
		.select()
		.from(creditGrants)
		.where(
			and(
				eq(creditGrants.enrollmentId, input.enrollmentId),
				usableGrantFilter(),
			),
		)
		.orderBy(...spendOrder())
		.for("update");

	const available = grants.reduce((sum, grant) => sum + grant.remaining, 0);
	if (available < input.amount)
		throw new ServiceError("INSUFFICIENT_CREDITS", "Not enough credits", 409, {
			balance: available,
		});

	const allocations: { grantId: string; amount: number }[] = [];
	let outstanding = input.amount;
	for (const grant of grants) {
		if (outstanding === 0) break;
		const take = Math.min(grant.remaining, outstanding);
		if (take <= 0) continue;
		await tx
			.update(creditGrants)
			.set({ remaining: sql`${creditGrants.remaining} - ${take}` })
			.where(eq(creditGrants.id, grant.id));
		allocations.push({ grantId: grant.id, amount: take });
		outstanding -= take;
	}
	if (outstanding !== 0)
		// Unreachable while `available` is computed from the locked rows; kept as
		// a hard stop so a future edit cannot silently under-allocate.
		throw new ServiceError("INSUFFICIENT_CREDITS", "Not enough credits", 409, {
			balance: available,
		});

	await tx.insert(creditAllocations).values(
		allocations.map((allocation) => ({
			transactionId: input.transactionId,
			grantId: allocation.grantId,
			creatorId: input.creatorId,
			amount: allocation.amount,
		})),
	);
	return allocations;
}

/**
 * Rewrite the enrollment projection from the grants that are actually spendable.
 *
 * `enrollments.credits` is a cache of the grant ledger, never a second balance.
 * Incrementing it (`+ delta`) let it drift from the truth: a grant that expires
 * by time is already unspendable on read, but nothing lowered the column, so the
 * two disagreed by exactly the expired amount. Deriving it on every write means
 * the cache cannot carry a stale high or low value into a later decision.
 *
 * The caller must run this inside the transaction that changed the grants, after
 * the change, so the same locked rows produce the same number the next reader
 * will see.
 */
async function syncProjection(tx: Tx, enrollmentId: string) {
	const balance = await usableBalance(tx, enrollmentId);
	await tx
		.update(enrollments)
		.set({ credits: balance })
		.where(eq(enrollments.id, enrollmentId));
	return balance;
}

export async function changeCredits(
	principal: Principal,
	input: unknown,
	type: "manual_adjustment" | "usage",
) {
	requireScope(
		principal,
		type === "usage" ? "credits:consume" : "customers:write",
	);
	const data = creditInput.parse(input);
	if (type === "usage" && !data.idempotency_key)
		throw new ServiceError(
			"IDEMPOTENCY_REQUIRED",
			"Consumption requires a stable idempotency_key",
		);
	const [customer, plan] = await Promise.all([
		resolveCustomer(principal, data.customer),
		// Credit mutations target an enrollment, so they need sellable terms:
		// a draft plan has nothing to enroll against yet.
		resolvePublishedPlan(principal.creatorId, data.plan),
	]);
	return adjustCredits(principal, {
		customerId: customer.id,
		planId: plan.plan.id,
		delta: type === "usage" ? -data.amount : data.amount,
		type,
		reason: data.reason,
		key: data.idempotency_key,
		expiresAt: type === "usage" ? null : parseExpiry(data.expires_at),
		dryRun: data.dry_run,
	});
}

/** An ISO string from a transport is not trusted to be a valid Date. */
function parseExpiry(value: string | undefined): Date | null {
	if (!value) return null;
	const parsed = new Date(value);
	if (Number.isNaN(parsed.getTime()))
		throw new ServiceError("INVALID_INPUT", "expires_at must be an ISO date");
	return parsed;
}

// Row locking serializes concurrent debits. Advisory locking serializes a
// creator/key pair even when callers target different enrollments with it.
export async function adjustCredits(
	principal: Principal,
	data: {
		customerId: string;
		planId: string;
		delta: number;
		type: "manual_adjustment" | "usage";
		reason: string;
		key?: string;
		/** Absent means "derive it": never-expiring for one-time, paid period for monthly. */
		expiresAt?: Date | null;
		dryRun?: boolean;
	},
) {
	requireScope(
		principal,
		data.type === "usage" ? "credits:consume" : "customers:write",
	);
	if (
		!Number.isSafeInteger(data.delta) ||
		data.delta === 0 ||
		!data.reason.trim()
	)
		throw new ServiceError(
			"INVALID_INPUT",
			"An integer credit change and reason are required",
		);
	if (data.type === "usage" && (data.delta > 0 || !data.key?.trim()))
		throw new ServiceError(
			"IDEMPOTENCY_REQUIRED",
			"Usage requires a debit and stable idempotency key",
		);

	/**
	 * T124 — the per-creator rolling rate limit, before anything is written.
	 *
	 * Placed here rather than at the route because this function is the one
	 * funnel every credit mutation passes through: the REST route, the MCP
	 * `consume_credits` / `grant_credits` tools, and the dashboard's
	 * `updateEnrollmentCredits` / `updateCustomerCredits` actions all arrive
	 * here. A guard on the route would be a guard the dashboard skips.
	 *
	 * Before the replay lookup and the advisory lock deliberately: a refused
	 * request must not pay for a replay read, and nothing has been debited yet,
	 * so refusing here leaves the ledger exactly as it was.
	 *
	 * `dry_run` is admitted at zero units. It writes no ledger row and spends no
	 * provider budget, so charging it a unit would make a preview as expensive as
	 * the real thing. It still counts as an attempt, because a preview loop is
	 * still a loop — and that is the case the attempt cap exists for.
	 *
	 * A replay (`replayed: true` below) has already been charged by the attempt
	 * that wrote the row. It is charged again here, deliberately: retries are the
	 * shape this bounds, and the ledger's idempotency — not this budget — is what
	 * makes the second call a no-op on the balance.
	 */
	// T124 — the creator must not be under an operator hold.
	// Same call site as the rate limit, so a path that is
	// budget-guarded is also block-guarded.
	await requireCreatorActive(principal.creatorId);
	await requireRateLimitBudget({
		creatorId: principal.creatorId,
		class: data.type === "usage" ? "credit_spend" : "credit_grant",
		units: data.dryRun ? 0 : undefined,
	});

	const replay = async (tx: Tx) => {
		if (!data.key) return null;
		await tx.execute(
			sql`select pg_advisory_xact_lock(hashtextextended(${JSON.stringify([principal.creatorId, data.key])}, 0))`,
		);
		const [original] = await tx
			.select()
			.from(transactions)
			.where(
				and(
					eq(transactions.creatorId, principal.creatorId),
					eq(transactions.idempotencyKey, data.key),
				),
			);
		if (!original) return null;
		if (
			original.userId !== data.customerId ||
			original.planId !== data.planId ||
			original.amount !== data.delta ||
			original.type !== data.type ||
			original.description !== data.reason
		)
			throw new ServiceError(
				"IDEMPOTENCY_CONFLICT",
				"This key was used with different inputs",
				409,
			);
		const allocations = await tx
			.select({
				grantId: creditAllocations.grantId,
				amount: creditAllocations.amount,
			})
			.from(creditAllocations)
			.where(eq(creditAllocations.transactionId, original.id));
		const [grant] =
			data.delta > 0
				? await tx
						.select({ expiresAt: creditGrants.expiresAt })
						.from(creditGrants)
						.where(eq(creditGrants.sourceTransactionId, original.id))
						.limit(1)
				: [];
		return {
			transactionId: original.id,
			before: original.balanceBefore,
			after: original.balanceAfter,
			expiresAt: grant?.expiresAt ?? null,
			dryRun: false,
			replayed: true,
			allocations,
		};
	};

	const result = await db.transaction(async (tx) => {
		const original = await replay(tx);
		if (original) return original;

		const [enrollment] = await tx
			.select()
			.from(enrollments)
			.where(
				and(
					eq(enrollments.creatorId, principal.creatorId),
					eq(enrollments.userId, data.customerId),
					eq(enrollments.planId, data.planId),
				),
			)
			.for("update");
		if (!enrollment)
			throw new ServiceError("NOT_FOUND", "Enrollment not found", 404);

		// The projection is derived, not trusted: expired grants must not be
		// spendable just because a cleanup job has not rewritten the counter.
		const before = await usableBalance(tx, enrollment.id);

		if (data.delta > 0) {
			const after = before + data.delta;
			if (after > 2147483647)
				throw new ServiceError(
					"INVALID_INPUT",
					"Balance exceeds supported maximum",
				);
			// Resolve expiry before the dry-run return so a preview reports the
			// same rejection a real grant would produce.
			const expiresAt = await resolveGrantExpiry(tx, {
				creatorId: principal.creatorId,
				userId: enrollment.userId,
				planId: enrollment.planId,
				expiresAt: data.expiresAt,
			});
			if (data.dryRun)
				return {
					transactionId: null,
					before,
					after,
					expiresAt,
					dryRun: true,
					replayed: false,
					allocations: [],
				};
			// Negative adjustments larger than the projection are already covered
			// by the debit path; a positive one needs no allocation.
			const [entry] = await tx
				.insert(transactions)
				.values({
					userId: enrollment.userId,
					planId: enrollment.planId,
					creatorId: principal.creatorId,
					amount: data.delta,
					type: data.type,
					status: "completed",
					description: data.reason,
					idempotencyKey: data.key,
					balanceBefore: before,
					balanceAfter: after,
				})
				.returning({ id: transactions.id });
			const granted = await grantCredits(tx, {
				enrollmentId: enrollment.id,
				creatorId: principal.creatorId,
				userId: enrollment.userId,
				planId: enrollment.planId,
				sourceTransactionId: entry.id,
				kind: data.type === "usage" ? "adjustment" : "adjustment",
				amount: data.delta,
				expiresAt,
			});
			// A fresh ledger row cannot already have a grant unless a concurrent
			// writer inserted one for this row, which only happens if the row itself
			// was reused. Roll back so the caller sees a conflict rather than a
			// receipt for credits that were not granted.
			if (granted.duplicate)
				throw new ServiceError(
					"GRANT_ALREADY_RECORDED",
					"This ledger entry has already been granted",
					409,
				);
			return {
				transactionId: entry.id,
				before,
				after,
				expiresAt,
				dryRun: false,
				replayed: false,
				allocations: [],
			};
		}

		const debit = Math.abs(data.delta);
		if (data.dryRun) {
			// Report what a real debit would do without reserving or consuming.
			if (before < debit)
				throw new ServiceError(
					"INSUFFICIENT_CREDITS",
					"Not enough credits",
					409,
					{ balance: before },
				);
			return {
				transactionId: null,
				before,
				after: before - debit,
				dryRun: true,
				replayed: false,
				allocations: [],
			};
		}

		// Insert the ledger row first so allocations can reference it, then
		// allocate. Both happen in this transaction, so a failure rolls back the
		// row as well and no partial debit is ever visible.
		const [entry] = await tx
			.insert(transactions)
			.values({
				userId: enrollment.userId,
				planId: enrollment.planId,
				creatorId: principal.creatorId,
				amount: data.delta,
				type: data.type,
				status: "completed",
				description: data.reason,
				idempotencyKey: data.key,
				balanceBefore: before,
				balanceAfter: before - debit,
			})
			.returning({ id: transactions.id });

		const allocations = await allocateDebit(tx, {
			enrollmentId: enrollment.id,
			creatorId: principal.creatorId,
			amount: debit,
			transactionId: entry.id,
		});
		// The grants were locked and checked above, so a short balance cannot
		// reach here; recomputing the projection keeps the cache equal to the
		// ledger rather than subtracting from a value that may already be stale.
		await syncProjection(tx, enrollment.id);

		return {
			transactionId: entry.id,
			before,
			after: before - debit,
			dryRun: false,
			replayed: false,
			allocations,
		};
	});

	// Notify only a movement this call actually wrote. A replay, a dry run, and a
	// rejected attempt all return their receipts without re-emitting, so a
	// receiver never sees the same balance change twice.
	if (result.transactionId && !result.dryRun && !result.replayed)
		await emitWebhookEvent({
			creatorId: principal.creatorId,
			type: "credits.changed",
			eventId: `evt_credits_${result.transactionId}`,
			data: {
				creatorId: principal.creatorId,
				customerId: data.customerId,
				planId: data.planId,
				transactionId: result.transactionId,
				amount: data.delta,
				balance: result.after ?? 0,
				amountMoney: null,
				currency: null,
			},
		}).catch((error) => {
			// The ledger change is committed. A notification failure is recorded on
			// the delivery row and must not make a successful debit look failed.
			console.error("Failed to emit credits webhook", {
				type: error instanceof Error ? error.name : "UnknownError",
			});
		});

	return result;
}

/**
 * Materialize grants that have passed their boundary as expired ledger rows.
 *
 * Not required for correctness — `usableBalance` and allocation already ignore
 * them — but it makes history legible and is safe to run repeatedly.
 */
export async function expireGrants(creatorId: string) {
	return db.transaction(async (tx) => {
		const expired = await tx
			.select()
			.from(creditGrants)
			.where(
				and(
					eq(creditGrants.creatorId, creatorId),
					gt(creditGrants.remaining, 0),
					// Only expired ones still holding units need recording.
					sql`${creditGrants.expiresAt} is not null and ${creditGrants.expiresAt} <= now()`,
				),
			)
			.for("update");
		let recorded = 0;
		for (const grant of expired) {
			const [entry] = await tx
				.insert(transactions)
				.values({
					userId: grant.userId,
					planId: grant.planId,
					creatorId: grant.creatorId,
					planVersionId: grant.planVersionId,
					amount: 0,
					type: "expiry",
					status: "completed",
					description: `${grant.remaining} credit(s) expired`,
					idempotencyKey: `expiry:${grant.id}`,
					balanceBefore: 0,
					balanceAfter: 0,
				})
				.onConflictDoNothing()
				.returning({ id: transactions.id });
			if (!entry) continue;
			await tx
				.update(creditGrants)
				.set({ remaining: 0 })
				.where(eq(creditGrants.id, grant.id));
			await tx.insert(creditAllocations).values({
				transactionId: entry.id,
				grantId: grant.id,
				creatorId: grant.creatorId,
				amount: grant.remaining,
			});
			recorded += 1;
		}
		// An expiry lowers what is spendable, so the projection must follow it.
		// Without this the column keeps claiming credits that `usableBalance`
		// already excludes, which is exactly the drift the two models had.
		if (recorded > 0) {
			const enrollmentIds = [
				...new Set(expired.map((grant) => grant.enrollmentId)),
			];
			for (const enrollmentId of enrollmentIds)
				await syncProjection(tx, enrollmentId);
		}
		return { expiredGrants: recorded };
	});
}
