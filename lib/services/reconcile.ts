import { and, eq, gt, gte, lt } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/app/db";
import {
	creditGrants,
	payments,
	repairOperations,
	transactions,
	webhookDeliveries,
} from "@/app/db/schema";
import { closePayment } from "./purchase";
import { type Principal, requireScope, ServiceError } from "./principal";
import { retryDelivery } from "./webhooks";

/**
 * T079 — reconciliation and repair.
 *
 * The commerce chain ships: checkout (T073), recurring grants (T074), refund
 * and dispute compensation (T076), signed event delivery with retry (T071).
 * This module is the surface that makes the money path *operable*: a report
 * that compares the payment receipts, the credit ledger, and the delivery
 * table, and a repair path that re-runs the **existing** primitives behind an
 * explicit, unique, audited operation.
 *
 * ## What it deliberately is not
 *
 * No new money logic. Every repair action is `closePayment` or `retryDelivery`
 * — both already proved and idempotent — and two finding kinds are
 * report-only by design: a paid purchase with no ledger row, or a grant with
 * no source transaction, means something went wrong *upstream*, and a tool
 * that guesses a repair for those is worse than a report that says so.
 *
 * ## The D065 translation
 *
 * The ticket's "stuck reservations" is reservation-lifecycle vocabulary that
 * D065 (ratified 2026-12-14) removed from the contract. The surviving shapes
 * are the four finding kinds below; no reservation table or repair code is
 * built for a lifecycle that no longer exists.
 *
 * ## The audit trail
 *
 * Every repair — dry run or live — appends a `repair_operations` row keyed by
 * the caller's `operationId` (unique per creator), so a replay is refused by
 * the constraint and a dry run is provably a dry run. Rows carry ids, kinds,
 * and outcomes; never row values or payloads.
 */

/** A payment older than this and still pending is past any checkout lifetime. */
const STUCK_PENDING_AFTER_MS = 48 * 60 * 60 * 1000;
/** A delivery with at least this many attempts and still failed is exhausted. */
const EXHAUSTED_ATTEMPTS = 5;

export type Finding = {
	kind:
		| "payment_stuck_pending"
		| "paid_without_ledger"
		| "grant_without_source"
		| "delivery_exhausted";
	/** The row id the finding names. Ids only — never a payload or a body. */
	targetId: string;
	/** Counts and ages; no customer data, no tokens, no URLs with secrets. */
	detail: Record<string, string | number | boolean>;
	/** Whether the repair path can act on this kind at all. */
	repairable: boolean;
};

const reconcileInput = z.object({
	stuckPendingAfterHours: z.coerce.number().int().min(1).max(24 * 30).optional(),
	limit: z.coerce.number().int().min(1).max(500).default(100),
});

/**
 * The report. One pass per finding kind, each bounded by `limit`, each
 * returning ids and counts only. Read-only: nothing here writes.
 */
export async function reconcileCreator(
	principal: Principal,
	input: unknown = {},
) {
	requireScope(principal, "webhooks:manage");
	if (principal.kind === "apiKey")
		throw new ServiceError(
			"FORBIDDEN",
			"Machine keys cannot run reconciliation",
			403,
		);
	const parsed = reconcileInput.parse(input);
	const limit = parsed.limit;
	const stuckBefore = new Date(
		Date.now() -
			(parsed.stuckPendingAfterHours ??
				STUCK_PENDING_AFTER_MS / (60 * 60 * 1000)) *
				60 * 60 * 1000,
	);

	const [stuckPendings, paidWithoutLedger, grantsWithoutSource, exhausted] =
		await Promise.all([
			db
				.select({ id: payments.id, createdAt: payments.createdAt })
				.from(payments)
				.where(
					and(
						eq(payments.creatorId, principal.creatorId),
						eq(payments.status, "pending"),
						lt(payments.createdAt, stuckBefore),
					),
				)
				.limit(limit),
			db
				.select({ id: payments.id, amountTotal: payments.amountTotal })
				.from(payments)
				.where(
					and(
						eq(payments.creatorId, principal.creatorId),
						eq(payments.status, "paid"),
					),
				)
				.limit(limit * 2),
			db
				.select({ id: creditGrants.id, sourceTransactionId: creditGrants.sourceTransactionId })
				.from(creditGrants)
				.where(
					and(
						eq(creditGrants.creatorId, principal.creatorId),
						gt(creditGrants.sourceTransactionId, ""),
					),
				)
				.limit(limit * 2),
			db
				.select({
					id: webhookDeliveries.id,
					attempts: webhookDeliveries.attempts,
					responseStatus: webhookDeliveries.responseStatus,
				})
				.from(webhookDeliveries)
				.where(
					and(
						eq(webhookDeliveries.creatorId, principal.creatorId),
						eq(webhookDeliveries.status, "failed"),
						gte(webhookDeliveries.attempts, EXHAUSTED_ATTEMPTS),
					),
				)
				.limit(limit),
		]);

	const findings: Finding[] = [];

	for (const payment of stuckPendings)
		findings.push({
			kind: "payment_stuck_pending",
			targetId: payment.id,
			detail: {
				createdAt: payment.createdAt.toISOString(),
				ageHours: Math.floor((Date.now() - payment.createdAt.getTime()) / 3_600_000),
			},
			repairable: true,
		});

	// A paid payment whose checkout id names no ledger row: the money moved and
	// the credit side never recorded it. Comparing in application code because
	// the join key is nullable and the ledger's unique index is partial.
	if (paidWithoutLedger.length > 0) {
		const ledger = await db
			.select({ stripeCheckoutId: transactions.stripeCheckoutId })
			.from(transactions)
			.where(eq(transactions.creatorId, principal.creatorId));
		const known = new Set(
			ledger.map((row) => row.stripeCheckoutId).filter(Boolean),
		);
		for (const payment of paidWithoutLedger) {
			const paymentRow = await db.query.payments.findFirst({
				where: eq(payments.id, payment.id),
				columns: { stripeCheckoutId: true },
			});
			if (paymentRow?.stripeCheckoutId && !known.has(paymentRow.stripeCheckoutId))
				findings.push({
					kind: "paid_without_ledger",
					targetId: payment.id,
					detail: { amountTotal: payment.amountTotal },
					repairable: false,
				});
		}
	}

	// A grant whose source transaction names nothing: the unique index makes
	// this a corruption signal, not a race. Checked against the creator's own
	// transactions; a null source is legitimate (manual adjustments) and is
	// excluded by the query's `gt(..., "")`.
	if (grantsWithoutSource.length > 0) {
		const owned = await db
			.select({ id: transactions.id })
			.from(transactions)
			.where(eq(transactions.creatorId, principal.creatorId));
		const ownedIds = new Set(owned.map((row) => row.id));
		for (const grant of grantsWithoutSource) {
			if (grant.sourceTransactionId && !ownedIds.has(grant.sourceTransactionId))
				findings.push({
					kind: "grant_without_source",
					targetId: grant.id,
					detail: {},
					repairable: false,
				});
		}
	}

	for (const delivery of exhausted)
		findings.push({
			kind: "delivery_exhausted",
			targetId: delivery.id,
			detail: {
				attempts: delivery.attempts,
				lastResponseStatus: delivery.responseStatus ?? "none",
			},
			repairable: true,
		});

	return {
		findings,
		counts: {
			payment_stuck_pending: stuckPendings.length,
			paid_without_ledger: findings.filter((f) => f.kind === "paid_without_ledger").length,
			grant_without_source: findings.filter((f) => f.kind === "grant_without_source").length,
			delivery_exhausted: exhausted.length,
		},
		thresholds: {
			stuckPendingAfterHours:
				(parsed.stuckPendingAfterHours ??
					STUCK_PENDING_AFTER_MS / (60 * 60 * 1000)),
			exhaustedAttempts: EXHAUSTED_ATTEMPTS,
		},
		generatedAt: new Date().toISOString(),
	};
}

export const repairInput = z.object({
	kind: z.enum([
		"payment_stuck_pending",
		"delivery_exhausted",
	]),
	targetId: z.string().min(1),
	/** Required, unique per creator: a replay is refused, never re-run. */
	operationId: z.string().min(1).max(200),
	/** Dry run is the default; a live repair must say so explicitly. */
	dryRun: z.boolean().default(true),
});

/**
 * One repair operation. Dry-run first by construction; a live run requires the
 * explicit flag AND an operationId that has never been used by this creator.
 * The operation row is claimed **before** the action, by inserting it through
 * the unique `(creator_id, operation_id)` index, so a concurrent replay is
 * refused before it can reach a repair primitive and a crash mid-repair still
 * leaves the audit trail. The outcome is written back once the action settles.
 */
export async function runRepair(principal: Principal, input: unknown) {
	requireScope(principal, "webhooks:manage");
	if (principal.kind === "apiKey")
		throw new ServiceError(
			"FORBIDDEN",
			"Machine keys cannot run repairs",
			403,
		);
	const parsed = repairInput.parse(input);

	// The report-only kinds refuse here rather than pretending: repairing a
	// missing ledger row means understanding why it is missing.
	if (parsed.kind !== "payment_stuck_pending" && parsed.kind !== "delivery_exhausted")
		throw new ServiceError("INVALID_INPUT", "Unsupported repair kind", 400);

	const target = await findTarget(principal, parsed);
	if (!target)
		throw new ServiceError("NOT_FOUND", "No such target for this creator", 404);

	// Claim the operationId atomically. `DO NOTHING` on the unique index is the
	// idempotency boundary: a sequential or concurrent replay gets no row back
	// and is refused with 409 before any repair action can run.
	const [claimed] = await db
		.insert(repairOperations)
		.values({
			creatorId: principal.creatorId,
			operationId: parsed.operationId,
			findingKind: parsed.kind,
			targetId: parsed.targetId,
			dryRun: parsed.dryRun,
			outcome: "pending",
			principalKind: principal.kind,
		})
		.onConflictDoNothing({
			target: [repairOperations.creatorId, repairOperations.operationId],
		})
		.returning({ id: repairOperations.id });
	if (!claimed)
		throw new ServiceError(
			"OPERATION_ALREADY_RECORDED",
			"This operationId has already been used; repairs are not replayable",
			409,
		);

	let outcome: string;
	let applied = false;

	try {
		if (parsed.dryRun) {
			// A dry run verifies the target exists and belongs to this creator,
			// and records that it would have run. It changes nothing.
			outcome = "noop";
		} else {
			outcome = await applyRepair(principal, parsed, target);
			applied = outcome === "applied";
		}
		await db
			.update(repairOperations)
			.set({ outcome })
			.where(eq(repairOperations.id, claimed.id));
	} catch (error) {
		// Leave an audit trail for the attempted operation, but never store the
		// error body — outcome is a stable word, not a payload.
		await db
			.update(repairOperations)
			.set({ outcome: "failed" })
			.where(eq(repairOperations.id, claimed.id));
		throw error;
	}

	return {
		operationId: parsed.operationId,
		kind: parsed.kind,
		targetId: parsed.targetId,
		dryRun: parsed.dryRun,
		outcome,
		applied,
	};
}

type RepairTarget =
	| { table: "payment"; row: { id: string; status: string; stripeCheckoutId: string | null } }
	| { table: "delivery"; row: { id: string; status: string; endpointId: string } };

async function findTarget(
	principal: Principal,
	input: { kind: string; targetId: string },
): Promise<RepairTarget | null> {
	if (input.kind === "payment_stuck_pending") {
		const row = await db.query.payments.findFirst({
			where: and(
				eq(payments.id, input.targetId),
				eq(payments.creatorId, principal.creatorId),
			),
			columns: { id: true, status: true, stripeCheckoutId: true },
		});
		return row ? { table: "payment", row } : null;
	}
	const row = await db.query.webhookDeliveries.findFirst({
		where: and(
			eq(webhookDeliveries.id, input.targetId),
			eq(webhookDeliveries.creatorId, principal.creatorId),
		),
		columns: { id: true, status: true, endpointId: true },
	});
	return row ? { table: "delivery", row } : null;
}

async function applyRepair(
	principal: Principal,
	input: { kind: string; targetId: string },
	target: RepairTarget,
): Promise<string> {
	if (target.table === "payment") {
		if (target.row.status !== "pending") return "noop";
		// A payment without a checkout session id cannot be closed through
		// Stripe's session; it is recorded as needing a human, not guessed at.
		if (!target.row.stripeCheckoutId) return "unsupported";
		// `closePayment` is conditional on `status = pending`, so a concurrent
		// fulfillment wins and this becomes a no-op instead of a double write.
		await closePayment(target.row.stripeCheckoutId, "expired");
		const closed = await db.query.payments.findFirst({
			where: eq(payments.id, target.row.id),
			columns: { status: true },
		});
		return closed?.status === "expired" ? "applied" : "noop";
	}
	// A delivery retry is the existing, rate-limited, scoped primitive.
	await retryDelivery(principal, target.row.id);
	return "applied";
}