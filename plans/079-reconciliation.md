# T079 / LS015 — Reconciliation and repair tools: compose the shipped primitives behind one gated surface

Status: implemented and merged in Litesubs `main` (`e043b61`, 2026-12-15); independent review found and fixed a concurrent-replay defect on `task/T079-review` (`926c7e8`, 2026-12-22). LS repo · H3 · P0 · size M. Depends on T071 (DONE), T074 (proved, implementation merged), T076 (accepted DONE 2026-12-15).

Plannerie-side ledger row: `plans/TRACKING.md` §J. This handoff is committed in the Litesubs repo on branch `task/T079-reconciliation`.

## Why this matters, and what the audit found

The commerce chain now ships: headless checkout (T073), recurring grants (T074), refunds and
dispute compensation (T076), signed event delivery with retry (T071). What does not exist is the
surface that makes the money path **operable**: nothing today answers "is anything stuck, and can
the operator fix it without SQL?" — the ticket's exact proof clause.

**The primitives all exist** (verified at `7372734`):

| Piece | Where | State |
| --- | --- | --- |
| Replay a delivery | `redeliverEvent` (`lib/services/webhooks.ts:377`), `retryDelivery` (`:746`) | shipped, scope-gated `webhooks:manage`, rate-limited, machine keys refused |
| Refund/dispute compensation | `applyPaymentRefund` / `applyPaymentDispute` / `resolvePaymentDispute` (`lib/services/refunds.ts:64/467/533`) | shipped, idempotent, append-only (T076) |
| Payment close | `closePayment` (`lib/services/purchase.ts:1240`) — pending → expired/failed, conditional on `status = pending` | shipped |
| Delivery history | `webhookDeliveries` + `webhookDeliveryAttempts` (`app/db/schema.ts:887/932`) | shipped, per-attempt auditable |
| Ledger truth | `transactions` (unique `stripeCheckoutId`), `creditGrants` (unique `sourceTransactionId`, `drizzle/0024`) | shipped |
| Money reconciliation shape | `moneyByCurrency` (`lib/services/reporting.ts:139`) | shipped |

**The genuine gaps are the compose layer:** a report that compares the two ledgers
(`payments` vs `transactions` vs `credit_grants`) and the delivery table, a dry-run mode, and an
audit trail for any repair — plus the authorization shape that makes a repair an explicit,
unique, approved operation rather than a silent mutation.

## The D065 translation, recorded before building

The acceptance says "stuck **reservations**". D065 (ratified 2026-12-14) killed the reservation
lifecycle: the surviving contract is consume-plus-compensating-grant, and "LS006's reservation
semantics are not part of any current contract". The honest translation is **stuck consumes**:
payments left `pending` past their checkout expiry, paid purchases with no ledger row, grants
with no source transaction, and webhook deliveries exhausted in `failed`. No reservation table
or reservation-repair code is built; the report's finding kinds name what actually exists.

## Scope

In (Litesubs repo):

- `lib/services/reconcile.ts` (new) — pure-ish query layer:
  - `reconcileCreator(principal, input)`: returns **findings**, each `{ kind, id, detail }` with
    ids and counts only — **no payloads, no secrets, no customer bodies** (the acceptance's
    report clause). Finding kinds:
    1. `payment_stuck_pending` — a `pending` payment older than a bounded age (default 48h,
       input-tunable), i.e. past any plausible checkout lifetime.
    2. `paid_without_ledger` — a `paid` payment with no `transactions` row naming its
       `stripeCheckoutId`.
    3. `grant_without_source` — a `credit_grants` row whose `sourceTransactionId` names no
       transaction (the unique index makes this a corruption signal, not a race).
    4. `delivery_exhausted` — a webhook delivery in `failed` with attempts ≥ a bound (default 5).
  - `repair(principal, { finding, operationId, dryRun })`:
    - **dry-run is the default**; `dryRun: false` requires an explicit flag.
    - `operationId` is **required and unique** (`repair_operations` table, unique index): a
      replayed repair is refused, which is the ticket's "unique operation" clause.
    - Repairs are the *existing* primitives only: `closePayment` for stuck pendings (the
      conditional update is the idempotency), `redeliverEvent`/`retryDelivery` for exhausted
      deliveries. **No new money logic.** A `paid_without_ledger` or `grant_without_source`
      finding is **report-only**: repairing it means understanding why, and the tool says so
      rather than guessing (`repair_unsupported` in dry-run, refused in live).
    - Every live repair appends a `repair_operations` row: who (principal kind + creator), what
      (finding kind + target id), when, and the outcome. No row values, no payloads.
  - Authorization: session or OAuth principals with `webhooks:manage` (the scope that already
    guards the replay primitives); **machine API keys refused**, same rule as `listDeliveries`.
- `app/api/v1/[...resource]/route.ts` — `GET reconcile` (report) and `POST repairs` (repair or
  dry-run) through the existing `transition`/switch shape; contract entry in `lib/contract.ts`,
  artifact regenerated.
- `lib/reconcile.integration.test.ts` (new) — the proof: seeded mismatch scenarios on a
  disposable DB (one of each finding kind), dry-run changes nothing, live repair with a fresh
  operationId converges, replayed operationId refused, machine key refused, session without the
  scope refused, and the report carries no payload/secret fields.
- `docs/INTEGRATION.md` — the reconcile/repair section: findings, the dry-run default, the
  operation-id uniqueness, and the report-only kinds with the reason.
- `CHANGELOG.md`, `plans/079-reconciliation.md` (this file).

Out (must not touch):

- `closePayment`, `redeliverEvent`, `retryDelivery`, the refund services — they are the repair
  toolkit; a change to any of them is its own task.
- Any reservation machinery (D065).
- Any new money logic of any kind.
- The dashboard or Plannerie repo code beyond its ledger row.

## Commands (verified to exist at `7372734`)

| Command | Expected |
| --- | --- |
| `npm test` (offline) | all unit suites pass; DB suites skip |
| `DATABASE_URL=<db> MCP_TEST_DATABASE_URL=<same db> npx tsx --import ./scripts/verify-targets.mts --test lib/reconcile.integration.test.ts` | proof suite green on a disposable DB |
| `npx tsx scripts/emit-contract.mts` + `lib/contract.test.ts` | contract green, artifact includes the new endpoints |
| `npx tsc --noEmit` | clean |
| `npm run check` | at baseline |

## Steps

1. **Drift check:** `git diff --stat 7372734..HEAD -- lib/services/webhooks.ts lib/services/purchase.ts lib/services/refunds.ts app/db/schema.ts` — expect empty.
2. Migration: `repair_operations` table (additive).
3. `lib/services/reconcile.ts`; wire the two routes; regenerate the contract.
4. Proof suite with the seeded scenarios above; mutation-check at least two guards (remove the
   operationId uniqueness → the replay case fails; remove the machine-key refusal → that case fails).
5. Docs + changelog; commits in the repo's conventional style.
6. Plannerie ledger: T079 row → REVIEW + session log. Do not push/merge unless asked.

## Done criteria (machine-checkable)

- All four finding kinds detectable from seeded rows; report-only kinds refuse repair.
- Dry-run default; live repair requires the explicit flag AND a unique operationId; replay refused.
- Machine keys and scope-less sessions refused on both endpoints.
- Report output contains ids/counts and no payload, token, or customer-body fields.
- Contract artifact regenerated; `tsc` clean; `npm run check` at baseline.

## STOP conditions

- A finding kind cannot be repaired by an existing primitive without new money logic — report it
  report-only rather than building the logic.
- The drift check contradicts the audit table.
- Pressure to add reservation semantics — D065 closed that door.

## Deviations recorded up front

- **The task is compose, not build.** Every repair action is an existing, already-proved
  primitive; the new code is the report, the dry-run/operation-id discipline, and the audit rows.
- **Two finding kinds are report-only on purpose.** Repairing a paid purchase with no ledger row
  means deciding *why* it is missing; a tool that guesses is worse than a report that says so.

## Independent review fix (2026-12-22)

The merged implementation checked `repairOperations` for an existing `operationId`, ran the repair primitive, then inserted the audit row. The code comment claimed the row was written before the action, but it was not: two concurrent requests with the same `operationId` could both pass the pre-check and reach the repair primitive. The review probe reproduced this on an exhausted delivery — two outbound HTTP requests and one request rejected by a raw database error instead of `OPERATION_ALREADY_RECORDED/409` — and a crash mid-action would lose the audit row.

Fixed on `task/T079-review` (`926c7e8`):

- `runRepair` now claims the operation atomically with `insert … onConflictDoNothing` on the unique `(creator_id, operation_id)` index before calling the primitive; a lost claim answers `OPERATION_ALREADY_RECORDED/409`. The outcome is written back afterwards (`pending` while running, then `applied`/`noop`/`unsupported`), with `failed` recorded if the primitive throws; no error body enters the audit.
- `closePayment`'s outcome now re-reads the payment, so a concurrent fulfillment that wins the conditional update reports `noop` instead of `applied`.
- `lib/reconcile.integration.test.ts` adds a concurrent duplicate-`operationId` delivery case proving one outbound request, one audit row, and one `409` rejection.

Verified on a fresh disposable database migrated with `migrate deploy`: full `npm test` **377 passed / 0 failed** including the two reconcile suites, `tsc --noEmit` clean, `biome check` on touched files at the same 4-error/3-warning baseline, `git diff --check` clean. No schema change; only a comment on `outcome` was clarified.