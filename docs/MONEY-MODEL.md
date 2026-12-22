# The money model (T075/LS011)

What liteSubs supports for taking money and paying creators, stated explicitly
so nobody has to infer it from code. This is the record D018 (Plannerie
`plans/DECISIONS.md`) decided; it is written here because this is the repo where
a creator or integrator looks.

## One provider: Stripe Connect

**Stripe Connect is the single supported seller-payout provider.** A creator
sells on their own connected Stripe account; the money lands in their Stripe
balance and Stripe pays them out. liteSubs is paid for by the creator's Premium
subscription (`docs/REFOCUS.md`), never by a cut of their sales.

There is **no provider menu, no plugin system, and no second ledger.** A second
fiat provider is added only when a real, named cohort cannot complete Connect
onboarding (Plannerie T131), and that decision comes with its own seam design —
not a generic abstraction written before the money model is chosen. PayPal splits
at order time, Checkout.com at sub-entity level, Stripe at charge or transfer
time; abstracting before that choice leaks all three shapes into the ledger.

**x402 / stablecoin settlement is not a payout provider.** It is an agent-facing
purchase rail; if ever built it emits the same normalized purchase event into the
same unique-effect claim and the same ledger as a card checkout. Wallet-payout
and wallet-customer paths are not authorised.

## What "supported countries and currencies" means here

liteSubs does **not** impose its own country or currency matrix. Stripe reports
each connected account's `country` and `default_currency`, and liteSubs stores
both; the payments setup displays the account's country, and a plan sells in the
currency of its published Stripe Price. The actual supported countries and
currencies are **whatever Stripe supports for the creator's account** — which is
why creator-facing copy must state the account's own country/currency rather
than implying universal availability.

This is a deliberate limit, not an oversight: a platform-level matrix would be a
second source of truth that can disagree with Stripe, and D018 did not make that
decision. If a coverage gap ever blocks a named cohort, T131 measures it and the
money-model decision lands here first — not in code.

## Restricted, disabled, and not-ready accounts

Readiness is derived from Stripe's reported capabilities on every sale
(`lib/connect-readiness.ts`, applied by the `account.updated` webhook):

- **A sale needs `charges_enabled` AND the `card_payments` capability active AND
  no Stripe `disabled_reason`.** The aggregate `charges_enabled` flag alone is
  not enough; a direct charge specifically needs `card_payments`.
- A `rejected.*` or `under_review` disable reason **blocks sales even when a
  stale snapshot says enabled** — Stripe's reason is the strongest signal.
- An account that can take payments but cannot pay out yet is a **warning state
  (`restricted`), not a hard block**: selling is allowed, payout is not yet.
- A creator who is not ready gets `PAYMENTS_NOT_READY` at checkout. There is no
  silent degradation and no queued-then-charged-later path.

## No custodial balance, no manual payout promise

**liteSubs holds no custodial balance and makes no manual payout promise.** The
creator's money is in their Stripe balance; Stripe pays them on Stripe's
schedule and policy. liteSubs never holds funds, never promises a payout date,
and never intervenes in a payout. Any future move toward holding or promising
payouts is a legal/ops decision with its own approval, not a code change.

## Where this is enforced

- `lib/connect-readiness.ts` — the derivation (unit-tested).
- `app/api/webhooks/stripe/route.ts` `handleAccountUpdated` — applies Stripe's
  full snapshot (integration-tested in
  `lib/connect-webhook.integration.test.ts`: replay-safe, unknown-account-safe,
  capability-required, disable-reason-restricting). A delayed out-of-order
  snapshot is applied as-is and can regress the stored state; Stripe does not
  reliably provide an event revision to order against, so this is a recorded
  limit (`plans/075-connect-hardening.md`), not a promised never-regress
  guarantee.
- `lib/services/purchase.ts` / `startSubscription` — refuse `PAYMENTS_NOT_READY`
  and `ACCOUNT_MISMATCH` before any provider call.