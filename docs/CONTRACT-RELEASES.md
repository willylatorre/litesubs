# Contract releases (T080/LS016)

How the `/api/v1` contract is versioned, released, and pinned by a consumer, so
a breaking change cannot ship unnoticed. This is the procedure; the artifact is
`contract/` and the rules it states are in `contract/openapi.json`
(`x-known-gaps.versioning`).

## What is released

Litesubs produces a **version-tagged artifact**, not a package:

- `contract/openapi.json` — the OpenAPI 3.1 document (endpoints, scopes, request
  schemas, response field contracts, the error-code catalog, known gaps).
- `contract/fixtures.json` — one fixture per endpoint, including its success
  status.
- `contract/CHECKSUMS` — sha256 per file, the version (`v1`), and what generated
  it.

The success status is exact: create operations (`POST /plans`, `POST /customers`,
`POST /checkouts`, `POST /webhooks`, `POST /repairs`, `POST /integrationkeys`)
answer `201 Created`; every other operation answers `200 Success`. Both
`openapi.json` and `fixtures.json` carry that status.

Regenerate with `npx tsx scripts/emit-contract.mts`. Output is deterministic: an
unchanged contract produces byte-identical files (`lib/contract.test.ts` pins
this). There is **no registry and no submodule** — LITESUBS.md §LS004 forbids
requiring either for the first integration.

## Compatibility rules

Stated in the artifact and enforced by `lib/contract-compat.test.ts`:

- **Additive is minor.** Adding an endpoint, a method, a response field, or an
  error code is compatible. A consumer that ignores the new field keeps working.
- **Breaking is major.** Removing or renaming a path or method, changing an
  operation's success status or an error code's HTTP status, or removing an
  error code is breaking. It requires a `CONTRACT_VERSION` bump and a new
  artifact tag.
- The comparison is **structural** (over `paths` and `x-error-codes`), not a byte
  diff, so additive changes pass and removals/renames/status changes fail.

> **F2 correction (T316):** the v1 artifact previously documented every
> operation as `200 Success` even though create routes already returned `201`.
> Correcting the artifact to match the existing runtime behavior does not change
> the wire contract, so the version stays `v1`; consumers should re-vendor the
> fresh artifact and re-check their adapter accepts `201` for creates.

## How a consumer pins it

1. **Vendor** the three files into the consumer's repo (Plannerie vendors them
   under `shared/litesubs-contract/`).
2. **Record the pin**: a `PIN` file with the source commit and the version. The
   repo has no git tags, so "source tag" is the source **commit** — recorded
   honestly rather than as a tag that does not exist.
3. **Verify** with `npx tsx scripts/verify-contract-pin.mts <dir>`: it recomputes
   sha256 over each file and fails on any checksum mismatch or missing version.
   The consumer gate also checks the `PIN` version equals `CHECKSUMS.version`
   (Plannerie's `pnpm check:litesubs-contract`). A tampered, truncated, or
   drifted copy fails here rather than surfacing later as a confusing runtime
   mismatch.

## How LS ships a change

- **Compatible change:** edit `lib/contract.ts`, regenerate, commit. The
  artifact's checksums change; consumers' pins now mismatch, which is the
  signal to re-vendor deliberately. Nothing breaks silently.
- **Breaking change:** bump `CONTRACT_VERSION` in `lib/contract.ts`, regenerate,
  and record the change in the changelog and in `x-known-gaps`. Consumers must
  re-vendor and re-verify; the pin check makes that a conscious act.

## What the pin does and does not prove

The pin proves **the vendored copy is the version it claims** — integrity, not
conformance. It does not prove that every call a consumer makes matches the
contract; that is an adapter-conformance concern, separate from the pin. Stated
so nobody reads a green pin check as "all calls are correct."

## Where this is enforced

- `scripts/emit-contract.mts` — deterministic generation.
- `lib/contract.test.ts` — the artifact matches the code (coverage, error codes,
  determinism, known gaps).
- `lib/contract-compat.test.ts` — additive accepted, breaking rejected.
- `scripts/verify-contract-pin.mts` — a vendored copy's integrity.