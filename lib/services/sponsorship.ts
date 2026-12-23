import { and, eq, gt, isNull, lt, or } from "drizzle-orm";
import { db } from "@/app/db";
import { creatorSponsorship, user } from "@/app/db/schema";
import { ServiceError } from "./principal";

/**
 * T289 — platform-sponsored Premium.
 *
 * A platform that sells its own paid plan may include liteSubs Premium in it.
 * While the platform's subscriber is active, the platform turns sponsorship on
 * for that creator; when the subscription lapses it turns it off. The source is
 * the platform's own name — a generic contract, not a branch on one caller.
 *
 * ## Why a separate table, not `litesub_subscription`
 *
 * `litesub_subscription` belongs to `@better-auth/stripe` and mirrors what the
 * creator was billed by Stripe. Writing a fake row there would put a non-Stripe
 * subscription into billing state and could be overwritten by the plugin's next
 * webhook. Entitlement is the OR of the two sources, decided in
 * `lib/services/entitlements.ts`.
 *
 * ## Why by email or id
 *
 * A platform usually knows its user's email, not the liteSubs `user.id` the
 * creator's account was minted with. Both are accepted, and a miss is a typed
 * 404 the caller can act on (the creator has not signed up to liteSubs yet).
 */

export type SponsorshipInput = {
	email?: string;
	creatorId?: string;
	source: string;
	active: boolean;
	/** Monotonic platform version; lower than the stored revision is stale. */
	revision?: number;
	/** End of the entitlement period; active rows count only before this instant. */
	expiresAt?: string | Date | null;
};

export async function setSponsorship(input: SponsorshipInput) {
	const source = input.source?.trim();
	if (!source) {
		throw new ServiceError(
			"INVALID_INPUT",
			"A sponsorship source is required",
			400,
		);
	}
	if (!input.email && !input.creatorId) {
		throw new ServiceError("INVALID_INPUT", "Provide creatorId or email", 400);
	}

	const revision = input.revision ?? 0;
	if (!Number.isSafeInteger(revision) || revision < 0) {
		throw new ServiceError(
			"INVALID_INPUT",
			"revision must be a non-negative integer",
			400,
		);
	}
	let expiresAt: Date | null = null;
	if (input.expiresAt !== undefined && input.expiresAt !== null) {
		const parsed =
			input.expiresAt instanceof Date
				? input.expiresAt
				: new Date(input.expiresAt);
		if (Number.isNaN(parsed.getTime())) {
			throw new ServiceError(
				"INVALID_INPUT",
				"expiresAt must be an ISO date",
				400,
			);
		}
		expiresAt = parsed;
	}

	const target = await db.query.user.findFirst({
		where: input.creatorId
			? eq(user.id, input.creatorId)
			: eq(user.email, input.email!.trim().toLowerCase()),
		columns: { id: true, email: true },
	});
	if (!target) {
		throw new ServiceError(
			"NOT_FOUND",
			"No liteSubs account for that creator",
			404,
		);
	}

	const now = new Date();
	const [inserted] = await db
		.insert(creatorSponsorship)
		.values({
			creatorId: target.id,
			source,
			active: input.active,
			revision,
			expiresAt,
			updatedAt: now,
		})
		.onConflictDoUpdate({
			target: creatorSponsorship.creatorId,
			set: {
				source,
				active: input.active,
				revision,
				expiresAt,
				updatedAt: now,
			},
			// Only a strictly newer revision may overwrite; equal is checked below
			// for exact idempotency, so an old retry cannot re-grant after a revoke.
			setWhere: lt(creatorSponsorship.revision, revision),
		})
		.returning();
	let row = inserted;
	if (!row) {
		const existing = await db.query.creatorSponsorship.findFirst({
			where: eq(creatorSponsorship.creatorId, target.id),
		});
		const sameExpiry =
			(existing?.expiresAt?.getTime() ?? null) ===
			(expiresAt?.getTime() ?? null);
		if (
			!existing ||
			existing.revision !== revision ||
			existing.source !== source ||
			existing.active !== input.active ||
			!sameExpiry
		) {
			throw new ServiceError(
				"STALE_SPONSORSHIP",
				"A newer sponsorship revision is already recorded",
				409,
				{ currentRevision: existing?.revision ?? null },
			);
		}
		row = existing;
	}

	return {
		creatorId: target.id,
		email: target.email,
		source: row.source,
		active: row.active,
		revision: row.revision,
		expiresAt: row.expiresAt ? row.expiresAt.toISOString() : null,
	};
}

export async function getSponsorship(creatorId: string, now = new Date()) {
	return db.query.creatorSponsorship.findFirst({
		where: and(
			eq(creatorSponsorship.creatorId, creatorId),
			eq(creatorSponsorship.active, true),
			or(
				isNull(creatorSponsorship.expiresAt),
				gt(creatorSponsorship.expiresAt, now),
			),
		),
	});
}
