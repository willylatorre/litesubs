# T078 / LS014 — Expose a minimal trusted business projection

Status: implemented and merged in Litesubs `main` (`bae6cbc`, 2026-12-14); independent acceptance review 2026-12-22 found no behavioral defect and updated the by-id contract fields/coverage and reference wording on `task/T078-review`. LS repo · H3 · P1 · size M.
Depends on T068 (DONE, `42d3285`), T069 (**REJECTED**, D066 — the "link" is the T201 key-paste connection), T070 (**REJECTED**, D065 — the credit operations exist), T077 (decision-blocked, founder fee gate — **not a prerequisite for the read projection**, see scope). Unblocks T080.

Plannerie-side ledger row: `plans/TRACKING.md` §J. This handoff is committed in the Litesubs repo on branch `task/T078-business-projection`.

## Why this matters

T078 asks for a minimal trusted business projection: creator product/customer/credit/**booking** status read APIs, with only authorized linked-creator data, no OAuth/Stripe tokens or excessive PII, external customer IDs distinct from learner IDs, stale/cache timestamps, pagination and grant-scope enforcement — proved by response-privacy tests and two-creator query isolation. Much already ships (the stale-premise pattern): the read APIs exist (`GET /plans`, `/customers`, `/customers/:id`, `/transactions`, `/invites`, `/me`), Stripe-identifier exclusion is **proved** (`lib/integration-contract.integration.test.ts:254` asserts `GET /transactions` exposes no `stripeCheckoutId`/`stripeConnectAccountId`/`stripeApplicationFee`/`usesStripeConnect`/`subscriptionInvoiceId`/`creatorId`), and tenant isolation is enforced at service entry (every query filters `creatorId = principal.creatorId`).

What is genuinely missing against the acceptance:

1. **No `asOf`/stale timestamp on balance reads.** The acceptance names "stale/cache timestamps"; the balance reads (`usableBalances`) return a number with no `asOf`, so a consumer cannot tell how fresh a cached balance is. LITESUBS.md §3's target contract explicitly wants `asOf` on balance reads ("Display cached state with `asOf`, not promise live availability from stale cache").
2. **External customer IDs are not distinct from learner IDs.** `GET /customers` returns `user.id` as both `id` and `userId` — the liteSubs account id. The acceptance wants "external customer IDs distinct from P learner IDs": the id a platform stores for a customer should be a stable external reference, not the internal account id that doubles as the learner's login identity. (This is the D019 boundary: the customer is a commerce counterparty, never a Plannerie user.)
3. **No dedicated two-creator query-isolation proof for the HTTP read surface.** The existing isolation tests are at service/MCP entry points (`lib/mcp.integration.test.ts:182,237`) and the integration-key tests; the acceptance asks for "two-creator query isolation" through the **read APIs** — creator A's key must not see creator B's plans/customers/transactions even by id.
4. **"Booking status" is out of scope** — booking moved to Plannerie (REFOCUS, D065/D066 context). The projection covers product/customer/credit status; there is no booking surface in liteSubs to project, and inventing one would rebuild the deleted feature.

## Current state (verified against `5fdda8b`)

- Read APIs: `GET /plans`, `/plans/:id`, `/customers`, `/customers/:id`, `/transactions`, `/invites`, `/me` (`app/api/v1/[...resource]/route.ts`); scopes `plans:read`, `customers:read`, `billing:read`.
- `lib/services/customers.ts` `listCustomers`/`getCustomer`: returns `{id, userId, user: {id, name, email, image}, credits, money, enrollments}`; queries filter `creatorId = principal.creatorId` (enrollment OR provisioning link).
- `lib/services/credit-balance.ts` `usableBalances`: sum of `remaining` over live grants; **no `asOf`**.
- `lib/integration-contract.integration.test.ts:254`: proves `GET /transactions` exposes no internal Stripe identifiers.
- `lib/mcp.integration.test.ts:182,237`: tenant isolation at service entry; `lib/integration-contract.integration.test.ts:167`: another creator's connection cannot see/revoke keys.
- No `asOf` anywhere on balance reads; no external-customer-id concept; no HTTP-surface two-creator isolation test.

## Scope

In (Litesubs repo):

- `lib/services/customers.ts` — add an **external customer reference** to the customer views: a stable, opaque id distinct from the learner's account id, derived deterministically (e.g. a hash of the account id scoped to the creator, or a stored external id) so the same learner maps to the same external id for a given creator but the id is not the account id and reveals nothing. Expose it as `externalId` on `GET /customers` and `GET /customers/:id`; keep the internal `id`/`userId` for the service's own resolution but mark them internal in the contract. **No new table** unless a stored id is genuinely required — a deterministic derivation is preferred and keeps the projection stateless.
- `lib/services/credit-balance.ts` / the customer & plan views — add an **`asOf` timestamp** to balance reads: the instant the balance was computed, so a consumer can judge staleness. Derived from the query time (the balance is computed at read, so `asOf` = now, stated honestly) — not a fake "last updated" that implies a cache that does not exist.
- `lib/business-projection.integration.test.ts` (new) — the acceptance's proof: (a) **two-creator query isolation through the HTTP read APIs** — creator A's key gets 404/empty for creator B's plans/customers/transactions by id and in lists; (b) **response privacy** — no OAuth/Stripe tokens, no internal Stripe identifiers, no excessive PII beyond name/email the customer flow already requires; (c) **external id distinct from learner id** — the `externalId` is not the account id and is stable per (creator, learner); (d) **`asOf` present** on balance reads; (e) consumed credits remain LS truth (a consumed unit is not in the balance).
- `lib/contract.ts` + regenerated `contract/` — describe `externalId` and `asOf`; `lib/contract.test.ts` stays green.
- `docs/INTEGRATION.md` — the projection section: what the read APIs return, the external-id contract, the `asOf` meaning, and the privacy guarantees.
- `CHANGELOG.md`, `plans/078-business-projection.md` (this file).

Out (must not touch):

- The read APIs' existing behavior and their Stripe-identifier exclusion — proved; this task adds fields, it does not change what is withheld.
- Booking status — out of scope (booking is Plannerie's; REFOCUS).
- T077 (bundle entitlements/fees) — a founder fee decision, not a prerequisite for the read projection; the projection reads what exists.
- A new table for external ids unless derivation proves impossible — recorded as a decision point, not assumed.
- Plannerie repo code.

## Commands (verified to exist at `5fdda8b`)

| Command | Expected |
| --- | --- |
| `npm test` (offline) | all unit suites pass; DB suites skip |
| `MCP_TEST_DATABASE_URL=… npx tsx --import ./scripts/verify-targets.mts --test lib/business-projection.integration.test.ts lib/integration-contract.integration.test.ts` | projection + contract suites pass on a disposable DB |
| `npx tsx scripts/emit-contract.mts` + `lib/contract.test.ts` | contract 7/7, artifact includes the new fields |
| `npx tsc --noEmit` | clean |
| `npm run check` | baseline **184 errors / 18 warnings / 2 infos**; new files clean |

## Steps

1. **Drift check:** `git diff --stat 5fdda8b..HEAD -- lib/services/customers.ts lib/services/credit-balance.ts "app/api/v1/[...resource]/route.ts" lib/integration-contract.integration.test.ts` — expect empty.
2. Decide the external-id derivation (deterministic hash preferred; record the choice and why a stored id was or wasn't needed).
3. Add `externalId` and `asOf`; regenerate the contract.
4. Write the proof suite; run; mutation-check at least one (e.g. remove the creator filter from one read and confirm the isolation case fails).
5. Docs + changelog; commits in the repo's lowercase conventional style.
6. Plannerie ledger: T078 row → REVIEW + session log. Do not push/merge unless asked.

## Test plan

The proof suite drives the real `/api/v1` handler with two creators' machine credentials (the T067/T072 path) against a disposable DB. No live Stripe call. The boundary is the HTTP read surface, which is what the acceptance names.

## Done criteria (machine-checkable)

- `externalId` present on customer views, distinct from the account id, stable per (creator, learner).
- `asOf` present on balance reads.
- Two-creator isolation proved through the HTTP read APIs (by id and in lists).
- Response privacy proved (no tokens, no internal Stripe identifiers, no excessive PII).
- Contract artifact updated; `lib/contract.test.ts` 7/7; existing Stripe-exclusion test still green.
- `tsc` clean; `npm run check` at baseline; no diff outside in-scope files.

## STOP conditions

- The external-id derivation cannot be made stable-and-opaque without a stored id and a migration — record the decision point rather than assuming a schema change.
- Pressure to add a booking-status surface — booking is Plannerie's (REFOCUS); that would rebuild the deleted feature.
- The drift check contradicts the Current state section.

## Maintenance notes

- T080 (contract releases) pins this projection; keep `externalId`/`asOf` in the contract artifact so a breaking change is caught.
- If a stored external id is ever added, it must be per (creator, learner) and never the account id; the derivation chosen here is the fallback.
- The `asOf` is read-time by design (the balance is computed at read); if a real cache is ever added, `asOf` becomes the cache timestamp and the contract note changes with it.

## Deviations recorded up front

- **No booking-status projection.** The acceptance names it, but booking moved to Plannerie (REFOCUS); liteSubs has no booking surface to project. Stated, not invented.
- **`asOf` is read-time, not a cache timestamp.** The balance is computed at read, so claiming a "last updated" time would imply a cache that does not exist. The honest `asOf` is the read instant; the contract says so.
- **External id is derived, not stored, unless derivation fails.** A deterministic per-(creator, learner) hash keeps the projection stateless and avoids a migration; a stored id is a decision point, recorded not assumed.
- **T077 is not a prerequisite.** The read projection reads what exists (plans, customers, credits, money); the fee/entitlement decision does not gate reading them.

## Independent review (2026-12-22)

Reviewed on Litesubs `main` `81037f7` (T078 merge `bae6cbc`). Targeted `business-projection` + `integration-contract` suites **13/13** on a fresh disposable DB (`litesubs_t078_review_scratch`, migrated then dropped), offline `npm test` **192 passed / 0 failed / 56 skipped**, `tsc --noEmit` clean, Biome on touched files at baseline, `git diff --check` clean. No live Stripe call.

Review corrections on `task/T078-review`: the contract entry for `GET /customers/:id` was not updated with the new `externalId`/`asOf` fields (only `GET /customers` was), so the artifact under-described the by-id projection; fixed in `lib/contract.ts`, regenerated `contract/`, and extended the projection test to assert `externalId`/`asOf` through `GET /customers/:id`. Corrected `externalCustomerId`'s comment: the reference is unkeyed `sha256(creator:learner)` and is not reversible from the reference alone; no scope secret is involved (it is still creator-scoped so ids do not correlate across creators).