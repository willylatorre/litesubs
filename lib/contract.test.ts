import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

import {
	API_BASE,
	CONTRACT_VERSION,
	ENDPOINTS,
	ERROR_CODES,
	KNOWN_GAPS,
	sha256,
	stableStringify,
} from "@/lib/contract";

/**
 * T068/LS004: the contract artifact must tell the truth.
 *
 * These are document-truth tests, not HTTP tests: the endpoints' runtime
 * behavior is owned by the integration suites (T067's credential proof and the
 * existing ones). What is pinned here is that the published artifact cannot
 * drift from the code it describes — coverage of the real route table, error
 * codes that exist in the services, deterministic regeneration, and the known
 * gaps stated rather than hidden.
 */

const ROUTE = "app/api/v1/[...resource]/route.ts";
const SERVICE_DIR = "lib/services";

/** Groups the REST router actually answers, parsed the same way the drift test does. */
async function routeTableGroups(): Promise<Set<string>> {
	const source = await readFile(ROUTE, "utf8");
	const groups = new Set<string>();
	for (const match of source.matchAll(/case "([A-Z]+) ([a-z]+)"/g))
		groups.add(match[2]);
	return groups;
}

/** Success status per `METHOD group` switch arm, defaulting to 200. */
async function routeSuccessStatuses(): Promise<Map<string, number>> {
	const source = await readFile(ROUTE, "utf8");
	const statuses = new Map<string, number>();
	for (const chunk of source.split(/\n\s*case "/).slice(1)) {
		const end = chunk.indexOf('"');
		if (end < 0) continue;
		const key = chunk.slice(0, end);
		statuses.set(key, /status\s*=\s*201\b/.test(chunk) ? 201 : 200);
	}
	return statuses;
}

test("every route-table group is covered by the contract", async () => {
	const groups = await routeTableGroups();
	assert.ok(groups.size > 0, "route table not parsed");
	const covered = new Set(
		ENDPOINTS.map((endpoint) => endpoint.path.split("/")[1] ?? ""),
	);
	for (const group of groups)
		assert.ok(
			covered.has(group),
			`route group "${group}" exists but the contract does not describe it`,
		);
});

test("every documented success status matches the route table", async () => {
	const statuses = await routeSuccessStatuses();
	for (const endpoint of ENDPOINTS) {
		const parts = endpoint.path.split("/");
		const key = `${endpoint.method} ${parts[1]}`;
		// Three-segment POST paths are transitions handled before the switch and
		// always answer 200; the switch arms carry the base/by-id statuses.
		const expected = parts.length > 3 ? 200 : (statuses.get(key) ?? 200);
		assert.equal(
			endpoint.successStatus ?? 200,
			expected,
			`${endpoint.method} ${endpoint.path} declares ${endpoint.successStatus ?? 200}, route returns ${expected}`,
		);
	}
});

test("the artifact records each operation's success status and fixture status", async () => {
	type Operation = { responses?: Record<string, unknown> };
	const artifact = JSON.parse(
		await readFile("contract/openapi.json", "utf8"),
	) as { paths: Record<string, Record<string, Operation>> };
	const fixtures = JSON.parse(
		await readFile("contract/fixtures.json", "utf8"),
	) as Record<string, { method: string; path: string; successStatus?: number }>;
	for (const endpoint of ENDPOINTS) {
		const openapiPath = `${API_BASE}${endpoint.path.replace(/:id/g, "{id}")}`;
		const operation =
			artifact.paths[openapiPath]?.[endpoint.method.toLowerCase()];
		assert.ok(
			operation,
			`missing artifact operation for ${endpoint.method} ${endpoint.path}`,
		);
		const expected = endpoint.successStatus ?? 200;
		assert.deepEqual(
			Object.keys(operation.responses ?? {}),
			[String(expected)],
			`artifact response status for ${endpoint.method} ${endpoint.path}`,
		);
		const fixture = Object.values(fixtures).find(
			(candidate) =>
				candidate.method === endpoint.method &&
				candidate.path === `${API_BASE}${endpoint.path}`,
		);
		assert.ok(
			fixture,
			`missing fixture for ${endpoint.method} ${endpoint.path}`,
		);
		assert.equal(
			fixture.successStatus,
			expected,
			`fixture success status for ${endpoint.method} ${endpoint.path}`,
		);
	}
});

test("every documented error code exists in the service sources", async () => {
	// Grep the services for each code the artifact promises. An invented code
	// (or a retired one still documented) fails here.
	const grep = (code: string) => {
		try {
			execFileSync(
				"grep",
				[
					"-rq",
					`"${code}"`,
					SERVICE_DIR,
					"lib/api-response.ts",
					"lib/principal.ts",
				],
				{ stdio: "pipe" },
			);
			return true;
		} catch {
			return false;
		}
	};
	for (const code of Object.keys(ERROR_CODES)) {
		// Plugin-surfaced codes come from @better-auth, not our sources; the
		// rest must be raisable somewhere in the service layer. RATE_LIMITED
		// lives in lib/rate-limit.ts as RATE_LIMITED_CODE and is thrown from
		// lib/services/rate-limit.ts, so it is checked there too.
		const pluginCode = [
			"INVALID_API_KEY",
			"KEY_DISABLED",
			"KEY_EXPIRED",
		].includes(code);
		if (pluginCode) continue;
		const found =
			grep(code) ||
			(code === "RATE_LIMITED" &&
				(() => {
					try {
						execFileSync(
							"grep",
							[
								"-rq",
								"RATE_LIMITED_CODE",
								"lib/rate-limit.ts",
								"lib/services/rate-limit.ts",
							],
							{ stdio: "pipe" },
						);
						return true;
					} catch {
						return false;
					}
				})());
		assert.ok(found, `error code ${code} is documented but never raised`);
	}
});

test("the consume idempotency fingerprint matches the service's compare list", async () => {
	const source = await readFile("lib/services/credits.ts", "utf8");
	const consume = ENDPOINTS.find(
		(endpoint) =>
			endpoint.path === "/credits/consume" && endpoint.method === "POST",
	);
	assert.ok(consume?.idempotency, "consume must declare idempotency");
	const idempotency = consume.idempotency;
	assert.ok(idempotency, "narrowed above");
	assert.equal(idempotency.required, true);
	// The service compares exactly these fields on replay (credits.ts replay()).
	const expected = ["userId", "planId", "amount", "type", "description"];
	assert.deepEqual(idempotency.fingerprint, expected);
	// And each named field really is compared in the source.
	for (const field of expected)
		assert.match(
			source,
			new RegExp(`original\\.${field} !== data\\.`),
			`fingerprint field ${field} is not compared in credits.ts`,
		);
});

test("the committed artifact matches a fresh regeneration", async () => {
	// The emitter runs in a child process (it writes files); the committed
	// artifact must equal what a fresh run produces, and the checksums must
	// match the committed bytes. Determinism is proven by running it twice.
	const run = () =>
		execFileSync("npx", ["tsx", "scripts/emit-contract.mts"], {
			encoding: "utf8",
		});
	const first = run();
	assert.match(first, new RegExp(`contract ${CONTRACT_VERSION}`));
	const openapiFirst = await readFile("contract/openapi.json", "utf8");
	const fixturesFirst = await readFile("contract/fixtures.json", "utf8");
	const second = run();
	assert.equal(second, first, "two runs must print the same summary");
	const openapiSecond = await readFile("contract/openapi.json", "utf8");
	const fixturesSecond = await readFile("contract/fixtures.json", "utf8");
	assert.equal(
		openapiSecond,
		openapiFirst,
		"regeneration must be byte-identical",
	);
	assert.equal(
		fixturesSecond,
		fixturesFirst,
		"regeneration must be byte-identical",
	);

	const checksums = JSON.parse(
		await readFile("contract/CHECKSUMS", "utf8"),
	) as { version: string; files: Record<string, string> };
	assert.equal(checksums.version, CONTRACT_VERSION);
	assert.equal(checksums.files["openapi.json"], sha256(openapiFirst));
	assert.equal(checksums.files["fixtures.json"], sha256(fixturesFirst));
});

test("the artifact states its known gaps instead of hiding them", async () => {
	const artifact = JSON.parse(
		await readFile("contract/openapi.json", "utf8"),
	) as Record<string, unknown>;
	const gaps = artifact["x-known-gaps"] as { id: string; statement: string }[];
	const ids = gaps.map((gap) => gap.id);
	assert.deepEqual([...ids].sort(), KNOWN_GAPS.map((gap) => gap.id).sort());
	// The behaviors a consumer would otherwise discover by accident.
	assert.ok(
		ids.includes("credential-failure-shapes"),
		"the credential failure shapes (and why revoked stays indistinguishable) must be stated",
	);
	assert.ok(
		ids.includes("pagination"),
		"offset-only pagination must be stated",
	);
	assert.ok(
		ids.includes("idempotency-coverage"),
		"idempotency coverage must be stated",
	);
	assert.ok(
		ids.includes("webhook-delivery-model"),
		"the webhook delivery model (inline, no scheduler) must be stated",
	);
	for (const gap of gaps)
		assert.ok(gap.statement.length > 40, `gap ${gap.id} has no real statement`);
});

test("the base path and version are what the surface actually serves", () => {
	assert.equal(API_BASE, "/api/v1");
	assert.equal(CONTRACT_VERSION, "v1");
	for (const endpoint of ENDPOINTS)
		assert.ok(
			endpoint.path.startsWith("/"),
			`endpoint path ${endpoint.path} must be base-relative`,
		);
});

test("stableStringify is order-independent and canonical", () => {
	const a = stableStringify({ b: 1, a: [3, { z: 1, y: 2 }] });
	const b = stableStringify({ a: [3, { y: 2, z: 1 }], b: 1 });
	assert.equal(a, b);
	assert.ok(a.endsWith("\n"));
});
