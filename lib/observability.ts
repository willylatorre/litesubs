import { createHash, timingSafeEqual } from "node:crypto";
import { errorResponse } from "@/lib/api-response";
import { CURRENCIES, TRANSACTION_TYPES } from "@/lib/constants";

/**
 * A redacted operator health surface for liteSubs.
 *
 * What this module may emit is a **closed set**: counts, booleans, timestamps,
 * and codes drawn from the allowlists below. Nothing from a row is passed
 * through. A status, a kind, a currency, or a failure reason that is not in an
 * allowlist is counted as `unrecognized` — never echoed, and never used as an
 * object key. That is what makes the surface safe to expose over HTTP: an
 * adversarial row (an email in `status`, a Stripe id in `lastError`, a key
 * fragment in a provider message) has no path to the output.
 *
 * The rule this extends is the one in `lib/api-response.ts`: provider errors can
 * echo API keys in their message, so log the category, not the object. Here the
 * same rule is applied to a whole report: category only, always.
 *
 * Deliberately **not** measured: money, fees, payouts, conversion, or per-creator
 * figures. `lib/services/reporting.ts` owns money derived from receipts, and
 * inventing a second, thinner total here would be a number nobody could trust.
 * The `spend` section states this in its own words so a JSON consumer reads the
 * limit instead of inferring a figure.
 */

// Allowlists. Kept in step with the schema enums by `lib/observability.test.ts`,
// which imports the pgEnum values and asserts they agree.
export const PAYMENT_STATUSES = [
	"pending",
	"paid",
	"failed",
	"expired",
	"refunded",
] as const;
export type PaymentStatus = (typeof PAYMENT_STATUSES)[number];

export const GRANT_KINDS = [
	"purchase",
	"comp",
	"adjustment",
	"period",
] as const;
export type GrantKind = (typeof GRANT_KINDS)[number];

export const CONNECT_STATUSES = [
	"pending",
	"active",
	"restricted",
	"disabled",
] as const;
export type ConnectStatus = (typeof CONNECT_STATUSES)[number];

export const WEBHOOK_DELIVERY_STATUSES = [
	"pending",
	"succeeded",
	"failed",
] as const;
export type WebhookDeliveryStatus = (typeof WEBHOOK_DELIVERY_STATUSES)[number];

/**
 * Why a delivery attempt failed, as far as this module is willing to say.
 *
 * Each code maps to something `lib/services/webhooks.ts` actually writes; there
 * is no branch for provider prose because no provider message is ever stored on
 * a delivery. Anything this classifier does not recognize collapses to
 * `unknown`, which is a count, not a clue.
 */
export const FAILURE_CODES = [
	"receiver_rejected",
	"receiver_error",
	"timeout",
	"unreachable",
	"unknown",
] as const;
export type FailureCode = (typeof FAILURE_CODES)[number];

/** Stable names for the derived health checks; safe to alert on. */
export const CHECK_CODES = [
	"payments_pending_stale",
	"invoices_uncredited_stale",
	"webhook_deliveries_pending_stale",
	"credit_grants_duplicate_source",
	"credit_grants_expired_not_reclaimed",
	"connect_disconnect_failures",
	"unrecognized_rows",
] as const;
export type CheckCode = (typeof CHECK_CODES)[number];

/**
 * Age at which a row is reported as stalled.
 *
 * These are thresholds, not severities: a count above zero is `warn`, and there
 * is no second tier. A "critical" boundary would be a number nobody derived from
 * anything, so it is not invented here.
 */
export const STALE_PENDING_PAYMENT_MS = 60 * 60 * 1000;
export const UNCREDITED_INVOICE_MS = 60 * 60 * 1000;
export const STALE_WEBHOOK_DELIVERY_MS = 15 * 60 * 1000;

export type CheckLevel = "ok" | "warn";

export type ObservabilityCheck = {
	code: CheckCode;
	level: CheckLevel;
	count: number;
};

/**
 * Input rows, narrowed to what each count needs.
 *
 * The loose fields are `unknown` on purpose: a caller may hand over a real
 * drizzle row or an adversarial fixture, and this module has to behave the same
 * way for both. Numbers are the only shape trusted enough to add up.
 */
export type ObservabilityRows = {
	/** Reference instant for every staleness threshold. Defaults to now. */
	now?: unknown;
	payments?: readonly {
		status?: unknown;
		createdAt?: unknown;
		currency?: unknown;
	}[];
	subscriptionInvoices?: readonly {
		paidAt?: unknown;
		creditedAt?: unknown;
		currency?: unknown;
		amountRefunded?: unknown;
	}[];
	creditGrants?: readonly {
		kind?: unknown;
		amount?: unknown;
		remaining?: unknown;
		expiresAt?: unknown;
		/** Selected only to count repeats; never emitted. */
		sourceTransactionId?: unknown;
	}[];
	transactions?: readonly { type?: unknown }[];
	connectedAccounts?: readonly {
		status?: unknown;
		disconnectedAt?: unknown;
		/** Already reduced to a boolean by the loader, so no prose crosses. */
		hasDisconnectFailure?: unknown;
	}[];
	webhookDeliveries?: readonly {
		status?: unknown;
		createdAt?: unknown;
		lastError?: unknown;
	}[];
};

type StatusTally<S extends string> = {
	counts: Record<S, number>;
	/** Rows whose value was outside the allowlist. A number, never the value. */
	unrecognized: number;
};

export type ReceiptCounts = {
	currency: string;
	/** Receipts that recorded confirmed money: paid or later refunded. */
	receipts: number;
	/** Receipts with at least one succeeded refund recorded against them. */
	refundedReceipts: number;
};

export type ObservabilityReport = {
	/** Bumped when a consumer-visible field changes shape. */
	schemaVersion: 1;
	generatedAt: string;
	/** `warn` when any check is non-zero. Severity is the operator's call. */
	status: "ok" | "warn";
	checks: ObservabilityCheck[];
	payments: {
		byStatus: Record<PaymentStatus, number>;
		unrecognizedStatus: number;
		/** Pending longer than `STALE_PENDING_PAYMENT_MS`. */
		stalePending: number;
		/** Pending rows whose age could not be read. */
		unreadablePending: number;
	};
	subscriptionInvoices: {
		paid: number;
		credited: number;
		/** Paid but never credited: the grant for this invoice is missing. */
		uncredited: number;
		/** Uncredited *and* older than `UNCREDITED_INVOICE_MS`. */
		uncreditedStale: number;
	};
	webhookDeliveries: {
		byStatus: Record<WebhookDeliveryStatus, number>;
		unrecognizedStatus: number;
		/** Pending longer than `STALE_WEBHOOK_DELIVERY_MS`. */
		stalePending: number;
		/** Failures by code, canonical order, zero-count codes omitted. */
		failuresByCode: { code: FailureCode; count: number }[];
	};
	credits: {
		grantsByKind: Record<GrantKind, number>;
		unrecognizedKind: number;
		grantCount: number;
		/** Sum of `amount`: every unit this ledger ever granted. */
		grantedUnits: number;
		/** Sum of `remaining`, expired rows included. */
		remainingUnits: number;
		/** Granted minus remaining: spent, refunded away, or expired. */
		settledUnits: number;
		/** Units spendable right now (`remaining > 0`, not expired). */
		outstandingUnits: number;
		/** Units still on a grant whose expiry has passed. */
		expiredNotReclaimedUnits: number;
		expiredNotReclaimedGrants: number;
		/**
		 * Extra grants naming a `source_transaction_id` another grant already
		 * names. `credit_grant_source_unique_idx` should keep this at zero; a
		 * non-zero count is a real defect, and the ids stay in the database.
		 */
		duplicateSourceGrants: number;
		ledgerEntriesByType: Record<(typeof TRANSACTION_TYPES)[number], number>;
		unrecognizedType: number;
		/** Rows whose numeric fields were not safe integers. */
		unreadableAmounts: number;
	};
	connect: {
		byStatus: Record<ConnectStatus, number>;
		unrecognizedStatus: number;
		disconnected: number;
		/** A count only; the stored reason names Stripe objects and is not read. */
		disconnectFailures: number;
		/** Connected rows Stripe cannot sell on: pending, restricted, disabled. */
		needsAttention: number;
	};
	spend: {
		receiptsByCurrency: ReceiptCounts[];
		/** Receipts in a currency outside the schema's allowlist. */
		unrecognizedCurrencyReceipts: number;
		/** What the counts above are derived from. */
		measures: readonly string[];
		/** What this section deliberately refuses to state. */
		doesNotMeasure: readonly string[];
	};
};

const MEASURES = [
	"Receipt counts per currency, from one-time payment rows and paid subscription invoices.",
	"Credit units granted, remaining, and spendable, from the credit grant ledger.",
	"Counts of delivery attempts that ended in a recorded failure, by code.",
] as const;

const DOES_NOT_MEASURE = [
	"Any money figure: gross, net, refunded amounts, or a blended total. `lib/services/reporting.ts` derives money from receipts per currency and is the only owner of those numbers.",
	"Stripe processing fees, platform costs, creator payouts, or a take rate.",
	"Conversion, churn, retention, or a per-creator breakdown.",
	"Any provider message, customer identity, Stripe object identifier, or webhook body.",
	"Whether a stalled row will recover: this surface reports state and retries nothing.",
] as const;

/* -------------------------------------------------------------------------- */
/* Normalization. Everything below either returns a number, a boolean, or a   */
/* value from an allowlist — the raw input stops here.                        */
/* -------------------------------------------------------------------------- */

function isAllowed<S extends string>(
	value: unknown,
	allowed: readonly S[],
): value is S {
	return (
		typeof value === "string" && (allowed as readonly string[]).includes(value)
	);
}

function tally<S extends string>(
	values: readonly unknown[],
	allowed: readonly S[],
): StatusTally<S> {
	const counts = Object.fromEntries(
		allowed.map((value) => [value, 0]),
	) as Record<S, number>;
	let unrecognized = 0;
	for (const value of values) {
		if (isAllowed(value, allowed)) counts[value] += 1;
		else unrecognized += 1;
	}
	return { counts, unrecognized };
}

/** A safe integer, or `null` when the value cannot be trusted in arithmetic. */
function units(value: unknown): number | null {
	return typeof value === "number" && Number.isSafeInteger(value)
		? value
		: null;
}

/** Milliseconds since the epoch, or `null` for anything unparseable. */
function instant(value: unknown): number | null {
	if (value === null || value === undefined) return null;
	const date =
		value instanceof Date
			? value
			: typeof value === "string" || typeof value === "number"
				? new Date(value)
				: null;
	if (date === null) return null;
	const ms = date.getTime();
	return Number.isNaN(ms) ? null : ms;
}

function present(value: unknown): boolean {
	return value !== null && value !== undefined;
}

function atLeast(ageMs: number, thresholdMs: number): boolean {
	return ageMs >= thresholdMs;
}

/**
 * Collapse a recorded delivery failure into a stable code.
 *
 * The recognized shapes are exactly what `lib/services/webhooks.ts` writes. A
 * provider body is never stored, so there is no branch for one; anything else
 * becomes `unknown`. `null` means "no failure recorded", which is different from
 * a failure nobody can classify.
 */
export function classifyDeliveryFailure(raw: unknown): FailureCode | null {
	if (typeof raw !== "string") return null;
	const message = raw.trim();
	if (message.length === 0) return null;
	const responded = /^Receiver responded (\d{3})$/i.exec(message);
	if (responded) {
		const status = Number(responded[1]);
		return status >= 500 ? "receiver_error" : "receiver_rejected";
	}
	if (/^Timed out after \d+ms$/i.test(message)) return "timeout";
	if (/^Could not reach the endpoint$/i.test(message)) return "unreachable";
	return "unknown";
}

/* -------------------------------------------------------------------------- */
/* Derivation.                                                                */
/* -------------------------------------------------------------------------- */

export function deriveObservability(
	rows: ObservabilityRows = {},
): ObservabilityReport {
	const nowMs = instant(rows.now) ?? Date.now();
	const payments = rows.payments ?? [];
	const invoices = rows.subscriptionInvoices ?? [];
	const grants = rows.creditGrants ?? [];
	const ledgerEntries = rows.transactions ?? [];
	const accounts = rows.connectedAccounts ?? [];
	const deliveries = rows.webhookDeliveries ?? [];

	let unrecognizedRows = 0;

	// Payments: status counts plus the one state that means "a Checkout the
	// customer may still be sitting on", aged out.
	const paymentTally = tally(
		payments.map((row) => row.status),
		PAYMENT_STATUSES,
	);
	let stalePending = 0;
	let unreadablePending = 0;
	for (const row of payments) {
		if (row.status !== "pending") continue;
		const createdMs = instant(row.createdAt);
		if (createdMs === null) unreadablePending += 1;
		else if (atLeast(nowMs - createdMs, STALE_PENDING_PAYMENT_MS))
			stalePending += 1;
	}
	unrecognizedRows += paymentTally.unrecognized + unreadablePending;

	// Subscription invoices: a paid invoice with no `creditedAt` is money we
	// recorded and credits we never granted, which is the stuck-grant signal
	// that matters for a recurring plan.
	let credited = 0;
	let uncreditedStale = 0;
	const refundedInvoices = new Set<number>();
	for (const [index, row] of invoices.entries()) {
		if (present(row.creditedAt)) {
			credited += 1;
		} else {
			const paidMs = instant(row.paidAt);
			if (paidMs === null) unrecognizedRows += 1;
			else if (atLeast(nowMs - paidMs, UNCREDITED_INVOICE_MS))
				uncreditedStale += 1;
		}
		const refunded = units(row.amountRefunded);
		if (refunded === null) {
			if (present(row.amountRefunded)) unrecognizedRows += 1;
		} else if (refunded > 0) refundedInvoices.add(index);
	}
	const uncredited = invoices.length - credited;

	// Outgoing webhooks. A `pending` row should not survive the inline attempt,
	// so an old one is a delivery that never finished.
	const deliveryTally = tally(
		deliveries.map((row) => row.status),
		WEBHOOK_DELIVERY_STATUSES,
	);
	let staleDeliveries = 0;
	const failureCounts = Object.fromEntries(
		FAILURE_CODES.map((code) => [code, 0]),
	) as Record<FailureCode, number>;
	for (const row of deliveries) {
		if (row.status === "pending") {
			const createdMs = instant(row.createdAt);
			if (createdMs === null) unrecognizedRows += 1;
			else if (atLeast(nowMs - createdMs, STALE_WEBHOOK_DELIVERY_MS))
				staleDeliveries += 1;
		}
		if (row.status !== "failed") continue;
		const code = classifyDeliveryFailure(row.lastError) ?? "unknown";
		failureCounts[code] += 1;
	}
	unrecognizedRows += deliveryTally.unrecognized;

	// Credit ledger. `remaining` is authoritative for spendability; the
	// enrollment column is a cache and is not read here.
	const grantTally = tally(
		grants.map((row) => row.kind),
		GRANT_KINDS,
	);
	let grantedUnits = 0;
	let remainingUnits = 0;
	let outstandingUnits = 0;
	let expiredNotReclaimedUnits = 0;
	let expiredNotReclaimedGrants = 0;
	let unreadableAmounts = 0;
	const sourceCounts = new Map<string, number>();
	for (const row of grants) {
		const amount = units(row.amount);
		const remaining = units(row.remaining);
		if (amount === null || remaining === null) {
			unreadableAmounts += 1;
			continue;
		}
		grantedUnits += amount;
		remainingUnits += remaining;
		if (
			typeof row.sourceTransactionId === "string" &&
			row.sourceTransactionId
		) {
			const id = row.sourceTransactionId;
			sourceCounts.set(id, (sourceCounts.get(id) ?? 0) + 1);
		}
		if (remaining <= 0) continue;
		if (!present(row.expiresAt)) {
			outstandingUnits += remaining;
			continue;
		}
		const expiresMs = instant(row.expiresAt);
		if (expiresMs === null) {
			unreadableAmounts += 1;
		} else if (expiresMs > nowMs) {
			outstandingUnits += remaining;
		} else {
			expiredNotReclaimedUnits += remaining;
			expiredNotReclaimedGrants += 1;
		}
	}
	let duplicateSourceGrants = 0;
	for (const count of sourceCounts.values())
		if (count > 1) duplicateSourceGrants += count - 1;
	const ledgerTally = tally(
		ledgerEntries.map((row) => row.type),
		TRANSACTION_TYPES,
	);
	unrecognizedRows +=
		grantTally.unrecognized + ledgerTally.unrecognized + unreadableAmounts;

	// Connect onboarding readiness. The stored status is already derived from
	// Stripe's capabilities by `deriveReadiness`; this surface counts it rather
	// than re-deriving it, because a re-derivation would need a network call and
	// a live Stripe snapshot is not an observability input.
	const accountTally = tally(
		accounts.map((row) => row.status),
		CONNECT_STATUSES,
	);
	let disconnected = 0;
	let disconnectFailures = 0;
	for (const row of accounts) {
		const isDisconnected = present(row.disconnectedAt);
		if (isDisconnected) disconnected += 1;
		if (row.hasDisconnectFailure === true) disconnectFailures += 1;
	}
	unrecognizedRows += accountTally.unrecognized;
	// A disconnected row is not onboarding work: it is a deliberate end state.
	// Count non-active statuses among rows still connected, so a creator who left
	// does not keep an operator permanently at `warn`.
	const needsAttention = accounts.reduce((total, row) => {
		if (present(row.disconnectedAt)) return total;
		return isAllowed(row.status, CONNECT_STATUSES) && row.status !== "active"
			? total + 1
			: total;
	}, 0);

	// Receipt counts per currency. No amounts are summed: two currencies are
	// never added together and this section states that it measures none.
	const receiptTotals = new Map<
		string,
		{ receipts: number; refundedReceipts: number }
	>();
	let unrecognizedCurrencyReceipts = 0;
	const bucket = (currency: unknown) => {
		if (!isAllowed(currency, CURRENCIES)) {
			unrecognizedCurrencyReceipts += 1;
			return null;
		}
		const current = receiptTotals.get(currency) ?? {
			receipts: 0,
			refundedReceipts: 0,
		};
		receiptTotals.set(currency, current);
		return current;
	};
	for (const row of payments) {
		if (row.status !== "paid" && row.status !== "refunded") continue;
		const target = bucket(row.currency);
		if (!target) continue;
		target.receipts += 1;
		if (row.status === "refunded") target.refundedReceipts += 1;
	}
	for (const [index, row] of invoices.entries()) {
		const target = bucket(row.currency);
		if (!target) continue;
		target.receipts += 1;
		if (refundedInvoices.has(index)) target.refundedReceipts += 1;
	}
	const receiptsByCurrency = [...receiptTotals.entries()]
		.map(([currency, counts]) => ({ currency, ...counts }))
		.sort((a, b) => a.currency.localeCompare(b.currency));

	const checks: ObservabilityCheck[] = [
		check("payments_pending_stale", stalePending),
		check("invoices_uncredited_stale", uncreditedStale),
		check("webhook_deliveries_pending_stale", staleDeliveries),
		check("credit_grants_duplicate_source", duplicateSourceGrants),
		check("credit_grants_expired_not_reclaimed", expiredNotReclaimedGrants),
		check("connect_disconnect_failures", disconnectFailures),
		check("unrecognized_rows", unrecognizedRows),
	];

	return {
		schemaVersion: 1,
		generatedAt: new Date(nowMs).toISOString(),
		status: checks.some((entry) => entry.level === "warn") ? "warn" : "ok",
		checks,
		payments: {
			byStatus: paymentTally.counts,
			unrecognizedStatus: paymentTally.unrecognized,
			stalePending,
			unreadablePending,
		},
		subscriptionInvoices: {
			paid: invoices.length,
			credited,
			uncredited,
			uncreditedStale,
		},
		webhookDeliveries: {
			byStatus: deliveryTally.counts,
			unrecognizedStatus: deliveryTally.unrecognized,
			stalePending: staleDeliveries,
			failuresByCode: FAILURE_CODES.filter(
				(code) => failureCounts[code] > 0,
			).map((code) => ({ code, count: failureCounts[code] })),
		},
		credits: {
			grantsByKind: grantTally.counts,
			unrecognizedKind: grantTally.unrecognized,
			grantCount: grants.length,
			grantedUnits,
			remainingUnits,
			settledUnits: grantedUnits - remainingUnits,
			outstandingUnits,
			expiredNotReclaimedUnits,
			expiredNotReclaimedGrants,
			duplicateSourceGrants,
			ledgerEntriesByType: ledgerTally.counts,
			unrecognizedType: ledgerTally.unrecognized,
			unreadableAmounts,
		},
		connect: {
			byStatus: accountTally.counts,
			unrecognizedStatus: accountTally.unrecognized,
			disconnected,
			disconnectFailures,
			needsAttention,
		},
		spend: {
			receiptsByCurrency,
			unrecognizedCurrencyReceipts,
			measures: MEASURES,
			doesNotMeasure: DOES_NOT_MEASURE,
		},
	};
}

function check(code: CheckCode, count: number): ObservabilityCheck {
	return { code, level: count > 0 ? "warn" : "ok", count };
}

/* -------------------------------------------------------------------------- */
/* Operator gate.                                                             */
/* -------------------------------------------------------------------------- */

/** Bearer scheme on the standard `Authorization` header; no bespoke header. */
export const OBSERVABILITY_SECRET_HEADER = "authorization";

/**
 * A short shared secret is a misconfiguration, not a credential: 32 characters
 * is the shortest length at which guessing is not the cheapest attack on an
 * endpoint that reports platform-wide health.
 */
export const OBSERVABILITY_SECRET_MIN_LENGTH = 32;

export type OperatorVerdict = "ok" | "unauthorized" | "not_configured";

export function readBearerSecret(request: Request): string | null {
	const header = request.headers.get(OBSERVABILITY_SECRET_HEADER);
	if (!header) return null;
	const match = /^Bearer[ ]+(\S+)$/i.exec(header.trim());
	return match?.[1] ?? null;
}

/**
 * Compare a presented secret with the configured one in constant time.
 *
 * Both sides are hashed first so a length difference cannot short-circuit the
 * comparison (which is what `timingSafeEqual` would otherwise throw on) and
 * cannot leak the secret length. `expected` is trimmed so a trailing newline in
 * a secret file is tolerated rather than silently breaking every request.
 */
export function verifyOperatorSecret(
	provided: string | null | undefined,
	expected: string | null | undefined,
): OperatorVerdict {
	if (typeof expected !== "string" || expected.trim().length === 0)
		return "not_configured";
	const secret = expected.trim();
	if (secret.length < OBSERVABILITY_SECRET_MIN_LENGTH) return "not_configured";
	if (typeof provided !== "string" || provided.length === 0)
		return "unauthorized";
	const presented = createHash("sha256").update(provided).digest();
	const configured = createHash("sha256").update(secret).digest();
	return timingSafeEqual(presented, configured) ? "ok" : "unauthorized";
}

const NO_STORE = { "Cache-Control": "no-store" } as const;

/**
 * Handle one request for the report.
 *
 * The store is injected so the gate and the response shapes can be exercised
 * without a database, and so this module stays free of server imports. Every
 * failure returns a stable code with a generic message: a caller never learns
 * whether the database, the query, or the secret was the problem.
 */
export async function handleObservabilityRequest(input: {
	request: Request;
	load: () => Promise<ObservabilityReport>;
	/**
	 * Optional maintenance hook, run only after the gate admits the caller.
	 *
	 * T124 uses it for the rate-limit sweep. It lives here rather than in `load`
	 * so a sweep cannot delay or fail the report, and after the gate so an
	 * unauthenticated caller cannot trigger a table delete. Injected like `load`
	 * so this module keeps no database import and a test can assert the gate
	 * ordering.
	 */
	sweep?: () => Promise<unknown>;
	/** Defaults to `OBSERVABILITY_SECRET`. */
	secret?: string | null;
}): Promise<Response> {
	const verdict = verifyOperatorSecret(
		readBearerSecret(input.request),
		input.secret ?? process.env.OBSERVABILITY_SECRET,
	);

	if (verdict === "not_configured") {
		// Category only. The variable's name is not a secret, but its value, its
		// length, and the difference between "unset" and "too short" never leave
		// this process.
		console.error("Observability endpoint is not configured", {
			reason: "missing_or_short_secret",
		});
		return Response.json(
			{ error: "Observability is not available", code: "NOT_CONFIGURED" },
			{ status: 503, headers: NO_STORE },
		);
	}

	if (verdict === "unauthorized")
		return Response.json(
			{ error: "Not authorized", code: "UNAUTHORIZED" },
			{ status: 401, headers: NO_STORE },
		);

	try {
		const report = await input.load();
		// Maintenance that must never change the answer. A failure here is logged
		// as a category and the report is still returned: a pruning problem is not
		// a health problem, and the alternative is an operator losing the report
		// they asked for because a delete failed.
		if (input.sweep)
			await input.sweep().catch((error) => {
				console.error("Observability maintenance failed", {
					type: error instanceof Error ? error.name : "UnknownError",
				});
			});
		return Response.json(report, { status: 200, headers: NO_STORE });
	} catch (error) {
		// `errorResponse` logs the error's name only and answers a generic 500,
		// which is the existing discipline for a route that touches providers.
		return errorResponse(error);
	}
}
