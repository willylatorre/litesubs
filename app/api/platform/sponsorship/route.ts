import { errorResponse } from "@/lib/api-response";
import { readBearerSecret, verifyOperatorSecret } from "@/lib/observability";
import { ServiceError } from "@/lib/services/principal";
import { setSponsorship } from "@/lib/services/sponsorship";

export const runtime = "nodejs";

/**
 * T289 — platform-sponsored Premium grants.
 *
 * Authenticated with the platform shared secret (`PLATFORM_SPONSORSHIP_SECRET`,
 * Bearer, compared in constant time — the same posture as the observability
 * endpoint; liteSubs has no admin role and this is a machine-to-machine call).
 *
 * `POST { creatorId | email, source, active, revision?, expiresAt? }` —
 * activates or revokes a platform sponsorship. A lower revision than the stored
 * one is refused `409 STALE_SPONSORSHIP`; the same revision + payload is
 * idempotent. `expiresAt` bounds an active sponsorship to the paid period.
 */
export async function POST(request: Request) {
	const verdict = verifyOperatorSecret(
		readBearerSecret(request),
		process.env.PLATFORM_SPONSORSHIP_SECRET,
	);
	if (verdict === "not_configured") {
		return Response.json(
			{ error: "Sponsorship is not available", code: "NOT_CONFIGURED" },
			{ status: 503, headers: { "Cache-Control": "no-store" } },
		);
	}
	if (verdict === "unauthorized") {
		return Response.json(
			{ error: "Not authorized", code: "UNAUTHORIZED" },
			{ status: 401, headers: { "Cache-Control": "no-store" } },
		);
	}

	try {
		const body = (await request.json().catch(() => ({}))) as {
			creatorId?: unknown;
			email?: unknown;
			source?: unknown;
			active?: unknown;
			revision?: unknown;
			expiresAt?: unknown;
		};
		const result = await setSponsorship({
			creatorId:
				typeof body.creatorId === "string" ? body.creatorId : undefined,
			email: typeof body.email === "string" ? body.email : undefined,
			source: typeof body.source === "string" ? body.source : "",
			active: body.active === true,
			revision:
				body.revision === undefined
					? undefined
					: typeof body.revision === "number"
						? body.revision
						: Number.NaN,
			expiresAt:
				body.expiresAt === undefined || body.expiresAt === null
					? undefined
					: typeof body.expiresAt === "string"
						? body.expiresAt
						: "",
		});
		return Response.json(result, {
			status: 200,
			headers: { "Cache-Control": "no-store" },
		});
	} catch (error) {
		if (error instanceof ServiceError) {
			return errorResponse(error);
		}
		return errorResponse(error);
	}
}
