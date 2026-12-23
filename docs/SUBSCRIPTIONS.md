# Creator-owned payments and subscriptions

Status: agreed architecture and implementation scope.

> **Superseded in part.** The 1% application fee described in older history was
> removed. The current rule is direct charges with **no commission**, and the
> platform is paid for by a free/Premium tier split. See `docs/REFOCUS.md`.

## Purpose

liteSubs supplies software for creators to sell credit packs and monthly plans.
The creator supplies the service and owns the customer payment relationship.
Products, Prices, Customers, payments, and subscriptions live on the creator's
connected Stripe account. liteSubs takes no commission; it is paid for by an
optional Premium subscription on the platform account (`docs/REFOCUS.md`).

Use Stripe's normal subscription lifecycle, retries, invoices, and billing portal.
Do not build a competing billing engine or a configurable policy framework in v1.

## Agreed defaults

- Direct charges for both one-time packs and subscriptions; no platform-charge
  fallback. A direct charge means the Checkout Session is created **as** the
  connected account (`Stripe-Account` request option) with no application fee and
  no `transfer_data`. Adding `transfer_data` would silently make it a destination charge,
  moving the charge, Stripe fees, refunds, and chargebacks onto the platform, so
  the direct-charge adapter is the single place that creates these sessions.
- The `card_payments` capability is what direct charges require; the aggregate
  `charges_enabled` flag alone is not sufficient readiness.
- Full Stripe Dashboard for creators, with summaries and a Dashboard link in liteSubs.
- Stripe bills creators for processing fees and manages connected-account negative
  balance liability under the selected account configuration. Direct charges alone
  do not establish these responsibilities or eliminate all platform obligations.
- Support existing-account connection and new-account onboarding. Verify the current
  supported connection flow and account eligibility before implementing it.
- Platform fee: none. `application_fee_percent` defaults to `0` and the column is
  retained only so historical subscriptions keep the rate they were charged at.
- Monthly subscriptions only. Store the interval explicitly; yearly UI is deferred.
- Monthly credits do not roll over, and recurring plans have no paid top-ups.
- Cancel at period end; allow resume before cancellation takes effect.
- Access and monthly credits last until the paid period ends, including after a
  cancellation request. This standard default supersedes the earlier suggestion
  that cancellation would freeze monthly credits indefinitely.
- Failed renewal payments do not extend the paid period or grant new credits.
  Stripe handles retries; a successful retry grants credits once for the original
  invoice's service period, not a new month beginning at retry time.
- Customer billing portal is scoped to the creator's account. Allow payment-method
  management and invoices; disable plan switching. Keep in-app Cancel / Resume.
- Existing subscribers keep their purchased price and credit allowance.
- Unpublishing stops new sales, not existing renewals. Cancellation is separate.
- Full refunds revoke only remaining credits attributable to the refunded payment.
  Consumed credits remain in history; balances never become negative. Partial
  refunds require an explicit creator credit adjustment. Refund is not cancellation.
- Manual recurring grants expire with the current paid period. Complimentary
  grants without a paid period require an explicit expiry date and do not create
  an automatically renewing free subscription.

These are fixed defaults for v1. Creator-configurable policies can be added later
when there is evidence they are needed.

## Domain model

| Entity | Responsibility |
| --- | --- |
| `connected_accounts` | Creator's Stripe account identity, responsibilities, and payment readiness. |
| `plans` | Editable service identity: name, description, booking integration, availability. |
| `plan_versions` | Immutable published commercial terms: price in minor units, currency, credits, billing mode, interval, and account-scoped Stripe Product/Price references. |
| `enrollments` | Customer-to-plan relationship and credit balance projection. Not recurring billing. |
| `creator_customers` | Local user to Stripe Customer mapping scoped to the connected account. |
| `subscriptions` | Stripe subscription identity, purchased version, fee rate, lifecycle state, and paid-through information. |
| `subscription_invoices` | Account-scoped invoice receipt/idempotency key, paid amount, and the exact service period credited. |
| `payments` | Financial receipts and payment/refund state, with account-scoped Stripe references and actual application fees. |
| `credit_grants` | Granted units, remaining units, source payment or manual adjustment, and expiry. |
| `credit_ledger` | Append-only grants, consumption, expiry, and adjustments; consumption allocations identify the affected grants. |

Retain the connected account identity on account-owned records. Do not derive a
historical payment's account from a creator's current connection: reconnection or
account replacement must not redirect operations to the wrong Stripe account.

Only add fields and tables needed for these responsibilities. Do not duplicate
commercial terms across subscriptions when the immutable version already owns them.
Separate Stripe's reported billing period from the period actually paid and granted.

## Service boundaries

- Thin UI actions, REST routes, and MCP tools call shared domain services.
- A server-only Stripe adapter owns account-scoped API calls and error translation.
- Plan publishing provisions Stripe objects using stable idempotency keys. Local
  drafts are allowed before onboarding; published versions require successful
  provisioning and payment readiness. No half-provisioned offer is purchasable.
- One checkout service serves self-service purchases, creator enrollment, and
  customer-specific payment requests. Prefer authenticated, single-use Checkout
  Sessions over duplicating customer-specific logic in reusable Payment Links.
- Credit services own consumption, expiry, grants, and refund-related revocation
  across UI, API, MCP, and booking integrations.
- Stripe remains authoritative for billing state and money movement; the local
  credit ledger remains authoritative for units of service.

## Reliable fulfillment

- Verify webhook signatures and resolve the connected account from event context.
- Handle one-time Checkout completion and asynchronous payment success, granting
  only when payment is confirmed. Never fulfill from the success page.
- Fulfill recurring allowances from eligible paid subscription invoices, not from
  Checkout completion as well. Do not grant extra allowances for proration invoices.
- The renewal lifecycle above is proved at the signed-webhook boundary by
  `lib/webhook-invoice.integration.test.ts` (T074): signed events through the
  exported route handlers, with grant-once, redelivery, failed-invoice,
  out-of-order and tamper/forgery cases. The ratified policy is Plannerie's
  `DECISIONS.md` D073: no rollover, credits expire at the paid period end, grace
  is Stripe's own retry schedule, and mid-period upgrades are out of scope while
  plan versions are immutable.
- Use invoice line/service-period information for the purchased subscription item;
  do not assume the invoice's top-level period describes the entitlement period.
- Database-enforced fulfillment keys prevent concurrent deliveries from granting
  twice. Persist payment receipts even when their service periods have expired.
- Lock the enrollment/grants and atomically commit payment fulfillment, grants,
  balance updates, and ledger entries. Expired or older periods cannot restore an
  allowance or overwrite a newer paid allowance.
- Enforce expiry in the credit service at read/consumption time, independently of
  webhook timing. Scheduled cleanup can materialize expiry ledger entries but must
  not be the sole access-control mechanism.
- Mirror subscription changes without assuming event delivery order. Recover
  current Stripe state where necessary, using the owning account's context.
- Reconcile refunds against the source payment's grants. Stripe handles financial
  refunds; liteSubs synchronizes payment state and the agreed credit effects.
- Recheck current merchant payment capability before sales. Disconnection or
  restricted capability stops new sales and produces a visible operational warning.

## Operator setup: Stripe credentials

The app can be deployed with Stripe misconfigured, and every payment action will
fail. Both failure modes are permanent until an operator fixes them, so they are
reported as "Stripe is not set up correctly for this app" rather than as an
outage — retrying cannot help. Anything still saying "temporarily unavailable" is
a real transport/5xx problem.

Two independent things must be true.

### 1. Connect is enabled on the platform account


Connect is a platform-level signup, not a per-key setting. With it disabled,
Stripe rejects account creation with `You can only create new accounts if you've
signed up for Connect`. Enable it once at
`https://dashboard.stripe.com/connect` for the account the secret key belongs to.
A sandbox account can be in this state while still answering ordinary reads,
which is why the key alone looks healthy.

### 2. The key grants every scope the app uses

A full secret key (`sk_…`) already has all of these. A **restricted key
(`rk_…`) must be granted each one explicitly**, and Stripe reports a missing one
as `403 more_permissions_required`:

| Scope | Needed for |
| --- | --- |
| Accounts — write (`connected_account_write`) | Creating creator accounts (`accounts.create`) |
| Account Links — write (`account_link_write`) | The hosted onboarding link (`account_links.create`) |
| Accounts — read (`connected_account_read`) | Refresh/sync of readiness |

Checkout, catalog, refunds, subscriptions, and billing portal scopes are also
required, but are usually already present. The endpoint list the app calls lives
in `lib/stripe-connect.ts`, `lib/stripe-offers.ts`, `lib/stripe-direct-charges.ts`,
`lib/stripe-subscriptions.ts`, `lib/stripe-billing-portal.ts`, and
`lib/stripe-refunds.ts`.

Verify by opening **Payments → Set up payments**. Success means a Stripe-hosted
onboarding page loads. A "not set up correctly" toast means one of the two items
above is still missing; the server log records the Stripe error category and
request id (`Stripe request failed { type, requestId }`) without echoing the key.

Do not paper over a missing scope by widening the key silently, and never log or
paste the key itself — Stripe's permission message includes a key fragment.

### 3. The webhook endpoint must be a *Connect* endpoint

liteSubs sells with direct charges, so a purchase happens **on the creator's
connected account**. Stripe raises those events against that account, not the
platform, and only delivers them to a webhook endpoint marked as a Connect
endpoint (`connect: true`) with the relevant `*.connect` events enabled.

The handler depends on this in two ways:

- It reads `event.account` (the connected account id) to decide whose credits to
  grant and which subscriptions to update. Platform-level events carry no
  `account`, and the code deliberately bails out (`if (!eventAccountId) return`)
  rather than guessing.
- Credits are granted **only** by the webhook. The success page never grants, and
  there is no cron or polling reconciliation, so a missing event means a paid
  customer never receives credits.

Required on the Connect endpoint (`https://<host>/api/webhooks/stripe`):

| Event | Why |
| --- | --- |
| `checkout.session.completed` | One-time pack fulfillment and subscription attach |
| `checkout.session.async_payment_succeeded` | Delayed payment methods |
| `checkout.session.expired` | Close the abandoned purchase |
| `invoice.paid` | Monthly allowance per paid period |
| `invoice.payment_failed` | Stop/renewal handling |
| `invoice.payment_action_required` | 3DS/SCA on renewal |
| `customer.subscription.updated` | Cancel/resume, period changes |
| `customer.subscription.deleted` | Terminal state |
| `charge.refunded` | Revoke only the refunded units |
| `account.updated` | Capability/readiness sync |
| `account.application.deauthorized` | Creator revoked platform access |

Verify with the API, not the dashboard summary — a platform endpoint looks
healthy while receiving none of these:

```bash
curl -s https://api.stripe.com/v1/webhook_endpoints -u "$STRIPE_SECRET_KEY:" \
  | jq '.data[] | {url, connect, enabled_events}'
```

`connect: false`, or a short `enabled_events` list, means fulfillment is dark.

The deployed live endpoint is `we_1UcneaRWjb7lNeYoPJYSUV8Y` (11 events). Its
signing secret is `STRIPE_WEBHOOK_SECRET`; rotating the endpoint means updating
that variable and redeploying, since verification fails closed with
`400 Invalid signature`.

A platform endpoint on the *same URL* is not a harmless duplicate: it delivers
its own subset to the same handler, so every event it subscribes to is processed
twice. Keep exactly one Connect endpoint per host. The previous Better Auth
plugin endpoint (`/api/auth/stripe/webhook`) is dead — that plugin is gone — and
should not be recreated.

### 4. Connect OAuth client id, for "Connect with Stripe"

`STRIPE_CONNECT_CLIENT_ID` enables the OAuth path (`/api/connect/oauth/start`).
The creator authorizes liteSubs on Stripe's own page, which also lets someone
with no account create one there, so it covers both cases. Without this variable
the button falls back to creating the account for the creator, so payments still
work — but the OAuth option stays hidden.

Two more settings are required in the same Connect settings area, and neither is
detectable from the client id alone:

1. **Enable Standard OAuth.** A client id can be valid and present while the flow
   is switched off, in which case Stripe answers the authorize request with
   `400 Standard OAuth is disabled for this Stripe Connect integration. If you
   own this integration, you can enable the Standard OAuth flow in the Connect
   Settings page in your dashboard.` Enable it under Connect → Settings → OAuth.
2. **Register the callback** under Connect → Settings → Redirects:

   ```
   https://<your-host>/api/connect/oauth/callback
   ```

   For local development register `http://localhost:3000/api/connect/oauth/callback`
   too. `oauthCallbackUrl()` in `lib/services/connect.ts` builds it from the app
   URL, so the host must match exactly. This is a public client id, not a secret
   key; do not add it as a secret.

Check the configuration without creating anything — the authorize endpoint is a
plain GET that renders Stripe's page:

```bash
curl -sL "https://connect.stripe.com/oauth/authorize?response_type=code&client_id=$STRIPE_CONNECT_CLIENT_ID&scope=read_write&redirect_uri=$(python3 -c 'import urllib.parse;print(urllib.parse.quote("https://<your-host>/api/connect/oauth/callback",safe=""))')&state=probe"
```

A JSON error means the flow is still disabled or the redirect is unregistered; an
HTML authorization page means OAuth is ready.

### Which account shapes may sell

`checkCompatibility` decides this from the **responsibilities**, never from
`controller.type`. Two shapes are legitimate:

- **Self-controlled** (`type: "account"`): a Standard account the business made
  itself and connected over OAuth. Stripe returns *only* `{type: "account"}` for
  these. Full Dashboard, own fees and Stripe liability are inherent to Standard,
  so the absent sub-fields must not read as "unknown configuration".
- **Platform-created** (`type: "application"`): every account our onboarding flow
  creates is this, with `is_controller: true`, and the field cannot be supplied
  on creation. Allowed only with full Dashboard, fees `account`, losses `stripe`.

Rejecting on `controller.type` alone made every platform-created account
permanently unsellable while also rejecting Standard OAuth accounts, so both
onboarding routes dead-ended.
