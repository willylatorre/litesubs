# T073 / LS009 — Enable compatible prepaid-pack checkout (headless)

Status: planned 2026-12-14 against Litesubs `148d0f1` (main, post-T071 merge). LS repo · H3 · P1 · size M.
Depends on T066 (DONE, `286c686`), T068 (DONE, `42d3285`), T069 (**REJECTED**, D066 — the "link" it needed is the T201 key-paste connection, which exists). Unblocks T074, T076, T078, T080 and the prepaid-business packet.

Plannerie-side ledger row: `plans/TRACKING.md` §J. This handoff is committed in the Litesubs repo on branch `task/T073-headless-checkout`.

## Why this matters

T073 asks for **headless** product/checkout links: a platform (Plannerie) must be able to start a prepaid-pack checkout through the API, with trusted creator/product/price metadata, idempotency, and safe callback URLs. Today checkout exists **only as dashboard server actions** — `createCheckoutSession` requires a browser session (`app/actions/stripe.ts:25-28`), and `createCustomerCheckout` is teacher-generated. There is **no `/api/v1` checkout route**: `grep 'case "POST' app/api/v1/[...resource]/route.ts` shows no checkout/purchase group. So a platform cannot buy a pack headlessly at all. This is the one rung of the chain with a **real, additive gap** (unlike T067/T071/T072, which were prove-existing tasks).

The acceptance's proof is explicit: "sandbox checkout contract and price/tenant/tampering guards; **no actual charge**." The repo's `.env` carries a **test-mode** Stripe key (`sk_test_…`, verified by prefix only), and `startPurchase` takes an injectable `PurchaseStripeAdapter` (`lib/services/purchase.ts:50-67`) — so the new route can be built and proved against a **stub adapter** with zero live Stripe calls, and the real-adapter path is exercised only in the existing purchase integration suite which already runs against the test key.

## Current state (verified against `148d0f1`)

- `startPurchase(principal, {planId, userId}, adapter?)` (`lib/services/purchase.ts:201`): requires `customers:write`; resolves the **published** plan (draft/unpublished/superseded refused via `resolvePublishedPlan`); refuses unprovisioned plans (`PLAN_NOT_PROVISIONED`), unready creators (`PAYMENTS_NOT_READY`), and account mismatch (`ACCOUNT_MISMATCH`); T124 rate-limit + creator-active guard before the first provider call; creates/looks up the connected customer; inserts a `payments` row (`status: pending`); creates the Checkout Session with `idempotencyKey: litesubs:checkout:${payment.id}`; on failure marks the payment `failed` and throws `CHECKOUT_UNAVAILABLE`. **Prices come from the stored published terms (`terms.price`, `terms.currency`, `terms.stripePriceId`) — never from the request.** Success/cancel URLs are server-built from `appUrl()` (`lib/services/purchase.ts:311-312`), not caller-supplied.
- `createDirectCheckoutSession` (`lib/stripe-direct-charges.ts`): direct-charge Checkout on the connected account; no platform fee; `stripeAccount` scoping; idempotency key forwarded.
- Dashboard path: `createCheckoutSession(planId)` requires a session and calls `startPurchase(sessionPrincipal(...))`.
- `/api/v1` has **no** checkout group (verified: the `case` arms list has no `checkout`/`purchase`).
- Existing purchase proofs: `lib/purchase.integration.test.ts`, `lib/integration-contract.integration.test.ts` (unclaimed-customer debit), `lib/concurrency.integration.test.ts` (grant-once).
- T068's contract artifact describes the current surface; a new endpoint must be added to `lib/contract.ts` and the artifact regenerated.

## Scope

In (Litesubs repo):

- `lib/services/purchase.ts` — add a **headless purchase entry** that a platform credential can call: `startHeadlessPurchase(principal, {planId, customerId?, customerEmail?, successUrl?, cancelUrl?}, adapter?)`. It reuses `startPurchase`'s guards entirely (no duplicated checks) and differs only in (a) the buyer is resolved from a **customer reference** (an existing liteSubs user id, or an email that provisions/links per the existing `provisionCustomer` rules) instead of a browser session user, and (b) the callback URLs are **validated against an allowlist** (same-origin `appUrl()` hosts plus an explicitly configured set) instead of being server-defaulted. No new business rules; the money path stays `startPurchase`.
- `app/api/v1/[...resource]/route.ts` — add `POST /api/v1/checkouts` (scope `customers:write`), body `{planId, customerId?|customerEmail?, returnUrl?}` → `{checkoutUrl, paymentId}`. Mutations here require the idempotency convention T068 established; the payment row's id is the idempotency anchor (same as `startPurchase`).
- `lib/contract.ts` + regenerated `contract/` — describe the new endpoint; `lib/contract.test.ts` must stay green (group coverage).
- `lib/headless-checkout.integration.test.ts` (new) — the acceptance's proof, against a **stub adapter** (no live Stripe): inactive/unpublished plan refused; price/tenant tampering refused (a request cannot change price, currency, or creator); callback-URL allowlist refuses an off-host return; idempotency (same key → same payment/session); an unclaimed customer can be the buyer (Gap C); dashboard sales path unchanged.
- `docs/INTEGRATION.md` — the headless checkout section: endpoint, scopes, buyer resolution, callback allowlist, idempotency, and the honest guest-versus-login statement (a buyer with no liteSubs account is provisioned unclaimed per the existing rules; the learner still pays through Stripe-hosted checkout — no new login friction is invented).
- `CHANGELOG.md`, `plans/073-headless-checkout.md` (this file).

Out (must not touch):

- `startPurchase`'s existing guards, the `payments`/`credit_grants` schema, the Stripe webhook grant path (T066's territory), `lib/stripe-direct-charges.ts` (the adapter is injected, not changed).
- Recurring/subscription checkout (T074's territory) — this task is one-time packs only.
- The dashboard server actions — they keep working; the headless route is additive.
- Any live Stripe call in tests. The stub adapter is the proof boundary; the real-adapter path is already covered by the existing purchase integration suite.
- Plannerie repo code.

## Commands (verified to exist at `148d0f1`)

| Command | Expected |
| --- | --- |
| `npm test` (offline) | all unit suites pass; DB suites skip |
| `MCP_TEST_DATABASE_URL=… npx tsx --import ./scripts/verify-targets.mts --test lib/headless-checkout.integration.test.ts lib/purchase.integration.test.ts lib/integration-contract.integration.test.ts` | checkout + purchase suites pass on a disposable DB, **no live charge** (stub adapter for the new suite) |
| `npx tsx scripts/emit-contract.mts` + `lib/contract.test.ts` | contract 7/7, artifact includes the new endpoint |
| `npx tsc --noEmit` | clean |
| `npm run check` | baseline **185 errors / 18 warnings / 2 infos**; new files clean |

## Steps

1. **Drift check:** `git diff --stat 148d0f1..HEAD -- lib/services/purchase.ts "app/api/v1/[...resource]/route.ts" lib/stripe-direct-charges.ts lib/contract.ts` — expect empty.
2. Build `startHeadlessPurchase` reusing `startPurchase` (extract the shared body if needed **without changing its behavior**; the existing dashboard call must be provably unchanged — run `lib/purchase.integration.test.ts` before and after).
3. Add the route + contract entry; regenerate the artifact.
4. Write the proof suite against the stub adapter; include the tampering guards (a body that tries to set price/currency/creator is ignored — the stored terms win) and the callback allowlist.
5. Mutation-check at least one guard (e.g. remove the allowlist check and confirm the off-host case fails).
6. Docs + changelog; commits in the repo's lowercase conventional style.
7. Plannerie ledger: T073 row → REVIEW + session log. Do not push/merge unless asked.

## Test plan

The new suite drives the real `/api/v1` handler with a machine credential (the T067/T072 path) and a **stub** `PurchaseStripeAdapter`, so no Stripe object is created and no charge can occur. The real-adapter behavior is owned by the existing purchase integration suite, which is re-run to prove the dashboard path is unchanged.

## Done criteria (machine-checkable)

- `POST /api/v1/checkouts` exists, scope-gated, and returns a checkout URL + payment id.
- Unpublished/inactive plan refused; price/currency/creator not caller-influenced (stored terms win); callback URLs validated against the allowlist; idempotent per payment.
- The dashboard purchase path is unchanged (`lib/purchase.integration.test.ts` green before and after).
- Contract artifact includes the endpoint; `lib/contract.test.ts` 7/7.
- No live Stripe call in the new suite (stub adapter); `tsc` clean; `npm run check` at baseline.
- No diff outside in-scope files.

## STOP conditions

- The stub-adapter proof cannot cover a required guard honestly — record the gap instead of reaching for a live key.
- Pressure to also build recurring checkout, change the grant path, or alter `startPurchase`'s guards — those are T074/T066 territory.
- The drift check contradicts the Current state section.
- The callback allowlist cannot be defined without a product decision about which hosts are trusted — propose the same-origin default and record the decision point rather than accepting arbitrary URLs.

## Maintenance notes

- T074 (recurring) extends this seam with the subscription adapter; T080 pins the contract; the allowlist config is the knob a second return-host would need.
- The idempotency anchor is the `payments` row id; if T068's contract changes the idempotency convention, this endpoint follows it.
- The guest-versus-login statement in the docs is the honest answer to the acceptance's "determine guest-versus-Litesubs customer login friction": a buyer with no account is provisioned unclaimed (existing rules), pays through Stripe-hosted checkout, and claims later — no friction is invented, and none is hidden.

## Deviations recorded up front

- **The headless route is additive; the dashboard path is not changed.** The acceptance says "existing dashboard sales remain functional," which is a regression constraint, not a refactor invitation.
- **Callback URLs use a same-origin + configured allowlist, not arbitrary caller URLs.** Arbitrary return URLs are an open-redirect/phishing surface on a money path; the allowlist is the minimum safe default and the decision point is recorded.
- **No live Stripe call anywhere in the new proof.** The acceptance says "no actual charge," and the repo's test key plus the injectable adapter make a zero-call proof possible and preferable.