# T072 / LS008 — Constrained agent/CLI/MCP surface

Status: planned 2026-12-14 against Litesubs `148d0f1` (main, post-T071 merge). LS repo · H3/H4 · P2 · size M.
Depends on T067 (DONE, `03b4e8f`), T068 (DONE, `42d3285`), T070 (**REJECTED**, D065 — the dependency is satisfied in substance: the tools wrap the credit operations that exist). Unblocks nothing downstream except third-party agent use; P integration does not wait for MCP (BACKLOG proof clause).

Plannerie-side ledger row: `plans/TRACKING.md` §I. This handoff is committed in the Litesubs repo on branch `task/T072-agent-surface`.

## Why this matters

T072 asks for a thin agent/CLI/MCP surface over the same API — same authorization, idempotency, and audit rules; no second ledger; financial mutation behind an explicit capability; and, per the backlog's expanded acceptance, a **recorded authorization model**: either OAuth 2.1 as an MCP resource server (protected-resource metadata, RFC 8707 resource binding, PKCE, audience validation, no token passthrough) **or** a documented static-credential variant reusing T067 scopes with the unsupported-client consequences stated. Tokens minted for another audience must be rejected.

**Most of the surface already ships** (the pattern of T067/T071): `lib/mcp-tools.ts` (292 lines) registers 18 tools — plans, customers, enrollments, credits, invites, webhooks — each delegating to the same service functions the REST API uses, with `readOnlyHint`/`destructiveHint` annotations, scope-gated visibility (`consume_credits` only for principals holding `credits:consume`; the webhook tools behind `webhooks:manage`), structured `ServiceError`/`ZodError` responses, and server instructions. `app/api/mcp/route.ts` is the endpoint; `lib/mcp-schema.test.ts` pins the tool set; `lib/mcp.integration.test.ts` proves key auth, scope filtering, and OAuth discovery. T068's contract artifact now describes the surface. T133 (discovery artifacts) is a separate row and **out of scope here**.

What is genuinely missing against the acceptance:

1. **The authorization-model record.** LITESUBS.md §LS008 and the backlog acceptance both require the chosen model to be **recorded with its unsupported-client consequences**. The code uses OAuth discovery (`requireMcpAuth`, `/.well-known/*` metadata, CIMD) *and* static `x-api-key` credentials; no document states which is the supported model for agents, what each supports, and what each does not. This is a documentation decision with real consequences (no dynamic client registration, manual credential entry, no OAuth-only clients), and it is the task's core deliverable.
2. **Audience rejection proof.** The acceptance says "a call with a token minted for a different audience is rejected." The MCP route binds `resource: mcpResource` (`lib/principal.ts` `withOAuth`), but there is no test proving a token for a *different* resource is refused.
3. **CLI wrapper.** The acceptance names "agent/CLI/MCP". The MCP surface exists; there is no CLI. The backlog's proof clause says "wrappers contain no second business ledger" — a thin CLI over the same HTTP API satisfies this; building one is in scope only if it stays thin. **Decision point below.**
4. **Financial-mutation capability statement.** `consume_credits` is the only financial mutation and is already API-key-only (OAuth refused at the service layer) with a required idempotency key. The acceptance's "explicit capability and optional approval" is satisfied by the scope gate + idempotency; an interactive approval flow is **not** built and the record must say so rather than imply one exists.

## Current state (verified against `148d0f1`)

- `lib/mcp-tools.ts`: `createServer(principal)` → 18 tools via a local `register()` helper; annotations set per tool; errors mapped to `{code, message, details}`; instructions text documents the order of operations and the units trap.
- `app/api/mcp/route.ts`: stateless HTTP POST endpoint; protocol revision `2026-07-28`; `Mcp-Method`/`Mcp-Name` headers.
- `lib/principal.ts` `withOAuth`: `requireMcpAuth(auth, …, { resource: mcpResource, challengeScopes: CREATOR_SCOPES })`; OAuth scopes filtered to `CREATOR_SCOPES`; `credits:consume` refused to OAuth at `requireScope`.
- `app/.well-known/[...path]/route.ts`: OAuth protected-resource + authorization-server metadata (proved in `lib/mcp.integration.test.ts`: 200, and `credits:consume` correctly absent from `scopes_supported`).
- `lib/mcp-schema.test.ts`: pins the registered tool set and input-schema sanity.
- `lib/mcp.integration.test.ts`: key auth (401 challenge without credential), scope-filtered tool list (`consume_credits` only for a consume key), a real `tools/call` consuming credits, a consume key refused `GET /api/v1/plans` (403), discovery metadata 200.
- `lib/llms-txt.ts` + `app/llms.txt/route.ts`: the agent-facing index exists (T133 will regenerate it from the contract; not this task).
- No CLI anywhere (`grep -ri "cli" package.json scripts/` → nothing user-facing).
- No document records the agent authorization model or its consequences.

## Scope

In (Litesubs repo):

- `docs/MCP.md` — **the authorization-model record**: state that liteSubs supports **both** transports and what each is for — (a) OAuth 2.1 resource server for interactive/consent clients (metadata endpoints, CIMD, PKCE via better-auth; audience bound to `mcpResource`); (b) static `x-api-key` credentials for server integrations and agents that cannot do OAuth (reusing T067 scopes; consequences stated: no dynamic client registration, no consent screen, manual credential entry by the user, unsupported by OAuth-only clients). State the audience rule (a token minted for another resource is rejected) and the financial-mutation rule (`credits:consume` is API-key-only, idempotency required, no interactive approval flow exists). State that the tools are thin wrappers over the same services — no second ledger, no second validation.
- `lib/mcp-audience.integration.test.ts` (new, or extend `lib/mcp.integration.test.ts` if the existing file is the right home — **measure first**) — prove a token minted for a different `resource` audience is rejected at the MCP endpoint, and that the MCP endpoint's own audience is accepted.
- `CHANGELOG.md`, `plans/072-agent-surface.md` (this file).
- **CLI: decision point.** The acceptance names a CLI, but every tool already has an HTTP equivalent and the proof clause only requires "no second business ledger". Building a CLI wrapper is optional surface with a maintenance cost and no consumer at 0 users. **Recommendation: do not build a CLI in this task**; record the decision in the handoff and the docs (the HTTP API + MCP are the supported agent surfaces; a CLI would be a thin `fetch` wrapper added when a consumer exists). If the operator wants a CLI, it is a follow-up task, not scope creep here.

Out (must not touch):

- `lib/mcp-tools.ts` tool set or behavior — the surface is proved; changing it re-opens T068's contract.
- `lib/principal.ts`, `app/api/mcp/route.ts`, `.well-known` routes — the auth plumbing works; the audience test proves it, it does not rewrite it.
- T133 (discovery artifacts) — separate row, separate handoff.
- Plannerie repo code.

## Commands (verified to exist at `148d0f1`)

| Command | Expected |
| --- | --- |
| `npm test` (offline) | all unit suites pass; DB suites skip |
| `MCP_TEST_DATABASE_URL=… npx tsx --import ./scripts/verify-targets.mts --test lib/mcp*.integration.test.ts lib/credentials.integration.test.ts` | MCP + credential suites pass on a disposable DB |
| `npx tsx scripts/emit-contract.mts` + `lib/contract.test.ts` | contract still 7/7, artifact unchanged (no new endpoints) |
| `npx tsc --noEmit` | clean |
| `npm run check` | baseline **185 errors / 18 warnings / 2 infos** (post-T071); new files clean |

## Steps

1. **Drift check:** `git diff --stat 148d0f1..HEAD -- lib/mcp-tools.ts lib/principal.ts "app/api/mcp/route.ts" "app/.well-known/[...path]/route.ts" lib/mcp.integration.test.ts` — expect empty.
2. **Measure existing coverage:** read `lib/mcp.integration.test.ts` fully; record which acceptance clauses it already proves (it covers key auth, scope filtering, one consume call, discovery). The audience-rejection case is the gap — verify, then add only that.
3. Write the audience test: mint an OAuth token scoped to a *different* resource identifier (or use the better-auth OAuth flow's resource parameter) and prove the MCP endpoint refuses it; prove the correct audience is accepted. If better-auth's OAuth cannot mint a foreign-audience token in a test, record that honestly and prove the rejection at the `requireMcpAuth` boundary instead — do not fake it.
4. Write `docs/MCP.md` (the record). Include: both transports and their purposes; the static-credential consequences list verbatim from LITESUBS.md §LS008; the audience rule; the financial-mutation rule (API-key-only, idempotency, **no interactive approval**); the thin-wrapper/no-second-ledger statement; and the CLI decision (not built, why, when it would be).
5. Run the gates; mutation-check the audience test if feasible (e.g. widen the accepted audience and confirm the foreign-token case fails).
6. Docs + changelog; commits in the repo's lowercase conventional style.
7. Plannerie ledger: T072 row → REVIEW + session log. Do not push/merge unless asked.

## Test plan

The audience case is the only new HTTP-surface proof; it goes through the shipped `withPrincipal`/`requireMcpAuth` path at the real MCP handler, like the existing integration tests. No new unit tests for the tool set — `lib/mcp-schema.test.ts` already pins it.

## Done criteria (machine-checkable)

- `docs/MCP.md` records the authorization model with the static-credential consequences stated verbatim, the audience rule, and the no-approval-flow statement.
- The audience test exists and passes (or the boundary-level proof is recorded with the reason a full-token test is impossible).
- `lib/mcp-schema.test.ts` still pins the same 18-tool set (no tool added or removed).
- `tsc` clean; `npm run check` at baseline; contract tests 7/7 and artifact unchanged.
- No diff outside in-scope files.

## STOP conditions

- The audience-rejection case cannot be proved at any honest boundary — record the gap instead of faking a test.
- Pressure to add tools, change the tool set, or build the CLI inside this task — the surface is proved; changes belong to new tasks.
- The drift check contradicts the Current state section.
- The operator wants the OAuth-only model enforced (static keys refused) — that is a product decision reversing a recorded capability, not a documentation task.

## Maintenance notes

- T133 regenerates discovery artifacts from the contract; `docs/MCP.md` is the auth-model source it must link to, not duplicate.
- If a CLI is ever built, it is a `fetch` wrapper over `/api/v1` with the same credential handling — the handoff records that shape so nobody rebuilds the tools.
- The audience binding (`mcpResource`) is load-bearing for the no-token-passthrough rule; any change to it re-opens this record.

## Deviations recorded up front

- **No CLI built.** The acceptance names one, but it is optional surface with no consumer; the proof clause ("no second business ledger") is satisfied by the existing thin wrappers. Recorded as a decision, with the shape a future CLI would take.
- **No interactive approval flow.** The acceptance says "optional approval"; nothing in the codebase implements one and inventing one for a 0-user product is surface without a consumer. The record states the rule that exists instead: financial mutation is API-key-only, scope-gated, and idempotency-keyed.
- **The dependency on T070 is satisfied in substance** (D065): the tools wrap the credit operations that exist, not reservation operations that never will.