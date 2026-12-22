/**
 * T079 — reconciliation and repair, proved on a disposable database.
 *
 * The report is seeded with one row of each finding kind; the repair path is
 * proved through its acceptance clauses: dry-run default, unique operationId
 * (a replay is refused), the existing primitives as the only repairs, machine
 * keys and scope-less principals refused, and a report that carries ids and
 * counts and nothing else.
 *
 * No live Stripe call: the repairs compose `closePayment` (a conditional
 * UPDATE) and `retryDelivery` (against a local endpoint), and the seeded rows
 * never need a provider round trip.
 *
 * Opt-in: set MCP_TEST_DATABASE_URL to a disposable PostgreSQL database.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { test } from "node:test";
import { eq } from "drizzle-orm";
import { db } from "@/app/db";
import {
	creditGrants,
	enrollments,
	payments,
	planVersions,
	plans,
	repairOperations,
	transactions,
	user,
	webhookDeliveries,
	webhookEndpoints,
} from "@/app/db/schema";
import {
	reconcileCreator,
	runRepair,
} from "@/lib/services/reconcile";
import {
	type Principal,
	ServiceError,
	sessionPrincipal,
} from "@/lib/services/principal";
import { grantTestPremium } from "@/lib/test-premium";

const OLD = new Date(Date.now() - 72 * 60 * 60 * 1000);
const RECENT = new Date(Date.now() - 60 * 1000);

/** A principal with the scope the surface requires. */
function scopedPrincipal(creatorId: string): Principal {
	return sessionPrincipal(creatorId);
}

/** A machine key can never hold webhooks:manage — the refusal is structural. */
/**
 * A machine key that *holds* the scope: the refusal must be structural (the
 * kind check), not an artefact of the key lacking the scope. A key without
 * `webhooks:manage` is refused earlier by `requireScope`, which would make
 * this case pass for the wrong reason.
 */
const machinePrincipal: Principal = {
	kind: "apiKey",
	creatorId: "unused",
	scopes: ["credits:consume", "webhooks:manage"],
};

test("reconciliation detects seeded mismatches and repairs converge", {
	skip: !process.env.MCP_TEST_DATABASE_URL,
}, async (t) => {
	assert.equal(process.env.DATABASE_URL, process.env.MCP_TEST_DATABASE_URL);

	const creatorId = randomUUID();
	const buyerId = randomUUID();
	await db.insert(user).values([
		{ id: creatorId, name: "T079 creator", email: `${creatorId}@example.test` },
		{ id: buyerId, name: "T079 buyer", email: `${buyerId}@example.test` },
	]);
	await grantTestPremium(creatorId);
	const principal = scopedPrincipal(creatorId);

	// The payment/grant rows reference real plan and enrollment rows: the FKs
	// are the reason a seeded mismatch needs a plausible skeleton, not the
	// other way around.
	const [plan] = await db
		.insert(plans)
		.values({ creatorId, name: "T079 plan" })
		.returning();
	const [version] = await db
		.insert(planVersions)
		.values({
			planId: plan.id,
			creatorId,
			status: "published",
			billingMode: "one_time",
			price: 2000,
			credits: 12,
			version: 1,
		})
		.returning();
	const [enrollment] = await db
		.insert(enrollments)
		.values({
			userId: buyerId,
			planId: plan.id,
			creatorId,
		})
		.returning();

	// --- seed one row of each finding kind -------------------------------
	const stuckPaymentId = randomUUID();
	await db.insert(payments).values({
		id: stuckPaymentId,
		creatorId,
		userId: buyerId,
		planId: plan.id,
		credits: 12,
		currency: "usd",
		planVersionId: version.id,
		stripeAccountId: "acct_t079",
		stripeCheckoutId: `cs_t079_stuck_${randomUUID()}`,
		status: "pending",
		amountTotal: 2000,
		createdAt: OLD,
	});

	const recentPendingId = randomUUID();
	await db.insert(payments).values({
		id: recentPendingId,
		creatorId,
		userId: buyerId,
		planId: plan.id,
		credits: 12,
		currency: "usd",
		planVersionId: version.id,
		stripeAccountId: "acct_t079",
		stripeCheckoutId: `cs_t079_recent_${randomUUID()}`,
		status: "pending",
		amountTotal: 2000,
		createdAt: RECENT,
	});

	const paidWithoutLedgerId = randomUUID();
	await db.insert(payments).values({
		id: paidWithoutLedgerId,
		creatorId,
		userId: buyerId,
		planId: plan.id,
		credits: 12,
		currency: "usd",
		planVersionId: version.id,
		stripeAccountId: "acct_t079",
		stripeCheckoutId: `cs_t079_noleddger_${randomUUID()}`,
		status: "paid",
		amountTotal: 2000,
		amountPaid: 2000,
		createdAt: OLD,
	});

	const orphanGrantId = randomUUID();
	await db.insert(creditGrants).values({
		id: orphanGrantId,
		creatorId,
		userId: buyerId,
		enrollmentId: enrollment.id,
		planId: plan.id,
		sourceTransactionId: randomUUID(), // names no transaction
		kind: "purchase",
		amount: 12,
		remaining: 12,
	});

	const [endpoint] = await db
		.insert(webhookEndpoints)
		.values({
			creatorId,
			name: "t079 endpoint",
			url: "http://localhost:9/t079-never-reaches",
			signingSecret: "whsec_t079_test",
			events: ["credits.changed"],
			active: true,
		})
		.returning();
	const exhaustedDeliveryId = randomUUID();
	await db.insert(webhookDeliveries).values({
		id: exhaustedDeliveryId,
		creatorId,
		endpointId: endpoint.id,
		eventId: `evt_t079_${randomUUID()}`,
		eventType: "credits.changed",
		payload: "{}",
		status: "failed",
		attempts: 7,
		responseStatus: 500,
		createdAt: OLD,
	});

	// --- the report -------------------------------------------------------
	const report = (await reconcileCreator(principal)) as {
		findings: Array<{ kind: string; targetId: string; repairable: boolean; detail: Record<string, unknown> }>;
		counts: Record<string, number>;
	};

	const kinds = new Map(report.findings.map((f) => [f.kind, f]));
	assert.ok(kinds.has("payment_stuck_pending"), "stuck pending detected");
	assert.equal(
		kinds.get("payment_stuck_pending")?.targetId,
		stuckPaymentId,
	);
	assert.ok(kinds.has("paid_without_ledger"), "paid-without-ledger detected");
	assert.ok(
		kinds.has("grant_without_source"),
		"orphan grant detected",
	);
	assert.ok(kinds.has("delivery_exhausted"), "exhausted delivery detected");
	assert.equal(
		kinds.get("paid_without_ledger")?.repairable,
		false,
		"paid-without-ledger is report-only",
	);
	assert.equal(
		kinds.get("grant_without_source")?.repairable,
		false,
		"orphan grant is report-only",
	);

	// The recent pending payment is NOT a finding: the threshold is 48h.
	assert.equal(
		report.counts.payment_stuck_pending,
		1,
		"a recent pending payment is not stuck",
	);

	// The report carries no payload or secret fields.
	const serialized = JSON.stringify(report);
	assert.ok(!serialized.includes("whsec"), "no signing secret in the report");
	assert.ok(!serialized.includes("payload"), "no payload field in the report");
	assert.ok(!serialized.includes("http://localhost:9"), "no endpoint URL in the report");

	// --- machine keys are refused ----------------------------------------
	await assert.rejects(
		() => reconcileCreator(machinePrincipal),
		/error|FORBIDDEN/i,
	);
	// The refusal must be FORBIDDEN (the kind check), not a downstream
	// NOT_FOUND: a machine principal's creatorId matches no real payment, so
	// a test that only asserts "it throws" passes even with the guard removed.
	await assert.rejects(
		() => runRepair(machinePrincipal, {
			kind: "payment_stuck_pending",
			targetId: stuckPaymentId,
			operationId: `op_${randomUUID()}`,
			dryRun: true,
		}),
		/FORBIDDEN|Machine keys/i,
	);

	// --- dry run is the default and changes nothing ------------------------
	const dry = (await runRepair(principal, {
		kind: "payment_stuck_pending",
		targetId: stuckPaymentId,
		operationId: `op_${randomUUID()}`,
	})) as { dryRun: boolean; outcome: string; applied: boolean };
	assert.equal(dry.dryRun, true, "dry run is the default");
	assert.equal(dry.applied, false);
	const afterDry = await db.query.payments.findFirst({
		where: eq(payments.id, stuckPaymentId),
	});
	assert.equal(afterDry?.status, "pending", "a dry run changes nothing");

	// --- a replayed operationId is refused ---------------------------------
	const usedOperationId = `op_${randomUUID()}`;
	await runRepair(principal, {
		kind: "payment_stuck_pending",
		targetId: stuckPaymentId,
		operationId: usedOperationId,
		dryRun: true,
	});
	await assert.rejects(
		() =>
			runRepair(principal, {
				kind: "payment_stuck_pending",
				targetId: stuckPaymentId,
				operationId: usedOperationId,
				dryRun: false,
			}),
		/OPERATION_ALREADY_RECORDED|already been used/i,
	);

	// --- a live repair converges through the existing primitive ------------
	const live = (await runRepair(principal, {
		kind: "payment_stuck_pending",
		targetId: stuckPaymentId,
		operationId: `op_${randomUUID()}`,
		dryRun: false,
	})) as { outcome: string; applied: boolean };
	assert.equal(live.outcome, "applied");
	assert.equal(live.applied, true);
	const afterLive = await db.query.payments.findFirst({
		where: eq(payments.id, stuckPaymentId),
	});
	assert.equal(afterLive?.status, "expired", "the stuck payment is closed");

	// A second live repair with a fresh id is a no-op, not a double write:
	// `closePayment` is conditional on status = pending.
	const second = (await runRepair(principal, {
		kind: "payment_stuck_pending",
		targetId: stuckPaymentId,
		operationId: `op_${randomUUID()}`,
		dryRun: false,
	})) as { outcome: string };
	assert.equal(second.outcome, "noop");

	// --- the audit trail holds every operation, ids and kinds only ---------
	const ops = await db.query.repairOperations.findMany({
		where: eq(repairOperations.creatorId, creatorId),
	});
	assert.equal(ops.length, 4, "dry, second dry with used id, live, noop");
	const audit = JSON.stringify(ops);
	assert.ok(!audit.includes("whsec"), "the audit carries no secrets");
	assert.ok(!audit.includes("payload"), "the audit carries no payloads");
	assert.ok(
		ops.every((op) => op.principalKind === "session"),
		"the audit names the principal kind, never a credential",
	);

	// --- report-only kinds refuse a repair ----------------------------------
	await assert.rejects(
		() =>
			runRepair(principal, {
				kind: "paid_without_ledger" as never,
				targetId: paidWithoutLedgerId,
				operationId: `op_${randomUUID()}`,
				dryRun: false,
			}),
		/UNSUPPORTED|INVALID|not repairable|report-only/i,
	);

	// --- the exhausted delivery repairs through retryDelivery ---------------
	const deliveryRepair = (await runRepair(principal, {
		kind: "delivery_exhausted",
		targetId: exhaustedDeliveryId,
		operationId: `op_${randomUUID()}`,
		dryRun: false,
	})) as { outcome: string };
	assert.ok(
		deliveryRepair.outcome === "applied" || deliveryRepair.outcome === "noop",
		`the delivery repair ran (${deliveryRepair.outcome})`,
	);
});

test("a concurrent duplicate operationId cannot run a repair twice", {
	skip: !process.env.MCP_TEST_DATABASE_URL,
}, async () => {
	assert.equal(process.env.DATABASE_URL, process.env.MCP_TEST_DATABASE_URL);

	const creatorId = randomUUID();
	await db.insert(user).values({
		id: creatorId,
		name: "T079 concurrent creator",
		email: `${creatorId}@example.test`,
	});
	await grantTestPremium(creatorId);
	const principal = sessionPrincipal(creatorId);

	let requests = 0;
	const server = createServer((_req, res) => {
		requests += 1;
		res.statusCode = 500;
		res.end("fail");
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	try {
		const address = server.address();
		assert.ok(address && typeof address !== "string");
		const [endpoint] = await db
			.insert(webhookEndpoints)
			.values({
				creatorId,
				name: "t079 concurrent endpoint",
				url: `http://127.0.0.1:${address.port}/hook`,
				signingSecret: "whsec_t079_concurrent_test",
				events: ["credits.changed"],
				active: true,
			})
			.returning();
		const deliveryId = randomUUID();
		await db.insert(webhookDeliveries).values({
			id: deliveryId,
			creatorId,
			endpointId: endpoint.id,
			eventId: `evt_t079_concurrent_${randomUUID()}`,
			eventType: "credits.changed",
			payload: "{}",
			status: "failed",
			attempts: 7,
			responseStatus: 500,
			createdAt: OLD,
		});

		const operationId = `op_${randomUUID()}`;
		const results = await Promise.allSettled([
			runRepair(principal, {
				kind: "delivery_exhausted",
				targetId: deliveryId,
				operationId,
				dryRun: false,
			}),
			runRepair(principal, {
				kind: "delivery_exhausted",
				targetId: deliveryId,
				operationId,
				dryRun: false,
			}),
		]);
		const fulfilled = results.filter((result) => result.status === "fulfilled");
		const rejected = results.filter(
			(result): result is PromiseRejectedResult => result.status === "rejected",
		);
		assert.equal(fulfilled.length, 1, "one operation wins");
		assert.equal(rejected.length, 1, "the concurrent replay is refused");
		assert.ok(
			rejected[0].reason instanceof ServiceError &&
				rejected[0].reason.code === "OPERATION_ALREADY_RECORDED" &&
				rejected[0].reason.status === 409,
			"the replay is refused with OPERATION_ALREADY_RECORDED/409",
		);
		assert.equal(requests, 1, "the repair action runs once, not twice");
		const ops = await db.query.repairOperations.findMany({
			where: eq(repairOperations.creatorId, creatorId),
		});
		assert.equal(ops.length, 1, "exactly one audit row was claimed");
	} finally {
		server.close();
	}
});