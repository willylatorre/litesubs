import { z } from "zod";
import { ServiceError } from "@/lib/services/principal";

export function errorResponse(error: unknown) {
	if (error instanceof ServiceError)
		return Response.json(
			{ error: error.message, code: error.code, details: error.details },
			{ status: error.status, headers: retryHeaders(error) },
		);
	if (error instanceof z.ZodError)
		return Response.json(
			{
				error: "Invalid input",
				code: "INVALID_INPUT",
				fieldErrors: error.flatten().fieldErrors,
			},
			{ status: 400 },
		);
	if (error instanceof SyntaxError)
		return Response.json(
			{ error: "Invalid JSON", code: "INVALID_INPUT" },
			{ status: 400 },
		);
	logUnexpectedError("API request failed", error);
	return Response.json(
		{ error: "Request failed", code: "INTERNAL_ERROR" },
		{ status: 500 },
	);
}

// Provider errors can echo API keys in their message/raw response. Log the
// category, not the whole object, so credentials never enter application logs.
export function logUnexpectedError(context: string, error: unknown) {
	console.error(context, {
		type: error instanceof Error ? error.name : "UnknownError",
	});
}

/**
 * The `Retry-After` header for a rate-limited response, and nothing else.
 *
 * A 429 without `Retry-After` tells a client to back off but not how long, which
 * is how a well-behaved integration ends up in a tight loop. The value comes
 * from `ServiceError.details.retryAfterSeconds`, which the rate-limit service
 * derives from the age of the oldest counted row.
 *
 * Only an integer within a sane range is emitted: a header built from a value a
 * caller could have influenced is a response-splitting surface, and this one is
 * always server-computed, so the guard is cheap insurance rather than a fix.
 */
function retryHeaders(error: ServiceError) {
	const details = error.details as { retryAfterSeconds?: unknown } | undefined;
	if (error.status !== 429) return undefined;
	const seconds = details?.retryAfterSeconds;
	if (typeof seconds !== "number" || !Number.isFinite(seconds))
		return undefined;
	const whole = Math.trunc(seconds);
	if (whole < 1 || whole > 86_400) return undefined;
	return { "Retry-After": String(whole) };
}
