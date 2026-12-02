import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	LEGITIMATE_BURST,
	RATE_LIMIT_BUDGETS,
	RATE_LIMIT_CLASSES,
	RATE_LIMIT_UNIT_COST,
	RATE_LIMITED_CODE,
	RATE_WINDOW_MS,
	rateLimitVerdict,
} from "@/lib/rate-limit";

/**
 * The decision is arithmetic, so these cases pin the edges a limit is always
 * wrong at: exactly-on-the-ceiling, the attempt cap, a garbage counter, a
 * negative or zero cost, and recovery once the oldest row ages out.
 *
 * Hermetic: no database, no clock. Every case states its own `now`.
 */

const NOW = new Date("2026-12-01T12:00:00.000Z").getTime();

describe("the ceiling is inclusive", () => {
	it("admits a request that lands exactly on the unit ceiling", () => {
		const budget = RATE_LIMIT_BUDGETS.credit_spend;
		// 119 used + 1 requested = 120, the stated limit.
		const verdict = rateLimitVerdict({
			class: "credit_spend",
			unitsUsed: budget.units - 1,
			attemptsUsed: 0,
			now: NOW,
		});
		assert.equal(verdict.allowed, true);
		if (!verdict.allowed) return;
		assert.equal(verdict.unitsRemaining, 0);
	});

	it("refuses the request that would cross it", () => {
		const budget = RATE_LIMIT_BUDGETS.credit_spend;
		const verdict = rateLimitVerdict({
			class: "credit_spend",
			unitsUsed: budget.units,
			attemptsUsed: 0,
			now: NOW,
		});
		assert.equal(verdict.allowed, false);
		if (verdict.allowed) return;
		assert.equal(verdict.code, RATE_LIMITED_CODE);
	});

	it("refuses before the ceiling when the request costs more than one unit", () => {
		// A checkout costs 2; 119 used leaves one unit, which is not enough.
		const budget = RATE_LIMIT_BUDGETS.checkout;
		const verdict = rateLimitVerdict({
			class: "checkout",
			unitsUsed: budget.units - 1,
			attemptsUsed: 0,
			now: NOW,
		});
		assert.equal(verdict.allowed, false);
	});

	it("admits exactly one checkout when the window is otherwise empty", () => {
		const budget = RATE_LIMIT_BUDGETS.checkout;
		const first = rateLimitVerdict({
			class: "checkout",
			unitsUsed: 0,
			attemptsUsed: 0,
			now: NOW,
		});
		assert.equal(first.allowed, true);
		if (!first.allowed) return;
		assert.equal(
			first.unitsRemaining,
			budget.units - RATE_LIMIT_UNIT_COST.checkout,
		);
	});
});

describe("the attempt cap", () => {
	it("binds independently of units", () => {
		const budget = RATE_LIMIT_BUDGETS.provider_account;
		// Units are untouched, but every attempt is spent.
		const verdict = rateLimitVerdict({
			class: "provider_account",
			unitsUsed: 0,
			attemptsUsed: budget.attempts,
			now: NOW,
		});
		assert.equal(verdict.allowed, false);
	});

	it("admits the attempt that lands exactly on the cap", () => {
		const budget = RATE_LIMIT_BUDGETS.provider_account;
		const verdict = rateLimitVerdict({
			class: "provider_account",
			unitsUsed: 0,
			attemptsUsed: budget.attempts - 1,
			now: NOW,
		});
		assert.equal(verdict.allowed, true);
	});

	it("bounds a zero-cost loop that spends no units", () => {
		// A `dry_run` debit costs 0 units. Without the attempt cap it would be
		// unlimited work disguised as a no-op.
		const budget = RATE_LIMIT_BUDGETS.credit_spend;
		const verdict = rateLimitVerdict({
			class: "credit_spend",
			unitsUsed: 0,
			attemptsUsed: budget.attempts,
			unitsRequested: 0,
			now: NOW,
		});
		assert.equal(verdict.allowed, false);
	});
});

describe("counters that cannot be trusted", () => {
	it("fails closed on a non-finite unit counter", () => {
		const verdict = rateLimitVerdict({
			class: "credit_spend",
			unitsUsed: Number.NaN,
			attemptsUsed: 0,
			now: NOW,
		});
		assert.equal(verdict.allowed, false);
	});

	it("fails closed on a non-finite attempt counter", () => {
		const verdict = rateLimitVerdict({
			class: "credit_spend",
			unitsUsed: 0,
			attemptsUsed: Number.POSITIVE_INFINITY,
			now: NOW,
		});
		assert.equal(verdict.allowed, false);
	});

	it("still answers a retry window when it fails closed", () => {
		const verdict = rateLimitVerdict({
			class: "credit_spend",
			unitsUsed: Number.NaN,
			attemptsUsed: 0,
			now: NOW,
		});
		if (verdict.allowed) return;
		assert.equal(verdict.retryAfterSeconds, Math.ceil(RATE_WINDOW_MS / 1000));
	});
});

describe("negative and zero cost", () => {
	it("treats a negative requested cost as free, never as credit", () => {
		const budget = RATE_LIMIT_BUDGETS.credit_spend;
		const verdict = rateLimitVerdict({
			class: "credit_spend",
			unitsUsed: budget.units - 1,
			attemptsUsed: 0,
			unitsRequested: -50,
			now: NOW,
		});
		// One unit remains; a negative request must not push usage below zero and
		// must not buy room for later requests.
		assert.equal(verdict.allowed, true);
		if (!verdict.allowed) return;
		assert.equal(verdict.unitsRemaining, 1);
	});

	it("admits a zero-cost request at the unit ceiling, because it spends nothing", () => {
		const budget = RATE_LIMIT_BUDGETS.credit_spend;
		const verdict = rateLimitVerdict({
			class: "credit_spend",
			unitsUsed: budget.units,
			attemptsUsed: 0,
			unitsRequested: 0,
			now: NOW,
		});
		assert.equal(verdict.allowed, true);
	});

	it("clamps a negative counter instead of inflating the budget", () => {
		const verdict = rateLimitVerdict({
			class: "credit_spend",
			unitsUsed: -100,
			attemptsUsed: 0,
			now: NOW,
		});
		assert.equal(verdict.allowed, true);
		if (!verdict.allowed) return;
		assert.equal(
			verdict.unitsRemaining,
			RATE_LIMIT_BUDGETS.credit_spend.units - RATE_LIMIT_UNIT_COST.credit_spend,
		);
	});
});

describe("window recovery and Retry-After", () => {
	it("reports the remaining life of the oldest counted row", () => {
		const verdict = rateLimitVerdict({
			class: "credit_spend",
			unitsUsed: RATE_LIMIT_BUDGETS.credit_spend.units,
			attemptsUsed: 0,
			// Oldest row is 55 minutes old, so 5 minutes of window remain.
			oldestEntryAt: NOW - 55 * 60 * 1000,
			now: NOW,
		});
		if (verdict.allowed) return assert.fail("expected a refusal");
		assert.equal(verdict.retryAfterSeconds, 300);
	});

	it("counts a row written at the very start of the window as almost free", () => {
		const verdict = rateLimitVerdict({
			class: "credit_spend",
			unitsUsed: RATE_LIMIT_BUDGETS.credit_spend.units,
			attemptsUsed: 0,
			oldestEntryAt: NOW - RATE_WINDOW_MS + 1,
			now: NOW,
		});
		if (verdict.allowed) return assert.fail("expected a refusal");
		assert.equal(verdict.retryAfterSeconds, 1);
	});

	it("never answers less than one second, even for an already-aged row", () => {
		// Defensive: an oldest row outside the window would give a negative wait,
		// and `Retry-After: 0` invites the immediate retry this guard refuses.
		const verdict = rateLimitVerdict({
			class: "credit_spend",
			unitsUsed: RATE_LIMIT_BUDGETS.credit_spend.units,
			attemptsUsed: 0,
			oldestEntryAt: NOW - RATE_WINDOW_MS * 2,
			now: NOW,
		});
		if (verdict.allowed) return assert.fail("expected a refusal");
		assert.equal(verdict.retryAfterSeconds, 1);
	});

	it("admits again once the used count drops below the ceiling", () => {
		const budget = RATE_LIMIT_BUDGETS.credit_spend;
		const during = rateLimitVerdict({
			class: "credit_spend",
			unitsUsed: budget.units,
			attemptsUsed: 0,
			now: NOW,
		});
		assert.equal(during.allowed, false);
		// The oldest row aged out; one unit is free again.
		const after = rateLimitVerdict({
			class: "credit_spend",
			unitsUsed: budget.units - 1,
			attemptsUsed: 0,
			now: NOW + RATE_WINDOW_MS,
		});
		assert.equal(after.allowed, true);
	});

	it("caps the wait at one window when the oldest row is unknown", () => {
		const verdict = rateLimitVerdict({
			class: "credit_spend",
			unitsUsed: RATE_LIMIT_BUDGETS.credit_spend.units,
			attemptsUsed: 0,
			oldestEntryAt: null,
			now: NOW,
		});
		if (verdict.allowed) return assert.fail("expected a refusal");
		assert.equal(verdict.retryAfterSeconds, RATE_WINDOW_MS / 1000);
	});
});

describe("the stated budgets", () => {
	it("derives every ceiling from the documented batch size", () => {
		assert.equal(LEGITIMATE_BURST, 30);
		assert.equal(RATE_LIMIT_BUDGETS.credit_spend.units, 120);
		assert.equal(RATE_LIMIT_BUDGETS.credit_grant.units, 120);
		assert.equal(RATE_LIMIT_BUDGETS.outbound_delivery.units, 120);
		assert.equal(RATE_LIMIT_BUDGETS.checkout.attempts, 60);
		assert.equal(RATE_LIMIT_BUDGETS.checkout.units, 120);
		// A publish is one plan; a class-sized catalogue is the documented burst.
		assert.equal(RATE_LIMIT_BUDGETS.provider_object.attempts, LEGITIMATE_BURST);
	});

	it("keeps every attempt budget reachable within its unit budget", () => {
		// Otherwise the attempt cap would be dead code and the stated number a lie.
		for (const budgetClass of RATE_LIMIT_CLASSES) {
			const budget = RATE_LIMIT_BUDGETS[budgetClass];
			const cost = RATE_LIMIT_UNIT_COST[budgetClass];
			assert.ok(
				budget.attempts * cost <= budget.units,
				`${budgetClass}: ${budget.attempts} attempts × ${cost} units exceeds ${budget.units}`,
			);
		}
	});

	it("stays well under the transport limit the API key already enforces", () => {
		// `lib/auth.ts` allows 1000 key verifications a minute. A domain limit at or
		// above that would never fire, so it would be a second copy of nothing.
		for (const budgetClass of RATE_LIMIT_CLASSES)
			assert.ok(
				RATE_LIMIT_BUDGETS[budgetClass].attempts < 1000,
				`${budgetClass} is not below the transport ceiling`,
			);
	});
});
