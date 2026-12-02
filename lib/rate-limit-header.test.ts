import assert from "node:assert/strict";
import { test } from "node:test";
import { errorResponse } from "@/lib/api-response";
import { ServiceError } from "@/lib/services/principal";

/**
 * A 429 without `Retry-After` tells a client to back off but not how long, which
 * is how a well-behaved integration ends up in a tight retry loop. These cases
 * pin the header to the error's own value and pin the refusal to emit it from
 * anything a caller could have influenced.
 */

test("a rate-limited error becomes a 429 with Retry-After", async () => {
	const response = errorResponse(
		new ServiceError(
			"RATE_LIMITED",
			"Too many requests. Try again later.",
			429,
			{
				retryAfterSeconds: 300,
				budgetClass: "credit_spend",
			},
		),
	);
	assert.equal(response.status, 429);
	assert.equal(response.headers.get("Retry-After"), "300");
	const body = await response.json();
	assert.deepEqual(body, {
		error: "Too many requests. Try again later.",
		code: "RATE_LIMITED",
		details: { retryAfterSeconds: 300, budgetClass: "credit_spend" },
	});
});

test("the header is omitted when the error is not a 429", () => {
	const response = errorResponse(
		new ServiceError("INSUFFICIENT_CREDITS", "Not enough credits", 409, {
			retryAfterSeconds: 300,
		}),
	);
	assert.equal(response.status, 409);
	assert.equal(response.headers.get("Retry-After"), null);
});

test("a non-numeric or out-of-range wait never becomes a header", () => {
	for (const retryAfterSeconds of [
		"300",
		Number.NaN,
		Number.POSITIVE_INFINITY,
		0,
		-5,
		86_401,
		undefined,
	]) {
		const response = errorResponse(
			new ServiceError("RATE_LIMITED", "Too many requests.", 429, {
				retryAfterSeconds,
			}),
		);
		assert.equal(response.status, 429);
		assert.equal(
			response.headers.get("Retry-After"),
			null,
			`retryAfterSeconds=${String(retryAfterSeconds)} produced a header`,
		);
	}
});

test("a fractional wait is truncated rather than emitted as a float", () => {
	const response = errorResponse(
		new ServiceError("RATE_LIMITED", "Too many requests.", 429, {
			retryAfterSeconds: 299.8,
		}),
	);
	assert.equal(response.headers.get("Retry-After"), "299");
});
