# T071 / LS007 — Deliver signed commerce events with replay

Status: planned 2026-12-14 against Litesubs `42d3285` (main, post-T068 merge). LS repo · H3 · P1 · size M.
Depends on T068 (REVIEW, merged `42d3285`) and T070 (**REJECTED as filed, D065 proposed** — the dependency is re-pointed here: the events this task must carry are the credit consume/grant/refund effects that already exist, not reservation effects). Unblocks T079, T080.

Plannerie-side ledger row: `plans/TRACKING.md` §I/§J. This handoff is committed in the Litesubs repo on branch `task/T071-commerce-events`.

## Why this matters

The acceptance asks for signed commerce events with replay so Plannerie (and any creator's own systems) can project balance/purchase state durably. Most of this **already ships** (like T067 before it): `lib/services/webhooks.ts` (651 lines) implements endpoints CRUD, HMAC-SHA256 signing over `<timestamp>.<body>` with a `v1=` header that allows future schemes, delivery rows with stable event ids and verbatim payloads, tenant scoping, manual retry, delivery history, and emissions wired into the three money paths (purchase, credits, refunds). `docs/WEBHOOKS.md` is the receiver contract. The repository **deliberately has no scheduler** — that is a recorded design decision (webhooks.ts:42-45: "The repository deliberately has no cron for correctness"), not an oversight, and this handoff must not silently overturn it.

What is genuinely missing against the acceptance clauses:

1. **Envelope version** — the payload has `id`, `type`, `createdAt`, `data` but **no `schemaVersion`**; the acceptance names a "versioned event envelope". T068's contract artifact also has no event section.
2. **Key rotation** — signing secrets are per-endpoint and created once; there is **no rotation** (acceptance: "signature/rotation"; proof: "key-rotation sandbox fixtures").
3. **Replay/redelivery API** — `retryDelivery` re-sends one recorded delivery; there is no **re-deliver an event to a new/re-subscribed endpoint** path, and no reconcile/replay read API beyond per-creator delivery listing (acceptance: "reconcile/replay API available"; proof: "duplicate delivery … fixtures").
4. **Proof** — the acceptance's proof set (crash after commit, invalid endpoint, duplicate delivery, key rotation) has **no committed test**: `lib/webhooks.integration.test.ts` exists — verify its coverage first (step 1); if the four cases are absent, add them.

## Current state (verified against `42d3285`)

- `lib/services/webhooks.ts`: `newEventId`/`newSigningSecret`/`signPayload`/`signatureHeader`/`verifySignature` (constant-time), `createEndpoint`/`updateEndpoint`/`deleteEndpoint`/`listEndpoints`, `emitWebhookEvent` (inserts `webhook_deliveries` rows with `ON CONFLICT DO NOTHING` on `(endpoint_id, event_id)`, then attempts inline), `attemptDelivery` (fetch with `AbortSignal.timeout`, status/attempts/lastError recorded), `retryDelivery` (creator-scoped, reuses stored bytes + event id), `listDeliveries`, `getDeliveryAttempts`, `sendTestEvent`.
- Emission sites: `lib/services/purchase.ts:1049`, `lib/services/credits.ts:658`, `lib/services/refunds.ts:221` — all **after** the business transaction commits, inline in the request.
- `webhook_deliveries` (`app/db/schema.ts:828-870`): id, endpointId (cascade), creatorId (cascade), eventId, eventType, payload (verbatim), status enum `pending|succeeded|failed`, attempts (CHECK ≥ 0), responseStatus, lastError (redacted), lastAttemptedAt, deliveredAt, createdAt; unique `(endpoint_id, event_id)`; indexes on creator/endpoint/status.
- Event types: `purchase.completed`, `credits.changed` (`lib/webhook-events.ts:11-14`).
- Signing: `t=<unix>,v1=<hex HMAC-SHA256 of "<timestamp>.<body>">`; receiver doc prescribes a 300s tolerance (`docs/WEBHOOKS.md:74-78`).
- No `schemaVersion` in the envelope; no rotation; no dead-letter state (a failed delivery stays `failed` and is manually retryable — effectively a dead-letter queue by status, which the handback must state honestly rather than invent a new state for).
- Tests: `lib/webhooks.integration.test.ts` exists — **step 1 measures what it covers before writing anything.**

## Scope

In (Litesubs repo):

- `lib/webhook-events.ts` — add `schemaVersion` to the envelope (value `"1"`), keeping the payload backward-compatible (additive field; receivers that ignore it keep working).
- `lib/services/webhooks.ts` — (a) include `schemaVersion` in emitted envelopes; (b) **endpoint secret rotation**: a creator-scoped operation that mints a new signing secret for an endpoint, with an overlap window during which both old and new signatures verify (the header already supports multiple `v1=` values — use that, do not break it); (c) a **re-delivery operation** that re-sends an existing event to a *different* endpoint of the same creator (replay after re-subscription), reusing the stored bytes and event id.
- `lib/webhooks-rotation.integration.test.ts` (new, or extend the existing integration file if step 1 shows it is the right home) — the four proof cases that are missing: crash-after-commit analog (a delivery row recorded but not sent → retry delivers the same bytes once), invalid endpoint (non-HTTPS/loopback rules already enforced — pin the refusal), duplicate delivery (same event id to same endpoint → recorded once, sent once), key rotation (old secret verifies during overlap, refused after; new secret verifies).
- `docs/WEBHOOKS.md` — envelope version, rotation procedure and overlap semantics, replay operation, and the honest statement that failed deliveries are a manual-retry dead-letter (no automatic retry, by design).
- `lib/contract.ts` + regenerated `contract/` — add the event envelope to the artifact (T068's emitter owns this; the contract test's group coverage must still pass).
- `CHANGELOG.md`, `plans/071-commerce-events.md` (this file).

Out (must not touch):

- **No scheduler/cron/worker.** The no-cron decision (webhooks.ts:42-45) stands; automatic retry/backoff is explicitly out and the docs must say so. If the operator wants scheduled retry, that is a new decision (it contradicts a recorded one) — STOP and report.
- `lib/services/purchase.ts`, `credits.ts`, `refunds.ts` emission call sites — behavior unchanged; the envelope addition is additive.
- `app/api/webhooks/stripe/` (inbound) — untouched.
- Reservation semantics (T070, rejected) — nothing in this task references them.
- Plannerie repo code.

## Commands (verified to exist at `42d3285`)

| Command | Expected |
| --- | --- |
| `npm test` (offline) | all unit suites pass; DB suites skip |
| `MCP_TEST_DATABASE_URL=… npx tsx --import ./scripts/verify-targets.mts --test lib/webhooks*.integration.test.ts` | webhooks suites pass on a disposable DB |
| `npx tsx scripts/emit-contract.mts` | contract regenerates; `lib/contract.test.ts` still 7/7 |
| `npx tsc --noEmit` | clean |
| `npm run check` | baseline **184 errors / 18 warnings / 2 infos**; new files clean |

## Steps

1. **Drift check:** `git diff --stat 42d3285..HEAD -- lib/services/webhooks.ts lib/webhook-events.ts app/db/schema.ts docs/WEBHOOKS.md` — expect empty.
2. **Measure existing coverage:** read `lib/webhooks.integration.test.ts` fully; record in the handback which of the four proof cases already exist. Add only what is missing; do not rewrite passing tests.
3. Envelope `schemaVersion` + emitter inclusion; regenerate contract; contract tests green.
4. Rotation: `rotateEndpointSecret(principal, endpointId)` — creator-scoped, mints `whsec_…`, stores it, and keeps the previous secret verifiable for a bounded overlap (simplest correct shape: store `signingSecret` + `previousSigningSecret` + `previousSecretExpiresAt`; verify accepts either while the overlap lives). Migration needed for the two new columns — hand-written (generate is unusable per VERIFICATION.md), forward-only, journal entry after `0026`.
5. Re-delivery: `redeliverEvent(principal, eventId, endpointId)` — same creator only, reuses stored payload bytes and event id, inserts a fresh delivery row for the target endpoint (the unique index makes a duplicate to the same endpoint a no-op).
6. The missing proof cases; mutation-check at least one (e.g. break the overlap check and confirm the rotation test fails for the right reason).
7. Docs + changelog; commits in the repo's lowercase conventional style.
8. Plannerie ledger: T071 row → REVIEW + session log. Do not push/merge unless asked.

## Test plan

Integration tests on a disposable DB through the shipped service functions (the pattern `lib/webhooks.integration.test.ts` already uses). The boundary is the service + the recorded delivery rows; HTTP transport of the Stripe inbound webhook is not this task's surface.

## Done criteria (machine-checkable)

- Envelope carries `schemaVersion: "1"`; contract artifact includes it; `lib/contract.test.ts` 7/7.
- Rotation: old secret verifies within overlap, refused after; new secret verifies; both proved through `verifySignature` and a delivery attempt.
- Re-delivery: same bytes, same event id, creator-scoped; duplicate to same endpoint is a no-op (unique index).
- The four proof cases exist and pass; at least one mutation-checked.
- Docs state: no automatic retry by design; failed = manual-retry dead-letter; rotation overlap semantics.
- `tsc` clean; `npm run check` at baseline; no diff outside in-scope files.

## STOP conditions

- The existing webhooks integration test already covers a "missing" case — then that case is not built, only recorded.
- Rotation cannot be done additively without a schema change the operator has not approved — migrations here are hand-written and forward-only; a new column set is in scope per this handoff, but a table redesign is not.
- Any pressure to add a scheduler/automatic retry — contradicts a recorded decision; STOP and report.
- The drift check contradicts the Current state section.

## Maintenance notes

- T079 (reconciliation/repair) and T080 (contract releases) consume the replay API and the versioned envelope; keep the emitter deterministic.
- The `v1=` multi-value header is the rotation mechanism; a future `v2=` scheme must not break receivers that only read `v1=`.
- When T070's rejection is ratified (D065), the events this task carries are final: purchase, credits, refunds. No reservation events will ever be added under the current contract.

## Deviations recorded up front

- **No automatic retry/backoff/dead-letter state machine.** The acceptance names them, but the repository's no-cron decision is recorded and recent; building a scheduler would overturn it without a decision. Failed deliveries remain a manual-retry dead-letter, stated honestly in the docs.
- **The dependency on T070 is re-pointed, not waited on** (D065): the events are the money-path effects that exist today.
- **Rotation uses a two-secret overlap, not a key ring.** One previous secret is enough for a single-creator product; a ring is surface without a consumer.