# T076 / LS012 — Handle refunds, disputes and credit reversals

Status: planned 2026-12-14 against Litesubs `fa6bfc5` (main, post-T075 merge). LS repo · H3 · P0 · size L.
Depends on T070 (**REJECTED**, D065 — dependency re-pointed: the money-path effects this task handles — consume, grant, refund — all exist and are proved), T073 (REVIEW, merged `d591f4b`), T075 (REVIEW, merged `fa6bfc5`). Unblocks T079, T080.

Plannerie-side ledger row: `plans/TRACKING.md` §J. This handoff is committed in the Litesubs repo on branch `task/T076-refund-dispute`.

## Why this matters

T076 asks for refund/dispute event policies, explicit consumed-credit debt/restriction handling, compensating (not editing) ledger entries, teacher-visible resolution, and no duplicate restoration — proved with real ledger fixtures including consumed/unused credits and **concurrent duplicate reversals**. The refund half **already ships and is well-guarded** (the stale-premise pattern of this chain): `applyPaymentRefund` (`lib/services/refunds.ts`, 442 lines) with 9 integration tests. What is genuinely missing:

1. **Disputes are entirely absent.** No `charge.dispute.*` case in the Stripe webhook, no dispute policy, no doc mention (grep-verified: the only "dispute" in the repo is a test fixture string). The acceptance names disputes explicitly; a dispute is money taken back **by the bank**, not returned by the creator, and its credit policy is a real decision — revoking spendable units on a dispute would punish the creator for a chargeback they may win, while ignoring it lets a disputed purchase keep its credits.
2. **Concurrent duplicate reversals are not proved.** The suite has a *sequential* duplicate (`already_recorded`) but the acceptance's proof asks for **concurrent** duplicate reversals — two refunds for the same purchase arriving at once must not double-revoke.
3. **Teacher-visible resolution is thin.** `requiresAdjustment` is returned by the service but not surfaced anywhere a teacher sees; the acceptance asks for "teacher-visible resolution and audit."

## Current state (verified against `fa6bfc5`)

- `lib/services/refunds.ts` `applyPaymentRefund`: idempotent on `(stripeAccountId, stripeRefundId)`; resolves the target on the owning account (never invents a receipt from partial data); currency mismatch refused; **revokes only the refunded purchase's remaining units** (grants locked `for update`, zero-remaining skipped, consumed units stay consumed, balance never negative); partial refunds set `requiresAdjustment: true` and convert **no** credits (money-only, the unit conversion is the creator's explicit decision); full refunds apply once (computed from stored totals); refund-before-fulfillment marks the receipt refunded so a later fulfillment cannot grant; emits `credits.changed` after commit (a failed notification never unwinds money).
- `app/api/webhooks/stripe/route.ts`: `charge.refunded` reconciles from `listConnectedChargeRefunds` (cumulative-total safe), with a `fallbackPaymentId` for the refund-beats-fulfillment race. **No `charge.dispute.*` case.**
- `lib/refunds.integration.test.ts` (490 lines, 9 cases): consumed-unit safety, idempotent duplicate, partial-refund honesty, unknown-charge refusal, refund-before-fulfillment, refund-beats-webhook, monthly-invoice-no-cancel. **No concurrent-duplicate case, no dispute case.**
- `docs/`: no refund/dispute policy doc; `docs/WEBHOOKS.md` lists `credits.changed` as covering refunds but says nothing about disputes.
- D060/D061 (Plannerie DECISIONS.md) cover Plannerie-side allowance refunds; they are not this task's surface but confirm the "compensating entry, never edit history" principle this repo already follows (`transactions_append_only` trigger, T066).

## Scope

In (Litesubs repo):

- `lib/services/refunds.ts` — add `applyPaymentDispute(input)` following `applyPaymentRefund`'s structure and guards: idempotent on `(stripeAccountId, disputeId)`; resolves the target on the owning account; **the credit policy is explicit and conservative** — a dispute does NOT revoke spendable units by default (the creator may win the chargeback; revoking would punish them for a loss they can contest), it marks the receipt as disputed and records the dispute for audit, and the creator resolves it explicitly (a later `charge.dispute.closed` with `funds_refunded` routes through the existing refund path, which DOES revoke remaining units). This is the "explicit consumed-credit debt/restriction handling" the acceptance asks for, stated rather than guessed.
- `app/api/webhooks/stripe/route.ts` — add `charge.dispute.created` and `charge.dispute.closed` cases wiring to `applyPaymentDispute` / the refund path respectively. No change to existing cases.
- `lib/refunds.integration.test.ts` — add: (a) **concurrent duplicate reversals** — two simultaneous `applyPaymentRefund` calls for the same purchase revoke once (the acceptance's proof clause); (b) a dispute marks the receipt disputed and revokes nothing; (c) a dispute closed with funds refunded routes through the refund path and revokes remaining units once; (d) a dispute is idempotent on replay.
- `docs/REFUNDS-AND-DISPUTES.md` (new) — the policy: what a refund does (revokes remaining units, partial moves money only), what a dispute does (marks, does not auto-revoke, creator resolves), why (the creator may win a chargeback), and the audit trail (append-only ledger, `requiresAdjustment`, the dispute row).
- `CHANGELOG.md`, `plans/076-refund-dispute.md` (this file).

Out (must not touch):

- `applyPaymentRefund`'s existing behavior — it is proved; the dispute path is additive and must not change refund semantics.
- The `transactions`/`credit_grants` schema or the append-only triggers (T066's territory).
- Plannerie-side allowance refunds (D060/D061) — different ledger, different product.
- A dispute **win/loss auto-resolution** beyond the documented policy — auto-revoking on `created` or auto-granting on a win are both product decisions; the conservative default (mark, don't revoke) is the minimum safe behavior and the record states it.
- Plannerie repo code.

## Commands (verified to exist at `fa6bfc5`)

| Command | Expected |
| --- | --- |
| `npm test` (offline) | all unit suites pass; DB suites skip |
| `MCP_TEST_DATABASE_URL=… npx tsx --import ./scripts/verify-targets.mts --test lib/refunds.integration.test.ts` | refund + new dispute/concurrency cases pass on a disposable DB |
| `npx tsc --noEmit` | clean |
| `npm run check` | baseline **185 errors / 18 warnings / 2 infos**; new files clean |

## Steps

1. **Drift check:** `git diff --stat fa6bfc5..HEAD -- lib/services/refunds.ts "app/api/webhooks/stripe/route.ts" lib/refunds.integration.test.ts` — expect empty.
2. Read `applyPaymentRefund` fully and mirror its guard structure in `applyPaymentDispute`; do not restate its logic, share the target-resolution helpers where they fit.
3. Wire the two webhook cases; keep existing cases untouched.
4. Add the four test cases; run; mutation-check at least one (e.g. make the dispute path revoke and confirm the "dispute revokes nothing" case fails, or remove the concurrency guard and confirm the double-revoke case fails).
5. Docs + changelog; commits in the repo's lowercase conventional style.
6. Plannerie ledger: T076 row → REVIEW + session log. Do not push/merge unless asked.

## Test plan

The new cases drive the real service against a disposable DB with real ledger fixtures (the acceptance's "real ledger fixtures"), including the concurrency case with `Promise.all` against the same purchase. No live Stripe call: the service takes plain inputs; the webhook cases are proved by the existing route-test pattern (the handler is driven directly where the route needs request scope, as T075 established).

## Done criteria (machine-checkable)

- `applyPaymentDispute` exists, is idempotent, marks the receipt disputed, and revokes nothing by default.
- `charge.dispute.created` / `charge.dispute.closed` are wired; `charge.dispute.closed` with funds refunded revokes remaining units once through the refund path.
- Concurrent duplicate refunds revoke once (proved with `Promise.all`).
- `docs/REFUNDS-AND-DISPUTES.md` states the policy and the why.
- Existing 9 refund cases still pass; `tsc` clean; `npm run check` at baseline; no diff outside in-scope files.

## STOP conditions

- The dispute credit policy needs a founder decision the conservative default cannot carry — record the decision point rather than inventing revocation behavior.
- The concurrency case cannot be proved without a schema change — record the gap; the advisory-lock pattern T066 used is the precedent if needed.
- The drift check contradicts the Current state section.
- Pressure to auto-revoke on dispute creation or auto-grant on a win — both are product decisions; the conservative default stands until decided.

## Maintenance notes

- T079 (reconciliation/repair) consumes the dispute row and the refund audit trail; keep them append-only.
- If a founder later decides disputes should auto-revoke, `applyPaymentDispute` is the single place that changes — the webhook wiring and the audit row stay.
- The `requiresAdjustment` flag is the seam where a future "convert refunded money to credits" creator action would land; it is deliberately not wired to anything automatic.

## Deviations recorded up front

- **Disputes do not auto-revoke credits.** The acceptance asks for "explicit consumed credit debt/restriction handling"; the explicit, conservative answer is: mark the receipt, record the dispute, let the creator resolve it, and route a funds-refunded closure through the refund path (which does revoke). Auto-revoking on creation would punish a creator for a chargeback they may win; that is a product decision, not a safe default.
- **The dependency on T070 is re-pointed** (D065): the money-path effects this task handles — consume, grant, refund — exist and are proved; reservation effects never will.
- **Teacher-visible resolution is the dispute row + `requiresAdjustment`, not a new UI.** Building a dispute-resolution dashboard is a separate surface with its own handoff; this task makes the state visible in the data and the docs, which is what "teacher-visible resolution and audit" minimally requires without inventing an admin screen.