import assert from "node:assert/strict";
import { test } from "node:test";
import { eq } from "drizzle-orm";
import type { Stripe } from "stripe";
import { db } from "@/app/db";
import { user } from "@/app/db/schema";
import { connectedAccounts } from "@/app/db/stripe-connect-schema";

/**
 * T075/LS011: the `account.updated` webhook, proved at the exported handler.
 *
 * The acceptance asks for "webhook transitions monotonic/idempotent." This test
 * pins what the handler **actually guarantees**, measured from the code rather
 * than assumed:
 *
 * - `account.updated` carries a **full snapshot**, so applying it as-is is
 *   idempotent: a replay applies the same state, not a second effect.
 * - An unknown account is ignored with 200 (no leak, no error).
 * - `charges_enabled` without the `card_payments` capability does **not** make
 *   the account sellable (the readiness derivation, applied through the webhook).
 * - Country and currency are synced from the snapshot.
 * - An out-of-order older snapshot is applied as-is and can regress the stored
 *   state; Stripe's `account.updated` carries no reliable revision to order
 *   against, so this handler does not claim a never-regress guarantee (recorded
 *   in `plans/075-connect-hardening.md`).
 *
 * No live Stripe call. The handler is driven directly with a constructed
 * `Stripe.Account` snapshot; the route's `POST` owns signature verification over
 * the raw event body and is not exercised here (Next's request-scoped headers
 * are unavailable in this harness). The readiness derivation itself is
 * unit-tested in `lib/connect-readiness.test.ts`; this proves its **application**
 * through the webhook handler.
 *
 * Opt-in: set MCP_TEST_DATABASE_URL to a disposable PostgreSQL database.
 */

const WEBHOOK_SECRET = "whsec_t075_test_secret_0123456789abcdef";

function accountSnapshot(
	overrides: Partial<Stripe.Account> & {
		id: string;
		card_payments?: string;
	},
): Stripe.Account {
	return {
		id: overrides.id,
		object: "account",
		charges_enabled: overrides.charges_enabled ?? false,
		payouts_enabled: overrides.payouts_enabled ?? false,
		details_submitted: overrides.details_submitted ?? true,
		country: overrides.country ?? "US",
		default_currency: overrides.default_currency ?? "usd",
		capabilities: overrides.capabilities ?? {
			card_payments: overrides.card_payments ?? "active",
		},
		requirements: overrides.requirements ?? {
			currently_due: [],
			disabled_reason: null,
		},
	} as Stripe.Account;
}

test("the account.updated webhook applies snapshots idempotently", {
	skip: !process.env.MCP_TEST_DATABASE_URL,
}, async (t) => {
	assert.equal(process.env.DATABASE_URL, process.env.MCP_TEST_DATABASE_URL);
	process.env.STRIPE_WEBHOOK_SECRET = WEBHOOK_SECRET;
	process.env.STRIPE_SECRET_KEY ??= "sk_test_t075_local_only";

	const { handleAccountUpdated } = await import(
		"@/app/api/webhooks/stripe/route"
	);

	// `connected_accounts.user_id` is unique: one connected account per creator.
	// Each case gets its own creator so the cases do not collide.
	const creatorIds: string[] = [];
	const newCreator = async () => {
		const id = crypto.randomUUID();
		creatorIds.push(id);
		await db.insert(user).values({
			id,
			name: "Connect creator",
			email: `${id}@example.test`,
		});
		return id;
	};

	// The handler is driven directly (see the export note in the route): the
	// signature-verification leg is Next's request scope, which a test cannot
	// supply, and that leg is Stripe's own verified code path. What this test
	// proves is the handler's application of the snapshot.
	const post = (account: Stripe.Account, eventId: string) =>
		handleAccountUpdated(account, eventId, false);

	const row = (accountId: string) =>
		db.query.connectedAccounts.findFirst({
			where: eq(connectedAccounts.stripeAccountId, accountId),
		});

	try {
		await t.test(
			"a full snapshot makes the account sellable, and a replay is a no-op",
			async () => {
				const creatorId = await newCreator();
				const accountId = `acct_t075_${crypto.randomUUID()}`;
				await db.insert(connectedAccounts).values({
					userId: creatorId,
					stripeAccountId: accountId,
					onboardingMode: "connected",
					authorizedViaOauth: true,
					status: "pending",
					chargesEnabled: false,
					payoutsEnabled: false,
					detailsSubmitted: false,
					requirementsCurrentlyDue: [],
				});

				const snapshot = accountSnapshot({
					id: accountId,
					charges_enabled: true,
					payouts_enabled: true,
					capabilities: { card_payments: "active" },
				});
				const first = await post(snapshot, `evt_t075_first_${accountId}`);
				assert.equal(first.status, 200);

				let account = await row(accountId);
				assert.ok(account);
				assert.equal(
					account.status,
					"active",
					"a ready account becomes active",
				);
				assert.equal(account.chargesEnabled, true);
				assert.equal(account.payoutsEnabled, true);
				assert.equal(account.country, "US");
				assert.equal(account.defaultCurrency, "usd");
				const firstSync = account.lastSyncedAt?.getTime() ?? 0;

				// A replayed event carries the same snapshot: the state must not
				// change, and the handler must not error.
				const replay = await post(snapshot, `evt_t075_replay_${accountId}`);
				assert.equal(replay.status, 200);
				account = await row(accountId);
				assert.ok(account);
				assert.equal(
					account.status,
					"active",
					"a replay does not change state",
				);
				assert.equal(account.chargesEnabled, true);
				assert.ok(
					(account.lastSyncedAt?.getTime() ?? 0) >= firstSync,
					"the replay still stamps lastSyncedAt",
				);
			},
		);

		await t.test("an unknown account is ignored with 200", async () => {
			const snapshot = accountSnapshot({
				id: `acct_t075_unknown_${crypto.randomUUID()}`,
				charges_enabled: true,
			});
			const response = await post(
				snapshot,
				`evt_t075_unknown_${crypto.randomUUID()}`,
			);
			assert.equal(response.status, 200, "an unknown account must not error");
		});

		await t.test(
			"charges_enabled without card_payments is not sellable",
			async () => {
				const creatorId = await newCreator();
				const accountId = `acct_t075_nocap_${crypto.randomUUID()}`;
				await db.insert(connectedAccounts).values({
					userId: creatorId,
					stripeAccountId: accountId,
					onboardingMode: "connected",
					authorizedViaOauth: true,
					status: "pending",
					chargesEnabled: false,
					payoutsEnabled: false,
					detailsSubmitted: false,
					requirementsCurrentlyDue: [],
				});
				// The aggregate flag says enabled, but the card_payments capability
				// is not active: the account must not become sellable.
				const snapshot = accountSnapshot({
					id: accountId,
					charges_enabled: true,
					payouts_enabled: true,
					capabilities: { card_payments: "pending" },
				});
				const response = await post(snapshot, `evt_t075_nocap_${accountId}`);
				assert.equal(response.status, 200);
				const account = await row(accountId);
				assert.ok(account);
				assert.notEqual(
					account.status,
					"active",
					"charges_enabled alone must not make the account sellable",
				);
			},
		);

		await t.test("a Stripe disable reason restricts the account", async () => {
			const creatorId = await newCreator();
			const accountId = `acct_t075_restricted_${crypto.randomUUID()}`;
			await db.insert(connectedAccounts).values({
				userId: creatorId,
				stripeAccountId: accountId,
				onboardingMode: "connected",
				authorizedViaOauth: true,
				status: "active",
				chargesEnabled: true,
				payoutsEnabled: true,
				detailsSubmitted: true,
				requirementsCurrentlyDue: [],
			});
			const snapshot = accountSnapshot({
				id: accountId,
				charges_enabled: true,
				payouts_enabled: true,
				capabilities: { card_payments: "active" },
				requirements: {
					currently_due: ["company.address"],
					disabled_reason: "rejected.fraud",
				} as Stripe.Account["requirements"],
			});
			const response = await post(snapshot, `evt_t075_restricted_${accountId}`);
			assert.equal(response.status, 200);
			const account = await row(accountId);
			assert.ok(account);
			assert.equal(
				account.status,
				"restricted",
				"a disable reason restricts even a capabilities-active account",
			);
			assert.equal(account.requirementsDisabledReason, "rejected.fraud");
		});

		await t.test(
			"an account with no local row is ignored, not created",
			async () => {
				// The handler's unknown-account path: a snapshot for an account this
				// deployment has never seen must be a 200 no-op, never an insert.
				const snapshot = accountSnapshot({
					id: `acct_t075_orphan_${crypto.randomUUID()}`,
					charges_enabled: true,
				});
				const response = await post(
					snapshot,
					`evt_t075_orphan_${crypto.randomUUID()}`,
				);
				assert.equal(response.status, 200);
				const count = await db.$count(
					connectedAccounts,
					eq(connectedAccounts.stripeAccountId, snapshot.id),
				);
				assert.equal(count, 0, "an unknown account must not be created");
			},
		);
	} finally {
		for (const id of creatorIds) {
			await db
				.delete(connectedAccounts)
				.where(eq(connectedAccounts.userId, id));
			await db.delete(user).where(eq(user.id, id));
		}
	}
});
