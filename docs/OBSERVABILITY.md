# Operator observability (redacted)

`GET /api/health` is an operator-only report on payment, credit-ledger, Connect,
and outgoing-webhook health. It exists so an operator can answer "is anything
stuck?" without opening a database console, and so its answer can be read next to
Plannerie's equivalent surface, which is shaped the same way.

It is **not** a public liveness probe. Nothing here is an uptime check: every
field is a count of rows that are in a state worth looking at.

## The contract: counts and codes only

The response is a **closed set**. Every value is one of:

- an integer count,
- a boolean,
- an ISO timestamp (`generatedAt`),
- a string drawn from a published allowlist (a status, a grant kind, a currency,
  a failure code, a check code),
- or a fixed disclosure string that names what is *not* measured.

No value from a row is ever passed through, and no row value is ever used as an
**object key**. A value outside its allowlist is counted as `unrecognized*` and
drops its text. That is what makes the surface safe to expose over HTTP: an
adversarial row — an email in a status column, a `pi_…` id in `lastError`, a
provider message quoting a key — has no path into the response. `lib/observability.test.ts`
proves it by feeding exactly those rows and asserting the serialized report
matches none of the shapes.

This extends the rule already stated in `lib/api-response.ts`: provider errors can
echo API keys, so log the category and never the object. Here the same rule is
applied to a whole report.

### Never present

| Not exposed | Why |
| --- | --- |
| Customer emails (`user.email`, `invites.email`, `creator_customers.email`) | Identity, and the most direct PII in the schema. |
| Stripe ids (`acct_`, `cus_`, `pi_`, `evt_`, `cs_`, `sub_`, `re_`) | Each is a live handle to another party's account. |
| API keys, signing secrets, key fragments | The original reason the log discipline exists. |
| Provider prose / Stripe error messages | Can echo request details, key fragments, and account ids. |
| Raw webhook bodies | `webhook_deliveries.payload` is stored verbatim for retry, so it contains whatever the event carried. |
| Money amounts | See `spend` below. |

### The `spend` section deliberately states no figure

`lib/services/reporting.ts` derives money from **receipts**, per currency, and is
the only owner of gross/net/refunded. A thinner second total here would be a
number nobody could reconcile. So `spend` reports **receipt counts per currency**
(paid-or-refunded one-time payments plus paid subscription invoices) and carries
two explicit arrays:

- `measures` — what the counts above are actually derived from;
- `doesNotMeasure` — gross/net/refunded amounts, Stripe fees, payouts, take rate,
  conversion, churn, per-creator breakdowns, and any provider message.

A consumer that reads `doesNotMeasure` cannot mistake the section for revenue.

## The gate: a shared secret, because there is no admin role

There is no admin/role model in this application (`app/db/auth-schema.ts` has no
role column, and `lib/auth.ts` registers no admin plugin). Inventing one for a
machine caller would mean a new column, a new session claim, and a new escalation
path. The gate is therefore a single shared secret:

```http
GET /api/health
Authorization: Bearer $OBSERVABILITY_SECRET
```

- Compared with `timingSafeEqual` over SHA-256 digests of both sides, so a length
  difference neither throws nor leaks the secret's length.
- The configured value is trimmed, so a trailing newline in a secret file works.
- **Unset, empty, or shorter than 32 characters disables the endpoint** (`503
  NOT_CONFIGURED`), never opens it. An endpoint that reports platform-wide health
  must fail closed.
- A wrong, empty, or missing header is `401 UNAUTHORIZED`.
- Both answers are stable codes with generic messages, and neither distinguishes
  "unset" from "wrong" to the caller. The only diagnostic is one `console.error`
  with `{ reason: "missing_or_short_secret" }`, which carries no value.
- A loader failure is the existing `errorResponse` path: a generic
  `500 INTERNAL_ERROR` and a log line with the error's *name* only.
- Every response, success or failure, sets `Cache-Control: no-store`.

A refactor that lets the report past the gate fails
`lib/observability.test.ts` ("answers 401 for a wrong secret and never loads the
report" asserts `load` is not called).

## What each check means

`checks[]` is the alertable surface: `{ code, level, count }`. `level` is `warn`
when `count > 0` and `ok` otherwise. There is deliberately **no severity tier**:
a "critical" boundary would be a number nobody derived from anything.

| Code | Non-zero means |
| --- | --- |
| `payments_pending_stale` | A Checkout has been `pending` for ≥ 1 hour: abandoned, or a webhook that never arrived. |
| `invoices_uncredited_stale` | A paid subscription invoice has had no `credited_at` for ≥ 1 hour: recorded money, missing grant. |
| `webhook_deliveries_pending_stale` | An outgoing delivery has been `pending` for ≥ 15 minutes. Delivery is inline, so this should be 0. |
| `credit_grants_duplicate_source` | More grants name one `source_transaction_id` than the partial unique index allows. `credit_grant_source_unique_idx` should keep this at 0; non-zero is a real defect. |
| `credit_grants_expired_not_reclaimed` | A grant still holds units past its expiry. `.remaining > 0`, so a debit outside a usable window will skip it — but the row has not been materialized by `expireGrants`. |
| `connect_disconnect_failures` | A disconnect attempt did not finish. A count only; the stored reason names Stripe objects and is not read. |
| `unrecognized_rows` | A row carried a value outside an allowlist or a field that could not be parsed. A number, never the value. |

Thresholds are exported (`STALE_PENDING_PAYMENT_MS`, `UNCREDITED_INVOICE_MS`,
`STALE_WEBHOOK_DELIVERY_MS`) and tested at the inclusive boundary.

## Reading the credit section

`credit_grants` is the source of truth; `enrollments.credits` is a cache
maintained by `lib/services/credit-balance.ts`. This surface reads the grants,
never the column:

- `grantedUnits` = Σ `amount`
- `remainingUnits` = Σ `remaining` (expired rows included)
- `settledUnits` = granted − remaining (spent, refunded away, or expired)
- `outstandingUnits` = Σ `remaining` where `remaining > 0` and not expired — the
  same predicate as `usableGrantFilter()` in `lib/services/credit-balance.ts`
- `expiredNotReclaimedUnits/Grants` = units still on grants whose expiry has passed

A `period` grant whose invoice is missing would show as `invoices_uncredited_stale`
on the invoice side and as absent units here; the two counts are complementary,
not redundant.

## Read shape

`lib/services/observability.ts` selects only the columns each count needs and
reduces `connected_accounts.disconnect_failure` to a boolean **in SQL**. A row
this module never reads cannot be leaked by a later edit to the mapping. It scans
a 7-day window, newest first, capped at 5000 rows per table: health is a question
about now, and an unbounded scan is a wider exposure surface than the question
needs.

## Deliberately not built

- No dashboard page, no chart, no alert delivery, no external monitoring vendor.
  The endpoint returns JSON for whatever already reads JSON.
- No admin role.
- No write path: this surface reports state and retries nothing.
- No migration and no schema change. `drizzle-kit generate` remains unusable
  (see [Database migrations](../README.md#database-migrations)); nothing here
  needed one.

## One maintenance hook, added by T124

T124's rate-limit table needs an occasional sweep of rows that have aged out of
the window, and this repository has no scheduled worker to attach one to. Rather
than add an always-on process whose only failure mode is silent, the sweep rides
on this endpoint: `handleObservabilityRequest` takes an optional `sweep` callback
that runs **after** the gate and **after** the report is built.

- After the gate, so an unauthenticated caller cannot trigger a `DELETE`.
- After the report, so a slow sweep cannot delay it.
- Failure is logged as a category and swallowed, so a pruning problem never
  hides a health report.

That is a deliberate trade, not an oversight: an operator who polls health prunes
the table as a side effect, a deployment that never polls it keeps stale rows,
and disk is the only cost because every admission query filters
`created_at >= windowStart`. The sweep is not part of the report shape, so this
contract is unchanged.
