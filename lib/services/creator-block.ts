import { and, desc, eq, isNull } from "drizzle-orm";
import { db } from "@/app/db";
import { creatorBlocks } from "@/app/db/schema";
import {
	blockReason,
	CREATOR_BLOCK_CODES,
	CREATOR_BLOCKED_CODE,
	CREATOR_BLOCKED_STATUS,
	type CreatorBlockCode,
	type CreatorBlockState,
	displayableBlockCode,
} from "@/lib/creator-block";
import { ServiceError } from "@/lib/services/principal";

/**
 * T124 — read and place an operator hold on one creator.
 *
 * ## Why the read is here and not in the route
 *
 * The block has to be checked on every path that moves money, and those paths reach
 * the services rather than the routes (the dashboard's server actions and the MCP
 * tools both do). A guard in `app/api/**` would be a guard the dashboard skips,
 * which is the same argument the rate limit makes.
 *
 * ## Why "active" means `lifted_at IS NULL`
 *
 * Not `lifted_at IS NULL OR lifted_at > now()`: a lifted block is over, and reading
 * it as active-until-some-future-time would make re-enabling silently not work. Rows
 * are kept for history, so the *latest* row decides.
 */
export async function activeBlockFor(
	creatorId: string,
): Promise<CreatorBlockState> {
	const [row] = await db
		.select({
			blockedAt: creatorBlocks.blockedAt,
			blockedCode: creatorBlocks.code,
		})
		.from(creatorBlocks)
		.where(
			and(
				eq(creatorBlocks.creatorId, creatorId),
				isNull(creatorBlocks.liftedAt),
			),
		)
		.orderBy(desc(creatorBlocks.blockedAt))
		.limit(1);

	// An active row means blocked; no row means active. `blockedAt` is present on
	// the row precisely so the pure decision has one shape to read.
	return row
		? { blockedAt: row.blockedAt, blockedCode: row.blockedCode }
		: { blockedAt: null };
}

/**
 * Refuse when the creator is under a hold.
 *
 * Throws a `ServiceError` with a stable code and a 403, so it travels through the
 * existing `errorResponse` and no route needs a new failure path. The message
 * carries no reason detail beyond the allowlisted code.
 */
export async function requireCreatorActive(creatorId: string): Promise<void> {
	const state = await activeBlockFor(creatorId);
	const reason = blockReason(state);
	if (!reason) return;

	throw new ServiceError(
		"creator_blocked",
		"creator_blocked",
		CREATOR_BLOCKED_STATUS,
		// Allowlisted, never operator prose — this reaches the creator.
		{ reason: displayableBlockCode(state) },
	);
}

/**
 * Place a hold. Idempotent in the useful direction: an existing active block is
 * returned rather than doubled, because two active rows would be a state no reader
 * is defined against.
 */
export async function placeCreatorBlock(
	creatorId: string,
	code: CreatorBlockCode,
): Promise<{ id: string; code: string }> {
	if (!(CREATOR_BLOCK_CODES as readonly string[]).includes(code)) {
		throw new ServiceError("invalid_block_code", "invalid_block_code", 400);
	}

	const existing = await db
		.select({ id: creatorBlocks.id, code: creatorBlocks.code })
		.from(creatorBlocks)
		.where(
			and(
				eq(creatorBlocks.creatorId, creatorId),
				isNull(creatorBlocks.liftedAt),
			),
		)
		.limit(1);
	const active = existing.at(0);
	if (active) return active;

	const inserted = await db
		.insert(creatorBlocks)
		.values({ creatorId, code })
		.returning({ id: creatorBlocks.id, code: creatorBlocks.code });
	const row = inserted.at(0);
	// An insert that returns no row is a database fault, not a user error. Throwing
	// beats a non-null assertion here: the assertion would compile and then fail
	// later somewhere unrelated with `undefined is not an object`.
	if (!row) {
		throw new ServiceError("block_not_recorded", "block_not_recorded", 500);
	}
	return row;
}

/**
 * Lift every active hold for the creator.
 *
 * `updateMany` on `liftedAt IS NULL` rather than by id, so a creator who somehow
 * acquired two active rows is fully re-enabled in one call. Re-enabling is a
 * separate act from deleting history, which is why nothing is removed.
 */
export async function liftCreatorBlocks(creatorId: string): Promise<number> {
	const lifted = await db
		.update(creatorBlocks)
		.set({ liftedAt: new Date() })
		.where(
			and(
				eq(creatorBlocks.creatorId, creatorId),
				isNull(creatorBlocks.liftedAt),
			),
		)
		.returning({ id: creatorBlocks.id });
	return lifted.length;
}

/** The stable code a caller branches on. Re-exported so routes import one module. */
export { CREATOR_BLOCKED_CODE };
