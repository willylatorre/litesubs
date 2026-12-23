# T280 — Map credential-verification failures to their real statuses

Status: implemented and merged in Litesubs `main` (`735d185`, 2026-12-14); independent acceptance review 2026-12-23 verified the mapping and held the enumeration oracle, and extended the HTTP oracle assertion on `main`. LS repo · H3 · P2 · size S.
Depends on T067 (DONE, `03b4e8f`) and T068 (DONE, `42d3285`).

Plannerie-side ledger row: `plans/TRACKING.md` §M.

## Acceptance

- A rate-limited key answers `429` with `Retry-After` and a delay the caller can honour.
- An expired key reports `KEY_EXPIRED` on `401`.
- A revoked key is indistinguishable from an unknown key (`401 INVALID_API_KEY`), because confirming that a key was once minted would create an enumeration oracle. This oracle rule controls over the ticket's "each distinguishable" wording; the other two states (`KEY_EXPIRED`, `RATE_LIMITED`) remain distinct.
- No response discloses key material or key existence.
- The contract error catalog and known-gaps statement match the shipped behavior, and the compatibility gate classifies the change correctly.

## Implementation

`lib/credential-failure.ts` is a pure mapping module kept separate from `lib/principal.ts` so it can be tested without Better Auth or a database. `apiKeyPrincipal` throws the mapped `ServiceError`; `lib/api-response.ts` emits `Retry-After` only for a bounded integer on `429`.

- `RATE_LIMITED` → `429 RATE_LIMITED`, with `ceil(tryAgainIn / 1000)` seconds when finite and positive; missing or unusable delay still answers `429` without a bogus header.
- `KEY_EXPIRED` → `401 KEY_EXPIRED`.
- `KEY_DISABLED`, `INVALID_API_KEY`, `KEY_NOT_FOUND`, and unexpected shapes → the same `401 INVALID_API_KEY`.
- `lib/contract.ts` and the regenerated `contract/openapi.json` document `INVALID_API_KEY`, `KEY_EXPIRED`, and `RATE_LIMITED`, and replace the old `rate-limit-status` gap with `credential-failure-shapes`; `docs/INTEGRATION.md` describes the same mapping.

## Independent review (2026-12-23)

Reviewed on Litesubs `main` `93c48e6` (T280 merge `735d185` is an ancestor). No behavioral defect found.

- Offline `npm test`: **192 passed / 0 failed / 56 skipped**.
- `npx tsc --noEmit`: clean.
- `lib/contract.test.ts` + `lib/contract-compat.test.ts`: **14/14** — regeneration byte-identical; additive error codes accepted; removed path/method/error code and changed error status rejected; documented codes exist in the sources.
- Fresh disposable DB `litesubs_t280_review_scratch` (migrated, dropped after): `lib/credentials.integration.test.ts` + contract suites **25/25**, including real HTTP `429 RATE_LIMITED` with `Retry-After`, expired-key refusal/deletion, and revoked-vs-unknown identical responses.
- Mutation checks (reverted; working tree clean afterwards):
  - Collapsing the `RATE_LIMITED` branch into the generic refusal fails exactly the two rate-limit unit cases.
  - Giving `KEY_DISABLED` a distinct code/message fails exactly the revocation-oracle case.
- Review hardening: the HTTP oracle case now asserts `deepEqual` on the entire JSON body for revoked and unknown keys, not only status and code, so a future message/details drift in one branch fails the suite.

**NOT VERIFIED:** no live Stripe/provider call is involved; no production deployment smoke was run. The `Retry-After` header is proved through the real plugin refusal and `errorResponse` serializer, not against a deployed host.
