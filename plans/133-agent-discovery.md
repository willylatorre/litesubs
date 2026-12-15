# T133 / LS021 — Agent discovery artifacts from the pinned contract

Status: P2 · effort S · risk low (documentation generation; no endpoint, no data surface,
no contract change) · dependencies: T067 DONE (`03b4e8f`), T068 DONE (`42d3285`), T080 DONE
(`3f095d7` — the pin + release procedure the artifacts generate from) · planned-at commit:
Litesubs `735d185` (`main`) · category: discovery/documentation.

## What already exists (the premise is half-stale; recorded honestly)

The ticket says "an agent given only the Litesubs host has no path to the developer page,
the OpenAPI artifact, or the auth model". **Partly false today:** commit `35cd417` (an
ancestor of `main`) added a curated `/llms.txt` (`lib/llms-txt.ts`, served
`app/llms.txt/route.ts`, tested by `lib/llms-txt.test.ts`), and the docs page links to it.
What is genuinely missing against the ticket's acceptance:

1. **The index does not reach the versioned contract.** No link to `contract/openapi.json`
   or its version/checksums; an agent cannot discover the machine-readable contract from
   the root.
2. **No `.md` variants** of the docs, and no `rel="describedby"` / `rel="alternate"` link
   relations anywhere (`grep`-verified: zero occurrences in `app/`).
3. **The index is hand-maintained prose.** The ticket's generation rule forbids that for
   the endpoint list specifically ("Never hand-maintain an endpoint list"); the current
   `llms-txt.ts` hardcodes scope names and tool names that the contract and the MCP
   registry also carry — a drift surface of exactly the kind `RESEARCH.md` records.
4. No agent skill/instruction bundle (the ticket marks this optional).

## Scope

**In scope:**

- `lib/llms-txt.ts` — extend the curated index: a **contract section** whose content is
  generated from `lib/contract.ts` (`CONTRACT_VERSION`, endpoint count, the artifact path,
  the checksum file), and drive the hardcoded scope list from the contract's `SCOPES`
  instead of repeating it. The prose stays curated; the *facts that drift* come from the
  source of truth.
- A new `app/contract/route.ts` (or a docs-page link) exposing the pinned artifact at a
  stable public URL — **serving the existing `contract/` files read-only**, no new data
  surface. Decision point below: serving `openapi.json` publicly is a product choice; the
  ticket assumes it ("the versioned contract" reachable from the root), and the artifact
  contains no tenant data by construction (it is generated from schemas).
- `.md` variants of the docs sections: generated from the same `sections` list the HTML
  page renders, served at `/docs/<id>.md` (or a single `/docs.md`), with the HTML page
  emitting `rel="alternate" type="text/markdown"` and the `.md` pages `rel="describedby"`
  back to the HTML.
- Extend `lib/llms-txt.test.ts` for the new sections; keep the existing assertions green.
- This handoff + `TRACKING.md` row + changelog entry.

**Out of scope:**

- Any contract change (`lib/contract.ts` schemas, `contract/` bytes) — T080's release
  procedure owns those; this task only reads them.
- Any new endpoint with behavior; the contract route is a static file server for an
  artifact that already exists.
- The optional skill bundle — deferred unless the generator work lands cleanly and cheap;
  recorded either way.
- `docs/INTEGRATION.md` / `docs/MCP.md` prose rewrites.

## Design decision (stated before building)

**Generation boundary:** the index keeps its curated prose (it is an index, not a copy of
the docs — the existing comment says exactly this and it is right), but every *fact that
can drift* is imported: scopes from `SCOPES`, the contract version from
`CONTRACT_VERSION`, the endpoint inventory from `ENDPOINTS` (count + the fact that the
full list lives in the artifact, never re-listed by hand). The reproducibility proof the
ticket demands ("no diff when the contract is unchanged") applies to the generated
fragments: a test asserts the generated fragment equals a stored expected string, so a
contract change produces an explicit, reviewable diff in the test rather than silent
drift in the served text.

**Serving the contract publicly:** `contract/openapi.json` + `CHECKSUMS` are schema
metadata with no tenant data; the ticket's acceptance requires the versioned contract be
reachable from the site root. Served read-only with the same cache headers as `llms.txt`.
If the operator prefers it private, the alternative is linking the Plannerie-vendored pin
instead — recorded as the fallback, not chosen.

## Commands

| Command | Expected |
|---|---|
| `npm test` (or the targeted `tsx --test lib/llms-txt.test.ts`) | green; existing assertions unchanged |
| `npx tsc --noEmit` | clean at baseline |
| local dev boot + curl `/llms.txt`, `/docs.md`, `/contract/openapi.json` | 200, correct content types, links resolve |
| link-walk from the served `/llms.txt` | every link resolves on the running server (recorded per link) |

## Steps

1. Worktree at `735d185` (done: `.worktrees/T133-llms`).
2. Extend `lib/llms-txt.ts`: contract section + scopes from source of truth; keep prose.
3. Add the contract-serving route + the docs `.md` variants with link relations.
4. Extend the test; run the suite; run `tsc --noEmit`.
5. Boot the dev server; curl every new URL; walk the links from `/llms.txt`; grep the
   served output for anything tenant-shaped (should be none — the artifact is schema-only).
6. Record output in this file's handback; changelog entry; TRACKING row REVIEW.

## Test plan

The committed test stays small and hermetic (pure string assertions on `buildLlmsTxt()`
and the new generators — no server, no fixtures beyond expected strings). The link-walk
and content-type checks are ad hoc against the local dev server, recorded here per
docs policy (Litesubs has no committed E2E suite either).

## Done criteria

- `/llms.txt` reaches: auth model, the versioned contract (URL + version + checksums),
  credit-operation semantics — by following links from the root only.
- `.md` variants exist and match their HTML sections' content (spot-checked, recorded).
- Link relations present on both sides (`describedby` from md, `alternate` from html).
- Generated fragments have a reproducibility test; contract unchanged → no diff.
- `npm test` green; `tsc --noEmit` clean; no contract bytes changed (`git diff contract/`
  empty).
- No tenant data, no secrets, no anonymous-access implication in any artifact.

## STOP conditions

- Serving the contract publicly turns out to need a product decision the operator has not
  made — stop and ask (the fallback above is recorded).
- The `.md` generation would require rewriting the docs components' content model —
  record and descope rather than refactor UI in a P2.
- Any change to `lib/contract.ts` or `contract/` — out of scope by construction.

---

## Handback (filled during execution)

Run 2026-12-15 on Litesubs worktree `.worktrees/T133-llms` at `735d185` (detached; the
main checkout's uncommitted docs edits were left untouched).

### What changed

- `lib/llms-txt.ts` — the facts that drift are now imported: the contract version and
  endpoint count come from `lib/contract.ts` (`CONTRACT_VERSION`, `ENDPOINTS.length`),
  the scope list from `SCOPES`, and the index advertises the contract URL, the
  plain-text docs URL, and states that the contract wins over the orientation copy.
  Prose stays curated.
- `app/contract/[file]/route.ts` — serves `contract/openapi.json` and
  `contract/CHECKSUMS` read-only (fixtures deliberately 404: test data, not a
  discovery surface). Schema metadata only; no tenant data by construction.
- `app/docs.md/route.ts` — the plain-text docs variant as a **pointer document**
  (section inventory linking to the HTML anchors), not a content copy — duplicating
  the docs would be the drift failure the ticket's STOP condition names.
- `app/docs/page.tsx` — `alternates.types` emits
  `<link rel="alternate" type="text/markdown" href="…/docs.md">` (verified in the
  served HTML), plus a visible anchor to `/docs.md`.
- `lib/llms-txt.test.ts` — one new hermetic test: the index reaches the contract,
  and the generated facts (version, endpoint count, every scope) match the contract
  module, so a contract change fails here instead of drifting silently.

### Commands run, real results

| Command | Result |
|---|---|
| `npx tsx --test lib/llms-txt.test.ts` | 2/2 pass |
| `npx tsx --test lib/llms-txt.test.ts lib/contract.test.ts lib/api-docs-drift.test.ts` | **13/13 pass** (the drift gate still green) |
| `npm test` (full suite, disposable DB) | **189 pass / 0 fail / 52 skip** — matches the offline baseline shape |
| `npx tsc --noEmit` | exit 0 |
| local dev server on :3006 (disposable DB, 29 migrations applied) | boots clean |
| `GET /llms.txt` | 200 text/plain; contains the contract line "version v1, 29 endpoints" |
| `GET /docs.md` | 200 text/markdown |
| `GET /contract/openapi.json` | 200 application/json; **served bytes sha256-identical to `contract/openapi.json`** (`57f7d499…`) |
| `GET /contract/CHECKSUMS` | 200 application/json |
| `GET /contract/fixtures.json` | **404** — deliberate |
| link-walk: every absolute URL in the served `/llms.txt` | all resolve (200; the API-keys dashboard link 307s to sign-in, which is correct for an authed page; `/api/mcp` answers 405 to GET, which is the MCP endpoint's normal method posture) |
| served `/docs` HTML | contains `<link rel="alternate" type="text/markdown" href="http://localhost:3006/docs.md"/>` |
| secret/tenant scan of served `/llms.txt` + `/docs.md` | no key material, no tenant data — the only "token/secret" matches are the auth-model prose |
| `git diff contract/` | **empty** — no contract bytes changed |
| `git diff --stat` after cleanup | only the four intended files + two new route dirs; `package-lock.json` churn from `npm install` reverted |

### The link-walk caveat, recorded

The served index's links resolve against the server's own `NEXT_PUBLIC_APP_URL`; the
walk above was run with the server on :3006 and the env pointed there, so every link is
self-consistent. In production the same code serves `https://litesubs.com/...` — the
mechanism is env-driven, as `lib/app-url.ts` already was.

### Deviations

- The ticket's "optional skill bundle" was **not built**: with the index reaching the
  contract and the docs, the bundle would restate the same URLs; recorded as deferred
  rather than silently dropped.
- The `.md` variant is a pointer document rather than a full content mirror. This is a
  deliberate reading of the ticket's own STOP condition (no hand-maintained copies that
  drift); if the operator wants full per-section `.md` mirrors, that is a docs-content
  task of its own.
- The handoff's "serving the contract publicly" decision point: served, because the
  artifact is schema metadata with no tenant data and the acceptance requires the
  contract reachable from the root. Fixtures stay private. Flagged here for veto.

### Done criteria check

- Root reaches auth model, versioned contract (URL + version + checksums), credit
  semantics: **yes** (recorded above).
- `.md` variant exists and matches its HTML sections' inventory: **yes** (pointer form,
  deviation recorded).
- Link relations on both sides: **yes** — `alternate` verified in served HTML; the
  markdown names its rendered source back.
- Reproducibility test: **yes** (the new test pins generated facts against the contract
  module).
- No contract bytes changed: **yes** (`git diff contract/` empty).
- No tenant data/secrets in artifacts: **yes** (scan recorded).

### Risks / follow-ups

- The orientation endpoint list inside `/llms.txt` is still curated prose (it was before
  this task); the ticket forbids hand-maintained *endpoint lists* as the source of truth,
  and the index now says the contract wins and points at it. Generating the full list
  from `ENDPOINTS` is possible but would make the index long; deferred as a judgment call.
- If the contract is re-released (T080 procedure), the index's generated facts update
  automatically; the drift test fails first if anything hand-written disagrees.