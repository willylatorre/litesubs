# Changelog

All notable changes to this project will be documented in this file.

## [Unreleased] - 2026-01-01

### Added
- **Platform connect channel (T296).** A sibling platform (Plannerie) can now
  provision a creator's entire liteSubs connection with one server-to-server
  call, so the teacher never creates an account or pastes an API key:
  `POST /api/platform/connect` (Bearer `PLATFORM_SPONSORSHIP_SECRET`) creates or
  reuses the account by email, grants sponsored Premium, and mints a scoped API
  key (`plans`, `customers`, `billing`, `credits:consume`), with an optional
  Better Auth browser-session handoff for a transparent dashboard return.
  `POST { action: "disconnect" }` revokes the platform keys and sessions.
  `GET|POST /api/platform/payments` reads readiness and starts/resumes Stripe
  Connect onboarding through the same secret, so money setup is the only step
  the teacher does themselves (a legal requirement, not a UX choice).
  Purely additive: the dashboard, the key-paste `/api/v1` flow and every other
  client are unchanged. Proved end-to-end in
  `lib/platform-connect.integration.test.ts` (7 cases against a real database).

### Added
- **Platform-sponsored Premium (T289).** A platform that sells its own paid plan
  can include liteSubs Premium in it: `POST /api/platform/sponsorship`
  (Bearer `PLATFORM_SPONSORSHIP_SECRET`) sets `{ email | creatorId, source,
  active }` and stores a `creator_sponsorship` row (migration `0030`, separate
  from the Stripe-owned `litesub_subscription`; entitlement is the OR of the two
  in `lib/services/entitlements.ts`). Plannerie calls it to confer liteSubs
  Premium automatically for its Premium teachers (D077).

> **Read this section with the refocus in mind.** Entries below were written as
> the product was, and some describe surfaces that were deliberately removed:
> bookings and the calendar integration moved to Plannerie (`0018`), and the 1%
> commission became a flat $5/month Premium tier (`0019`, `0020`). Those entries
> are kept rather than deleted because they record what shipped at the time; each
> one that no longer holds says so inline. The live contract is
> `docs/REFOCUS.md`.

### Added
- **Reconciliation and repair tools (T079/LS015).** The commerce chain now has an
  operable surface: `GET /api/v1/reconcile` reports four finding kinds comparing
  payments, the credit ledger and webhook deliveries — ids and counts only, no
  payloads or secrets — and `POST /api/v1/repairs` runs one operation behind
  `webhooks:manage`, dry-run by default, requiring a never-used `operationId`
  (unique per creator, replay refused with `OPERATION_ALREADY_RECORDED`). Every
  operation appends a `repair_operations` audit row (`0029`, hand-written per
  the snapshot-gap rule) naming principal kind, finding, target and outcome.
  Repairs compose the existing primitives only (`closePayment`, `retryDelivery`);
  `paid_without_ledger` and `grant_without_source` are report-only because a
  guessed repair is worse than a stated gap. Machine API keys are refused on both
  endpoints. The ticket's "stuck reservations" is reservation vocabulary D065
  removed; the four kinds are the shapes that exist. Proved on a disposable
  database with seeded mismatches, a dry-run/live/noop/replay sequence, and two
  mutation proofs (operationId uniqueness, machine-key refusal).

### Fixed
- **Contract artifact records real create statuses (T316 / F2).** Follow-up from
  the T281/T080 review: `scripts/emit-contract.mts` hardcoded `200 Success` for
  every operation while the route table returns `201` for `POST /plans`,
  `POST /customers`, `POST /checkouts`, `POST /webhooks`, `POST /repairs`, and
  `POST /integrationkeys`. Each endpoint now declares its success status;
  `contract/openapi.json` and `contract/fixtures.json` carry the exact status,
  and the compatibility gate treats a changed success status as breaking.
  Runtime behavior is unchanged; the artifact was regenerated and checksums
  updated.
- **Recurring-grant lifecycle proved through the signed webhook boundary (T074).**
  The renewal lifecycle already shipped (S07/S08/S09); what was missing was proof
  at the boundary a real Stripe event crosses. `handleInvoicePaid`,
  `handleInvoicePaymentFailed` and `handleSubscriptionLifecycle` are now exported
  from the webhook route (export-only; no logic change) and driven by
  `lib/webhook-invoice.integration.test.ts` with events signed locally via the
  installed SDK's `generateTestHeaderString` — no live Stripe call. The suite
  proves: a signed renewal grants once and redelivery grants nothing twice; a
  failed invoice marks past due without granting or extending; an out-of-order
  older invoice is recorded financially but grants nothing and never moves the
  `paidThroughAt` boundary backwards; the SDK's `constructEvent` refuses a
  tampered payload and a forged header; and a proration-only invoice is refused
  by the context guard. Mutation-proved twice: bypassing verification fails
  exactly the signature case, and disabling the paid-through boundary guard fails
  exactly the out-of-order case. Policy recorded in Plannerie's `DECISIONS.md`
  D073: no rollover, period-end expiry, Stripe-managed retry grace, and
  upgrade/proration rejected for v1 (immutable plan versions; see
  `docs/PLATFORM-BILLING.md` and the T074 handoff).
- **Credential failures now carry their real status (T280).** Filed out of T067,
  which proved the whole auth boundary and found that `apiKeyPrincipal`
  collapsed **every** `verifyApiKey` failure into a generic `401 UNAUTHORIZED`.
  The practical cost: a caller that exhausted its per-key rate window looked
  like it had a bad key, so it retried immediately — the exact loop a
  `Retry-After` exists to prevent. The better-auth plugin already distinguished
  the cases (`KEY_DISABLED`, `KEY_EXPIRED`, `INVALID_API_KEY`, and `RATE_LIMITED`
  with `tryAgainIn`); the surface threw the distinction away. Now a rate refusal
  answers **429 with `Retry-After`** (the plugin's milliseconds converted to
  seconds, and `errorResponse`'s existing range guard still applies), an expired
  key reports `KEY_EXPIRED`, and everything else — including a **revoked** key —
  stays `401 INVALID_API_KEY`. The mapping lives in a new pure module,
  `lib/credential-failure.ts`, because `lib/principal.ts` initialises Better
  Auth at load and could not be unit-tested without a database (the same reason
  `webhook-events.ts` is separate from its service). **The enumeration oracle is
  held deliberately:** a revoked key is *not* given a distinct code, because
  telling "revoked" from "never issued" would confirm a key was once minted. The
  caller's action is identical either way, so the ambiguity costs nothing. The
  contract's error catalog dropped `KEY_DISABLED` (it is no longer surfaced),
  reworded `UNAUTHORIZED`/`RATE_LIMITED`/`INVALID_API_KEY`, and replaced the
  `rate-limit-status` known gap with `credential-failure-shapes` stating what is
  resolved and what stays ambiguous on purpose. **Proof:** `lib/
  credential-failure.test.ts` (6 pure cases) plus the HTTP-level cases in
  `lib/credentials.integration.test.ts` — the rate case now asserts **429 +
  `Retry-After` + `RATE_LIMITED`** where it previously pinned a 401, and a new
  case asserts a revoked key is byte-identical in status and code to an unknown
  one (11/11 through the real handler). **Mutation-checked twice:** collapsing
  the mapping fails exactly the two rate cases; giving `KEY_DISABLED` its own
  code fails exactly the oracle case.

### Added
- **Agent discovery artifacts from the pinned contract (T133/LS021).** The curated
  `/llms.txt` index now reaches the versioned contract: a link to
  `/contract/openapi.json` (served read-only, with `/contract/CHECKSUMS`; fixtures
  stay private) carrying the contract version and endpoint count, and a link to a
  new plain-text docs variant at `/docs.md`. The facts that drift — version,
  endpoint count, scope list — are generated from `lib/contract.ts` instead of
  being retyped, and `lib/llms-txt.test.ts` pins them, so a contract change fails
  the test rather than silently disagreeing with the served index. The docs page
  advertises the markdown variant with `rel="alternate" type="text/markdown"`.
  No contract bytes changed; no endpoint, data surface, or business rule added.
- **Contract release and pin tooling (T080/LS016).** T068 published the contract
  artifact and proved it regenerates deterministically, but nothing verified a
  consumer runs the version it thinks, and nothing stopped a breaking change from
  shipping unnoticed. New `scripts/verify-contract-pin.mts` verifies a vendored
  copy against `CHECKSUMS` (sha256 per file + version), failing on any tamper,
  truncation, or drift — proven by passing on the published copy and failing on a
  deliberately tampered one. New `lib/contract-compat.test.ts` is the
  compatibility gate: a **structural** comparison over `paths` and `x-error-codes`
  that **accepts additive changes** (new endpoint, new field) and **rejects
  breaking ones** (removed/renamed path or method, changed error status, removed
  error code), plus pin integrity against a fresh regeneration. New
  `docs/CONTRACT-RELEASES.md` states the release + pin procedure, the
  compatibility rules, and what the pin does and does not prove (integrity, not
  call-site conformance). **Mutation-checked twice:** inverting the additive
  expectation fails exactly the additive case; neutering the classifier fails
  exactly the four breaking cases. No database, no network, no live Stripe call —
  these are pure artifact tests. The Plannerie-side pin (vendoring the contract
  with a source-commit PIN and a verification) is Phase 2, committed separately
  in the Plannerie repo.
- **The trusted business projection, proved at the read surface (T078/LS014).**
  The read APIs already existed and the transaction view's Stripe-identifier
  exclusion was already proved; what the acceptance named and did not exist was
  two-creator isolation **through the read APIs**, an **external customer id
  distinct from the learner's account id** (D019: the customer is a commerce
  counterparty, never a Plannerie user), and an **`asOf`** on balance reads. New
  `externalCustomerId(creator, learner)` derives a stable, opaque `cus_ext_…`
  reference per (creator, learner) — not the account id, not reversible to it,
  and not correlating across creators — exposed as `externalId` on
  `GET /customers` and `GET /customers/:id`. Balance reads now carry `asOf`: the
  read instant, stated honestly (the balance is derived at read, so `asOf` does
  not imply a cache that does not exist). New
  `lib/business-projection.integration.test.ts` (8 cases) drives the real
  `/api/v1` handler with two creators' machine credentials: two-creator isolation
  in lists and by id, the external-id contract (distinct, stable, per-creator),
  `asOf` presence, response privacy (no tokens, no internal Stripe identifiers,
  no secrets, no excess PII), and consumed-credits-remain-LS-truth.
  **Mutation-checked:** removing the creator filter from the customer list fails
  exactly the isolation case. The contract artifact documents `externalId`/`asOf`
  and a `business-projection` known-gap entry (booking status is not projected —
  booking lives in Plannerie, REFOCUS). No live Stripe call.
- **Dispute handling and the concurrent-duplicate proof (T076/LS012).** The
  refund half already shipped and is well-guarded (`applyPaymentRefund`:
  idempotent on (account, refund id), revokes only the refunded purchase's
  remaining units under locked grants, partial refunds move money not guessed
  credits, refund-before-fulfillment closes the grant path). What was missing:
  **disputes were entirely absent** and the acceptance's **concurrent duplicate
  reversal** proof was not in the suite. New `applyPaymentDispute` /
  `resolvePaymentDispute` follow the refund service's guard structure with a
  deliberately conservative policy: a dispute is money taken back by the bank the
  creator may win, so it is **recorded for audit and revokes no credits**; a
  closure that returned the funds routes through the refund path (which does
  revoke, exactly once). `charge.dispute.created` / `charge.dispute.closed` are
  wired in the Stripe webhook. Migration `0028_disputes` adds the append-only
  `disputes` table (hand-written, forward-only, like `0024`–`0027`). New
  `docs/REFUNDS-AND-DISPUTES.md` records the policy and the why. **Five new test
  cases** (14 total): dispute records-and-revokes-nothing, dispute idempotence,
  unknown-charge dispute ignored, funds-returning closure revokes once, and the
  **concurrent duplicate reversal** proof — which pins the layer that actually
  holds under a race (the `(account, refund id)` unique index, because the
  app-level check is a read-then-write two concurrent transactions can both
  pass). **Mutation-checked twice:** making the dispute path revoke fails exactly
  the two dispute cases; removing the app-level dedup fails the sequential
  duplicate cases while the concurrent case still passes — proving the index is
  the real backstop. No live Stripe call.
- **The money model is stated, and the `account.updated` webhook is proved (T075/LS011).**
  The P0 money-trust task. Most of the machinery already shipped (readiness
  derivation requiring `charges_enabled` **and** `card_payments` and no Stripe
  disable reason; full-snapshot `account.updated` handling; country/currency
  tracking), but two acceptance clauses were unproven and one was undocumented.
  **New `docs/MONEY-MODEL.md`** states the model D018 decided: Stripe Connect is
  the single supported seller-payout provider; no provider menu, no plugin, no
  second ledger; x402 is not a payout provider; "supported countries/currencies"
  means whatever Stripe supports for the creator's account (no platform matrix,
  which would be a second source of truth); restricted/disabled behavior; and the
  explicit **no custodial balance, no manual payout promise** — payouts are
  Stripe's, on the creator's connected account. Linked from `docs/INTEGRATION.md`.
  **New `lib/connect-webhook.integration.test.ts`** (6 cases) drives the real
  `handleAccountUpdated` handler: a full snapshot makes the account sellable and
  a **replay is a no-op** (the handler applies Stripe's full snapshot as-is, so
  idempotency is inherent — pinned, not assumed); an unknown account is a 200
  no-op that never inserts; `charges_enabled` without `card_payments` is **not**
  sellable; a `rejected.*` disable reason restricts even a capabilities-active
  account; country/currency sync. The handler is exported for the test (the route's
  `POST` reads Next's request-scoped `headers()`, unavailable in a test) — the
  handler body is unchanged. **Mutation-checked:** removing the `card_payments`
  capability check fails exactly the capability cases in both the webhook and
  readiness suites. No live Stripe call: the handler takes a `Stripe.Account`
  object, which the test constructs.
- **Agent-surface authorization model recorded, and the audience rule proved (T072/LS008).**
  The MCP tool surface already shipped (18 thin tools over the same services,
  scope-gated, structured errors); what the acceptance required and did not
  exist was the **record** of the authorization model with its consequences, and
  proof that a token minted for another audience is rejected. `docs/MCP.md` now
  carries an "Authorization model" section: both supported transports (OAuth
  2.1 resource server with metadata/JWKS/PKCE/CIMD, and static `x-api-key`
  credentials reusing the T067 scopes) with the static-credential consequences
  stated verbatim (no DCR, no consent screen, manual entry, no OAuth-only
  clients); the audience rule bound to `mcpResource` with the no-token-passthrough
  requirement; the financial-mutation rule (`consume_credits` API-key-only,
  idempotency required, **no interactive approval flow exists** — stated, not
  implied); the thin-wrapper/no-second-ledger statement; and the deliberate
  **no-CLI** decision with the shape a future CLI would take. New
  `lib/mcp-audience.integration.test.ts` runs the real OAuth flow twice against
  the real provider — bound to the MCP resource (accepted, 200) and to a foreign
  resource (refused with the RFC 9728 `WWW-Authenticate` challenge) — proving
  the endpoint enforces the audience binding rather than accepting any
  validly-signed token. **Mutation-checked:** bypassing the OAuth audience check
  in `withPrincipal` fails the test. The tool set is unchanged (`lib/mcp-schema.test.ts`
  still pins the same 18 tools); no endpoint, schema, or migration changed.
- **Headless prepaid-pack checkout (T073/LS009).** `POST /api/v1/checkouts`
  (scope `customers:write`) lets a platform start a one-time pack purchase with
  a machine credential — the one rung of the commerce chain with a real gap:
  checkout existed only as dashboard server actions, so a platform could not buy
  a pack headlessly at all. It reuses `startPurchase`'s money path unchanged (the
  dashboard and headless paths now share one `runPurchase` implementation, so
  the fee, Customer mapping, receipt ordering, and fulfillment rules cannot
  drift) and differs only in how the buyer is resolved and which return URL is
  used. **Trusted metadata:** price, currency, credits, and Stripe account come
  from the stored published plan version, never the request — a body smuggling
  `price`/`currency`/`creatorId` is ignored. **Tenant binding:** `customerId`
  must be linked to the credential's creator; a cross-tenant buyer is `NOT_FOUND`
  and creates no session. **Safe callbacks:** `returnUrl` must be same-origin or
  on `HEADLESS_CHECKOUT_RETURN_HOSTS`; an off-host URL is refused before any
  receipt or provider call. **Idempotency:** one pending receipt per call, its
  id the Stripe idempotency key. **No live charge:** the proof suite
  (`lib/headless-checkout.integration.test.ts`, 8 cases) drives a stub Stripe
  adapter; the existing purchase/concurrency/contract suites (25 cases) are
  re-run to prove the dashboard path is unchanged. Mutation-checked twice:
  disabling the return-URL allowlist fails the off-host case, and removing the
  buyer-link check fails the cross-tenant case. The contract artifact
  (`contract/`) documents the endpoint and its error codes; `llms.txt`, the docs
  page, and `docs/MCP.md` list it so the drift gate stays green. Gap C's
  "consume works for an unclaimed customer" assumption is marked resolved.
- **Signed commerce events: versioned envelope, secret rotation, and replay (T071/LS007).**
  Outgoing webhooks already signed, recorded, tenant-scoped, and manually
  retryable; what was missing against the acceptance was the envelope version,
  rotation, and a replay path. `WebhookEvent` now carries `schemaVersion: "1"`
  (additive — receivers that ignore it keep working). `POST
  /api/v1/webhooks/:id/rotate` mints a new signing secret and keeps the old one
  verifying for a bounded **24h overlap** (the signature header already carried
  space-separated `v1=` values; it now carries two during the overlap, so both
  old and new receivers verify without a receiver code change). `POST
  /api/v1/events/:eventId/redeliver` replays a recorded event to another
  endpoint of the same creator, reusing the stored bytes and event id; the
  unique `(endpoint_id, event_id)` index makes a duplicate a no-op. Migration
  `0027` adds the two rotation columns (hand-written, forward-only, like
  `0024`–`0026`). **Stated, not built:** there is still no scheduler or
  automatic retry — that is the repository's recorded no-cron decision, and a
  failed delivery remains a manual-retry dead-letter. The contract artifact
  (`contract/`) documents all of it, including a new `webhook-delivery-model`
  known-gap entry. **Proof:** `lib/webhooks-rotation.integration.test.ts`
  (7 cases: envelope version, rotation inside and after the overlap, rotation
  scoping, replay bytes/id, replay scoping and subscription check, and a
  crash-analog recorded-but-unsent delivery that retries with the stored bytes)
  — 15/15 across both webhook suites on a disposable DB; mutation-checked by
  ignoring the overlap expiry, which fails exactly the rotation case. The
  existing suite's envelope-shape assertion was updated to include the new
  additive field rather than weakened.

### Changed
- **Versioned service contract for `/api/v1` (T068/LS004).** `contract/` now
  holds the release artifact consumers pin: `openapi.json` (OpenAPI 3.1, built
  from the services' real zod schemas via `lib/contract.ts` — inputs through
  zod 4's native `z.toJSONSchema`, responses as explicit field contracts),
  `fixtures.json` (one fixture per endpoint), and `CHECKSUMS` (sha256 per file
  plus the version tag). Regenerate with `npx tsx scripts/emit-contract.mts`;
  output is deterministic and pinned by `lib/contract.test.ts`, which also
  proves the artifact cannot drift from the code: every route-table group is
  covered, every documented error code exists in the service sources, the
  consume idempotency fingerprint matches the service's actual compare list,
  and the known gaps are stated in the artifact itself rather than hidden.
  Mutation-checked: deleting a group from the contract fails the coverage
  test. The three private input schemas the contract needed
  (`createCustomerSchema`, `endpointInput`, `updateInput` →
  `updateEndpointInput`) are now exported; no behavior changed. **Stated gaps
  in v1:** per-key rate refusals surface as 401 not 429 (T067 follow-up),
  pagination is limit/offset only (cursor is T070/T080), idempotency keys
  exist only on `credits/consume`, and there is no per-request version
  negotiation. Pinning procedure and compatibility rules are in
  `docs/INTEGRATION.md`.
- **Scoped headless credentials, proved at the HTTP boundary (T067/LS003).**
  The credential model itself shipped earlier (hashed `apikey` rows, per-key
  scopes via `x-api-key`, expiry, revoke, rate windows, one-time raw-key
  display); what was missing was proof that the whole contract holds through
  the real `/api/v1` handler. `lib/credentials.integration.test.ts` now pins
  it: absent/garbage credentials 401; a read-scoped key reads plans and is
  refused `403 INSUFFICIENT_SCOPE` on writes with nothing persisted; a
  consume-only key spends credits but cannot read plans; one creator's key
  cannot read or list another's tenant; an expired key is refused and its row
  deleted; a revoked key stops working immediately; rotation is
  revoke-then-create; the per-key window counter stops at its max; and no raw
  key ever appears in a stored or listed row — the column holds the SHA-256
  digest. Mutation-checked: disabling verification in `apiKeyPrincipal` fails
  exactly the six denial cases. **Known gap recorded, not fixed:** a per-key
  rate refusal reaches the caller as `401` because `apiKeyPrincipal` collapses
  every verification failure, discarding the plugin's `RATE_LIMITED` +
  `tryAgainIn`; T124's domain limits on the money paths do answer
  `429` + `Retry-After`. The transport-shape fix is a follow-up. Lifecycle
  documented in `docs/INTEGRATION.md`.
- **Premium is now priced tax-inclusive.** The Premium Price moved from
  `exclusive` to `inclusive`, so a US buyer in Massachusetts pays $5.00 total
  ($0.29 of it tax, net $4.71) instead of $5.31; everywhere else is unchanged at
  $5.00. Stripe refuses to change `tax_behavior` in place, so a new live Price
  `price_1UiINNRWjb7lNeYoLtuRETZm` was created, `STRIPE_PREMIUM_PRICE_ID` was
  repointed to it in Coolify, and the app was restarted. The old exclusive Price
  remains active but unused; there were no live subscriptions to migrate. Product
  tax code is `txcd_10103000` (SaaS — personal use). See
  `docs/PLATFORM-BILLING.md` for the worldwide caveat: only MA is registered, so
  every other jurisdiction still resolves to `not_collecting` and pays $5.00.
- **Premium sales tax now actually collects.** Live mode had no Stripe Tax
  registration and every Product carried `txcd_10000000` (General —
  Electronically Supplied Services), which Stripe Tax rates as non-taxable in
  Massachusetts — so Premium buyers were charged a flat $5.00 with no tax line
  even though checkout requested `automatic_tax`. A live MA `state_sales_tax`
  registration (`taxreg_1UiHnVRWjb7lNeYoyUzgPXlC`) was created, both Products
  were moved to `txcd_10103000` (SaaS — personal use; `txcd_10103001` is the
  business-use variant and an equivalent choice in MA), and live
  `tax/settings` default behavior was corrected to `exclusive`. Verified against
  the real $5 Price:
  MA 02138 now totals $5.31 (6.25%), CA and OR stay $5.00. No code changed;
  the Checkout parameters were already correct. Details and the misleading
  local Stripe CLI account are recorded in `docs/PLATFORM-BILLING.md`.
- **Create-plan dialog**: the terms section had three unrelated vertical rhythms —
  a `py-4` wrapper, ad-hoc gaps, and a footer flush against the last field — so
  price, credits, and the submit button shared no baseline. Field spacing is now
  uniform and the footer is separated by a rule, with Cancel beside Create Draft
  instead of a lone right-aligned button. Credits gained the subtitle the page
  could not otherwise convey ("Lessons, products, items, etc."), the derived rate
  sits under the field that produces it ("That works out to $10.00 per credit"),
  and a live summary states the offer in the customer's terms ("Your customer will
  pay $100.00 for 10 credits"). Price, currency, and credits are now controlled
  state, so both readouts follow the currency, the billing mode, and the
  singular/plural of the count; the form resets on close so a created draft no
  longer leaves stale values behind. The dialog also scrolls on short viewports,
  where the footer previously fell off-screen.
- **Username-based public links**: invites live at
  `/invite/<username>/<token>` and payment requests at
  `/pay/<username>/<token>`. Better Auth manages unique, permanent usernames; new
  email signups choose one, and existing or Google users can choose one under
  Account instead of having one derived from their email. Legacy links keep
  working and redirect to the canonical username URL once available. Invite and
  payment tokens remain opaque and single-use. Migration `0017` adds a nullable
  unique username without changing existing users or commercial data. The third
  of these surfaces, `/book/<username>/<slug>`, now only forwards to Plannerie —
  see the refocus entry below.
- **Sidebar grouping**: reordered by the creator's loop rather than page type —
  "My Account", then "Creator" (Dashboard, Plans, Customers, Payments, Billing),
  then "Developer" (API Tokens, Webhooks, API & MCP docs). Customers now sits
  directly under Plans, and Billing sits with the money-related pages.
- **Active nav state**: nav items never passed `isActive`, so the sidebar could
  not show which page you were on. Every item now reflects the current route with
  exactly one active, including `aria-current="page"`. A container route like
  `/dashboard` matches exactly, so it no longer lights on every child page.
- **Webhooks** was reachable only by typing the URL; it is now in the sidebar.
- `/dashboard/developers` redirected to the public `/docs`, which rendered the
  identical component in two places and could drift. `/docs` is the single copy.
- Fixed the light-mode `--sidebar-accent` token: it was oklch(0.98) against a
  0.99 sidebar, so hover and the selected row were effectively invisible.

### Fixed
- **One payment could grant credits twice.** `credit_grants.source_transaction_id`
  linked a grant to its ledger row, but nothing at the database level prevented a
  second grant naming the same row. Every fulfilment path therefore depended on an
  application check, and an application check only holds while one writer runs:
  two deliveries that read "not yet granted" before either commits both insert.
  Measured on an unmodified tree, eight concurrent direct inserts for one ledger
  row produced **eight grants**. Migration `0024` adds a partial unique index on
  `source_transaction_id`; the losing insert is now an `ON CONFLICT DO NOTHING`
  no-op rather than a 500 — deliberately, because a caught `23505` would abort the
  surrounding transaction and silently discard every later write in it. Proven with
  eight simultaneous writers and, separately, across six OS processes: one
  checkout → one grant, six distinct checkouts → six grants.
- **The credit balance had two models that could disagree.** `credit_grants`
  (`remaining`, `expiresAt`) is the spendable truth — allocation and every read
  path (`usableBalance`) use it — while `enrollments.credits` is a projection.
  The projection was *incremented* rather than derived, so a grant that expired
  by time stayed in the column: a 10-credit balance whose grant had expired read
  `10` in the column and `0` as spendable. Both the grant and debit paths now
  derive the column from the grants after the write, and the monthly-expiry
  materializer lowers it too.
- **A purchase's recorded opening balance could be wrong.** `fulfillPayment`
  copied `enrollments.credits` as `balanceBefore`, so with a stale projection the
  audit recorded 5 before, 15 after, for a purchase that actually took the
  customer from 0 to 10. It now reads the spendable balance inside the
  transaction.
- **The credit and purchase audit could be rewritten in place.** `transactions`
  and `credit_allocations` were ordinary mutable tables, so the history a balance
  is reconstructed from could be edited without a trace. `0024` makes both
  append-only with `BEFORE UPDATE` triggers. `DELETE` stays legal because user
  erasure cascades, and the three `ON DELETE SET NULL` pointers may null
  themselves when their target is removed; nothing that describes a movement —
  parties, amount, money, balances, kind, description — can change.


  `platformFees` from the fee stored on each receipt, and its integration test
  asserts the figure — but `MoneyView` dropped the field, so nothing ever rendered
  it. A creator's "Collected" card showed a net total with no indication that
  Litesubs had taken a cut, and the only way to find out was to open the Stripe
  Dashboard. The summary line now reads "collected · refunded · Litesubs fee", and
  the sample workspace's demo row carries the same figure from
  `PLATFORM_FEE_PERCENT` rather than a literal.

  Only creator surfaces show it. `MoneySummary` takes `showFees` (default on) for
  that reason, and the buyer's "Total Spent" card builds its own markup, so a
  customer never sees the creator's platform fee.

  This mattered more when the rate moved to 1%: the number a creator read and the
  number Stripe withheld had no visible relationship. **Superseded:** `0019`
  removed the commission, so `PLATFORM_FEE_PERCENT` is now `0` and the row
  renders only for receipts that actually carried a fee. The field stays because
  zeroing historical rows would erase money that genuinely left a creator's
  account.

### Removed
- **Cal.com integration**: the vendor card, OAuth routes, inbound webhook, event-type
  pickers, and the `integrations` / `calcom_integrations` / `cal_com_accounts`
  tables. Native booking schedules are the only booking path now, so the vendor
  tables were a parallel unusable route. Migration `0016` drops them; it does not
  touch plans, prices, enrollments, credits, bookings, or payments, which never
  held a foreign key into them. **Superseded:** the native booking path it names
  was itself removed in `0018` when scheduling moved to Plannerie, so liteSubs no
  longer has a booking surface at all.

### Fixed
- **`docs/MCP.md` described an older product.** It was skipped by the last two
  documentation passes, which only updated `/llms.txt` and `/docs`, so the
  reference an operator and agent both read disagreed with the code in six ways:
  it named eleven creator tools when there are twenty (the nine invite/webhook
  tools were missing from the scope table), still called Monthly Checkout
  test-mode only after that gate was removed, documented a Cal.com webhook with
  `CAL_WEBHOOK_SECRET` and two source files that no longer exist, claimed a plan
  carries a booking link (the schedule points at the plan, not the reverse), and
  stopped describing migrations at `0002` when the tree reaches `0017`. It also
  omitted `publish`/`unpublish` from the REST table and the optional integration
  env keys (`STRIPE_CONNECT_CLIENT_ID`, Google Calendar, Google sign-in,
  `NOTIFICATIONS_ENABLED`). It now states that the Stripe webhook must be a
  **Connect** endpoint with all eleven handled events, which `docs/SUBSCRIPTIONS.md`
  already required and the handler assumes.

  The drift test that should have caught this only read `/llms.txt` and `/docs`,
  so it stayed green while `docs/MCP.md` drifted. `docs/MCP.md` is now a checked
  surface, and a new case fails when a doc names a source file or route module
  that no longer exists — verified by re-adding `lib/services/cal-bookings.ts` and
  watching it fail.

- **`PROJECT.md` and `docs/SECURITY-REMEDIATION-PLAN.md`** repeated the same two
  stale claims about the live-release gate and the Cal.com webhook placeholder.

### Added
- **A redacted operator health surface.** `GET /api/health` reports payment,
  credit-ledger, Connect, and outgoing-webhook health as **counts and stable codes
  only**, so an operator can see what is stuck without a database console and
  without any customer email, Stripe id, API key, provider message, or webhook
  body leaving the process. It is gated by a single shared secret
  (`Authorization: Bearer $OBSERVABILITY_SECRET`), compared in constant time,
  because this application has no admin role; an unset or short secret disables
  the endpoint with `503 NOT_CONFIGURED` rather than opening it. The credit
  section reads `credit_grants` (authoritative) and not the cached enrollment
  column, and flags the two defects `0024` closed: a grant naming a source another
  grant already names, and units still held past their expiry. The `spend` section
  counts receipts per currency and states in its own payload what it does not
  measure — no money figure is derived here, because `lib/services/reporting.ts`
  already owns that per currency. `docs/OBSERVABILITY.md` is the contract; the
  redaction cases feed adversarial rows (an email in a status column, `pi_…` in
  `lastError`) and assert the serialized report matches none of those shapes.
- **A verification baseline and a safe-target guard.** `docs/VERIFICATION.md`
  records the commands, what each one proves, and the failures that exist today.
  `npm test` now refuses to run when a database URL points anywhere but a local
  disposable database, because the migration suite drops and recreates its
  database and a green run against production would be silent damage. The refusal
  is a real error with a remedy, and it is tested — including that
  `postgresql://user@db.example.com/prod` is rejected. The migrations were also
  proved from both ends on a disposable database: all 24 apply to a fresh
  database, a second pass is a no-op, and a database seeded at `0013_bookings`
  upgrades with every money row byte-identical.
- **The migration snapshots are known-broken, and now pinned.** Eight journal
  entries have no snapshot, and the newest one (`0017`) does not describe what the
  SQL produces. `drizzle-kit check` exits 0 anyway, and `drizzle-kit generate`
  aborts, so the gap was invisible. `lib/migration-inventory.test.ts` asserts the
  exact defect and `lib/migrations.test.ts` now fails if its hardcoded list drifts
  from the journal. Repairing the snapshots is a migration-history change and was
  deliberately not done here.
- **Invite a customer from the Customers page**: the link generator previously
  existed only on the Creator dashboard and the plan views, so the page that
  lists customers had no way to add one — its empty state told you to "invite a
  customer" and gave you nothing to click. `Add customer` now opens the same
  email + plan form there, and a new pending-invites card lists links that have
  not been claimed yet with copy and share controls. Without that card a creator
  who closed the dialog lost the only copy of the URL and the invite silently
  expired.
- **Native sharing**: invite links now offer `navigator.share` (the phone share
  sheet) next to copy, via `lib/share-link.ts`. A dismissed sheet is treated as a
  decision and never copies behind the user's back; a browser without a sheet
  falls back to the clipboard.
- **Re-requesting a pending invite returns the live link** instead of `409
  INVITE_EXISTS`. Same email and same offer yields the existing token; different
  plan terms still conflict, because the recipient may already hold the old link.
- `GET /api/v1/invites` now returns a share `url` per invite — canonical
  `/invite/<username>/<token>` once a username exists, legacy `/invite/<token>`
  before that — so every surface shares the same path and older pending invites
  do not vanish from the list. In the browser the URL is re-hosted on the current
  origin: a preview deployment must not hand out production links to records that
  only exist in the preview database.
- The single-use Checkout link dialog uses the same copy/share control instead of
  its own clipboard-only button. Stripe URLs are shared exactly as issued.
- **Native bookings**: **Removed in `0018`** — scheduling, the slot engine,
  Google Calendar, the booking dashboard and the booking-only notifications all
  moved to Plannerie. `/book/<creator>/<slug>` is now a redirect. Kept for the
  record, because it describes what this product was:
  - Creators define weekly availability, buffers, a horizon, a timezone, and
    one-off blocks; a schedule links to a one-time plan and a booked slot spends
    that plan's credits. Its contract document, `docs/BOOKINGS.md`, was deleted
    with the feature; `docs/REFOCUS.md` records where the responsibility went.
  - Public booking pages include the creator username: slugs are unique per
    creator, so addressing by slug alone would serve the wrong schedule.
  - Slot math is pure and timezone-tested: availability is wall-clock in the
    schedule's zone, bookings are UTC instants, and DST gaps are detected rather
    than silently shifted.
  - Double-booking is prevented by a `btree_gist` exclusion constraint, not a
    read-then-insert check. Cancelling restores only the units the booking took,
    back to the grants they came from, so book/cancel cannot mint credits.
  - Customers can see and cancel their bookings from the dashboard. That view was
    missing at first, which left the restore path unreachable for the person it
    protects.
- **In-app notifications**: booking confirmations and cancellations notify both
  parties, deduped in the database, with "starting soon" derived on read so no
  scheduler is needed. No email is sent. **Removed with bookings in `0018`**:
  every row it wrote came from the booking lifecycle, so the table went too. The
  credit ledger never depended on it.
- **Google Calendar (optional)**: OAuth connection with AES-256-GCM encrypted
  tokens, free/busy slot filtering, and best-effort event sync that cannot roll
  back a booking or a debit. Unverified against a live Google client.
  **Superseded:** bookings, the calendar client, and `calendar_connections` were
  removed in `0018` when scheduling moved to Plannerie; nothing in this repo
  reads a calendar any more. The "unverified" note is kept so the historical
  entry is not silently rewritten, and it now refers to code that no longer
  exists rather than an open risk.
- **Outgoing webhooks**:
  - Creators register HTTPS endpoints for `purchase.completed` and
    `credits.changed`. Deliveries are signed with HMAC-SHA256 over the exact
    body, carry a stable event id the receiver dedupes on, and are stored before
    sending so a retry re-sends the same bytes rather than re-deriving history.
  - Emitted after the ledger transaction commits, so a receiver failure can never
    roll back a paid grant or a debit, and a replayed ledger event does not emit
    twice.
  - Configuration requires a dedicated `webhooks:manage` scope: it is a
    data-egress permission, so it is not folded into `plans:write` and no mint
    path grants it to an API key. Signing secrets are returned once and never by
    any read path.
  - Failures are visible and retryable from the dashboard or
    `POST /api/v1/deliveries/:id/retry`. No scheduler is involved.
- **Error and not-found boundaries**:
  - Added `app/global-error.tsx`, `app/error.tsx`, `app/dashboard/error.tsx`, and
    `app/not-found.tsx`. Previously no boundary existed, so Next generated a bare
    document for `/_global-error` and every 404 fell back to a generic page.
  - Boundaries show the error digest for log correlation, state explicitly that
    nothing was charged or changed, and offer `retry()` plus a safe way out.
  - The not-found page names the two realistic causes (expired invite/token, plan
    no longer available) instead of a generic message.
- **Subscription-aware disconnect (S15)**:
  - Disconnecting a Stripe account now enumerates the creator's live
    subscriptions from Litesubs' own records and refuses to complete silently
    while any remain unhandled.
  - The Payments screen reports how many subscriptions can still renew and asks
    for an explicit choice: stop renewals at each paid period, or keep the
    connection until they end.
  - Stopping renewals reuses the customer cancel path with `creator_disconnect`
    recorded as the cause, so a platform-driven stop is never read as the
    customer's own cancellation.
  - Access and granted credits still run to the paid-period end; a renewal Stripe
    still collects without a disconnect-safe cancellation moves money without
    granting credits or extending the paid-through boundary.
  - The deauthorization webhook applies the same handling, and a Stripe failure
    leaves a visible, retryable state instead of a false success. Customers see
    the honest ending state rather than a renewal date that will not be honoured.
- **Receipt-based reporting (S13)**:
  - Creator and customer money summaries now come from confirmed payments and
    subscription invoices, grouped per currency with gross, refunded, net, and
    platform fees. USD and EUR are never blended into one total.
  - Pending Checkouts, comps, and manual grants no longer inflate sales.
  - Plan and customer detail views show money and credits as separate concepts.
- **Refund reconciliation (S12)**:
  - Reconcile `charge.refunded` against the owning account's receipt and revoke
    only the unspent units attributable to that purchase.
  - Keep partial refunds financial-only (`requiresAdjustment`) and never cancel a
    subscription because one of its invoices was refunded.
  - Block the fulfillment path after a refund that arrives before the purchase is
    granted, so refunded money can never become spendable credits.
- **Invites and credit expiry (S11)**:
  - Invites pin the published version they offered; claiming after a re-price
    fails loudly instead of silently granting the new terms.
  - Complimentary and manual grants record an expiry: one-time plans keep credits,
    while monthly plans inherit the current paid period and require an explicit
    future date when no period is paid.
  - Invite and enrollment views show the granted units and expiry before claiming.
- **Customer billing portal (S10)**:
  - Provision a marked platform portal configuration with payment-method and
    invoice-history features, while disabling subscription plan changes/cancel.
  - Create short-lived sessions against each customer's mapped Stripe Customer
    on the subscription's owning connected account; URLs are not persisted.
- **Subscription cancellation (S09)**:
  - Allow authenticated customers to cancel renewals at the paid-period end and
    resume before cancellation takes effect.
  - Mirror connected-account Stripe lifecycle changes without changing paid
    credit expiry; a later purchase starts a new subscription identity.
- **Monthly renewals (S08)**:
  - Fulfill each eligible paid cycle invoice against the original plan version,
    with one expiring allowance per service period.
  - Record failed invoices as overdue without extending paid-through or granting
    credits; successful retries and out-of-order events remain idempotent.
  - Return usable grant balances and overdue billing state in customer summaries.
- **Monthly subscriptions (S07 first-period slice)**:
  - Added creator-account monthly Checkout with a persisted recurring fee rate.
  - Fulfill the first monthly allowance only from the verified, account-scoped
    paid invoice; grants expire at the subscription line's paid-period end.
  - Keep duplicate/concurrent starts and invoice delivery idempotent. **Superseded
    twice:** the per-sale fee this persisted was removed in `0019` (the column now
    holds `0`), and Monthly Checkout is no longer test-mode only — one-time and
    monthly Checkout both work in either Stripe mode, with the event's mode still
    checked against the connected account's recorded mode.
- **Landing Page & SEO**:
  - Improved the landing page with a minimalist 3-step "How it works" demo.
  - Added comprehensive metadata (OpenGraph/Twitter/Canonical) and JSON-LD structured data.
  - Added `app/robots.ts` and `app/sitemap.ts` for better indexing.
- **Payment Links**:
  - Added Stripe payment link generation for a specific customer + pack from the Customer details subscription row.
- **Payouts**: **Removed in S02** — creators connect their own Stripe account
  instead, so payouts run on that account and liteSubs keeps no payout ledger,
  no payout requests, and no payout method preferences.
  - Implemented the payouts flow with balance/earnings history and a dedicated `app/dashboard/payouts` page.
- **Help & FAQ**:
  - Added a dedicated dashboard FAQ page at `app/dashboard/faq`.

## [Unreleased] - 2025-12-29

### Added
- **Account Management**:
  - Integrated `better-auth-ui` for user profile and security settings.
  - Created a new dashboard-integrated account section at `app/dashboard/account/[path]`.
  - Added a "Billing History" placeholder page at `app/dashboard/account/billing`.
  - Updated `NavUser` component to provide direct links to "Account" and "Billing" settings.
  - Harmonized account page styling with the rest of the dashboard layout.

## [Unreleased] - 2025-12-23

### Added
- **Detailed Plan & Ledger System**:
  - Created `app/dashboard/subscriptions/[subscriptionId]/page.tsx` for customers to view credits and usage history for specific plans.
  - Implemented a "Transaction Ledger" table showing all credit changes (purchases, adjustments).
  - Added "Top up" functionality directly from the plan detail view.
- **Enhanced Creator Management**:
  - Created `CustomerDetailsDialog` to manage individual customers via a minimalist modal.
  - Display "Total Spent" for each customer based on their purchase history.
  - Integrated **React Query** into the customer details modal for progressive loading (Skeletons) and instant updates.
  - Added `PackDetailsDialog` to the Packs page, showing pack stats and a list of current subscribers.
  - Implemented quick credit adjustment: added a "-1 Credit" button for rapid balance management.
- **Data Fetching & API**:
  - Added `getCustomerDetails` and `getPackDetails` server actions to fetch detailed relationship data.
  - Updated `getCreatorCustomers` to include per-customer pack subscriptions and individual credit balances.
  - Added `getUserTransactions` and `getCreatorCustomerTransactions` for ledger data.

### Changed
- **Invite Flow Polish**:
  - Refactored `app/invite/[token]` to use a manual "Accept Invite" button, resolving a `revalidatePath` rendering error.
  - Improved invite status handling: users are now informed if an invite has already been claimed or has expired.
- **UI/UX Improvements**:
  - Redesigned the customer and pack details views to be more minimalistic, removing unnecessary borders and simplifying typography.
  - Harmonized button sizes across the dashboard for better visual consistency.
  - Replaced the standalone `/dashboard/customers/[customerId]` page with the more efficient `CustomerDetailsDialog` modal.
- **Buy Button**:
  - Updated `BuyButton` to support `fullWidth` prop for better layout flexibility in headers.

### Fixed
- Resolved "Route /invite/[token] used 'revalidatePath' during render" error by moving side effects to client-side actions.
- Fixed a syntax error in `app/actions/products.ts` caused by nested export declarations.

## [Unreleased] - 2025-12-22

### Added
- **Currency Selection**:
  - Added support for multiple currencies (USD, EUR) when creating packs.
  - Updated database schema, API, and UI to store and display currency-specific prices.
  - Integrated currency support into the Stripe Checkout flow.
- **Invite System Overhaul**:
  - Implemented generic invite links (email optional) for broader sharing.
  - Added `app/invite/[token]/page.tsx` to handle invite acceptance and display linked products.
  - Added `claimInvite` server action to associate generic invites with the current user and auto-accept them.
  - Added "Generate Invite Link" action to `PackActions`, creating a unique link pre-filled with the selected pack.
  - Updated `app/dashboard/subscriptions/page.tsx` to show pending product invites and a low-credit alert (< 2 credits).
- **Authentication Improvements**:
  - Added `middleware.ts` to protect `/dashboard` routes and redirect unauthenticated users to `/auth/sign-in`.
  - Updated `PackItem` component to handle authentication internally, showing a "Log in to Buy" button if no session exists.
  - Improved `NavUser` logout flow to be more reliable.
- **UI Components**:
  - Created `components/buy-button.tsx` for reusable purchase logic.
  - Enhanced `PackItem` with `creditsSuffix` prop and customizable action area.

### Changed
- **Database Schema**:
  - Added `productId` to `invites` table to link invites to specific packs.
  - Made `email` field in `invites` table optional.
- **API & Hooks**:
  - Updated `/api/invites` and `useCreateInvite` to support optional email and `productId`.
  - Updated `getUserPendingInvites` to include product details.
- **Dashboard & UX**:
  - Removed deprecated public "View Page" and "Copy Link" actions from `PackActions` in favor of the new invite flow.
  - Consolidated purchase flow: users are redirected to the dashboard or invite page to buy, ensuring valid sessions.
  - Updated `InviteUserDialog` to support controlled state and pack selection.

### Removed
- Deleted `app/buy` directory as the purchase flow is now handled via invites and the dashboard.

## [Unreleased] - 2025-12-21

### Added
- Integrated **TanStack React Query** for robust client-side state management and caching.
- Created custom hooks for data fetching and mutations:
    - `hooks/use-products.ts`: `useProducts`, `useCreateProduct`, `useUpdateProductStatus`.
    - `hooks/use-invites.ts`: `useInvites`, `useCreateInvite`.
- Created API routes for developer integration:
    - `app/api/invites/route.ts`: Endpoints for listing and creating invites.
    - `app/api/products/route.ts`: Endpoints for listing and creating products.
    - `app/api/products/[id]/route.ts`: Endpoint for updating product status.
- Added "Developers" section to the Creator Dashboard:
    - New page at `app/dashboard/developers/page.tsx` with API documentation.
    - Added "Developers" link to the sidebar navigation.
- Installed `@tanstack/react-table` and `@tanstack/react-query` dependencies.

### Changed
- Refactored dashboard components to **Client Components** for improved interactivity:
    - `app/dashboard/packs/page.tsx`: Now uses `useProducts` hook for real-time updates and includes loading skeletons.
    - `app/dashboard/creator/page.tsx`: Refactored to use new client-side `RecentInvites` and `LivePacks` components.
- Migrated `CreatePackDialog` and `InviteUserDialog` to use custom mutation hooks instead of manual fetch/server actions.

## [Unreleased] - 2025-12-20

### Added
- Created `app/actions/dashboard.ts` to fetch dashboard statistics (revenue, active products, customers) and user subscriptions.

### Changed
- Updated `app/dashboard/page.tsx` to replace placeholder charts with real data:
    - Added "Your Live Packs" section.
    - Added "Your Credits" section.
    - Integrated `SectionCards` with real stats.
    - Fixed "Server Functions cannot be called during initial render" error by removing `"use client";` from `app/dashboard/page.tsx`, restoring it as a Server Component.
    - Prioritized "Active Subscriptions" view in dashboard home and added quick-buy options for available packs.
    - Refactored `app/dashboard/page.tsx` to serve as the "Consumer Dashboard" with relevant stats (Total Spent, Active Subscriptions).
- Refactored `components/app-sidebar.tsx` to clean up navigation:
    - Removed unused "Clouds" and "Documents" sections.
    - Simplified main navigation to "Dashboard", "Packs", and "Customers".
    - Integrated `better-auth` session to display real user name and avatar.
    - Added "My Subscriptions" section and reorganized "Creator" links into a labelled group.
    - Updated sidebar to provide distinct links for Consumer and Creator dashboards.
    - Removed "Create a new sub" button from sidebar.
- Updated `components/section-cards.tsx` to accept dynamic props (`totalRevenue`, `activeProducts`, `totalCustomers`) and remove hardcoded placeholder data.
- Fixed layout issues in `app/layout.tsx` by adding `min-h-screen flex flex-col` to body, ensuring vertical centering works correctly in auth pages.
- Added `Toaster` component to `app/layout.tsx` to enable error message display (e.g., "Password is too short") for `better-auth`.
- Updated `components/nav-user.tsx` to implement "Log out" functionality using `authClient.signOut` and redirect to sign-in page.
- Fixed sidebar navigation links in `components/nav-main.tsx` by using `next/link` and `asChild` on `SidebarMenuButton`.
- Renamed "Quick Create" button to "Create a new sub" and linked it to `/dashboard/packs`.
- Updated `components/nav-main.tsx` to support optional section labels.

### Added
- Created `app/actions/dashboard.ts` to fetch dashboard statistics (revenue, active products, customers) and user subscriptions.
- Added `app/dashboard/subscriptions/page.tsx` to list active subscriptions and available packs for purchase.
- Updated `app/actions/dashboard.ts` to enrich `getUserSubscriptions` with available packs for each creator.
- Created `app/dashboard/creator/page.tsx` for creator-specific stats and actions.
- Added `getConsumerStats` and `getCreatorStats` to `app/actions/dashboard.ts`.
- Added `components/consumer-stats-cards.tsx` for displaying consumer-specific metrics.
- Implemented invitation system:
    - Added `invites` table and `inviteStatusEnum` to database schema.
    - Created `app/actions/invites.ts` for managing invites (create, list, respond).
    - Added "Invite Customer" dialog in Creator Dashboard.
    - Added "Pending Invites" section in Consumer Subscriptions page.
    - Implemented logic to create 0-credit subscriptions upon accepting an invite.
