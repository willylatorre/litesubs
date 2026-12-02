import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

/**
 * T124 — every money path carries both guards.
 *
 * ## Why this is a source-level test, and why that is acceptable here
 *
 * The guard is a database fact, so the obvious proof is ad hoc against a real
 * database — and it is, in `scripts/t124b-block-probe.mts`. But that probe calls
 * `requireCreatorActive` directly, so it cannot notice a **service that stopped
 * calling it**: removing the guard from `credits.ts` left all the unit tests green
 * and the probe passing, because neither exercises a service.
 *
 * A behavioural test would need a database and a principal per service, which this
 * repo's policy does not allow to be committed. So this pins the *wiring* instead —
 * that each money-moving service calls the block guard next to its rate-limit guard.
 * It is deliberately shallow and it is honest about being a structural check rather
 * than a behavioural one: it catches "someone deleted the call", not "the call is in
 * the wrong place".
 *
 * `docs/testing.md` discourages asserting on source text. This is the narrow case
 * where the alternative is no coverage at all on a security guard, and the comment
 * says so rather than hiding it.
 */

/** Service files that move money or spend provider budget. */
const MONEY_SERVICES = [
	"lib/services/credits.ts",
	"lib/services/purchase.ts",
	"lib/services/publish.ts",
	"lib/services/connect.ts",
	"lib/services/webhooks.ts",
];

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

test("every rate-limit call site is paired with a creator-block check", () => {
	for (const path of MONEY_SERVICES) {
		const source = read(path);
		const rateLimits = source.match(/await requireRateLimitBudget\(/g)?.length ?? 0;
		const blocks = source.match(/await requireCreatorActive\(/g)?.length ?? 0;

		// A path guarded for budget but not for an operator hold is exactly the gap
		// this test exists to catch: a blocked creator could still spend.
		assert.equal(
			blocks,
			rateLimits,
			`${path} has ${rateLimits} rate-limit guard(s) but ${blocks} block guard(s)`,
		);
	}
});

test("each money service actually imports the guard it calls", () => {
	for (const path of MONEY_SERVICES) {
		const source = read(path);
		assert.match(
			source,
			/import \{[^}]*requireCreatorActive[^}]*\} from "\.\/creator-block"/,
			`${path} calls requireCreatorActive without importing it`,
		);
	}
});

test("the block guard is not exported to be skipped", () => {
	// `requireCreatorActive` throws; a boolean variant would invite a caller to
	// ignore the result. This asserts the module does not grow one.
	const source = read("lib/services/creator-block.ts");
	assert.doesNotMatch(source, /export function isCreatorActive/);
});
