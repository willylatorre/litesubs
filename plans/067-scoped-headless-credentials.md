# T067 / LS003 — Add scoped headless credentials

Status: planned 2026-12-14 against Litesubs `fca963c` (main). LS repo · H3 · P1 · size M.
Depends on T065 (**DONE**, merged `ba7dd0e`). Unblocks T068, T069, T072, T083, T133.

Plannerie-side ledger row: `plans/TRACKING.md` §I of the Plannerie repo. This handoff is
committed in the Litesubs repo on branch `task/T067-litesubs-credentials`; the Plannerie
ledger row is updated separately by the executor.

## Why this matters

T067 is the first link of the Litesubs commerce chain. Without it Plannerie cannot talk to
Litesubs for creator payments/bookings except through a browser session, and the ledger rows
T068/T069/T072/T083/T133 all key on T067 being DONE. The task spec (BACKLOG.md, T067) asks
for: credential hashing, creator/consumer capability scopes, expiry/revoke/rotation, rate
limits, no browser-cookie dependency, no credentials in normal responses/logs, and read keys
that cannot mutate balances — proved by actual HTTP scope/tenant/revocation/rate tests.

## Current state — the premise of the ticket is stale, and this handoff must be read against that

The task was written 2026-11-06 against Litesubs `fcc089a`, when
`app/dashboard/developers/page.tsx` "documented session-cookie authentication and unfinished
API keys" (LITESUBS.md §2). **That was already false at `fca963c`, and most of T067's substance
shipped in other work without ever closing this row.** Verified excerpts:

- **Schema** — `app/db/mcp-auth-schema.ts:227-256`: the `apikey` table (better-auth
  `@better-auth/api-key@1.7.21` plugin) has `key` (hash), `start`/`prefix`, `enabled`,
  `expiresAt`, `permissions` (the `{resource:[action]}` map), `metadata`,
  `rateLimitEnabled`/`rateLimitTimeWindow`/`rateLimitMax`/`requestCount`/`remaining`/
  `lastRequest`, `createdAt`/`updatedAt`.
- **Auth middleware** — `lib/principal.ts:77-97` `withPrincipal`: `x-api-key` resolves via
  `apiKeyPrincipal` (`lib/principal.ts:27-46`, calls `auth.api.verifyApiKey`, `configId`
  pinned to `"default"`, scopes derived from the stored key, never from the request).
  Cookie/session is an explicit opt-in path with an origin check; machine callers never
  need it. `lib/services/principal.ts:63-75` `requireScope` authorizes every transport by
  the principal's scopes.
- **Scopes** — `CREATOR_SCOPES` = `plans:read|write`, `customers:read|write`,
  `billing:read`, `webhooks:manage`, plus `credits:consume` (API-key-only; `requireScope`
  refuses it to OAuth). Read keys cannot mutate: `plans:read` holders fail every
  `requireScope(principal, "plans:write")` call site (`lib/services/plans.ts` and others).
- **Expiry / revoke / rotation** — expiry enforced and the row deleted on verify
  (`@better-auth/api-key/dist/index.mjs` `validateApiKey` ~1636: disabled → `KEY_DISABLED`,
  expired → delete + `KEY_EXPIRED`); revoke = `enabled=false` (`revokeIntegrationKey`,
  `lib/services/integration.ts:199-220`); the dashboard edit dialog calls
  `auth.api.updateApiKey` (can replace `permissions`/`expiresIn`/`enabled`); "rotation" in
  practice is revoke-then-create (a key's hash cannot be re-read). Creation dialog offers a
  name and an expiration; scopes default to `{credits:[consume]}`
  (`lib/auth.ts` `defaultPermissions`).
- **Rate limits** — two layers: transport key-stuffing limit `1000/min`
  (`lib/auth.ts` `rateLimit: {timeWindow: 60000, maxRequests: 1000}`) and the per-key
  window (`rateLimitMax` etc. on the row); plus T124's domain rate limits on the money
  paths (`lib/services/rate-limit.ts`, `docs/RATE-LIMITS.md`).
- **No secrets in responses/logs** — `verifyApiKey` strips the `key` field from every
  response (`dist/index.mjs:2009`); `createApiKey` returns the raw key once;
  `listIntegrationKeys` returns metadata columns only and drops `metadata`
  (`lib/services/integration.ts:186-188`); the integration mint endpoint is Premium-gated.
- **Headless proof exists, partially** — `lib/mcp.integration.test.ts:471-582`: a real key
  authenticates `POST /api/mcp` (200, tools list filtered to `consume_credits` only), a
  consume-only key gets **403** on `GET /api/v1/plans`, no credential gets a 401 challenge.
- **Integration mint/list/revoke** — `lib/services/integration.ts` +
  `/api/v1/integrationkeys` routes (`app/api/v1/[...resource]/route.ts:140-155`);
  `docs/INTEGRATION.md` documents the whole "connect with one API key" flow.

**Conclusion: T067's acceptance criteria are substantially satisfied by code already on
`main`.** What is genuinely missing (see scope) is: (a) a dashboard create flow that cannot
choose or show scopes — every dashboard key is consume-only, so "creator scopes via UI"
exists only via the integration-mint path; (b) no HTTP proof of the wrong-tenant, expired,
revoked, and rate-limited key cases (the mcp suite covers wrong-scope-403 and anonymous-401
only); (c) the row itself is TODO while its content shipped — the ledger is wrong about T067
and about T068/T072's readiness.

## Scope

In (this repo, in-scope files):

- `lib/credentials.integration.test.ts` (new) — integration test driving the **real** `/api/v1/[...resource]`
  handler with `x-api-key` credentials over the shipped `withPrincipal`/`verifyApiKey` path.
- `docs/INTEGRATION.md` — record the credential lifecycle facts (what create/edit/revoke/rotate
  mean, and what a dashboard key can and cannot do).
- `CHANGELOG.md` — Unreleased entry.
- `plans/067-scoped-headless-credentials.md` (this file).

Out (look related, must not touch):

- `lib/auth.ts`, `lib/principal.ts`, `lib/services/principal.ts` — the shipped scope/auth
  model. Changing it re-opens every dependent task's contract.
- `lib/services/integration.ts` and `/api/v1/integrationkeys` — working, gated, tested.
- Dashboard components under `components/auth/api-key/` and `app/dashboard/developers/` —
  a scope-picker in the create dialog is **scope creep for this task** (see Deviations);
  the current consume-only default is the safe direction and changing it needs a product
  decision about what a teacher may grant.
- `@better-auth/*` upgrades, drizzle schema/migrations (the `apikey` table is adequate),
  `lib/auth.ts` key-expiration policy.
- Plannerie repo code (only its `plans/TRACKING.md` row is updated, from the Plannerie
  checkout, after this lands).

## Commands (all real, verified to exist at `fca963c`)

| Command | Expected |
| --- | --- |
| `npm test` (offline) | unit cases pass; every DB suite skips itself; no DB/network — measured 2026-12-14 at `fca963c`: 215 tests, 168 pass, 47 skip, 0 fail |
| `set -a; . ./.env; . ./.env.test; set +a; npm test` | full suite incl. DB suites passes. **`.env.test` does not exist at `fca963c`** (gitignored, machine-local); without it the DB suites skip. The T067 run substituted an explicitly named disposable DB: `DATABASE_URL`/`MCP_TEST_DATABASE_URL=postgresql://localhost:5432/litesubs_t067_credentials_test`, migrations applied with the real drizzle migrator (27 entries, 34 tables), 10/10 pass |
| `npx tsc --noEmit` | clean (baseline: clean; still clean after T067) |
| `npm run check` | baseline is **184 errors / 18 warnings** at `fca963c` (VERIFICATION.md recorded 183 before `fca963c`); T067 adds none — its files are format- and lint-clean |
| `MCP_TEST_DATABASE_URL=… npx tsx --import ./scripts/verify-targets.mts --test lib/credentials.integration.test.ts` | 10/10 pass; mutation check: disabling verification in `apiKeyPrincipal` fails exactly the 6 denial cases |

The safe-target guard (`lib/verify-guard.ts`, wired via `npm test` pre-flight and
`--import`) refuses non-loopback hosts and database names without a disposable marker; keep
that in force for any ad-hoc run. **No committed integration suite is created beyond a
single focused file consistent with the existing `lib/*.integration.test.ts` pattern** —
note: the "no committed integration suite" rule in AGENTS.md/EXECUTION.md §4 is a
**Plannerie** rule; Litesubs already commits `lib/*.integration.test.ts` suites and the
operator's T065/T066 work depends on that pattern. If the operator reads this as blocking,
the fallback is the ad-hoc procedure in §Steps.

## Steps

1. **Drift check (first action):** `git diff --stat fca963c..HEAD -- lib/auth.ts lib/principal.ts lib/services/principal.ts lib/services/integration.ts app/db/mcp-auth-schema.ts "app/api/v1/[...resource]/route.ts" docs/INTEGRATION.md` — expect empty. On a non-empty diff, re-read the Current state excerpts above and compare before proceeding.
2. Write `lib/credentials.integration.test.ts` (pattern: `lib/mcp.integration.test.ts` — skip when
   `MCP_TEST_DATABASE_URL` unset, own user rows, clean up in `finally`, end `$client`).
   Assertions, all through the shipped code path (`withPrincipal` → `verifyApiKey` →
   `requireScope`), against the real handler:
   - absent credential on a mutating route → 401 (challenge), no row effect;
   - wrong/expired/revoked key → 401; expired key's row deleted by verify (pin the plugin's
     delete-on-expire behavior at the HTTP boundary);
   - read-scope key (`plans:read` only) → 200 on `GET /api/v1/plans`, **403** on
     `POST /api/v1/plans` (read keys cannot mutate);
   - consume-only key → 200 on `POST /api/v1/credits/consume` (with a funded customer),
     **403** on `GET /api/v1/plans`;
   - **tenant:** creator A's key used on creator B's resource → 403/404 (no cross-tenant
     read or write);
   - **rotation:** create → revoke (delete or `enabled=false`) → old key 401; a newly
     created key with the same scopes works (rotate = revoke+create; record that as the
     lifecycle);
   - **rate:** set `rateLimitMax` low via direct row update (server-only field), exhaust the
     window, next verify → the key's own limit refuses. **Result differed from the plan:**
     the refusal arrives as 401, not 429, because `apiKeyPrincipal` collapses every
     verification failure; the test pins the real behavior and the gap is recorded as a
     deviation and follow-up (see Deviations). The transport limit config (1000/60000) is
     pinned by the probe recorded in the handback.
   - **no secrets:** assert no stored or listed row contains any raw key the test minted,
     and that each live key's `key` column equals the SHA-256/base64url digest of the raw
     value (the plugin's own hasher shape), so a plugin upgrade that stored plaintext or a
     different hash fails here.
3. Run the suite (disposable DB), then the offline suite, `npx tsc --noEmit`, `npm run check`
   (compare to the 184/18 baseline measured at `fca963c`).
4. Mutation-check: disable key verification in `apiKeyPrincipal` (worktree copy only) and
   confirm the denial cases fail. **First attempt was invalid** — it mutated the primary
   checkout's copy because the worktree resolves `@/` to itself; re-run in the worktree
   failed exactly 6 of 9 cases, all denials. Restored and verified clean.
5. Update `docs/INTEGRATION.md` (credential lifecycle section) and `CHANGELOG.md`.
6. Commit in the repo's style (`feat:`/`fix:`/`test:`/`docs:` — this repo uses lowercase
   conventional prefixes per its log, e.g. `feat: let an API key hold creator scopes…`).
7. From the **Plannerie** checkout, set the T067 row in `plans/TRACKING.md` and append a
   session-log line. Do not push, do not open a PR.

## Test plan

One file, one boundary: the HTTP handler. It protects the observable contract (status codes,
tenant isolation, key lifecycle, secret absence) and nothing else. It does not reimplement
`verifyApiKey`; it calls the shipped `withPrincipal`/`verifyApiKey` through the real route
handler, like `lib/mcp.integration.test.ts` does.

## Done criteria (machine-checkable)

- `lib/credentials.integration.test.ts` exists, passes against a disposable DB, skips offline.
- Each acceptance clause has at least one assertion, listed in the handback with its
  assertion name.
- `npx tsc --noEmit` clean; `npm run check` no worse than the 183/18 baseline.
- No diff outside the in-scope files (`git diff --stat` against `fca963c` shows only them).
- Plannerie ledger row for T067 set to REVIEW with owner/date (done from the Plannerie repo).

## STOP conditions

- Drift check (step 1) shows the auth/credential files changed since `fca963c` in a way
  that contradicts the Current state section.
- The operator decides a scope-picker in the dashboard create dialog **is** in scope — that
  is a product decision (what may a teacher grant?) and changes the scope of this handoff.
- No disposable local database is available and the operator does not want the ad-hoc
  procedure: then the acceptance proof cannot be produced and the row stays as-is.
- Any need to touch `lib/auth.ts` config, the `apikey` schema, or the mint path.

## Maintenance notes

- T068 (versioned contract) and T072 (MCP surface) build on this file's boundary; keep it
  handler-driven so route reshaping in T068 does not silently void the credential proof.
- If `@better-auth/api-key` is upgraded, re-run this suite first: the plugin owns
  hashing, expiry-delete, rate windows, and response stripping, and several assertions pin
  its current behavior deliberately.
- The dashboard scope-picker gap is a **known limitation**, recorded here and in the
  changelog, not silently fixed.

## Deviations recorded up front

- **Not implementing a new credential system.** The honest reading of the acceptance
  criteria against `fca963c` is: build-and-prove, not invent. Building a second credential
  store would duplicate the plugin's hashing/expiry and violate the LITESUBS.md §3 rule
  that scopes come from one boundary.
- **No dashboard scope picker.** LITESUBS.md LS003 says "safe creation/list UI" exists — it
  does (name + expiration + revoke + one-time display). Choosing *which scopes* a dashboard
  key gets is a product decision the current safe default (consume-only) already answers
  conservatively; widening it belongs with T069's link flow, where consent is explicit.
- **Rate-limit refusal is 401, not 429, and is pinned as a known gap rather than fixed.**
  Found while writing the test: `apiKeyPrincipal` collapses every `verifyApiKey` failure
  into a generic 401, so the plugin's `RATE_LIMITED` + `tryAgainIn` never reaches the
  caller on `/api/v1`. Fixing it means changing `lib/principal.ts` (out of scope per this
  handoff's own scope list) and deciding the error-mapping contract, which is T068's
  surface. Recorded in `docs/INTEGRATION.md`, the changelog, and the test itself. Follow-up:
  a small task to map credential-verification failures to their proper statuses.
- **First mutation attempt was invalid and is recorded:** the mutation was applied to the
  primary checkout's `lib/principal.ts` instead of the worktree's (the worktree resolves
  `@/` to itself), so the "mutated" run proved nothing. Re-run in the worktree: 6 of 9
  cases failed, exactly the denial cases. The first run's file was restored from backup and
  the primary checkout verified clean afterwards.