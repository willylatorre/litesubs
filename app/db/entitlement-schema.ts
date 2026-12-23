import { relations } from "drizzle-orm";
import {
	bigint,
	boolean,
	index,
	integer,
	pgEnum,
	pgTable,
	text,
	timestamp,
} from "drizzle-orm/pg-core";
import { user } from "./auth-schema";

/**
 * What a creator has paid for.
 *
 * Two tiers only. `free` is the default and needs no row; `premium` is backed
 * by a row in `litesub_subscription`.
 */
export const creatorTierEnum = pgEnum("creator_tier", ["free", "premium"]);

/** How many plans a tier may own. `null` means unlimited. */
export const FREE_PLAN_LIMIT = 2;

/**
 * liteSubs' own billing — the creator paying liteSubs.
 *
 * **This is not `subscriptions`.** That table is a creator's customer paying the
 * creator for credits, charged as a direct charge on the creator's connected
 * Stripe account. This one is the platform being paid on its *own* account, and
 * it is the only charge in the product that has no `event.account`.
 *
 * The physical table is `litesub_subscription` so the two are distinguishable at
 * a glance in psql and in Stripe logs. The Dart/TS export is `subscription`
 * because `@better-auth/stripe` looks its model up by that key — the adapter
 * resolves the export to the table object and reads the physical name from
 * `pgTable(...)`, so the alias costs no configuration.
 *
 * The columns are the plugin's declared schema, not a shape of our choosing.
 * Changing one is changing the plugin's contract, not a taste decision.
 */
export const subscription = pgTable(
	"litesub_subscription",
	{
		id: text("id").primaryKey(),
		/** The plugin's plan name; `premium` is the only one we configure. */
		plan: text("plan").notNull(),
		/** The creator this belongs to. The plugin defaults it to `user.id`. */
		referenceId: text("reference_id")
			.notNull()
			.unique()
			.references(() => user.id, { onDelete: "cascade" }),
		stripeCustomerId: text("stripe_customer_id"),
		stripeSubscriptionId: text("stripe_subscription_id").unique(),
		status: text("status").default("incomplete").notNull(),
		periodStart: timestamp("period_start", { withTimezone: true }),
		/**
		 * Stripe's *current* billing period end. It is **not** what the creator has
		 * paid for: Stripe advances it when a renewal period starts, before the
		 * invoice is paid, and leaves it advanced when that invoice then fails.
		 * Entitlement therefore reads `paidThroughAt`, never this column.
		 */
		periodEnd: timestamp("period_end", { withTimezone: true }),
		/**
		 * The end of the latest invoice that was actually paid. Monotonic: it only
		 * moves forward, so a failed renewal, a retry, and an out-of-order
		 * delivery all leave the last genuinely paid boundary intact.
		 *
		 * `null` means "no period is provably paid". `paidThroughCheckedAt` says
		 * whether that was ever checked — see the comment there.
		 */
		paidThroughAt: timestamp("paid_through_at", { withTimezone: true }),
		/**
		 * When `paidThroughAt` was last resolved from Stripe's invoice history.
		 *
		 * A null boundary plus a null/old timestamp means "we have not looked";
		 * a null boundary plus a recent timestamp means "we looked, nothing was
		 * paid". Without this, a creator whose checkout was abandoned has a null
		 * boundary forever and every dashboard load calls Stripe to re-learn that.
		 */
		paidThroughCheckedAt: timestamp("paid_through_checked_at", {
			withTimezone: true,
		}),
		trialStart: timestamp("trial_start", { withTimezone: true }),
		trialEnd: timestamp("trial_end", { withTimezone: true }),
		cancelAtPeriodEnd: boolean("cancel_at_period_end").default(false),
		cancelAt: timestamp("cancel_at", { withTimezone: true }),
		canceledAt: timestamp("canceled_at", { withTimezone: true }),
		endedAt: timestamp("ended_at", { withTimezone: true }),
		seats: integer("seats"),
		billingInterval: text("billing_interval"),
		stripeScheduleId: text("stripe_schedule_id"),
		createdAt: timestamp("created_at", { withTimezone: true }).defaultNow(),
		updatedAt: timestamp("updated_at", { withTimezone: true }).$onUpdate(
			() => new Date(),
		),
	},
	(table) => [
		index("litesub_subscription_reference_idx").on(table.referenceId),
		index("litesub_subscription_customer_idx").on(table.stripeCustomerId),
	],
);

export const subscriptionRelations = relations(subscription, ({ one }) => ({
	creator: one(user, {
		fields: [subscription.referenceId],
		references: [user.id],
	}),
}));

/**
 * A platform-sponsored Premium grant.
 *
 * A platform that sells its own paid plan may include liteSubs Premium in it:
 * when its subscriber is active the platform turns sponsorship on for that
 * creator, and when the subscription lapses it turns it off. The row is keyed
 * by the creator and carries the platform's own name as `source` — this is a
 * general contract, not a branch on one caller.
 *
 * Deliberately **separate from `litesub_subscription`**: that row is owned by
 * `@better-auth/stripe` and mirrors what the creator was billed by Stripe.
 * Writing a sponsored grant there would put a fake Stripe subscription into
 * billing state and could be overwritten by the plugin's next webhook.
 * Entitlement is the OR of the two sources, decided in one place
 * (`lib/services/entitlements.ts`).
 */
export const creatorSponsorship = pgTable(
	"creator_sponsorship",
	{
		creatorId: text("creator_id")
			.primaryKey()
			.references(() => user.id, { onDelete: "cascade" }),
		/** Who sponsors this creator, e.g. the platform's own name. */
		source: text("source").notNull(),
		/** A revoke keeps the row as history; only `active` grants Premium. */
		active: boolean("active").default(true).notNull(),
		/**
		 * T077 — monotonic entitlement revision supplied by the platform.
		 * Lower revisions are stale and refused; equal + identical is idempotent.
		 */
		revision: bigint("revision", { mode: "number" }).default(0).notNull(),
		/** Optional paid-period boundary; an active row past this instant grants nothing. */
		expiresAt: timestamp("expires_at", { withTimezone: true }),
		updatedAt: timestamp("updated_at", { withTimezone: true })
			.defaultNow()
			.$onUpdate(() => new Date())
			.notNull(),
	},
	(table) => [index("creator_sponsorship_active_idx").on(table.active)],
);

export const creatorSponsorshipRelations = relations(
	creatorSponsorship,
	({ one }) => ({
		creator: one(user, {
			fields: [creatorSponsorship.creatorId],
			references: [user.id],
		}),
	}),
);
