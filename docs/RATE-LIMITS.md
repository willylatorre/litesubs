# Rate limits on the paid paths (T124)

A per-creator, rolling-hour budget on the operations that move money or spend
provider budget. It answers one question — "may this creator do this much work in
the last hour?" — and it deliberately does **not** answer "is this creator busy?".

## What was already guarded, and what was not

Two guards existed and neither is a rate limit:

- `credit_grants` refuses a debit the balance cannot cover. That stops a runaway
  loop only **after** it has drained the customer's credits.
- `lib/auth.ts` limits API-key verification to 1000 requests a minute
  (`rateLimit: { timeWindow: 60000, maxRequests: 1000 }`). That is a transport
  ceiling against key stuffing. A correctly authenticated loop sits comfortably
  under it while creating Stripe objects on every iteration.

Nothing bounded the **rate** of work a caller could ask for. This does.

## Where it is enforced

Each path is guarded in the **service** that owns it, not in the route, because
the dashboard's server actions and the MCP tools reach the same services:

| Path | Class | What one request can create |
| --- | --- | --- |
| `POST /api/v1/credits/consume`, MCP `consume_credits`, dashboard decrease | `credit_spend` | one `transactions` row plus allocations |
| `credits/grant`, MCP `grant_credits`, dashboard increase | `credit_grant` | one `transactions` and one `credit_grants` row |
| `startPurchase`, `startSubscription` (self-service, payment request, `enroll_customer`) | `checkout` | a Stripe Customer on first purchase, then a Checkout Session |
| `publishPlan` | `provider_object` | a Stripe Product and Price |
| `startNewAccountOnboarding`, `startExistingAccountConnection` | `provider_account` | a Stripe Account and an Account Link |
| `retryDelivery`, `sendTestEvent` | `outbound_delivery` | one outbound HTTP request to a creator-chosen URL |

A refusal is `429 RATE_LIMITED` with a `Retry-After` header, and it happens
before the debit, the grant, or the provider call.

### What is deliberately not limited

- **Reads.** `GET /customers`, `GET /transactions`, the dashboard. They spend no
  money and call no provider, and a list-and-refresh loop is legitimate.
- **The signed Stripe webhook.** Its rows record money Stripe has already taken.
  Refusing one would strand a paid grant behind a guard meant to prevent abuse.
  `fulfillPayment`'s `pending -> paid` claim is the correct guard there.
- **Retried publishes that never reach Stripe.** `publishPlan`'s early returns
  (`already_published`, `unchanged`, `NO_TERMS`) are checked before the budget is
  touched, because none of them calls Stripe.

## The numbers, and where they come from

`LEGITIMATE_BURST` is **30**, the largest batch this repository describes:
`docs/INTEGRATION.md` talks about provisioning "a whole class", and the sample
plan sells "10 tutoring credits, used one session at a time"
(`lib/sample-data.ts`). One call per student per event is a healthy integration's
shape.

| Class | Units | Attempts | Derivation |
| --- | --- | --- | --- |
| `credit_spend` | 120 | 120 | 4 × a class: booking, reschedule, completion, cancellation in one hour |
| `credit_grant` | 120 | 120 | same shape |
| `outbound_delivery` | 120 | 120 | same shape |
| `checkout` | 120 | 60 | 2 × a class; a class buys once and headroom covers abandoned retries |
| `provider_object` | 60 | 30 | one publish per plan; Premium removes the plan cap, so a class-sized catalogue is a real burst |
| `provider_account` | 20 | 10 | **judgement call.** Legitimate rate is "once, ever" |

`provider_account` is the one judgement call: creating a connected Stripe account
is a "once, ever" operation, so a tight ceiling costs a legitimate creator
nothing and bounds the one path that can mint an account. Every ceiling is far below the 1000/minute transport limit,
which is what makes this a domain limit rather than a redundant transport one.

## Why a table, an advisory lock, and no row on refusal

- **A table**, not a process-local counter: a counter works exactly until a second
  worker appears, then silently doubles the allowance. Postgres is the one thing
  every worker already agrees on.
- **An advisory lock** (`pg_advisory_xact_lock`, keyed by creator *and* class)
  around count-then-insert, because two simultaneous requests otherwise both read
  "118 of 120" and both insert. Measured: without the lock, 200 concurrent
  admissions wrote 12–17 rows against a cap of 10; with it, exactly 10, three runs.
- **No row on refusal.** The row *is* the budget. Inserting and then refusing
  would charge a caller for work that never ran.
- **A request that later fails still counts.** Admission precedes the work, so a
  retry loop against a broken provider is bounded — which is the abuse shape.

## The sweep, and why there is no worker

This repository has no scheduled worker: `docs/SUBSCRIPTIONS.md` and
`docs/MCP.md` both state that correctness never depends on a scheduled job. The
sweep therefore rides on `GET /api/health`, after its gate and after the report
(see `docs/OBSERVABILITY.md`). A deployment that never polls health keeps stale
rows; every admission query filters `created_at >= windowStart`, so an unswept
row can never affect a decision. The cost is disk, not correctness.

`sweepRateLimitEntries` keeps two windows of slack, so a row can never be deleted
while a concurrent query is still counting it.

## Configuration

None. There is no per-tier override and no environment variable, deliberately:
a limit whose value differs by deployment is a limit nobody can verify. The
budgets live in `lib/rate-limit.ts` and are asserted by `lib/rate-limit.test.ts`.

## What is not built

- No per-customer limit. The budget is the creator's, so minting a second API key
  or calling from the dashboard draws from the same allowance.
- No concurrency cap. That is a separate concern and a rate limit must not become
  a second answer to "is this creator busy".
- No admin override or bypass. A limit with an unrecorded escape hatch is a limit
  nobody can reason about. A legitimate burst above 30 is a product change, not a
  runtime flag.
