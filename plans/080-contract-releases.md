# T080 / LS016 — Maintain shared integration contract releases

Status: implemented and merged in Litesubs `main` (`3f095d7`, 2026-12-14) with Plannerie pin work (original `2ef0f88`, current pin refreshed in T080 acceptance); independent acceptance review 2026-12-22 found no defect in the release/pin tools and corrected the verifier wording on `task/T080-review`. LS + P · H3 · P1 · size M.
Depends on T068 (DONE, `42d3285`), T071 (DONE, `148d0f1`), T078 (merged `bae6cbc`). Unblocks T086, T087, T088 and the cross-repo acceptance.

Plannerie-side ledger row: `plans/TRACKING.md` §J. **This task spans two repositories.** Litesubs work happens on branch `task/T080-contract-releases` in the Litesubs worktree; Plannerie work happens on the Plannerie task branch. The two are committed and reviewed separately; neither push depends on the other.

## Why this matters

T068 published the contract artifact (`contract/openapi.json`, `fixtures.json`, `CHECKSUMS`) and proved it regenerates deterministically. But the artifact is only half a contract: **nothing verifies that a consumer is running the version it thinks it is**, and **nothing prevents Litesubs from shipping a breaking change that a pinned consumer never notices**. The acceptance is explicit: "LS cannot ship breaking minor change unnoticed" and "P adapter consumes versioned contract." Today the Plannerie side has **no contract consumer at all** (grep-verified: no openapi/pin/checksum reference in `server/`, `lib/`, `shared/`).

LITESUBS.md §LS004 fixes the distribution model: *"LS produces version-tagged OpenAPI/JSON-schema plus fixtures as a release artifact; P vendors an explicitly pinned copy with source tag/checksum... Do not require a package registry/submodule just for the first integration."* So the mechanism is a vendored copy plus a checksum, not a package.

## Current state (verified against `bae6cbc`)

- **Litesubs:** `contract/` holds `openapi.json` (57 KB), `fixtures.json`, `CHECKSUMS` (sha256 per file + `version: "v1"` + `generatedFrom`). `scripts/emit-contract.mts` regenerates deterministically. `lib/contract.test.ts` (7/7) proves: route-table group coverage, every error code exists in the services, the consume idempotency fingerprint matches, regeneration is byte-identical, known gaps are stated, base path/version correct, `stableStringify` canonical. `CONTRACT_VERSION = "v1"` (`lib/contract.ts:25`). **No repo tags exist** (`git describe --tags` → none), so "source tag" must be a commit SHA or the version string, not a git tag.
- **Plannerie:** no contract consumer, no vendored copy, no pin check. The LS client code (`server/utils/litesubs.ts`, `server/api/litesubs/*`) calls `/api/v1` endpoints directly with no contract verification.
- **No compatibility gate exists on either side.** A breaking schema change in `lib/contract.ts` would regenerate `contract/` and nothing would fail except the (additive-only) coverage tests.

## Scope

**Phase 1 — Litesubs (in the Litesubs worktree):**

- `scripts/verify-contract-pin.mts` (new) — verifies a vendored contract copy against `CHECKSUMS`: reads the copy's `CHECKSUMS`, recomputes sha256 over `openapi.json` and `fixtures.json`, and fails on any mismatch or version drift. Takes the copy's directory as an argument. This is the tool a consumer (or CI) runs to prove the pin is intact.
- `lib/contract-compat.test.ts` (new) — the compatibility gate: (a) an **intentionally breaking** change (remove a documented endpoint, or change a documented error code's status) is **rejected** by a comparison against the published artifact; (b) a **compatible additive** change (add a field to a response descriptor, add an endpoint) is **accepted**; (c) the published `CHECKSUMS` matches a fresh regeneration (pin integrity). The comparison is structural over the artifact's `paths`/`x-error-codes`, not a byte diff, so additive changes pass and removals/renames fail.
- `docs/CONTRACT-RELEASES.md` (new) — the release procedure: how LS bumps `CONTRACT_VERSION` for a breaking change, how the artifact is regenerated and checksummed, how P pins it (vendor + checksum + source commit), and how both sides verify. States the compatibility rules already in the artifact (`x-known-gaps.versioning`).
- `CHANGELOG.md`, `plans/080-contract-releases.md` (this file).

**Phase 2 — Plannerie (in the Plannerie task branch):**

- `shared/litesubs-contract/` (new) — the vendored copy: `openapi.json`, `fixtures.json`, `CHECKSUMS`, and a `PIN` file recording the source commit (`bae6cbc`) and version (`v1`).
- `scripts/verify-litesubs-contract.mts` (new, or a `package.json` script) — runs the pin check against the vendored copy using the same sha256 logic, so a tampered or drifted pin fails.
- A test or check wiring it into the existing suite if one fits the repo's conventions (Plannerie uses vitest; check `docs/testing.md` policy first — **do not add a committed integration suite**, per AGENTS.md; a pure pin-verification unit test is acceptable if it tests observable behavior, otherwise record it as an ad-hoc verification).
- Plannerie `plans/TRACKING.md` row + session log.

Out (must not touch):

- `lib/contract.ts` behavior — the artifact is the source; this task verifies and releases it, it does not reshape it.
- The Plannerie LS client's call sites — vendoring the contract does not rewire how Plannerie calls LS; that is a future adapter task. The pin proves *what* contract exists, not that every call matches it.
- Any package registry, submodule, or generated client (LITESUBS.md forbids requiring them for the first integration).
- Litesubs migrations, routes, or provider calls.

## Commands (verified to exist at `bae6cbc`)

| Command | Expected |
| ---|---|
| `npx tsx scripts/emit-contract.mts` | regenerates `contract/` byte-identically (pin integrity) |
| `npx tsx --import ./scripts/verify-targets.mts --test lib/contract-compat.test.ts lib/contract.test.ts` | compat + contract suites pass |
| `npx tsx scripts/verify-contract-pin.mts contract` | exit 0 on the intact published copy; non-zero on a tampered copy |
| `npx tsc --noEmit` | clean |
| `npm run check` | baseline **184 errors / 18 warnings / 2 infos**; new files clean |
| Plannerie: `pnpm test` | hermetic unit suite passes (no DB/network) |

## Steps

1. **Drift check (Litesubs):** `git diff --stat bae6cbc..HEAD -- lib/contract.ts scripts/emit-contract.mts contract/` — expect empty.
2. Write `scripts/verify-contract-pin.mts`; prove it passes on `contract/` and fails on a deliberately tampered copy (mutation-check).
3. Write `lib/contract-compat.test.ts`; prove breaking-rejected / additive-accepted; mutation-check by flipping one assertion's expectation and confirming it fails.
4. Write `docs/CONTRACT-RELEASES.md`; changelog; commit in the repo's lowercase conventional style.
5. **Phase 2 (Plannerie):** vendor `contract/` into `shared/litesubs-contract/` with a `PIN` file; write the pin-verification script; wire it per the repo's testing policy (check `docs/testing.md` first); commit on the Plannerie task branch.
6. Plannerie ledger: T080 row → REVIEW + session log for both repos. Do not push/merge unless asked.

## Test plan

Litesubs: the compat test is pure (no DB) — it compares artifact structures. The pin script is proven by passing on the real copy and failing on a tampered one. Plannerie: the pin check is a pure file-integrity test; whether it is a committed unit test or an ad-hoc verification depends on `docs/testing.md` (no committed integration suite allowed; a pure pin test is borderline — decide from the policy, record the choice).

## Done criteria (machine-checkable)

- `verify-contract-pin.mts` passes on the published copy, fails on a tampered copy.
- `contract-compat.test.ts` proves breaking-rejected and additive-accepted; `contract.test.ts` still 7/7.
- `docs/CONTRACT-RELEASES.md` states the release + pin procedure and the compatibility rules.
- Plannerie vendors the contract with a `PIN` (source commit + version) and a verification that fails on drift.
- `tsc` clean; `npm run check` at baseline (Litesubs); Plannerie `pnpm test` green.
- No diff outside in-scope files in either repo.

## STOP conditions

- The Plannerie testing policy forbids the pin check as a committed test — record it as ad-hoc verification instead of adding a suite (AGENTS.md: no committed integration suite).
- A compatibility comparison cannot distinguish additive from breaking without reshaping `lib/contract.ts` — record the gap rather than changing the artifact's shape.
- The drift check contradicts the Current state section.
- Pressure to add a generated client, registry, or submodule — LITESUBS.md forbids requiring them for the first integration.

## Maintenance notes

- T086/T087/T088 (scheduling/reminder/Calendly) depend on T080; the pin is what lets them trust the contract they build against.
- When LS bumps `CONTRACT_VERSION` for a breaking change, the Plannerie pin must be re-vendored deliberately — the pin check is what makes that a conscious act rather than a silent drift.
- The compat comparison keys on `paths` and `x-error-codes`; if the artifact's shape changes, the comparison changes with it (recorded here so a future reshaping is deliberate).

## Deviations recorded up front

- **No generated client.** LITESUBS.md says "generated client if useful" and forbids requiring a registry/submodule; the first integration needs the artifact + pin, not a client. A client is a follow-up if a consumer needs one.
- **The Plannerie pin verifies integrity, not call-site conformance.** Vendoring the contract proves what exists; proving every Plannerie call matches it is a separate adapter-conformance task. Stated, not implied.
- **"Source tag" is a commit SHA, not a git tag** — the repo has no tags, so the PIN records the source commit. Recorded because the acceptance says "source tag/checksum."

## Independent review (2026-12-22)

Reviewed on Litesubs `main` `9946932` (T080 merge `3f095d7`). `contract-compat` + `contract` suites **14/14** (additive accepted, removed path/method/error code and changed error status rejected, regeneration byte-identical); `verify-contract-pin.mts contract` passed on the published copy and failed on a deliberately tampered copy; `tsc --noEmit` clean; Biome on new files clean; `git diff --check` clean. Plannerie `node scripts/check-litesubs-contract.mjs` passed on the vendored pin.

**Known open finding (recorded by T281, not fixed here):** `scripts/emit-contract.mts` emits `200 Success` for every endpoint while create routes return `201` (`POST plans`, `customers`, `checkouts`, `integrationkeys`, `webhooks`, `repairs`). Plannerie accepts 2xx, and fixing it would reshape `lib/contract.ts`/assert the artifact, which the T080 handoff explicitly excludes; it remains a contract-surface follow-up.

**Review correction:** `docs/CONTRACT-RELEASES.md` claimed the verifier fails on version drift; it checks checksum mismatches and missing version, while the PIN-vs-CHECKSUMS version equality is enforced by Plannerie's consumer gate (`scripts/check-litesubs-contract.mjs`). Corrected. T080's Plannerie pin was refreshed to current LS `main` so the consumer copy includes the T078 projection fields.