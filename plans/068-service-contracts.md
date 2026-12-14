# T068 / LS004 — Publish versioned service contracts

Status: planned 2026-12-14 against Litesubs `03b4e8f` (main, post-T067 merge). LS repo · H3 · P1 · size M.
Depends on T066 (DONE, `286c686`) and T067 (DONE-candidate, REVIEW, merged `03b4e8f`). Unblocks T069, T070, T071, T072, T080, T133 and every Plannerie adapter.

Plannerie-side ledger row: `plans/TRACKING.md` §I. This handoff is committed in the Litesubs repo on branch `task/T068-service-contracts`.

## Why this matters

Every Plannerie consumer (T069 link flow, T070 credit operations, T080 compatibility CI, T133 discovery artifacts) needs one pinned, machine-readable description of `/api/v1` that **matches actual service output**. Today the contract exists only as prose (`docs/INTEGRATION.md`, `llms.txt`, `components/integration-docs.tsx`) — three hand-maintained surfaces that can drift from the route table (the drift test `lib/api-docs-drift.test.ts` exists precisely because webhooks shipped undocumented once). LITESUBS.md §LS004 requires: version-tagged OpenAPI/JSON-schema plus fixtures as a release artifact, P vendors a pinned copy with source tag/checksum. No registry, no submodule. **Do not build recurrence in this task.**

## Current state (verified against `03b4e8f`)

- **Route table:** `app/api/v1/[...resource]/route.ts` (201 lines) — one catch-all handler; groups: `me`, `plans`, `customers`, `enrollments`, `transactions`, `invites`, `credits` (`consume`/`grant`), `webhooks`, `deliveries`, `integrationkeys`; transitions `plans/:id/publish|unpublish`, `webhooks/:id/test`, `deliveries/:id/retry`. Methods GET/POST/PATCH/DELETE.
- **Auth:** `withPrincipal` (`lib/principal.ts`) — `x-api-key` | OAuth bearer | session (with origin check). T067 proved this boundary end to end.
- **Errors:** `lib/api-response.ts` `errorResponse` — `{error, code, details?}` + `Retry-After` on 429. Codes in use (grep-verified): `NOT_FOUND` (18×), `INVALID_INPUT` (4×), `NOT_CONNECTED` (2×), `INVALID_INVOICE` (2×), `INSUFFICIENT_CREDITS` (2×), `UNAUTHORIZED`, `FORBIDDEN`, `INSUFFICIENT_SCOPE`, `IDEMPOTENCY_CONFLICT`, `IDEMPOTENCY_REQUIRED`, `RATE_LIMITED`, `ENDPOINT_EXISTS`, `KEY_EXISTS`, `AMBIGUOUS`, `INVALID_REFUND`, `DEAUTHORIZE_FAILED`, plus plugin codes (`INVALID_API_KEY`, `KEY_DISABLED`, `KEY_EXPIRED`, `RATE_LIMITED`).
- **Idempotency:** `POST /credits/consume` requires `idempotency_key` (1–200 chars); replay path in `lib/services/credits.ts:446-475` — advisory lock on `[creatorId, key]`, original lookup, **fingerprint compare** (userId, planId, amount, type, description) → `IDEMPOTENCY_CONFLICT` on mismatch, original result on match. Unique partial index `transactions (creator_id, idempotency_key) WHERE idempotency_key IS NOT NULL` (`app/db/schema.ts:261-277`). **No other /api/v1 mutation carries an idempotency key** — enrollments, invites, customers, webhooks, plans are not idempotent today.
- **Pagination:** offset-based only — `pageInput` (`lib/services/plans.ts:13-16`): `limit` (1–100, default 50), `offset` (≥0, default 0). Used by plans, customers, transactions, invites, deliveries lists. **No cursor pagination exists anywhere.**
- **Schemas:** zod **4.6.7** installed. Input schemas exist and are partially exported: `createPlanSchema`/`updatePlanSchema`/`planTermsSchema` (`lib/schemas.ts`), `enrollmentInput` (`lib/services/enroll.ts:18`), `creditInput` (`lib/services/credits.ts:42`), `createInviteSchema` (`lib/schemas.ts:106`); **not exported:** `createCustomerSchema` (`lib/services/provisioning.ts:44`), `endpointInput`/`updateInput` (`lib/services/webhooks.ts:129,136`). Zod 4 has native `z.toJSONSchema()`.
- **Versioning:** none. No `/api/v1` version negotiation, no `Accept-Version`, no compatibility statement.
- **Artifacts:** no OpenAPI file, no fixtures, no checksum/tag mechanism anywhere (`grep -ri openapi` → nothing).
- **Drift gate:** `lib/api-docs-drift.test.ts` parses the route table's `case "METHOD group"` arms and compares against `/api/v1/<group>` mentions in `lib/llms-txt.ts`, `components/integration-docs.tsx`, `docs/MCP.md`, `README.md`.
- **T067 follow-up (context, NOT this task):** per-key rate refusals surface as 401 instead of 429 (`apiKeyPrincipal` collapses verification failures). The contract artifact must describe what the service *does*, and this task must not paper over the gap — see Steps.

## Scope

In (Litesubs repo):

- `lib/contract.ts` (new) — the contract module: version constant, error-code catalog, endpoint descriptors (method, path, scopes, request schema ref, response shape ref), built from the **existing exported zod schemas** plus explicit response descriptors. No new business logic.
- `lib/contract.test.ts` (new) — unit tests: artifact regenerates identically from unchanged inputs; every route-table group is covered by the contract (reads the same source `api-docs-drift` reads); same-key/different-body conflict is described for consume and the fingerprint fields are pinned; the 401-vs-429 gap is **stated in the artifact's own notes**, not hidden.
- `scripts/emit-contract.mts` (new) — writes `contract/openapi.json` + `contract/fixtures/*.json` (one per endpoint group, captured shapes) + `contract/CHECKSUMS` (sha256 per file) + a version tag line. Deterministic: same inputs → byte-identical output (pin in test).
- `contract/` (new, committed) — the generated artifact directory. This is the release artifact P pins.
- `docs/INTEGRATION.md` — contract section: how to pin, checksum verification, compatibility rules, what v1 does not include (cursor pagination, idempotency on non-consume mutations, 429 mapping).
- `CHANGELOG.md` — entry.
- `plans/068-service-contracts.md` (this file).

Out (must not touch):

- `app/api/v1/[...resource]/route.ts` behavior — the contract describes it; changing routes is T070/T071/T073 work. (Exporting a schema constant for `createCustomerSchema`/`endpointInput`/`updateInput` is allowed **only** as `export const` additions with no behavior change; if that proves awkward, describe those bodies structurally in the contract instead and record the choice.)
- `lib/principal.ts` / error mapping — the 401-vs-429 fix is a separate follow-up task (T067's); this task documents the current truth.
- Cursor pagination, idempotency keys on other mutations, rate-limit changes, recurrence — explicitly out (LITESUBS.md: "Do not build recurrence in this task"; cursor/idempotency expansion changes behavior and belongs with T070/T080).
- `lib/api-docs-drift.test.ts` — keep passing; do not rewrite it. If the contract makes it partially redundant, that is a follow-up observation, not a change here.
- Plannerie repo code; package registry publication; generated clients.

## Commands (verified to exist at `03b4e8f`)

| Command | Expected |
| --- | --- |
| `npm test` (offline) | all unit suites pass; DB suites skip; **including the new `lib/contract.test.ts`** |
| `npx tsx scripts/emit-contract.mts` | regenerates `contract/` byte-identically when inputs unchanged (test pins this) |
| `npx tsc --noEmit` | clean |
| `npm run check` | baseline **184 errors / 18 warnings**; new files lint/format clean; `scripts/` is outside Biome's includes (VERIFICATION.md) so script lint is not a gate |
| `MCP_TEST_DATABASE_URL=… npx tsx --import ./scripts/verify-targets.mts --test lib/contract.test.ts` | passes (unit-only file; runs offline too) |

## Steps

1. **Drift check:** `git diff --stat 03b4e8f..HEAD -- "app/api/v1/[...resource]/route.ts" lib/api-response.ts lib/services/credits.ts lib/services/plans.ts lib/schemas.ts lib/llms-txt.ts components/integration-docs.tsx docs/INTEGRATION.md` — expect empty.
2. Inventory the error codes and endpoint groups by grep (record counts in the handback); build `lib/contract.ts` descriptors from the exported zod schemas + structural response descriptors. Version constant `CONTRACT_VERSION = "v1"` (string, not a number — matches the URL).
3. Write `scripts/emit-contract.mts`: OpenAPI 3.1 JSON (zod 4 `z.toJSONSchema` for input bodies; hand-described responses with the real field names from the service return shapes), fixtures per group, CHECKSUMS, version tag. Output must be deterministic (sorted keys, fixed formatting).
4. Write `lib/contract.test.ts`: (a) regeneration idempotence; (b) group coverage vs the route table (reuse the drift test's parsing approach, import nothing from the route module); (c) fingerprint fields for consume idempotency pinned to the service's actual compare list; (d) the artifact's known-gaps section names the 401-vs-429 behavior and the absent cursor pagination — asserting the document tells the truth; (e) every documented error code exists in the service grep (no invented codes).
5. Run steps' commands; mutation-check: change one fixture/response field in the emitter and confirm the coverage test fails (record it).
6. Docs + changelog; commit in the repo's lowercase conventional style (`feat:`/`test:`/`docs:`).
7. Plannerie ledger: T068 row → REVIEW + session log (from the Plannerie worktree). Do not push/merge unless asked.

## Test plan

Unit-level, no DB: the contract is a document, and the tests protect the document's truthfulness (coverage, determinism, no invented codes, honest gaps). The HTTP truth of the endpoints is already owned by `lib/credentials.integration.test.ts` (T067) and the existing integration suites; this task adds no new HTTP surface.

## Done criteria (machine-checkable)

- `contract/openapi.json` + fixtures + CHECKSUMS exist, regenerate byte-identically (test-proven).
- Every route-table group appears in the artifact; every error code in the artifact exists in the services (grep-proven in test).
- `npm test` offline green; `tsc` clean; `npm run check` at baseline; drift test still passes.
- Docs state: version tag, pin procedure, checksum verification, and the three known gaps (401-vs-429, no cursor pagination, idempotency only on consume).
- No diff outside in-scope files.

## STOP conditions

- The route table or error surface changed since `03b4e8f` in a way the Current state section contradicts.
- Producing the artifact requires changing route/service behavior (then the contract would describe a future API — stop and re-scope).
- Zod 4's `z.toJSONSchema` proves unusable for these schemas (then hand-describe inputs too and record it; do not add a conversion dependency).
- Any pressure to also fix the 401-vs-429 mapping or add cursor pagination inside this task — those are behavior changes with their own owners.

## Maintenance notes

- T080 (LS016) consumes this artifact for the P pin/compatibility CI; keep the emitter deterministic and the checksums stable so "intentional breaking change fails CI" is expressible.
- T133 (LS021) regenerates `llms.txt`-style discovery from this artifact — the version tag and CHECKSUMS are its inputs.
- When a new endpoint group ships, `api-docs-drift` catches the docs; the contract coverage test catches the artifact. Both must be updated in the same change — that pairing is the point.

## Deviations recorded up front

- **Offset pagination is documented as-is; cursor pagination is not implemented here.** LITESUBS.md §3 proposes cursor pagination in the target contract, but implementing it changes service behavior and response shapes across five list endpoints — that is T070/T080 territory with a compatibility story. The artifact states the current truth and the gap.
- **Idempotency keys exist only on `credits/consume`.** Same-key/different-body rejection is proven there (T066/T067 territory) and pinned in the contract; extending keys to other mutations is a behavior change, out of scope.
- **The 401-vs-429 gap is documented, not fixed** (T067 follow-up task owns the fix).