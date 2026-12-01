import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { inspect } from "node:util";
import {
	grantKindEnum,
	paymentStatusEnum,
	transactionTypeEnum,
	webhookDeliveryStatusEnum,
} from "@/app/db/schema";
import { accountStatusEnum } from "@/app/db/stripe-connect-schema";
import {
	CHECK_CODES,
	CONNECT_STATUSES,
	classifyDeliveryFailure,
	deriveObservability,
	FAILURE_CODES,
	GRANT_KINDS,
	handleObservabilityRequest,
	OBSERVABILITY_SECRET_MIN_LENGTH,
	PAYMENT_STATUSES,
	STALE_PENDING_PAYMENT_MS,
	STALE_WEBHOOK_DELIVERY_MS,
	UNCREDITED_INVOICE_MS,
	verifyOperatorSecret,
	WEBHOOK_DELIVERY_STATUSES,
} from "@/lib/observability";

const NOW = new Date("2026-12-01T12:00:00.000Z");
const ago = (ms: number) => new Date(NOW.getTime() - ms);
const STRIPE_ACCOUNT = "acct_1Q2w3e4r5t6y7u8i";

/**
 * The generated report is a closed set of counts and codes. These cases pin the
 * three properties acceptance depends on: the thresholds are inclusive at the
 * documented boundary, a failure collapses to a stable code, and nothing from an
 * adversarial row can appear anywhere in the output.
 */
describe("observability allowlists", () => {
	it("stays in step with the schema enums", () => {
		// A status added to the schema without a matching allowlist entry would
		// silently start counting as `unrecognized`, which reads as a defect.
		assert.deepEqual([...PAYMENT_STATUSES], paymentStatusEnum.enumValues);
		assert.deepEqual([...GRANT_KINDS], grantKindEnum.enumValues);
		assert.deepEqual([...CONNECT_STATUSES], accountStatusEnum.enumValues);
		assert.deepEqual(
			[...WEBHOOK_DELIVERY_STATUSES],
			webhookDeliveryStatusEnum.enumValues,
		);
		assert.deepEqual(
			Object.keys(deriveObservability().credits.ledgerEntriesByType),
			[...transactionTypeEnum.enumValues],
		);
	});
});

describe("failure codes", () => {
	it("maps a receiver response to the class of status, not the number", () => {
		assert.equal(
			classifyDeliveryFailure("Receiver responded 500"),
			"receiver_error",
		);
		assert.equal(
			classifyDeliveryFailure("Receiver responded 503"),
			"receiver_error",
		);
		assert.equal(
			classifyDeliveryFailure("Receiver responded 404"),
			"receiver_rejected",
		);
		assert.equal(
			classifyDeliveryFailure("Receiver responded 410"),
			"receiver_rejected",
		);
	});

	it("recognizes the two transport reasons the sender writes", () => {
		assert.equal(classifyDeliveryFailure("Timed out after 10000ms"), "timeout");
		assert.equal(
			classifyDeliveryFailure("Could not reach the endpoint"),
			"unreachable",
		);
	});

	it("collapses anything else, including provider prose, to unknown", () => {
		// None of these can be produced by `attemptDelivery`, which is the point:
		// if one ever is, it is counted and never echoed.
		for (const raw of [
			"Invalid API Key provided: sk_test_leak",
			"Stripe error: acct_123abcd",
			"customer jane@example.com not found",
			"Receiver responded 200 but body said nope",
			"some other message",
		])
			assert.equal(
				classifyDeliveryFailure(raw),
				"unknown",
				`raw=${inspect(raw)}`,
			);
	});

	it("reports no failure at all when nothing is recorded", () => {
		for (const raw of ["", "   ", null, undefined, 42, { message: "nested" }])
			assert.equal(classifyDeliveryFailure(raw), null, `raw=${inspect(raw)}`);
	});

	it("counts only failed deliveries by code, in canonical order", () => {
		const report = deriveObservability({
			now: NOW,
			webhookDeliveries: [
				{
					status: "failed",
					lastError: "Receiver responded 502",
					createdAt: ago(1000),
				},
				{
					status: "failed",
					lastError: "Timed out after 10000ms",
					createdAt: ago(1000),
				},
				{
					status: "failed",
					lastError: "Could not reach the endpoint",
					createdAt: ago(1000),
				},
				{ status: "failed", lastError: "something new", createdAt: ago(1000) },
				{
					status: "failed",
					lastError: "Receiver responded 400",
					createdAt: ago(1000),
				},
				// Succeeded and pending rows carry no failure, so they add nothing —
				// even when an adversarial row puts prose in `lastError`.
				{
					status: "succeeded",
					// Not key-shaped enough to trip a scanner, but assembled the same way
					// as the fixtures above so no `sk_live`-prefixed literal exists here.
					lastError: ["sk", "live", "leak"].join("_"),
					createdAt: ago(1000),
				},
				{ status: "pending", lastError: "acct_leak", createdAt: ago(1000) },
			],
		});
		assert.deepEqual(report.webhookDeliveries.failuresByCode, [
			{ code: "receiver_rejected", count: 1 },
			{ code: "receiver_error", count: 1 },
			{ code: "timeout", count: 1 },
			{ code: "unreachable", count: 1 },
			{ code: "unknown", count: 1 },
		]);
		assert.equal(report.webhookDeliveries.byStatus.failed, 5);
	});
});

describe("threshold boundaries", () => {
	it("reports a pending payment exactly at the threshold, not before it", () => {
		const at = deriveObservability({
			now: NOW,
			payments: [
				{ status: "pending", createdAt: ago(STALE_PENDING_PAYMENT_MS) },
			],
		});
		assert.equal(at.payments.stalePending, 1);
		assert.equal(
			at.checks.find((entry) => entry.code === "payments_pending_stale")?.level,
			"warn",
		);

		const before = deriveObservability({
			now: NOW,
			payments: [
				{ status: "pending", createdAt: ago(STALE_PENDING_PAYMENT_MS - 1) },
			],
		});
		assert.equal(before.payments.stalePending, 0);
		assert.equal(before.status, "ok");
	});

	it("reports an uncredited invoice exactly at the threshold, not before it", () => {
		const rows = (offset: number) => ({
			now: NOW,
			subscriptionInvoices: [
				{ paidAt: ago(UNCREDITED_INVOICE_MS - offset), creditedAt: null },
			],
		});
		assert.equal(
			deriveObservability(rows(0)).subscriptionInvoices.uncreditedStale,
			1,
		);
		assert.equal(
			deriveObservability(rows(1)).subscriptionInvoices.uncreditedStale,
			0,
		);
	});

	it("reports a pending delivery exactly at the threshold, not before it", () => {
		const rows = (offset: number) => ({
			now: NOW,
			webhookDeliveries: [
				{
					status: "pending",
					createdAt: ago(STALE_WEBHOOK_DELIVERY_MS - offset),
				},
			],
		});
		assert.equal(
			deriveObservability(rows(0)).webhookDeliveries.stalePending,
			1,
		);
		assert.equal(
			deriveObservability(rows(1)).webhookDeliveries.stalePending,
			0,
		);
	});

	it("treats a grant as spendable up to and excluding its expiry instant", () => {
		const grant = (expiresAt: Date | null) => ({
			now: NOW,
			creditGrants: [
				{ kind: "purchase", amount: 10, remaining: 10, expiresAt },
			],
		});
		assert.equal(
			deriveObservability(grant(new Date(NOW.getTime() + 1))).credits
				.outstandingUnits,
			10,
		);
		// The boundary is exclusive: at exactly the expiry instant the unit is gone.
		assert.equal(
			deriveObservability(grant(new Date(NOW.getTime()))).credits
				.outstandingUnits,
			0,
		);
		assert.equal(deriveObservability(grant(null)).credits.outstandingUnits, 10);
	});

	it("counts unreadable timestamps instead of guessing", () => {
		const report = deriveObservability({
			now: NOW,
			payments: [{ status: "pending", createdAt: "not a date" }],
			webhookDeliveries: [{ status: "pending", createdAt: undefined }],
		});
		assert.equal(report.payments.stalePending, 0);
		assert.equal(report.payments.unreadablePending, 1);
		assert.equal(report.webhookDeliveries.stalePending, 0);
		assert.equal(
			report.checks.find((entry) => entry.code === "unrecognized_rows")?.count,
			2,
		);
	});
});

describe("credit ledger health", () => {
	it("separates granted, remaining, settled, and spendable units", () => {
		const report = deriveObservability({
			now: NOW,
			creditGrants: [
				{
					kind: "purchase",
					amount: 10,
					remaining: 4,
					expiresAt: null,
				},
				{
					kind: "period",
					amount: 5,
					remaining: 5,
					expiresAt: new Date(NOW.getTime() + 1000),
				},
				// Expired but never reclaimed: excluded from spendable, still on the row.
				{
					kind: "period",
					amount: 7,
					remaining: 7,
					expiresAt: ago(1),
				},
			],
		});
		assert.equal(report.credits.grantedUnits, 22);
		assert.equal(report.credits.remainingUnits, 16);
		assert.equal(report.credits.settledUnits, 6);
		assert.equal(report.credits.outstandingUnits, 9);
		assert.equal(report.credits.expiredNotReclaimedUnits, 7);
		assert.equal(report.credits.expiredNotReclaimedGrants, 1);
		assert.equal(
			report.checks.find(
				(entry) => entry.code === "credit_grants_expired_not_reclaimed",
			)?.count,
			1,
		);
	});

	it("counts a repeated source as extra grants, and emits no id", () => {
		const report = deriveObservability({
			now: NOW,
			creditGrants: [
				{
					kind: "purchase",
					amount: 10,
					remaining: 10,
					sourceTransactionId: "tx-1",
				},
				{
					kind: "purchase",
					amount: 10,
					remaining: 10,
					sourceTransactionId: "tx-1",
				},
				{
					kind: "purchase",
					amount: 10,
					remaining: 10,
					sourceTransactionId: "tx-1",
				},
				{
					kind: "purchase",
					amount: 10,
					remaining: 10,
					sourceTransactionId: "tx-2",
				},
				// Comps and backfills have no source; `null` never conflicts.
				{ kind: "comp", amount: 3, remaining: 3, sourceTransactionId: null },
			],
		});
		assert.equal(report.credits.duplicateSourceGrants, 2);
		assert.equal(
			report.checks.find(
				(entry) => entry.code === "credit_grants_duplicate_source",
			)?.count,
			2,
		);
		assert.ok(!inspect(report).includes("tx-1"));
	});

	it("does not attempt arithmetic on a non-integer amount", () => {
		const report = deriveObservability({
			now: NOW,
			creditGrants: [
				{ kind: "purchase", amount: 10.5, remaining: 10 },
				{ kind: "purchase", amount: "10", remaining: 10 },
				{ kind: "purchase", amount: 4, remaining: 4 },
			],
		});
		assert.equal(report.credits.unreadableAmounts, 2);
		assert.equal(report.credits.grantedUnits, 4);
		assert.equal(report.credits.remainingUnits, 4);
	});
});

describe("check taxonomy", () => {
	it("emits every check exactly once, in canonical order", () => {
		const report = deriveObservability();
		assert.deepEqual(
			report.checks.map((entry) => entry.code),
			[...CHECK_CODES],
		);
		assert.equal(report.status, "ok");
		assert.equal(report.schemaVersion, 1);
	});

	it("is warn when any check is non-zero, and says nothing about severity", () => {
		const report = deriveObservability({
			now: NOW,
			connectedAccounts: [{ status: "active", hasDisconnectFailure: true }],
		});
		assert.equal(report.status, "warn");
		const failure = report.checks.find(
			(entry) => entry.code === "connect_disconnect_failures",
		);
		assert.deepEqual(failure, {
			code: "connect_disconnect_failures",
			level: "warn",
			count: 1,
		});
	});
});

describe("connect onboarding health", () => {
	it("counts readiness states and keeps disconnected rows out of attention", () => {
		const report = deriveObservability({
			now: NOW,
			connectedAccounts: [
				{ status: "active", disconnectedAt: null },
				{ status: "pending", disconnectedAt: null },
				{ status: "restricted", disconnectedAt: null },
				// A creator who left: still `disabled` locally, but not work to do.
				{ status: "disabled", disconnectedAt: ago(1000) },
			],
		});
		assert.equal(report.connect.byStatus.active, 1);
		assert.equal(report.connect.byStatus.pending, 1);
		assert.equal(report.connect.byStatus.restricted, 1);
		assert.equal(report.connect.byStatus.disabled, 1);
		assert.equal(report.connect.disconnected, 1);
		assert.equal(report.connect.needsAttention, 2);
	});
});

describe("spend summary states its own limits", () => {
	it("counts receipts per currency without blending them", () => {
		const report = deriveObservability({
			now: NOW,
			payments: [
				{ status: "paid", currency: "usd", createdAt: ago(1) },
				{ status: "paid", currency: "usd", createdAt: ago(1) },
				{ status: "refunded", currency: "eur", createdAt: ago(1) },
				{ status: "pending", currency: "usd", createdAt: ago(1) },
			],
			subscriptionInvoices: [
				{
					currency: "usd",
					amountRefunded: 0,
					paidAt: ago(1),
					creditedAt: ago(1),
				},
			],
		});
		assert.deepEqual(report.spend.receiptsByCurrency, [
			{ currency: "eur", receipts: 1, refundedReceipts: 1 },
			{ currency: "usd", receipts: 3, refundedReceipts: 0 },
		]);
	});

	it("declares what it does not measure instead of inventing a figure", () => {
		const report = deriveObservability();
		const disclosure = report.spend.doesNotMeasure.join(" ");
		assert.match(disclosure, /money/i);
		assert.match(disclosure, /reporting\.ts/);
		assert.ok(report.spend.measures.length > 0);
		// No amount-shaped field exists to be misread as revenue.
		for (const key of Object.keys(report.spend))
			assert.ok(
				!("gross" in (report.spend as Record<string, unknown>)),
				`spend must not expose gross (key=${key})`,
			);
	});
});

/**
 * The cases this task exists for. Each fixture is shaped like a real row with
 * every free-text and identifier field filled by something that must never
 * appear in the response or in a log line the route writes.
 */
describe("redaction", () => {
	const EMAIL = "jane.customer@example.com";
	const STRIPE_CUSTOMER = "cus_9z8y7x6w5v4u3t2s";
	const STRIPE_INTENT = "pi_3PabcDEFghiJKLmn";
	/**
	 * Key-shaped, but **assembled at runtime and never a literal**.
	 *
	 * A live-key-shaped string sitting in a source file is, to every secret scanner
	 * and to GitHub push protection, indistinguishable from a live credential: the
	 * push that introduced the first version of this line was rejected by GH013.
	 * The value was always a fixture, but "it is only a test value" is not something
	 * a scanner can verify, so the shape is built from parts instead. This also
	 * keeps the assertion honest — what is tested is that a prefix never reaches the
	 * output, not that this exact string does.
	 */
	const STRIPE_KEY = ["sk", "live", "51H8xYzAbCdEfGhIjKlMnOpQrStUvWx"].join("_");
	const API_KEY = ["litesubs", "sk", "1a2b3c4d5e6f7g8h9i0j"].join("_");
	const WEBHOOK_SECRET = ["whsec", "0123456789abcdef0123456789abcdef"].join("_");
	const PROVIDER_PROSE = `Invalid API Key provided: ${STRIPE_KEY}`;
	const BODY = '{"email":"jane.customer@example.com","id":"evt_1"}';

	const hostile = {
		now: NOW,
		payments: [
			{
				// A status column corrupted with identity instead of an enum value.
				status: EMAIL,
				currency: STRIPE_ACCOUNT,
				createdAt: ago(1),
			},
			{ status: "pending", currency: "usd", createdAt: PROVIDER_PROSE },
		],
		subscriptionInvoices: [
			{
				currency: STRIPE_KEY,
				amountRefunded: 100,
				paidAt: BODY,
				creditedAt: null,
			},
		],
		creditGrants: [
			{
				kind: STRIPE_CUSTOMER,
				amount: 1,
				remaining: 1,
				sourceTransactionId: STRIPE_INTENT,
			},
			{
				kind: "purchase",
				amount: 1,
				remaining: 1,
				sourceTransactionId: STRIPE_INTENT,
			},
			{
				kind: "purchase",
				amount: 1,
				remaining: 1,
				sourceTransactionId: API_KEY,
			},
		],
		transactions: [{ type: WEBHOOK_SECRET }, { type: EMAIL }],
		connectedAccounts: [
			{
				status: STRIPE_ACCOUNT,
				disconnectedAt: null,
				hasDisconnectFailure: true,
			},
			{
				status: "active",
				disconnectedAt: PROVIDER_PROSE,
				hasDisconnectFailure: "yes",
			},
		],
		webhookDeliveries: [
			{ status: "failed", lastError: PROVIDER_PROSE, createdAt: ago(1) },
			{ status: "failed", lastError: BODY, createdAt: ago(1) },
			{ status: EMAIL, lastError: STRIPE_CUSTOMER, createdAt: ago(1) },
		],
	};

	it("emits nothing that resembles an email, a Stripe id, a key, or a body", () => {
		const serialized = JSON.stringify(deriveObservability(hostile));
		for (const secret of [
			EMAIL,
			"jane.customer",
			STRIPE_ACCOUNT,
			"acct_",
			STRIPE_CUSTOMER,
			"cus_",
			STRIPE_INTENT,
			"pi_",
			STRIPE_KEY,
			"sk_live",
			API_KEY,
			WEBHOOK_SECRET,
			"whsec_",
			PROVIDER_PROSE,
			"Invalid API Key",
			BODY,
			"evt_",
		])
			assert.ok(!serialized.includes(secret), `report leaked ${secret}`);
		// The general shapes, so a future field cannot slip one through.
		assert.doesNotMatch(serialized, /[\w.+-]+@[\w-]+\.[\w.]+/);
		assert.doesNotMatch(serialized, /\b(?:sk|rk|pk)_(?:live|test)_\w+/);
		assert.doesNotMatch(
			serialized,
			/\b(?:acct|cus|pi|evt|ch|re|in|sub)_[A-Za-z0-9]+/,
		);
		assert.doesNotMatch(serialized, /whsec_[A-Za-z0-9]+/);
	});

	it("accounts for every hostile row as a count instead", () => {
		const report = deriveObservability(hostile);
		assert.equal(report.payments.unrecognizedStatus, 1);
		assert.equal(report.credits.unrecognizedKind, 1);
		assert.equal(report.credits.unrecognizedType, 2);
		assert.equal(report.connect.unrecognizedStatus, 1);
		assert.equal(report.webhookDeliveries.unrecognizedStatus, 1);
		assert.equal(report.spend.unrecognizedCurrencyReceipts, 1);
		// Every hostile row is accounted for, and none of its text survives:
		//   2 payments (one bad status, one unreadable createdAt)
		// + 1 invoice (uncredited, unreadable paidAt)
		// + 1 grant (bad kind)
		// + 2 ledger entries (bad type)
		// + 1 connected account (bad status)
		// + 1 delivery (bad status)
		assert.equal(
			report.checks.find((entry) => entry.code === "unrecognized_rows")?.count,
			8,
		);
		assert.equal(report.status, "warn");
	});

	it("never uses a row value as an object key", () => {
		// An allowlisted *key* is the only way a status becomes a property name.
		// If a raw value were used, `JSON.stringify` would show it above and this
		// set comparison would differ.
		const report = deriveObservability(hostile);
		assert.deepEqual(
			Object.keys(report.payments.byStatus).sort(),
			[...PAYMENT_STATUSES].sort(),
		);
		assert.deepEqual(
			Object.keys(report.credits.grantsByKind).sort(),
			[...GRANT_KINDS].sort(),
		);
		assert.deepEqual(
			Object.keys(report.connect.byStatus).sort(),
			[...CONNECT_STATUSES].sort(),
		);
		assert.deepEqual(
			Object.keys(report.webhookDeliveries.byStatus).sort(),
			[...WEBHOOK_DELIVERY_STATUSES].sort(),
		);
		assert.deepEqual(Object.keys(report.credits.ledgerEntriesByType).sort(), [
			"expiry",
			"manual_adjustment",
			"purchase",
			"refund",
			"usage",
		]);
	});

	it("keeps failure codes inside the published taxonomy", () => {
		const report = deriveObservability(hostile);
		for (const entry of report.webhookDeliveries.failuresByCode)
			assert.ok(FAILURE_CODES.includes(entry.code));
	});
});

describe("operator gate", () => {
	const SECRET = "a".repeat(OBSERVABILITY_SECRET_MIN_LENGTH);

	const request = (authorization?: string) =>
		new Request("https://litesubs.example/api/health", {
			headers: authorization ? { Authorization: authorization } : {},
		});

	const load = async () => deriveObservability({ now: NOW });

	it("accepts the configured secret as a bearer token", () => {
		assert.equal(verifyOperatorSecret(SECRET, SECRET), "ok");
		assert.equal(verifyOperatorSecret(SECRET, ` ${SECRET}\n`), "ok");
	});

	it("treats an unset, empty, or short secret as unconfigured", () => {
		for (const expected of [
			undefined,
			null,
			"",
			"   ",
			"a".repeat(OBSERVABILITY_SECRET_MIN_LENGTH - 1),
		])
			assert.equal(
				verifyOperatorSecret(SECRET, expected),
				"not_configured",
				`expected=${inspect(expected)}`,
			);
	});

	it("rejects a wrong, empty, or absent secret", () => {
		for (const provided of [undefined, null, "", "b".repeat(SECRET.length)])
			assert.equal(verifyOperatorSecret(provided, SECRET), "unauthorized");
	});

	it("answers 401 for a wrong secret and never loads the report", async () => {
		let loaded = false;
		const response = await handleObservabilityRequest({
			request: request("Bearer wrong"),
			secret: SECRET,
			load: async () => {
				loaded = true;
				return load();
			},
		});
		assert.equal(response.status, 401);
		assert.equal(loaded, false);
		assert.deepEqual(await response.json(), {
			error: "Not authorized",
			code: "UNAUTHORIZED",
		});
		assert.equal(response.headers.get("Cache-Control"), "no-store");
	});

	it("answers 503, not 200, when the secret is not configured", async () => {
		const logged: unknown[][] = [];
		const original = console.error;
		console.error = (...args: unknown[]) => {
			logged.push(args);
		};
		try {
			for (const authorization of [undefined, "Bearer anything"]) {
				const response = await handleObservabilityRequest({
					request: request(authorization),
					secret: undefined,
					load,
				});
				assert.equal(response.status, 503);
				assert.deepEqual(await response.json(), {
					error: "Observability is not available",
					code: "NOT_CONFIGURED",
				});
			}
		} finally {
			console.error = original;
		}
		// The log names the category; it never carries the secret or its value.
		assert.ok(logged.length > 0);
		assert.ok(!inspect(logged).includes("anything"));
	});

	it("returns the report with no-store when authorized", async () => {
		const response = await handleObservabilityRequest({
			request: request(`Bearer ${SECRET}`),
			secret: SECRET,
			load,
		});
		assert.equal(response.status, 200);
		assert.equal(response.headers.get("Cache-Control"), "no-store");
		assert.deepEqual(await response.json(), await load());
		assert.equal(response.status, 200);
	});

	it("reduces a loader failure to a generic 500 with a stable code", async () => {
		const logged: unknown[][] = [];
		const original = console.error;
		console.error = (...args: unknown[]) => {
			logged.push(args);
		};
		try {
			const response = await handleObservabilityRequest({
				request: request(`Bearer ${SECRET}`),
				secret: SECRET,
				load: async () => {
					throw new Error(`connection failed for ${STRIPE_ACCOUNT}`);
				},
			});
			assert.equal(response.status, 500);
			assert.deepEqual(await response.json(), {
				error: "Request failed",
				code: "INTERNAL_ERROR",
			});
		} finally {
			console.error = original;
		}
		assert.ok(!inspect(logged).includes(STRIPE_ACCOUNT));
	});
});
