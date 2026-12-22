# T074 / LS010 — Recurring lesson-pack grants: prove what shipped, close the real delta

Status: implemented and merged in Litesubs `main` (`d3a8d0e`, 2026-12-15); independent acceptance review 2026-12-22 found no behavioral defect and corrected the D073 reference and signature-test wording on `task/T074-review`. LS repo · H3 · P1 · size L→**S** (the audit below shrinks it). Depends on T066 (DONE), T073 (DONE, accepted by the operator 2026-12-15). Unblocks T079's dependency chain at this rung.

Plannerie-side ledger row: `plans/TRACKING.md` §J. This handoff is committed in the Litesubs repo on branch `task/T074-recurring-grants`.

## Why this task exists, and what the audit found

The ledger row reads "TODO — implement recurring lesson-pack grants." **The premise is mostly stale** — the same pattern as T067/T071/T072/T073's prove-existing runs. Reading the shipped code against every acceptance clause first, most of the lifecycle already exists and is already tested:

| Acceptance clause (BACKLOG §J / LITESUBS LS010) | State at `7372734` | Evidence |
| --- | --- | --- |
| Billing interval / credit grant | **Shipped** | `startSubscription` (`lib/services/purchase.ts:528`) — monthly-only, `UNSUPPORTED_BILLING_MODE` otherwise; first grant from the verified paid invoice |
| Renewal grants once per paid period | **Shipped + concurrency-proved** | `fulfillSubscriptionInvoice` (`lib/services/purchase.ts:783`): subscription row `for update` + partial unique index on `subscriptionInvoices` + `grantCredits` duplicate → rollback. Proof: `lib/concurrency.integration.test.ts:417` "concurrent duplicate delivery of one paid invoice grants exactly once" |
| No credits for failed/unpaid invoice | **Shipped + tested** | `markSubscriptionInvoiceFailed` never moves `paidThroughAt`; `lib/subscriptions.integration.test.ts` asserts balance stays 12 through a failed renewal and `status` → `past_due` |
| Cancel / dunning | **Shipped** | `updateCustomerSubscriptionCancellation` with an advisory lock (cancel-at-period-end + resume, `lib/services/subscriptions.ts:58`); `invoice.payment_failed` → overdue; dunning retries are Stripe-side and idempotent locally |
| Rollover / expiry decisions | **Chosen in code, not recorded as a decision** | Non-rolling allowance, `expiresAt = periodEnd` (`purchase.ts` grant call); the paid-through boundary uses `paidThroughAt`, measured 2026-11-23 because Stripe advances `period_end` at renewal *start* (`docs/PLATFORM-BILLING.md`) |
| Upgrade / proration | **Deliberately impossible today** | Plan versions are immutable ("replacing its terms is a later publication slice's job", `lib/services/plans.ts:288`) and the webhook **rejects** any proration line (`app/api/webhooks/stripe/route.ts:284`, `parent.subscription_item_details.proration` filter) |
| Pack credit state ≠ Stripe status alone | **Shipped** | `lib/subscription-state.ts` derives display state from `status` + `paidThroughAt`, not raw Stripe status |
| Period history | **Shipped** | `subscriptionInvoices` records every invoice — granted or not — with amounts, period, `creditedAt`, and the PaymentIntent id for refund linkage |
| Duplicate/out-of-order invoices converge independently of frontend | **Shipped + tested** | `subscriptions.integration.test.ts`: out-of-order/delayed invoice recorded financially, grants 0, cannot reopen a period or move the boundary backwards |
| Signed sandbox period/retry/order fixtures | **Gap — the real work** | Every proof above drives service functions with stub adapters. `lib/connect-webhook.integration.test.ts` proves the *technique* (craft an event, sign with HMAC, drive the handler), but **no suite drives the invoice webhook path end-to-end with a signed event**, and `handleInvoicePaid`/`handleInvoicePaymentFailed`/`handleSubscriptionLifecycle` are **not exported** from the route (`route.ts:328/368/400` are module-private; only `handleAccountUpdated`, `handleChargeRefunded`, dispute handlers, and `POST` are exported) |

**Operator decisions taken 2026-12-15 (recorded here so the implementer does not re-litigate):**

1. **Upgrade/proration is rejected for v1.** With 0 users, immutable plan versions make it a publication-slice feature, not a grants feature. Record as a decision (Plannerie `DECISIONS.md`, next free id) rather than build it.
2. **The rollover/grace policy is ratified as-is**: no rollover, credit expires at period end, grace is Stripe's own retry schedule, `paidThroughAt` is the entitlement boundary. Codify in this decision record; no code change.

So T074 is **not** "implement recurring grants." It is: export the invoice handlers, prove them through signed events, record the two decisions, and reconcile the row honestly.

## Current state (verified against `7372734`)

- Webhook route: `app/api/webhooks/stripe/route.ts` — `POST` verifies `stripe-signature` via `constructEvent` (`:801-814`), then dispatches `invoice.paid`, `invoice.payment_failed`/`invoice.payment_action_required`, `customer.subscription.updated/deleted`, `charge.refunded`, etc. (`:835-860`).
- `subscriptionInvoiceContext` (`:215`) is the validation seam: billing-reason allowlist, `parent.subscription_details.metadata.subscriptionId` lookup, account/mode/customer/creator checks, **exactly one** matching immutable-price line, proration lines filtered out, period and currency validation.
- `fulfillSubscriptionInvoice` / `markSubscriptionInvoiceFailed` (`lib/services/purchase.ts:783/1015`) hold the money logic; the audit table above cites their guards.
- Test harness precedent: `lib/connect-webhook.integration.test.ts:33-90` — test webhook secret, `sk_test_` placeholder, dynamically imports the route's exported handler, drives it directly. It documents *why* the handler is driven directly rather than through `POST`: Next's request-scope signature leg cannot be supplied in a test, and that leg is Stripe's own verified code. **But** `signPayload`-style HMAC signing of a crafted `Stripe.Event` with a `whsec_` secret exercises `constructEvent` for real if driven through `POST` with a `Request` — this is the one thing the new suite can add over the T075 technique: proof that the **signature leg and dispatch** work, not just the handler.
- Test gating: `skip: !process.env.MCP_TEST_DATABASE_URL`, and `DATABASE_URL` must equal it (`docs/MCP.md:525-545`). No live Stripe call anywhere: the repo's key is test-mode and the new suite signs locally.
- Contract: T080's pin and `lib/contract.ts` describe the HTTP surface; **webhook event handling is not part of the pinned REST contract**, so no contract regeneration is needed unless the suite reveals a contract-affecting change (it should not).

## Scope

In (Litesubs repo):

- `app/api/webhooks/stripe/route.ts` — export `handleInvoicePaid`, `handleInvoicePaymentFailed`, `handleSubscriptionLifecycle` (export-only change; no logic edit). If driving through `POST` proves awkward under the test harness for a documented reason (e.g. `headers()` request scope), fall back to driving the exported handlers directly **and** add one `POST`-level case with a real `Request` + signed header proving `constructEvent` acceptance and rejection (bad signature → 400) — that single case is the signature-leg proof.
- `lib/webhook-invoice.integration.test.ts` (new) — the acceptance's proof, on a disposable DB, reusing `subscriptions.integration.test.ts`'s fixture shape (creator + buyer + connected account + published monthly plan + pending subscription):
  1. Signed `invoice.paid` (`subscription_cycle`) → grant lands once, `paidThroughAt` advances, balance +N.
  2. **Same event redelivered** (same `event.id`, fresh timestamp) → `already_fulfilled`, no second grant. *(Stripe really does redeliver; this is the acceptance's "replay … converge".)*
  3. Signed `invoice.payment_failed` → `past_due`, `paidThroughAt` unchanged, balance unchanged.
  4. Late `invoice.paid` for an older period after a newer one → recorded, grants 0, boundary not moved backwards.
  5. Tamper: flip one byte of the signed body → `POST` answers 400 and **nothing** is written.
  6. Unsigned / missing-signature `POST` → 400, nothing written.
  7. A proration-laden invoice (crafted line with `proration: true`) → rejected by the context guard, no grant. *(Proves the upgrade-rejection decision is enforced at the boundary, not just documented.)*
- `docs/INTEGRATION.md` or `docs/PLATFORM-BILLING.md` — a short "renewal lifecycle" section pointing at the proof suite and stating the ratified policy (no rollover, period-end expiry, Stripe-managed retry grace, immutable plan versions ⇒ no mid-period upgrade).
- `CHANGELOG.md`, `plans/074-recurring-grants.md` (this file).

Out (must not touch):

- `fulfillSubscriptionInvoice` / `markSubscriptionInvoiceFailed` / `grantCredits` logic — the audit found no defect; a change here needs its own task.
- The plan-version publication slice (upgrade/proration lives there, per decision 1).
- The existing integration suites — they are re-run, not edited.
- Any live Stripe call, test clock, or dashboard resource. **The Stripe-CLI test-clock renewal run is deferred** pending separate operator authorization; the signed-fixture suite is the offline proof and is what this task delivers.
- Plannerie repo code beyond its ledger row.

## Commands (verified to exist at `7372734`)

| Command | Expected |
| --- | --- |
| `npm test` (offline) | all unit suites pass; DB suites skip |
| `DATABASE_URL=<db> MCP_TEST_DATABASE_URL=<same db> npx tsx --import ./scripts/verify-targets.mts --test lib/webhook-invoice.integration.test.ts` | new suite green on a disposable DB |
| same, plus `lib/subscriptions.integration.test.ts lib/concurrency.integration.test.ts` | existing renewal/concurrency proofs still green (regression) |
| `npx tsc --noEmit` | clean |
| `npm run check` | at baseline |

## Steps

1. **Drift check:** `git diff --stat 7372734..HEAD -- app/api/webhooks/stripe/route.ts lib/services/purchase.ts lib/subscription-state.ts` — expect empty.
2. Export the three handlers (export keyword only); run the existing suites to prove the export changed nothing.
3. Build the fixture + the seven cases above. Sign with `createHmac("sha256", whsec)` over `t=<ts>.<body>` in Stripe's header format (`t=…,v1=…`), mirroring what `constructEvent` expects — verify the format against the installed `stripe` package's `generateTestHeaderString` if present, never from memory.
4. Mutation-prove at least two guards: (a) remove the signature check → case 5 fails; (b) remove the proration filter → case 7 fails. Record the mutations in the handback.
5. Docs + changelog; commits in the repo's lowercase conventional style.
6. Plannerie ledger: T074 row → REVIEW + session log; file the decision record for the two operator decisions (upgrade rejected for v1; policy ratified). Do not push/merge unless asked.

## Test plan

Everything runs against a disposable PostgreSQL database with the baseline applied; no Stripe network call is possible because events are signed locally with a test secret. The `POST`-level cases (5, 6) additionally prove the real `constructEvent` verification path — the one leg no existing suite covers.

## Done criteria (machine-checkable)

- All seven cases green; the two mutations fail exactly their own case.
- Existing renewal/concurrency suites green unchanged.
- `tsc` clean; `npm run check` at baseline; no diff outside in-scope files.
- Decision record filed in Plannerie for upgrade-rejection and policy ratification.
- Ledger row moved with the handback's evidence.

## STOP conditions

- The audit table's claims do not hold on the current tree (re-verify before building on them).
- A case cannot be proved offline honestly (e.g. `constructEvent` rejects the crafted event for a reason that is not a test artifact) — record the gap instead of reaching for a live key or test clock.
- Pressure to change grant logic, add proration, or convert one-time balances — all outside this row.

## Deviations recorded up front

- **The task is smaller than its title.** "Implement recurring grants" became "prove the shipped lifecycle through the signed-webhook boundary and ratify the two open policy questions," because the audit found the implementation already exists and tested. Closing the row on the audit alone would repeat the T099 mistake in reverse; the signed-fixture suite is the part that is genuinely new and cheap.
- **The Stripe test-clock run is deferred, not refused.** It needs operator authorization for test-mode resources; the offline suite covers every acceptance clause except "Stripe's own scheduler fires," which is Stripe's guarantee, not liteSubs' code.

## Independent review (2026-12-22)

Reviewed on Litesubs `main` `c0599c9` (T074 merge `d3a8d0e`). Targeted suites **13/13** on a fresh disposable DB (`litesubs_t074_review_scratch`, migrated then dropped: new webhook suite + `subscriptions` + `concurrency`), offline `npm test` **192 passed / 0 failed / 56 skipped**, `tsc --noEmit` clean, Biome on touched files at the existing baseline, `git diff --check` clean. No live Stripe call.

The signed-event cases pass: grant-once/redelivery, failed invoice, out-of-order older invoice, tampered/forged signature, and proration-only invoice refusal. Two documentation defects were found and fixed on `task/T074-review`: `CHANGELOG.md` and `docs/SUBSCRIPTIONS.md` cited `D068` for the recurring policy decision, but the recorded decision is **D073** (D068 is the `/wifi` dashboard decision); and the test header claimed `POST` itself was driven for signature cases, while the test actually exercises the SDK `constructEvent` directly and drives exported handlers. Route `POST` switch dispatch remains **NOT VERIFIED** because Next's request-scoped `headers()` cannot be supplied in this harness; the switch mapping was inspected.