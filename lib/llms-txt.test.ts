import assert from "node:assert/strict";
import { test } from "node:test";
import { buildLlmsTxt } from "@/lib/llms-txt";
import { CONTRACT_VERSION, ENDPOINTS, SCOPES } from "@/lib/contract";

test("llms.txt is a curated index with resolvable absolute links", () => {
	const text = buildLlmsTxt();
	const lines = text.split("\n");

	// Convention: single H1, summary blockquote, then linked sections.
	assert.match(lines[0], /^# \S/);
	assert.match(lines[2], /^> /);
	assert.match(text, /\n## Docs\n/);
	assert.match(text, /\n## Optional\n/);

	// A fallback URL that silently becomes "undefined/..." breaks every agent
	// that follows the index, so guard the absolute links explicitly.
	assert.doesNotMatch(text, /undefined/);
	const links = [...text.matchAll(/\]\((https?:[^)]+)\)/g)].map((m) => m[1]);
	assert.ok(links.length > 0);
	for (const link of links) assert.match(link, /^https?:\/\/[^/\s]+/);
	assert.ok(links.some((link) => link.endsWith("/docs#quickstart")));
	assert.ok(links.some((link) => link.endsWith("/docs#mcp")));
});

/**
 * T133/LS021 — the facts that drift are generated from the contract, and the
 * test is what makes a contract change an explicit diff: if `lib/contract.ts`
 * adds an endpoint or a scope, these assertions fail here instead of the served
 * index quietly disagreeing with the artifact.
 */
test("llms.txt reaches the versioned contract and generated facts match it", () => {
	const text = buildLlmsTxt();

	// The three things an agent starting from the root must be able to reach:
	// the auth model, the versioned contract, the credit-operation semantics.
	assert.match(text, /\/contract\/openapi\.json/);
	assert.match(text, new RegExp(`version ${CONTRACT_VERSION}`));
	assert.match(text, /idempotency_key/);
	assert.match(text, /## Authentication|Authentication\]/);

	// The endpoint count and the scope list are generated, not retyped.
	assert.ok(text.includes(String(ENDPOINTS.length)));
	for (const scope of SCOPES) assert.ok(text.includes(scope), `missing scope ${scope}`);
});
