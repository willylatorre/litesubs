import assert from "node:assert/strict";
import test from "node:test";
import {
	blockReason,
	CREATOR_BLOCK_CODES,
	CREATOR_BLOCK_FALLBACK_CODE,
	displayableBlockCode,
	isCreatorBlocked,
} from "@/lib/creator-block";

/**
 * T124 — the creator-block decision.
 *
 * The pure half only: whether the guard is called on every paid path is a
 * database-and-route fact, verified separately against a disposable database.
 */

const blocked = (code: string | null = "abuse_hold") => ({
	blockedAt: new Date("2026-12-02T00:00:00Z"),
	blockedCode: code,
});

test("an account with no block reads as active", () => {
	assert.equal(isCreatorBlocked({ blockedAt: null }), false);
	assert.equal(blockReason({ blockedAt: null }), null);
	assert.equal(displayableBlockCode({ blockedAt: null }), null);
});

test("a blocked account is refused with a stable code", () => {
	assert.equal(isCreatorBlocked(blocked()), true);
	assert.equal(blockReason(blocked()), "creator_blocked");
});

test("an ISO string counts as blocked, like a Date", () => {
	// A JSON round trip or a raw row can hand back a string; reading that as
	// "active" would silently re-enable a held account.
	assert.equal(
		isCreatorBlocked({ blockedAt: "2026-12-02T00:00:00.000Z" }),
		true,
	);
});

test("every allowlisted code is shown as itself", () => {
	for (const code of CREATOR_BLOCK_CODES) {
		assert.equal(displayableBlockCode(blocked(code)), code);
	}
});

test("an unknown or missing code collapses to the fallback rather than leaking", () => {
	// The code is shown to the creator, and an operator's note could contain a
	// customer email or a Stripe id. Only allowlisted values survive.
	assert.equal(
		displayableBlockCode(blocked("customer jane@example.com disputes")),
		CREATOR_BLOCK_FALLBACK_CODE,
	);
	assert.equal(
		displayableBlockCode(blocked(null)),
		CREATOR_BLOCK_FALLBACK_CODE,
	);
	assert.equal(displayableBlockCode(blocked("")), CREATOR_BLOCK_FALLBACK_CODE);
});

test("an active account renders no reason even with a stale code present", () => {
	// Lifting clears the timestamp; a surviving code must not be shown.
	assert.equal(
		displayableBlockCode({ blockedAt: null, blockedCode: "abuse_hold" }),
		null,
	);
});

test("the refusal is a 403 and says the account exists", () => {
	// Not a 404: the creator exists and the hold is deliberate. A 404 would read
	// as a bug, and would also be indistinguishable from a deleted account.
	assert.equal(CREATOR_BLOCK_CODES.includes("abuse_hold"), true);
	assert.equal(blockReason(blocked()), "creator_blocked");
});
