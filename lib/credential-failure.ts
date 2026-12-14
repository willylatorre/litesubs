/**
 * T280 — how a failed credential verification is reported.
 *
 * Kept apart from `lib/principal.ts` deliberately: that module initialises
 * Better Auth (and touches the database) at load, so a pure mapping rule living
 * there cannot be tested without a database. This is plain data and logic with
 * no Node, database, or auth imports — the same reason `webhook-events.ts` is
 * separate from `services/webhooks.ts`.
 *
 * `apiKeyPrincipal` imports this and throws what it returns.
 */

export type CredentialFailure = {
	status: number;
	code: string;
	message: string;
	/** Seconds for `Retry-After`; present only on a rate-limit refusal. */
	retryAfterSeconds?: number;
};

/**
 * Map a failed key verification to the status and code a caller should see.
 *
 * The plugin distinguishes four failures; collapsing them all into one
 * `401 UNAUTHORIZED` (which is what this used to do) made a rate-limited caller
 * look like it had a bad key, so it retried immediately — the exact loop a
 * `Retry-After` exists to prevent.
 *
 * - `RATE_LIMITED` → **429** with `Retry-After`, so a well-behaved client backs
 *   off instead of hammering. This is the fix's whole point.
 * - `KEY_EXPIRED` → **401** `KEY_EXPIRED`. An expired key is a credential the
 *   caller holds and can replace; saying so is not a leak.
 * - `KEY_DISABLED` → **401** `INVALID_API_KEY`, deliberately **indistinguishable
 *   from an unknown key**. A revoked key must not confirm that it once existed:
 *   telling "revoked" from "never issued" is an enumeration oracle that leaks
 *   which keys were minted. The caller's action is identical either way (get a
 *   new key), so the ambiguity costs nothing and closes the oracle.
 * - anything else (`INVALID_API_KEY`, `KEY_NOT_FOUND`, a malformed result) →
 *   **401** `INVALID_API_KEY`.
 *
 * No branch discloses key material, existence, or which keys are valid.
 */
export function credentialFailure(error: {
	code?: string;
	details?: { tryAgainIn?: number };
}): CredentialFailure {
	if (error.code === "RATE_LIMITED") {
		// `tryAgainIn` is milliseconds from the plugin; the header wants seconds,
		// and `errorResponse` refuses a non-finite or out-of-range value anyway.
		const ms = error.details?.tryAgainIn;
		const seconds =
			typeof ms === "number" && Number.isFinite(ms) && ms > 0
				? Math.ceil(ms / 1000)
				: undefined;
		return {
			status: 429,
			code: "RATE_LIMITED",
			message: "API key rate limit exceeded. Retry after the indicated delay.",
			retryAfterSeconds: seconds,
		};
	}
	if (error.code === "KEY_EXPIRED")
		return {
			status: 401,
			code: "KEY_EXPIRED",
			message: "This API key has expired. Create a new one.",
		};
	// KEY_DISABLED, INVALID_API_KEY, KEY_NOT_FOUND and anything unexpected all
	// collapse to one indistinguishable refusal, on purpose (see above).
	return {
		status: 401,
		code: "INVALID_API_KEY",
		message: "Invalid API key.",
	};
}
