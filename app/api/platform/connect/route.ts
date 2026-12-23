import { errorResponse } from "@/lib/api-response";
import { readBearerSecret, verifyOperatorSecret } from "@/lib/observability";
import { ServiceError } from "@/lib/services/principal";
import {
	connectPlatformCreator,
	disconnectPlatformCreator,
} from "@/lib/services/platform-connect";

export const runtime = "nodejs";

/**
 * T296 — the platform channel, authenticated like the sponsorship endpoint.
 *
 * `POST /api/platform/connect` provisions the creator and returns a scoped API
 * key (plus an optional browser session handoff). It accepts the same optional
 * `revision` and `expiresAt` fields as the sponsorship endpoint so a one-click
 * connection is bounded by the platform's paid period. `POST { action:
 * "disconnect" }` revokes the platform's keys and sessions.
 *
 * The raw key is returned **once** and is never logged. The response is
 * `Cache-Control: no-store` so a shared cache can never replay it.
 */
export async function POST(request: Request) {
	const verdict = verifyOperatorSecret(
		readBearerSecret(request),
		process.env.PLATFORM_SPONSORSHIP_SECRET,
	);
	if (verdict === "not_configured") {
		return Response.json(
			{ error: "Platform connect is not available", code: "NOT_CONFIGURED" },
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
			action?: unknown;
			email?: unknown;
			name?: unknown;
			creatorId?: unknown;
			session?: unknown;
			revision?: unknown;
			expiresAt?: unknown;
		};
		const result =
			body.action === "disconnect"
				? await disconnectPlatformCreator(body)
				: await connectPlatformCreator(body);
		return Response.json(result, {
			status: 200,
			headers: { "Cache-Control": "no-store" },
		});
	} catch (error) {
		if (error instanceof ServiceError) return errorResponse(error);
		return errorResponse(error);
	}
}
