/**
 * T124 ad-hoc verification against a disposable database.
 *
 * Not part of `npm test`: AGENTS.md forbids committing a database suite here.
 * This is the script that produced the numbers in the handback.
 *
 *   createdb litesubs_t124_verify
 *   DATABASE_URL=postgresql://localhost/litesubs_t124_verify npm run db:migrate
 *   DATABASE_URL=postgresql://localhost/litesubs_t124_verify npx tsx scripts/t124-rate-limit-probe.mts
 */
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { db } from "../app/db";
import { rateLimitEntries, user } from "../app/db/schema";
import { RATE_LIMIT_BUDGETS, RATE_WINDOW_MS } from "../lib/rate-limit";
import {
	admitRateLimit,
	sweepRateLimitEntries,
} from "../lib/services/rate-limit";

const results: string[] = [];
function ok(label: string, detail = "") {
	results.push(`PASS ${label}${detail ? ` — ${detail}` : ""}`);
}

const creatorId = crypto.randomUUID();
await db
	.insert(user)
	.values({ id: creatorId, name: "Probe", email: `${creatorId}@example.test` });

const rows = async (budgetClass: string) =>
	(
		await db
			.select()
			.from(rateLimitEntries)
			.where(eq(rateLimitEntries.creatorId, creatorId))
	).filter((row) => row.budgetClass === budgetClass).length;

// ---------------------------------------------------------------- 1. ceiling
{
	const budget = RATE_LIMIT_BUDGETS.provider_account; // 10 attempts, 20 units
	let admitted = 0;
	let refused = 0;
	for (let i = 0; i < budget.attempts + 5; i += 1) {
		const outcome = await admitRateLimit({
			creatorId,
			class: "provider_account",
		});
		if (outcome.allowed) admitted += 1;
		else refused += 1;
	}
	assert.equal(admitted, budget.attempts);
	assert.equal(refused, 5);
	assert.equal(await rows("provider_account"), budget.attempts);
	ok(
		"the attempt cap refuses on real rows",
		`admitted=${admitted} refused=${refused} rows=${await rows("provider_account")}`,
	);
}

// -------------------------------------------------- 2. refusal writes nothing
{
	const before = await rows("provider_account");
	const outcome = await admitRateLimit({
		creatorId,
		class: "provider_account",
	});
	assert.equal(outcome.allowed, false);
	assert.equal(
		await rows("provider_account"),
		before,
		"a refused request must not write a row",
	);
	ok("a refusal writes no row", `rows before=${before} after=${await rows("provider_account")}`);
}

// --------------------------------------------------- 3. classes are independent
{
	const outcome = await admitRateLimit({ creatorId, class: "credit_spend" });
	assert.equal(outcome.allowed, true);
	ok("a full class does not refuse another class", "credit_spend admitted while provider_account is full");
}

// ------------------------------------------------- 4. window recovery, real time
{
	const fresh = crypto.randomUUID();
	await db
		.insert(user)
		.values({ id: fresh, name: "Fresh", email: `${fresh}@example.test` });
	// Simulate rows that have aged out: written two windows ago.
	const old = new Date(Date.now() - RATE_WINDOW_MS * 2);
	await db.insert(rateLimitEntries).values(
		Array.from({ length: RATE_LIMIT_BUDGETS.credit_spend.attempts }, () => ({
			creatorId: fresh,
			budgetClass: "credit_spend" as const,
			units: 1,
			createdAt: old,
		})),
	);
	const afterAging = await admitRateLimit({ creatorId: fresh, class: "credit_spend" });
	assert.equal(afterAging.allowed, true);
	ok("aged rows leave the window", "120 stale rows do not refuse the next request");
}

// --------------------------------------------------------- 5. Retry-After age
{
	const now = new Date();
	const fresh = crypto.randomUUID();
	await db
		.insert(user)
		.values({ id: fresh, name: "Retry", email: `${fresh}@example.test` });
	await db.insert(rateLimitEntries).values({
		creatorId: fresh,
		budgetClass: "provider_account",
		units: 20,
		createdAt: new Date(now.getTime() - 55 * 60 * 1000),
	});
	const outcome = await admitRateLimit({
		creatorId: fresh,
		class: "provider_account",
		now,
	});
	assert.equal(outcome.allowed, false);
	if (outcome.allowed) throw new Error("unreachable");
	assert.equal(outcome.retryAfterSeconds, 300);
	ok("Retry-After is derived from the oldest row", `retryAfterSeconds=${outcome.retryAfterSeconds}`);
}

// --------------------------------------------------------------- 6. the sweep
{
	const spread = crypto.randomUUID();
	await db
		.insert(user)
		.values({ id: spread, name: "Sweep", email: `${spread}@example.test` });
	await db.insert(rateLimitEntries).values([
		{ creatorId: spread, budgetClass: "credit_spend", units: 1, createdAt: new Date(Date.now() - RATE_WINDOW_MS * 3) },
		{ creatorId: spread, budgetClass: "credit_spend", units: 1, createdAt: new Date(Date.now() - RATE_WINDOW_MS * 2.5) },
		{ creatorId: spread, budgetClass: "credit_spend", units: 1, createdAt: new Date() },
	]);
	const removed = await sweepRateLimitEntries();
	const left = await db
		.select()
		.from(rateLimitEntries)
		.where(eq(rateLimitEntries.creatorId, spread));
	assert.equal(left.length, 1, "the in-window row survives the sweep");
	assert.ok(removed >= 2, "at least the two aged rows were removed");
	ok("the sweep drops aged rows and keeps the live one", `removed=${removed} left=${left.length}`);
}

// ------------------------------------------------- 7. concurrency, one window
{
	const racer = crypto.randomUUID();
	await db
		.insert(user)
		.values({ id: racer, name: "Race", email: `${racer}@example.test` });
	// provider_account allows 10 attempts. Fire 25 concurrently: exactly 10 rows.
	const outcomes = await Promise.all(
		Array.from({ length: 25 }, () =>
			admitRateLimit({ creatorId: racer, class: "provider_account" }),
		),
	);
	const admitted = outcomes.filter((outcome) => outcome.allowed).length;
	const stored = await db
		.select()
		.from(rateLimitEntries)
		.where(eq(rateLimitEntries.creatorId, racer));
	assert.equal(admitted, RATE_LIMIT_BUDGETS.provider_account.attempts);
	assert.equal(stored.length, RATE_LIMIT_BUDGETS.provider_account.attempts);
	ok(
		"25 concurrent admissions stop at the 10-attempt cap",
		`admitted=${admitted} rows=${stored.length}`,
	);
}

// ------------------------------------------------- 8. a refusal leaves the ledger alone
{
	const { changeCredits } = await import("../lib/services/credits");
	const { sessionPrincipal } = await import("../lib/services/principal");
	const { plans, planVersions, enrollments, transactions: tx } = await import(
		"../app/db/schema"
	);
	const owner = crypto.randomUUID();
	const buyer = crypto.randomUUID();
	await db.insert(user).values([
		{ id: owner, name: "Owner", email: `${owner}@example.test` },
		{ id: buyer, name: "Buyer", email: `${buyer}@example.test` },
	]);
	const [plan] = await db
		.insert(plans)
		.values({ id: crypto.randomUUID(), creatorId: owner, name: "Lessons" })
		.returning();
	await db.insert(planVersions).values({
		id: crypto.randomUUID(),
		planId: plan.id,
		creatorId: owner,
		status: "published",
		billingMode: "one_time",
		currency: "usd",
		price: 1000,
		credits: 10,
		version: 1,
		publishedAt: new Date(),
	});
	await db.insert(enrollments).values({
		id: crypto.randomUUID(),
		creatorId: owner,
		userId: buyer,
		planId: plan.id,
		credits: 10,
	});
	// The enrollment column is a cache; `usableBalance` reads grants, so a probe
	// that only sets the column has a spendable balance of 0. Write the grant the
	// way `grantCredits` would.
	const { creditGrants } = await import("../app/db/schema");
	const enrollmentRow = (
		await db.select().from(enrollments).where(eq(enrollments.creatorId, owner))
	)[0];
	await db.insert(creditGrants).values({
		id: crypto.randomUUID(),
		enrollmentId: enrollmentRow.id,
		creatorId: owner,
		userId: buyer,
		planId: plan.id,
		kind: "comp",
		amount: 10,
		remaining: 10,
	});

	// Fill the creator's spend budget by hand, using the same window the service reads.
	await db.insert(rateLimitEntries).values(
		Array.from({ length: RATE_LIMIT_BUDGETS.credit_spend.attempts }, () => ({
			creatorId: owner,
			budgetClass: "credit_spend" as const,
			units: 1,
		})),
	);
	const before = (
		await db.select().from(tx).where(eq(tx.creatorId, owner))
	).length;
	await assert.rejects(
		changeCredits(
			sessionPrincipal(owner),
			{
				customer: buyer,
				plan: plan.id,
				amount: 3,
				reason: "probe",
				idempotency_key: `probe:${crypto.randomUUID()}`,
			},
			"usage",
		),
		(error: unknown) =>
			error instanceof Error &&
			"code" in error &&
			(error as { code: string }).code === "RATE_LIMITED",
	);
	const after = (await db.select().from(tx).where(eq(tx.creatorId, owner))).length;
	const balance = await db
		.select()
		.from(enrollments)
		.where(eq(enrollments.creatorId, owner));
	assert.equal(after, before, "a refused debit must not write a ledger row");
	assert.equal(balance[0].credits, 10, "a refused debit must not lower the balance");
	ok(
		"a refused consume writes no ledger row and leaves the balance untouched",
		`ledger rows ${before} -> ${after}, credits=${balance[0].credits}`,
	);

	// Control: clear the budget rows and run the identical call. If this does not
	// debit, the 0 -> 0 above proves nothing about the guard.
	await db
		.delete(rateLimitEntries)
		.where(eq(rateLimitEntries.creatorId, owner));
	const debit = await changeCredits(
		sessionPrincipal(owner),
		{
			customer: buyer,
			plan: plan.id,
			amount: 3,
			reason: "control",
			idempotency_key: `control:${crypto.randomUUID()}`,
		},
		"usage",
	);
	const controlRows = (
		await db.select().from(tx).where(eq(tx.creatorId, owner))
	).length;
	const controlBalance = await db
		.select()
		.from(enrollments)
		.where(eq(enrollments.creatorId, owner));
	assert.equal(controlRows, 1, "the control debit must write one ledger row");
	assert.equal(controlBalance[0].credits, 7);
	assert.equal(debit.replayed, false);
	ok(
		"control: the same call with budget available does debit",
		`ledger rows=${controlRows}, credits=7`,
	);
}

console.log(results.join("\n"));
console.log(`\n${results.length} checks passed`);
process.exit(0);
