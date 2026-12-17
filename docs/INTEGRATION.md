# Integration contract: liteSubs as a platform other products can drive

Status: **I1 and I2 implemented** (2026-11-23). Extends `docs/REFOCUS.md` and
`docs/PLATFORM-BILLING.md`. I3 is Plannerie-side; I4 is partial (prose casing done).

## Ownership model

liteSubs is a product in its own right that **any** platform can drive. Plannerie
is one customer of it, not a special case.

- **Creator is the tenant.** Each teacher optionally creates their own liteSubs
  account — their own Stripe Connect, their own plans, their own customers.
- **Plannerie is a client**, holding one connection per teacher who enabled it.
- **The learner is the teacher's customer.** Never a Plannerie user (Plannerie
  D019), and not a "platform user" either.

Consequence: nothing in liteSubs may assume Plannerie. No `plannerie` columns, no
branching on the caller's product, no Plannerie-shaped response. The only shared
thing is the API contract and the brand attribution.

## The sibling channel: platform connect (T296)

The key-paste flow above remains the general contract and is unchanged. For the
platform that owns the product, there is an additional, **additive** channel that
removes even that one step: `POST /api/platform/connect`, authenticated with the
same `PLATFORM_SPONSORSHIP_SECRET` as sponsorship. It provisions the account,
grants sponsored Premium and mints the scoped key server-to-server, so the
teacher only ever clicks "Enable" in Plannerie. Money setup (Stripe Connect KYC
and payouts) stays with the teacher through `/api/platform/payments`. Neither
endpoint changes the behavior of any existing client.

## Money model

Stripe Connect is the single supported seller-payout provider; liteSubs holds no
custodial balance and makes no manual payout promise. The full statement — what
"supported countries/currencies" means here, how restricted accounts behave, and
why there is no provider menu — is in [`docs/MONEY-MODEL.md`](./MONEY-MODEL.md)
(T075/LS011, recording D018).

## The flow: "connect liteSubs" with one API key

A liteSubs API key already carries the scopes it was minted for, so one pasted
string authorizes exactly what a delegated grant would. There is no consent
screen, no Client ID Metadata Document, and no PKCE.

1. The teacher creates a key in liteSubs (**Developers → API keys**) with the
   scopes the platform needs, or a connected client mints one for them via
   `POST /api/v1/integrationkeys`.
2. They paste it into the platform's own settings screen.
3. The platform verifies it against `GET /api/v1/me` — which returns the creator
   id, name, tier and the credential's own scopes — and stores it encrypted.
4. From then on the platform provisions learners and consumes credits with no
   further teacher action.

**An earlier draft of this document specified OAuth + CIMD + PKCE.** It was
dropped, and the reason is worth recording so nobody rebuilds it: liteSubs's CIMD
validator refuses a `client_id` that resolves to a private address, and loopback
is exempted only for `redirect_uris`. A local connect therefore returned
`invalid_client` regardless of configuration, which made the whole flow
untestable outside a public deployment. An API key has no such restriction.

## Resolved — one credential can now both manage and consume

This used to be a blocker. `requireScope` refused every creator scope to a machine
key ("Machine keys can only consume credits"), which forced any integration that
did more than spend credits into an OAuth app.

That restriction is gone. A key stores `{ resource: [action] }`, and
`apiKeyPrincipal` derives the principal's scopes from the stored key — the same
`requireScope` then authorizes either transport identically. What keeps it safe:

- **Scopes come from the key, never from the request.** Nothing a caller sends can
  widen its own access.
- **`credits:consume` stays API-key-only.** The credential that spends money
  should be one a teacher can name and revoke on its own, not folded into a broad
  management grant.
- `mintIntegrationKey` deliberately omits `webhooks:manage`: a delegated key must
  not choose where a tenant's data is sent.

## The credential lifecycle (T067)

What a key is, and every operation on it, proved at the HTTP boundary by
`lib/credentials.integration.test.ts`:

- **Creation** (Developers → API keys, or `POST /api/v1/integrationkeys` for a
  connected platform) shows the raw key **once**. It is stored as a SHA-256
  digest; the list endpoint and every later read return metadata only. Dashboard
  keys default to `credits:consume` alone; a platform-minted key holds the
  delegated scopes its caller was granted.
- **Use.** Send it as `x-api-key`. Scopes come from the stored key, never from
  the request. A read-scoped key (`plans:read`) is refused `plans:write` with
  `403 INSUFFICIENT_SCOPE` and writes nothing; a consume-only key is refused
  plan reads. One creator's key can neither read nor list another creator's
  tenant.
- **Expiry.** A key may carry an expiry; verification of an expired key is
  refused with `401 KEY_EXPIRED` and the row is deleted by the verifier.
- **Revoke.** Disabling the key (`enabled = false`, or delete) refuses the next
  verification immediately. It answers `401 INVALID_API_KEY` — the **same**
  refusal as an unknown key, on purpose: distinguishing "revoked" from "never
  issued" would confirm a key was once minted, which is an enumeration oracle.
  The caller's action is identical either way (get a new key), so the ambiguity
  costs nothing and closes the leak.
- **Rotation** is revoke-then-create: a key's hash cannot be re-read, so there
  is no in-place "new secret, same key". Mint the replacement with the same
  scopes, verify it works, revoke the old one.
- **Rate limits.** Two layers: a transport ceiling against key stuffing
  (1000/min, `lib/auth.ts`) and a per-key window (`rate_limit_*` columns). Both
  answer `429 RATE_LIMITED` with `Retry-After` when the delay is known — the
  per-key window since **T280**; before that it surfaced as a generic `401`,
  which made a rate-limited caller look like it had a bad key and retry
  immediately. T124's domain limits on the money paths have always answered
  `429` + `Retry-After`.

## The versioned contract (T068)

The machine-readable contract for `/api/v1` lives in **`contract/`**, generated
from `lib/contract.ts` (which imports the services' real zod schemas — never a
copy):

- `contract/openapi.json` — OpenAPI 3.1 document: every endpoint group the
  route table answers, its scopes, request schemas (zod 4 `z.toJSONSchema`),
  response field contracts, the full error-code catalog with statuses, the
  scope list, and an `x-known-gaps` section.
- `contract/fixtures.json` — one fixture per endpoint: method, path, scopes,
  response fields, idempotency metadata.
- `contract/CHECKSUMS` — sha256 per file plus the version tag.

**Pinning (for Plannerie and any consumer):** vendor the three files with the
git tag or commit they were generated from, verify the checksums before use,
and treat a checksum mismatch as a contract change. Regenerate with
`npx tsx scripts/emit-contract.mts`; output is deterministic, so an unchanged
contract produces byte-identical files (pinned by `lib/contract.test.ts`).

**Compatibility rules:** additive response fields are minor. Removing,
renaming, or re-statusing a field, or changing a status code, is breaking and
requires a version bump (`CONTRACT_VERSION`) and a new artifact tag.

**What v1 does not include (stated in the artifact's `x-known-gaps`):**

1. **Credential failure shapes** — resolved by T280: a per-key rate refusal now
   answers `429` with `Retry-After`, and an expired key reports `KEY_EXPIRED`. A
   revoked key is still reported as `INVALID_API_KEY` rather than a distinct
   code, deliberately — distinguishing it from an unknown key would confirm a
   key was once minted.
2. **Cursor pagination** — lists paginate with `limit`/`offset` only
   (limit 1–100, default 50). Cursor pagination is in the target contract
   (LITESUBS.md §3) but is a compatibility event owned by T070/T080.
3. **Idempotency coverage** — request idempotency keys exist only on
   `POST /credits/consume` (same key + same inputs replays the original
   receipt; same key + different inputs is 409 `IDEMPOTENCY_CONFLICT`,
   fingerprinted on customer, plan, amount, type and reason). Other mutations
   are either naturally idempotent (`POST /customers` by `(creator, email)`)
   or not keyed.
4. **Version negotiation** — the surface is `/api/v1` with no per-request
   version header.

## Gap B — there is no "create my customer" endpoint

`enrollCustomer` with an unknown email creates an **invite**; the learner must
sign up and claim it. That is correct for self-serve, and wrong for a teacher
setting up a class on Monday morning.

**Built:** teacher-initiated provisioning, as a distinct operation:

- `POST /api/v1/customers` (`customers:write`) with `{ email, name?, plan? }`:
  - if a liteSubs user with that email exists, link them as this creator's
    customer (no duplicate account);
  - if not, create the account **unclaimed**, and send the standard invite so the
    learner later sets a password and can see their own balance;
  - never email a temporary password. An emailed default password is a
    credential in a mailbox, and the invite flow already proves the address.
- Idempotent per `(creator, email)`: calling twice returns the same customer.
- **Naming a `plan` enrolls them at the same time**, which is what makes the
  customer immediately grantable. Every credit operation targets an enrollment,
  so without one `credits/grant` returns `NOT_FOUND`. The enrollment starts at
  zero credits — a grant is a separate, auditable ledger entry.

Then `enroll_customer` / `grant_credits` work against that customer immediately,
so the teacher can hand out credits before the learner has ever logged in.

> **Defect found and fixed (2026-11-23).** Provisioning originally wrote only a
> `creator_customers` row, but every read path — `resolveCustomer`,
> `GET /customers`, `POST /enrollments`, `credits/grant`, `credits/consume` —
> resolves a customer through **enrollments**. The endpoint therefore returned a
> `customerId` that every follow-up call rejected with `NOT_FOUND`, and the
> customer did not appear in `GET /customers` at all. A consumer following this
> document could provision a whole class and then grant nobody credits. The
> original test passed because it inserted the enrollment by hand.

## Gap C — the learner still has to buy

Unchanged and intended: the teacher sends the link, the learner pays normally.
Planning assumes **consume works for an unclaimed customer** — the credit ledger is
keyed by enrollment, not by the learner being signed in. Worth a test.

**Resolved (2026-12-14, T073).** The assumption is now proved: an unclaimed
customer can be debited, and `lib/integration-contract.integration.test.ts`
covers the debit against an unclaimed customer. The headless checkout below is
the other half of "the learner has to buy": a platform can start the purchase.

## Headless checkout (T073/LS009)

`POST /api/v1/checkouts` (scope `customers:write`) starts a prepaid-pack
checkout with a machine credential — no browser session, no dashboard.
For lesson reservations, pass `expectedPlanVersionId` from `publishedTerms.id`
and an allowlisted `returnUrl`. This pins the offer, also supports published
monthly plans, and gives the buyer a 35-minute Stripe Checkout window.
Monthly checkout refuses a second enrollment when a subscription is already
pending or active; existing subscribers can spend their existing credits.

Use `GET /api/v1/checkouts/:id` with the same creator credential and the returned
`paymentId` to reconcile a reservation. An unpaid receipt is `pending`; it becomes
`paid` only after the verified Checkout webhook grants pack credits or the first
paid monthly invoice grants its allowance. The return URL carries no payment proof.

```json
{ "planId": "…", "customerId": "…" }
```

or, for a buyer with no liteSubs account yet, by email (provisioned unclaimed
per the rules above):

```json
{ "planId": "…", "customerEmail": "buyer@example.com" }
```

- **Trusted metadata.** Price, currency, credits, and the Stripe account come
  from the **stored published plan version**, never the request. A body that
  smuggles `price`/`currency`/`creatorId` is ignored, not honored. An
  unpublished or unprovisioned plan is refused (`PLAN_NOT_PUBLISHED`,
  `PLAN_NOT_PROVISIONED`).
- **Tenant binding.** `customerId` must be linked to the credential's creator;
  another creator's customer is `NOT_FOUND` (404, not 403 — no enumeration
  oracle), and no checkout session is created for a cross-tenant buyer.
- **Safe callback URLs.** `returnUrl` is optional; when given it must be
  same-origin with the app or on `HEADLESS_CHECKOUT_RETURN_HOSTS`
  (comma-separated). An off-host URL is `RETURN_URL_NOT_ALLOWED` **before any
  receipt or provider call** — arbitrary return URLs on a money path are an
  open-redirect/phishing surface.
- **Idempotency.** Each call writes one pending `payments` receipt; the receipt
  id is the Stripe idempotency key (`litesubs:checkout:<paymentId>`), so a
  retried session creation reuses the original. The receipt is written before
  the Stripe call, so a charge can never exist without a local record.
- **Guest versus login (the honest answer).** A buyer with no liteSubs account
  is provisioned unclaimed and pays through Stripe-hosted checkout; they claim
  the account later via the standard invite. No login friction is invented, and
  none is hidden: the learner still pays, exactly as the teacher-sent-link flow
  does.
- **No live charge in tests.** The proof suite drives a stub Stripe adapter, so
  no Stripe object is created; the real-adapter path is covered by the existing
  purchase integration suite, which is re-run to prove the dashboard path is
  unchanged.

## The business projection (T078/LS014)

The read APIs (`GET /plans`, `/customers`, `/customers/:id`, `/transactions`,
`/invites`, `/me`) are the trusted projection a platform reads. What they
guarantee, proved by `lib/business-projection.integration.test.ts`:

- **Two-creator isolation through the read surface.** A credential reads only
  its own creator's plans and customers — in lists and by id. Another creator's
  customer by id is refused (403/404), never silently empty.
- **An external customer id, distinct from the learner's account id.**
  `GET /customers` and `GET /customers/:id` carry `externalId`: a stable, opaque
  per-(creator, learner) reference (`cus_ext_…`) a platform stores instead of the
  account id, which doubles as the learner's login identity (D019: the customer
  is a commerce counterparty, never a Plannerie user). The same learner is a
  different customer to a different creator, and the ids do not correlate.
- **`asOf` on balance reads.** The instant the balance was computed. The balance
  is derived at read, so `asOf` is the read instant — it lets a consumer judge
  the staleness of a value it cached, without implying a cache that does not
  exist.
- **Response privacy.** No OAuth/Stripe tokens, no internal Stripe identifiers
  (the connected account id, Checkout session, application fee), no secrets, no
  excess PII beyond the name/email the commerce flow requires. The transaction
  view's Stripe-identifier exclusion is proved separately in
  `lib/integration-contract.integration.test.ts`.
- **Consumed credits remain LS truth.** The read balance reflects the grants
  (the source of truth, T066), not a stale enrollment cache.

**Booking status is not part of the projection.** Booking lives in Plannerie
(REFOCUS); liteSubs has no booking surface to project, and inventing one would
rebuild the deleted feature.

## Where bookings hook in

Plannerie owns scheduling (T200). The join is one call each way:

- on confirm: `POST /api/v1/credits/consume` with `idempotency_key: booking:<id>`;
- on policy-allowed cancel: a compensating grant keyed `cancel:<id>`.

liteSubs knows nothing about bookings. It knows "spend N" and "give back N".
A platform with no bookings uses the same two calls for anything else.

## Reconciliation and repair (T079/LS015)

The money path is operable, not just correct. Two endpoints, both behind
`webhooks:manage`, both refusing machine API keys:

- `GET /api/v1/reconcile` — a read-only report comparing the payment receipts,
  the credit ledger, and the webhook delivery table. It returns **findings**
  (ids and counts only — no payloads, no secrets, no customer bodies) in four
  kinds: `payment_stuck_pending` (pending past a bounded age, default 48h),
  `paid_without_ledger` (a paid purchase with no ledger row), `grant_without_source`
  (a grant whose source transaction names nothing), and `delivery_exhausted`
  (a failed delivery past its attempt bound).
- `POST /api/v1/repairs` — one repair operation. **Dry run is the default**; a
  live run requires the explicit flag *and* an `operationId` never used by this
  creator (unique per creator, so a replay is refused with
  `OPERATION_ALREADY_RECORDED`). Every operation — dry run included — appends
  an audit row naming the principal kind, the finding, the target, and the
  outcome; never row values or payloads.

Repairs compose the **existing** primitives only: `closePayment` for stuck
pendings (conditional on `status = pending`, so a concurrent fulfillment wins)
and `retryDelivery` for exhausted deliveries. Two finding kinds are deliberately
**report-only**: a paid purchase with no ledger row, or a grant with no source,
means something went wrong upstream, and a tool that guesses a repair for those
is worse than a report that says so.

The ticket's "stuck reservations" is reservation-lifecycle vocabulary that D065
removed from the contract; the four kinds above are the shapes that actually
exist. See `plans/079-reconciliation.md`.

## Brand

**liteSubs, by Plannerie** — a subtitle, never part of the wordmark.

| Context | Text |
| --- | --- |
| App chrome subtitle | `by Plannerie` |
| Landing hero | `liteSubs, by Plannerie` |
| Consent screen app name | `liteSubs` / `by Plannerie` |
| Org metadata | `Organization` for liteSubs, `parentOrganization` Plannerie |

Casing note: the repo says **liteSubs** 160 times and `liteSubs` 3. The brand mark
is `liteSubs`; whether prose follows is a separate, mechanical decision — flagged
rather than mass-renamed here, because a 160-site rename buried in a feature
commit makes review harder.

Attribution must not imply subordination: "by Plannerie" says who made it, not
who it is only for. The product still has to work for any platform.

## Slices

- **I1 — key minting.** **Done.** `POST /api/v1/integrationkeys` (OAuth
  connection only — a key must not mint another key, or one leaked key escalates
  to a fresh long-lived credential), `GET` to list metadata, `DELETE /:id` to
  revoke. A second mint refuses with `KEY_EXISTS` because the secret cannot be
  shown twice. The key it mints carries consumption **and** management scopes, so
  one key drives the integration. Proven by
  `lib/integration-contract.integration.test.ts`.

  **Recovery when the secret is lost** (there is no re-read): `GET
  /api/v1/integrationkeys` lists what the connection minted, `DELETE
  /api/v1/integrationkeys/:id` revokes one, then `POST` mints a new secret. The
  list is by ownership marker, not by display name, so a caller that chose a
  custom name can still find and revoke its own key.

  > **Defect found and fixed (2026-11-23).** Ownership was matched on the display
  > name (`"Platform consumption"`). Two consequences: a creator who happened to
  > name their own dashboard key the same way got `KEY_EXISTS` for a key the
  > connection did not own; and a caller that passed a different `name` minted a
  > credential that `GET` did not list and `DELETE` refused with `NOT_FOUND` — a
  > key able to spend the creator's balance that the connection that created it
  > could not revoke. Ownership is now a metadata marker,
  > `litesubsIntegrationKey`, which requires `apiKey.enableMetadata: true`.
- **I0 — keys carry creator scopes.** **Done.** `apiKeyPrincipal` derives scopes
  from the stored key, so a pasted key authorizes management without an OAuth app.
  `GET /api/v1/me` exists so a client can learn whose account a key acts for.
- **I2 — customer provisioning.** **Done.** `POST /api/v1/customers`, idempotent
  per `(creator, email)`, creates an unclaimed account, links a
  `creator_customers` row, and emails nothing. Passing an optional `plan` also
  enrolls the customer, which is what makes them immediately grantable. Proven:
  the customer is granted and debited while `emailVerified` is still false, using
  the endpoint rather than a hand-inserted enrollment.
- **I3 — the enable flow in Plannerie.** Not started (Plannerie side). Two
  buttons, one connection per teacher, Stripe onboarding surfaced only when it
  blocks selling. Depends on I1 and I2, both done.
- **I4 — brand subtitle.** **Done.** `AnimatedLogo subtitle`, metadata title
  template + OpenGraph siteName, and Organization JSON-LD with
  `parentOrganization`. Prose casing normalised in 59 files; wire headers and
  URLs deliberately untouched.

## STOP conditions

- A key could hold a scope its **owner lacks**, or a caller could name its own
  scopes. Stop; scopes come from the stored key and from nothing else. Widening a
  key's *granted* scopes is legitimate work (the owner chose them); letting the
  request choose them is the bug.
- `webhooks:manage` is granted to an integration key. Stop; a delegated key must
  not choose where a tenant's data is sent.
- Provisioning would email a password or skip address proof. Stop; use the invite.
- Any liteSubs change branches on "is the caller Plannerie". Stop; it is a general
  contract or it is not built.
