# T075 / LS011 — Harden creator Connect onboarding and payout status

Status: implemented and merged in Litesubs `main` (`fa6bfc5`, 2026-12-14); independent acceptance review 2026-12-22 found no behavioral defect and corrected the money-model/test wording on `task/T075-review`. LS repo · H3 · P0 · size L.
Depends on T065 (DONE, `ba7dd0e`), T066 (DONE, `286c686`). Unblocks T076, T078, T080 and the prepaid-business packet.

Plannerie-side ledger row: `plans/TRACKING.md` §J. This handoff is committed in the Litesubs repo on branch `task/T075-connect-hardening`.

## Why this matters

T075 is the P0 money-trust task: verify charges/payout enablement, handle restricted accounts and country/currency limits, state an **explicit supported money model**, make webhook transitions monotonic/idempotent, and make **no manual custodial payout promise** without legal/ops approval. Much of the machinery already ships (the stale-premise pattern of this chain), but two acceptance clauses are genuinely unproven and one is undocumented:

1. **`account.updated` has no test.** The webhook handler (`app/api/webhooks/stripe/route.ts:506-545`) applies a full snapshot via `deriveReadiness` and stamps `lastSyncedAt`, but no test exercises it — the acceptance's "webhook transitions monotonic/idempotent" clause is unproven. A replayed or out-of-order `account.updated` must not regress a sellable account or double-apply.
2. **The supported money model is decided but not stated.** D018 (Plannerie DECISIONS.md) decided: Stripe Connect is the single supported seller-payout provider through the H3 pilot; coverage-by-demand (T131), no provider plugin, x402 is not a payout provider. But **nothing in the Litesubs repo states it** — no doc, no creator-facing copy, no integrator doc. The acceptance requires "explicit supported money model," and D018's own consequence says "creator-facing copy must state the actual supported countries/currencies rather than implying universal availability."
3. **Country/currency are tracked but never surfaced.** `connectedAccounts` stores `country` and `defaultCurrency` (synced from Stripe), but no doc or UI states what the money model supports. The honest statement is: Stripe reports the account's country and default currency; liteSubs sells in whatever currency the published plan's Stripe Price carries; there is no platform-level currency support matrix beyond what Stripe's account supports.

## Current state (verified against `d591f4b`)

- `lib/connect-readiness.ts` (87 lines): `deriveReadiness` — `canSell` requires `charges_enabled` **and** `card_payments` active (the aggregate flag alone is not enough) **and** no Stripe `disabled_reason`; status ladder pending/restricted/active/disabled; `requirementsDue`/`disabledReason`/`needsAttention` exposed. **Unit-tested** (`lib/connect-readiness.test.ts`, 7 cases).
- `app/api/webhooks/stripe/route.ts`: `handleAccountUpdated` applies the full snapshot (`deriveReadiness` + country/currency/requirements/`lastSyncedAt`), keyed on `stripeAccountId`, returns 200 for unknown accounts (no leak), logs with eventId. **No test.**
- `lib/services/connect.ts`: `getPaymentReadiness` reads the row and re-derives readiness (never trusts a stale "sellable"); `PAYMENTS_NOT_READY` / `ACCOUNT_MISMATCH` guards in `startPurchase`/`startSubscription` (T073 re-ran these green).
- `connectedAccounts` schema: `status` enum (pending/active/restricted/disabled), `chargesEnabled`, `payoutsEnabled`, `cardPaymentsStatus`, `detailsSubmitted`, `country`, `defaultCurrency`, `requirementsCurrentlyDue`, `requirementsDisabledReason`, `lastSyncedAt`.
- D018 (Plannerie DECISIONS.md): money model decided — Stripe Connect only, coverage-by-demand, no plugin, x402 not a payout provider. **Not reflected anywhere in this repo.**
- No custodial-payout promise exists in code or docs (verified by grep); the acceptance's "no manual custodial payout promise" is satisfied by absence, and the record must say so.

## Scope

In (Litesubs repo):

- `docs/MONEY-MODEL.md` (new) — the explicit supported money model: Stripe Connect is the single supported seller-payout provider (D018); what "supported" means here (Stripe reports country/currency per account; plans sell in the currency of their published Stripe Price; liteSubs imposes no additional currency matrix); restricted/disabled account behavior (sales refused with `PAYMENTS_NOT_READY`, no silent degradation); the coverage-by-demand path (T131) and why a provider menu is not built; and the explicit statement that **liteSubs holds no custodial balance and makes no manual payout promise** — payouts are Stripe's, on the creator's connected account.
- `app/api/webhooks/stripe/route.ts` — **no behavior change expected**; the test proves the handler's monotonicity/idempotency as written. If the test reveals a real defect (e.g. a replayed event regressing status), fix it minimally and record it.
- `lib/connect-webhook.integration.test.ts` (new) — drive `handleAccountUpdated` through the real route handler with crafted `account.updated` events against a disposable DB: (a) a restricted→active transition applies and a **replayed** event is a no-op (idempotent); (b) an out-of-order stale snapshot does not regress a newer state where the handler's design says it shouldn't — **measure what the handler actually guarantees first** (it applies the snapshot as-is; if that means a stale event can regress, state that honestly rather than inventing a guarantee); (c) an unknown account is ignored with 200; (d) `charges_enabled` without `card_payments` does not make the account sellable; (e) country/currency are synced.
- `docs/INTEGRATION.md` — a short "Money model" section linking `docs/MONEY-MODEL.md`, so an integrator finds it.
- `CHANGELOG.md`, `plans/075-connect-hardening.md` (this file).

Out (must not touch):

- `lib/connect-readiness.ts` behavior — it is unit-tested and correct; the webhook test proves its application, it does not rewrite it.
- The Stripe webhook's purchase/grant path (T066's territory) — this task touches only `account.updated`.
- Any second provider, wallet, or custodial balance (D018 forbids; the acceptance forbids the promise).
- Country/currency **enforcement** — Stripe already enforces what its account supports; adding a platform matrix would be a second source of truth and a decision D018 did not make.
- Plannerie repo code.

## Commands (verified to exist at `d591f4b`)

| Command | Expected |
| --- | --- |
| `npm test` (offline) | all unit suites pass; DB suites skip |
| `MCP_TEST_DATABASE_URL=… npx tsx --import ./scripts/verify-targets.mts --test lib/connect-webhook.integration.test.ts lib/connect-readiness.test.ts lib/connect-oauth.integration.test.ts lib/disconnect.integration.test.ts` | Connect suites pass on a disposable DB |
| `npx tsc --noEmit` | clean |
| `npm run check` | baseline **185 errors / 18 warnings / 2 infos**; new files clean |

## Steps

1. **Drift check:** `git diff --stat d591f4b..HEAD -- app/api/webhooks/stripe/route.ts lib/connect-readiness.ts lib/services/connect.ts` — expect empty.
2. **Measure the handler's real guarantee** before writing the test: read `handleAccountUpdated` and decide, from the code, what monotonicity/idempotency it actually provides (it applies the snapshot as-is; idempotency comes from the event being a full snapshot, so a replay applies the same state). Write the test to pin **that**, and state any gap honestly.
3. Write `docs/MONEY-MODEL.md` from D018 + the verified code facts. No invented capabilities.
4. Write the webhook test; run it; mutation-check at least one assertion (e.g. make `card_payments` not required and confirm the not-sellable case fails).
5. Docs link + changelog; commits in the repo's lowercase conventional style.
6. Plannerie ledger: T075 row → REVIEW + session log. Do not push/merge unless asked.

## Test plan

The webhook test drives the real route handler (the boundary that ships) against a disposable DB with crafted Stripe account payloads. No live Stripe call: the handler takes a `Stripe.Account` object, which the test constructs. The readiness derivation is already unit-tested; this proves its **application** through the webhook.

## Done criteria (machine-checkable)

- `docs/MONEY-MODEL.md` states the model from D018 with no invented capabilities, and the no-custodial-promise statement.
- The webhook test pins the handler's actual guarantee (replay = same state; unknown account = 200 ignored; `charges_enabled` without `card_payments` = not sellable; country/currency synced) and passes; at least one mutation-checked.
- `lib/connect-readiness.test.ts` still 7/7; Connect suites green.
- `tsc` clean; `npm run check` at baseline; no diff outside in-scope files.

## STOP conditions

- The handler's real guarantee contradicts the acceptance's "monotonic" in a way that needs a behavior change beyond the minimal fix — record the gap and the decision needed rather than inventing a guarantee.
- Pressure to add a country/currency enforcement matrix, a second provider, or a custodial balance — all forbidden by D018/the acceptance.
- The drift check contradicts the Current state section.

## Maintenance notes

- T076 (refunds/disputes) and T078 (business projection) consume the money-model statement; keep it the single source.
- If T131 (coverage-gap report) is ever promoted, `docs/MONEY-MODEL.md` is where the second-provider decision lands — not a code change first.
- The webhook handler's snapshot-as-is design is deliberate (Stripe's `account.updated` is a full snapshot); a monotonicity guard would need an event timestamp or revision, which Stripe does not reliably provide — record that reasoning so nobody "fixes" it later.

## Deviations recorded up front

- **No country/currency enforcement matrix.** Stripe enforces what its account supports; a platform matrix would be a second source of truth and an unmade decision. The doc states what is true instead.
- **Monotonicity is pinned as "snapshot-as-is + replay-safe," not as a never-regress guarantee**, unless measuring shows the handler already provides more. Stating a guarantee the code does not have is the drift failure this chain keeps catching.
- **The money-model statement is documentation, not code.** D018 decided it; the task's job is to write it down where it is found, not to re-decide it.

## Independent review (2026-12-22)

Reviewed on Litesubs `main` `fb5bc71`. Connect suites **27/27** on a fresh disposable DB (webhook + readiness + OAuth + disconnect; dropped), offline `npm test` **192 passed / 0 failed / 56 skipped**, `tsc --noEmit` clean, Biome on touched files clean; no live Stripe call.

The review probe confirmed the documented limit: an active, sellable account regresses to `pending`/`chargesEnabled: false` when an older, delayed `account.updated` snapshot is applied after a newer one. This is not fixed here — ordering would need an event revision Stripe does not reliably provide — and is now stated in `docs/MONEY-MODEL.md` and the test header rather than implied away. The test header also stopped claiming the test signs an HMAC event; it drives the exported handler directly, with the route's signature leg left to Stripe's verified `POST` path. `docs/MONEY-MODEL.md` now says the payments setup displays the account **country** (not that it displays both country and default currency; the currency is carried by the published Stripe Price).