import { and, eq } from "drizzle-orm";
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
};

export async function setSponsorship(input: SponsorshipInput) {
	const source = input.source?.trim();
	if (!source) {
		throw new ServiceError("INVALID_INPUT", "A sponsorship source is required", 400);
	}
	if (!input.email && !input.creatorId) {
		throw new ServiceError(
			"INVALID_INPUT",
			"Provide creatorId or email",
			400,
		);
	}

	const target = await db.query.user.findFirst({
		where: input.creatorId
			? eq(user.id, input.creatorId)
			: eq(user.email, input.email!.trim().toLowerCase()),
		columns: { id: true, email: true },
	});
	if (!target) {
		throw new ServiceError("NOT_FOUND", "No liteSubs account for that creator", 404);
	}

	await db
		.insert(creatorSponsorship)
		.values({
			creatorId: target.id,
			source,
			active: input.active,
		})
		.onConflictDoUpdate({
			target: creatorSponsorship.creatorId,
			set: { source, active: input.active, updatedAt: new Date() },
		});

	return {
		creatorId: target.id,
		email: target.email,
		source,
		active: input.active,
	};
}

export async function getSponsorship(creatorId: string) {
	return db.query.creatorSponsorship.findFirst({
		where: and(
			eq(creatorSponsorship.creatorId, creatorId),
			eq(creatorSponsorship.active, true),
		),
	});
}
