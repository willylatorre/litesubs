import assert from "node:assert/strict";
import { test } from "node:test";
import { errorResponse } from "@/lib/api-response";
import { credentialFailure } from "@/lib/credential-failure";
import { ServiceError } from "@/lib/services/principal";

/**
 * T280: credential-verification failures carry their real status.
 *
 * `apiKeyPrincipal` used to collapse every `verifyApiKey` failure into one
 * `401 UNAUTHORIZED`, so a caller that exhausted its per-key rate window looked
 * like it had a bad key and retried immediately — the loop a `Retry-After`
 * exists to prevent. These cases pin the mapping and, just as importantly, the
 * **enumeration oracle**: a revoked key must not be distinguishable from an
 * unknown one, because that difference would confirm a key was once minted.
 *
 * Pure logic, no database and no network: the mapping is a function of the
 * plugin's error shape, and the HTTP shape is `errorResponse`'s.
 */

test("a rate-limited key becomes a 429 with a retry delay", () => {
	const failure = credentialFailure({
		code: "RATE_LIMITED",
		details: { tryAgainIn: 45_000 },
	});
	assert.equal(failure.status, 429);
	assert.equal(failure.code, "RATE_LIMITED");
	// Milliseconds from the plugin, seconds for the header.
	assert.equal(failure.retryAfterSeconds, 45);

	// And it reaches the wire as a 429 with Retry-After, through the real
	// serializer the routes use.
	const response = errorResponse(
		new ServiceError(failure.code, failure.message, failure.status, {
			retryAfterSeconds: failure.retryAfterSeconds,
		}),
	);
	assert.equal(response.status, 429);
	assert.equal(response.headers.get("Retry-After"), "45");
});

test("a rate limit without a usable delay still answers 429, without a header", () => {
	// A missing or nonsensical `tryAgainIn` must not produce a bogus header; the
	// serializer already refuses non-finite and out-of-range values.
	for (const tryAgainIn of [
		undefined,
		0,
		-1,
		Number.NaN,
		Number.POSITIVE_INFINITY,
	]) {
		const failure = credentialFailure({
			code: "RATE_LIMITED",
			details: tryAgainIn === undefined ? undefined : { tryAgainIn },
		});
		assert.equal(failure.status, 429);
		const response = errorResponse(
			new ServiceError(failure.code, failure.message, failure.status, {
				retryAfterSeconds: failure.retryAfterSeconds,
			}),
		);
		assert.equal(response.status, 429);
		assert.equal(
			response.headers.get("Retry-After"),
			null,
			`tryAgainIn=${String(tryAgainIn)} produced a header`,
		);
	}
});

test("an expired key says so — the caller can replace it", () => {
	const failure = credentialFailure({ code: "KEY_EXPIRED" });
	assert.equal(failure.status, 401);
	assert.equal(failure.code, "KEY_EXPIRED");
});

test("a revoked key is indistinguishable from an unknown key", () => {
	// The enumeration oracle: if "revoked" were distinguishable from "never
	// issued", a caller could learn which keys were once minted. Both must look
	// identical on the wire.
	const revoked = credentialFailure({ code: "KEY_DISABLED" });
	const unknown = credentialFailure({ code: "INVALID_API_KEY" });
	assert.equal(revoked.status, unknown.status);
	assert.equal(revoked.code, unknown.code);
	assert.equal(revoked.message, unknown.message);
	assert.equal(revoked.status, 401);
	assert.equal(revoked.code, "INVALID_API_KEY");
});

test("an unexpected or absent failure collapses to the same refusal", () => {
	// A malformed result, an unknown code, or a missing error object must not
	// leak anything or produce a 500.
	for (const error of [
		{},
		{ code: "KEY_NOT_FOUND" },
		{ code: "SOMETHING_NEW_FROM_A_PLUGIN_UPGRADE" },
		{ code: undefined },
	]) {
		const failure = credentialFailure(error);
		assert.equal(failure.status, 401);
		assert.equal(failure.code, "INVALID_API_KEY");
	}
});

test("no branch discloses key material", () => {
	// The messages are fixed strings; assert none of them interpolates the key or
	// any identifier, so a future edit cannot leak one.
	const cases = [
		credentialFailure({ code: "RATE_LIMITED", details: { tryAgainIn: 1000 } }),
		credentialFailure({ code: "KEY_EXPIRED" }),
		credentialFailure({ code: "KEY_DISABLED" }),
		credentialFailure({ code: "INVALID_API_KEY" }),
		credentialFailure({}),
	];
	for (const failure of cases) {
		assert.ok(
			!failure.message.includes("ls_"),
			"the message must not name a key",
		);
		assert.ok(!/"key"/.test(JSON.stringify(failure)));
	}
});
