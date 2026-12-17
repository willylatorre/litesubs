import { eq } from "drizzle-orm";
import { errorResponse } from "@/lib/api-response";
import { db } from "@/app/db";
import { user } from "@/app/db/schema";
import { readBearerSecret, verifyOperatorSecret } from "@/lib/observability";
import {
	getPaymentReadiness,
	startNewAccountOnboarding,
	syncConnectedAccount,
} from "@/lib/services/connect";
import { ServiceError } from "@/lib/services/principal";

export const runtime = "nodejs";

/**
 * T296 — money setup through the platform channel, so the teacher never has to
 * learn the liteSubs dashboard to start charging.
 *
 * - `GET  ?email=` (or `creatorId=`) returns the payment readiness snapshot.
 * - `POST { email }` starts/resumes Stripe Connect onboarding and returns the
 *   Stripe-hosted URL. The teacher still completes KYC and payouts themselves —
 *   that is a legal requirement, not a UX step we can skip.
 * - `POST { action: "refresh", email }` re-reads the account from Stripe after
 *   onboarding returns, so Plannerie can flip "Finish money setup" to "ready"
 *   without waiting for the webhook.
 *
 * The onboarding return/refresh URLs point at liteSubs' own
 * `/dashboard/payments`, which the teacher reaches signed in through the
 * platform's browser handoff (see `platform/connect`).
 */
async function resolveCreator(input: { email?: unknown; creatorId?: unknown }) {
	const email = typeof input.email === "string" ? input.email.trim().toLowerCase() : "";
	const creatorId = typeof input.creatorId === "string" ? input.creatorId : "";
	if (!email && !creatorId) {
		throw new ServiceError("INVALID_INPUT", "Provide creatorId or email", 400);
	}
	const target = await db.query.user.findFirst({
		where: creatorId ? eq(user.id, creatorId) : eq(user.email, email),
		columns: { id: true, email: true },
	});
	if (!target) throw new ServiceError("NOT_FOUND", "No liteSubs account for that creator", 404);
	return target;
}

export async function GET(request: Request) {
	const verdict = verifyOperatorSecret(
		readBearerSecret(request),
		process.env.PLATFORM_SPONSORSHIP_SECRET,
	);
	if (verdict === "not_configured")
		return Response.json({ error: "Not available", code: "NOT_CONFIGURED" }, { status: 503 });
	if (verdict === "unauthorized")
		return Response.json({ error: "Not authorized", code: "UNAUTHORIZED" }, { status: 401 });

	try {
		const url = new URL(request.url);
		const target = await resolveCreator({
			email: url.searchParams.get("email"),
			creatorId: url.searchParams.get("creatorId"),
		});
		const readiness = await getPaymentReadiness(target.id);
		return Response.json(readiness, { headers: { "Cache-Control": "no-store" } });
	} catch (error) {
		return errorResponse(error);
	}
}

export async function POST(request: Request) {
	const verdict = verifyOperatorSecret(
		readBearerSecret(request),
		process.env.PLATFORM_SPONSORSHIP_SECRET,
	);
	if (verdict === "not_configured")
		return Response.json({ error: "Not available", code: "NOT_CONFIGURED" }, { status: 503 });
	if (verdict === "unauthorized")
		return Response.json({ error: "Not authorized", code: "UNAUTHORIZED" }, { status: 401 });

	try {
		const body = (await request.json().catch(() => ({}))) as {
			action?: unknown;
			email?: unknown;
			creatorId?: unknown;
		};
		const target = await resolveCreator(body);
		if (body.action === "refresh") {
			const readiness = await syncConnectedAccount(target.id);
			return Response.json(readiness, { headers: { "Cache-Control": "no-store" } });
		}
		const result = await startNewAccountOnboarding({
			creatorId: target.id,
			email: target.email,
		});
		return Response.json(result, { headers: { "Cache-Control": "no-store" } });
	} catch (error) {
		if (error instanceof ServiceError) return errorResponse(error);
		return errorResponse(error);
	}
}
