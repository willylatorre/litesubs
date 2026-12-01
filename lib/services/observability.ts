import { desc, gte, sql } from "drizzle-orm";
import { db } from "@/app/db";
import {
	creditGrants,
	payments,
	subscriptionInvoices,
	transactions,
	webhookDeliveries,
} from "@/app/db/schema";
import { connectedAccounts } from "@/app/db/stripe-connect-schema";
import {
	deriveObservability,
	type ObservabilityReport,
} from "@/lib/observability";

/**
 * Read the rows the operator report is derived from.
 *
 * Two rules shape every query here, and both exist so that redaction is a
 * property of the read rather than a promise about the mapping:
 *
 * - **Only the needed columns are selected.** No `email`, no `stripe_*` id, no
 *   `last_error` prose beyond the delivery's own recorded reason, no webhook
 *   `payload`. A row this module never reads cannot be leaked by a later edit to
 *   the mapping.
 * - **Bounded by a window, newest first.** Health is a question about now, not
 *   about the whole ledger; an unbounded scan is both slow and a wider exposure
 *   surface than the question needs.
 *
 * `connected_accounts.disconnect_failure` is reduced to a boolean in SQL. The
 * stored message names subscription ids on purpose (so a creator can act on it),
 * and it must never reach this surface.
 */
const WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const ROW_LIMIT = 5000;

export async function loadObservabilityReport(
	now: Date = new Date(),
): Promise<ObservabilityReport> {
	const since = new Date(now.getTime() - WINDOW_MS);

	// Sequential rather than `Promise.all`: this is an operator endpoint with no
	// latency budget, and one connection at a time keeps a health probe from
	// competing with live checkout traffic for the pool.
	const paymentRows = await db
		.select({
			status: payments.status,
			currency: payments.currency,
			createdAt: payments.createdAt,
		})
		.from(payments)
		.where(gte(payments.createdAt, since))
		.orderBy(desc(payments.createdAt))
		.limit(ROW_LIMIT);

	const invoiceRows = await db
		.select({
			currency: subscriptionInvoices.currency,
			amountRefunded: subscriptionInvoices.amountRefunded,
			paidAt: subscriptionInvoices.paidAt,
			creditedAt: subscriptionInvoices.creditedAt,
		})
		.from(subscriptionInvoices)
		.where(gte(subscriptionInvoices.paidAt, since))
		.orderBy(desc(subscriptionInvoices.paidAt))
		.limit(ROW_LIMIT);

	const deliveryRows = await db
		.select({
			status: webhookDeliveries.status,
			lastError: webhookDeliveries.lastError,
			createdAt: webhookDeliveries.createdAt,
		})
		.from(webhookDeliveries)
		.where(gte(webhookDeliveries.createdAt, since))
		.orderBy(desc(webhookDeliveries.createdAt))
		.limit(ROW_LIMIT);

	const grantRows = await db
		.select({
			kind: creditGrants.kind,
			amount: creditGrants.amount,
			remaining: creditGrants.remaining,
			expiresAt: creditGrants.expiresAt,
			sourceTransactionId: creditGrants.sourceTransactionId,
		})
		.from(creditGrants)
		.where(gte(creditGrants.createdAt, since))
		.orderBy(desc(creditGrants.createdAt))
		.limit(ROW_LIMIT);

	const ledgerRows = await db
		.select({ type: transactions.type })
		.from(transactions)
		.where(gte(transactions.createdAt, since))
		.orderBy(desc(transactions.createdAt))
		.limit(ROW_LIMIT);

	const accountRows = await db
		.select({
			status: connectedAccounts.status,
			disconnectedAt: connectedAccounts.disconnectedAt,
			hasDisconnectFailure: sql<boolean>`${connectedAccounts.disconnectFailure} is not null`,
		})
		.from(connectedAccounts)
		.limit(ROW_LIMIT);

	return deriveObservability({
		now,
		payments: paymentRows,
		subscriptionInvoices: invoiceRows,
		creditGrants: grantRows,
		transactions: ledgerRows,
		connectedAccounts: accountRows,
		webhookDeliveries: deliveryRows,
	});
}
