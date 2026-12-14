# Refunds and disputes (T076/LS012)

What happens to a creator's credits when money flows backwards, and why. This is
the policy record for `lib/services/refunds.ts`; the code owns the mechanics, this
owns the reasoning.

## The two directions, and why they are not the same

- **A refund** is money the creator (or Stripe, on the creator's behalf) returned.
  The purchase's **remaining unspent units** are revoked; consumed units stay
  consumed; the balance never goes negative and never represents fictional debt.
- **A dispute** is money taken back **by the bank**, not returned by the creator.
  The creator may **win** the chargeback. So a dispute does **not** revoke
  credits by default: revoking on creation would punish a creator for a loss they
  can contest. The dispute is recorded for audit, the spendable units stay
  spendable, and the creator resolves it.

## What a refund does (`applyPaymentRefund`)

- Idempotent on `(stripe account, refund id)`: a duplicated event is
  `already_recorded`, and the **unique index** on that pair is the backstop that
  holds even when two deliveries race (the app-level check is a read-then-write
  two concurrent transactions can both pass; the index makes the second insert
  lose). Proved by the concurrent-duplicate case in
  `lib/refunds.integration.test.ts`.
- Revokes **only the refunded purchase's** remaining units. Grants are locked
  (`for update`) inside the same transaction as the financial update, so a refund
  racing consumption cannot overspend or resurrect units. Zero-remaining grants
  (spent or expired) are skipped, so history stays truthful.
- **Partial refunds move money, not guessed credits.** They set
  `requiresAdjustment` and convert **no** units: turning refunded money into
  credits is the creator's explicit decision, never the service's guess.
- Reaching the full paid amount through several refunds applies the full rule
  **exactly once**, because the transition is computed from stored totals.
- A refund that arrives **before fulfillment** marks the receipt refunded, which
  permanently closes the grant path (a later fulfillment requires `pending`).
- The balance change is emitted as a `credits.changed` webhook **after commit**:
  a failed notification never unwinds money.

## What a dispute does (`applyPaymentDispute`)

- Records the dispute on the owning account and receipt (never inventing a receipt
  from partial data), idempotent on `(stripe account, dispute id)`.
- **Revokes no credits.** An open dispute creates no debt and restricts nothing;
  it is visible (`status: open`) and the creator resolves it.
- A closure that **returned the funds** (`charge.dispute.closed` with the dispute
  lost/warning-closed) routes through the **refund path**, which does revoke the
  remaining unspent units — that is a real money return, unlike the dispute
  itself. A closure the creator **won** marks the dispute resolved and changes
  nothing else.
- The dispute row is **append-only**: an audit fact, never edited in place. Only
  `status`/`resolvedAt` change on resolution.

## Why no auto-revoke on dispute creation

It would be the wrong default in the common case. A dispute is an allegation, not
a verdict; the creator can submit evidence and win. Auto-revoking spendable units
on creation means every fraudulent-charge allegation instantly costs the creator
their inventory, and winning the dispute later does not obviously restore it (the
units may have been spent in the meantime). The conservative default — record,
don't revoke, let a funds-returning closure do the revoking through the refund
path — is correct for both outcomes: a won dispute costs the creator nothing, and
a lost one is handled by the refund path exactly once. If a founder later decides
disputes should auto-revoke, `applyPaymentDispute` is the single place that
changes.

## Consumed-credit debt and restriction

There is **no negative balance and no fictional debt**. A refund never drives the
balance below zero (consumed units are not restored to be revoked), and an open
dispute restricts nothing. The `credit_grants` ledger is the source of truth
(T066); these services only ever move `remaining` on grants belonging to the
refunded/disputed purchase, inside a locked transaction.

## Teacher-visible resolution and audit

- The `disputes` row (account, receipt, amount, currency, reason, status,
  timestamps) is the audit record; `refunds` rows carry `revokedCredits`.
- `requiresAdjustment` is the seam where a future "convert refunded money to
  credits" creator action would land; it is deliberately wired to nothing
  automatic.
- A resolution dashboard is a separate surface with its own handoff; this service
  makes the state visible in the data and here, which is what "teacher-visible
  resolution and audit" minimally requires without inventing an admin screen.

## Where this is enforced

- `lib/services/refunds.ts` — `applyPaymentRefund`, `applyPaymentDispute`,
  `resolvePaymentDispute` (integration-tested, 14 cases).
- `app/api/webhooks/stripe/route.ts` — `charge.refunded`, `charge.dispute.created`,
  `charge.dispute.closed`.
- `drizzle/0028_disputes.sql` — the append-only `disputes` table.