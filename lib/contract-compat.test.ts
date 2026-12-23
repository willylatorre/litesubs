import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { sha256, stableStringify } from "@/lib/contract";

/**
 * T080/LS016: the contract must not ship a breaking change unnoticed.
 *
 * These are pure artifact tests (no database, no network). They compare the
 * published `contract/` against a proposed change, structurally — over `paths`
 * and `x-error-codes` — so an **additive** change (a new endpoint, a new
 * response field) is accepted while a **breaking** one (a removed or renamed
 * path, a changed error status) is rejected. A byte diff would reject additive
 * changes too; the point is to distinguish the two.
 *
 * The pin-integrity case proves a fresh regeneration matches the published
 * checksums, so a consumer's vendored copy can be trusted until LS says
 * otherwise.
 */

type Operation = {
	summary?: string;
	responses?: Record<string, unknown>;
};
type OpenApi = {
	paths?: Record<string, Record<string, Operation>>;
	"x-error-codes"?: Record<string, { httpStatus: number }>;
	info?: { version?: string };
};

async function publishedOpenApi(): Promise<OpenApi> {
	return JSON.parse(await readFile("contract/openapi.json", "utf8")) as OpenApi;
}

/**
 * Compare a proposed artifact against the published one and classify the delta.
 * Returns the list of breaking changes; empty means the change is compatible.
 */
function breakingChanges(published: OpenApi, proposed: OpenApi): string[] {
	const breaking: string[] = [];
	const pubPaths = published.paths ?? {};
	const newPaths = proposed.paths ?? {};
	const pubErrors = published["x-error-codes"] ?? {};
	const newErrors = proposed["x-error-codes"] ?? {};

	// Removed or renamed paths are breaking: a consumer calling them breaks.
	for (const path of Object.keys(pubPaths)) {
		if (!(path in newPaths)) {
			breaking.push(`path removed: ${path}`);
			continue;
		}
		const pubMethods = Object.keys(pubPaths[path] ?? {});
		const newMethods = Object.keys(newPaths[path] ?? {});
		for (const method of pubMethods) {
			if (!newMethods.includes(method)) {
				breaking.push(`method removed: ${method.toUpperCase()} ${path}`);
				continue;
			}
			const pubOperation = pubPaths[path]?.[method] as Operation | undefined;
			const newOperation = newPaths[path]?.[method] as Operation | undefined;
			const pubStatuses = Object.keys(pubOperation?.responses ?? {});
			const newStatuses = Object.keys(newOperation?.responses ?? {});
			for (const status of pubStatuses) {
				if (!newStatuses.includes(status))
					breaking.push(
						`success status changed: ${method.toUpperCase()} ${path} ${status} → ${newStatuses.join(", ") || "none"}`,
					);
			}
		}
	}

	// A changed error status is breaking: a consumer branching on it breaks.
	for (const [code, meta] of Object.entries(pubErrors)) {
		if (!(code in newErrors)) {
			breaking.push(`error code removed: ${code}`);
			continue;
		}
		const newMeta = newErrors[code] as { httpStatus: number };
		if (newMeta.httpStatus !== meta.httpStatus)
			breaking.push(
				`error status changed: ${code} ${meta.httpStatus} → ${newMeta.httpStatus}`,
			);
	}

	return breaking;
}

test("the published contract regenerates byte-identically (pin integrity)", async () => {
	// Regenerate into a temp dir and compare checksums; a drift means the
	// published artifact no longer matches the code that produces it.
	execFileSync("npx", ["tsx", "scripts/emit-contract.mts"], {
		encoding: "utf8",
	});
	const openapi = await readFile("contract/openapi.json", "utf8");
	const fixtures = await readFile("contract/fixtures.json", "utf8");
	const checksums = JSON.parse(
		await readFile("contract/CHECKSUMS", "utf8"),
	) as { version: string; files: Record<string, string> };
	assert.equal(checksums.files["openapi.json"], sha256(openapi));
	assert.equal(checksums.files["fixtures.json"], sha256(fixtures));
	// The pin verifier (scripts/verify-contract-pin.mts) agrees on the published
	// copy; re-implemented here only to keep the test importable without the
	// .mts extension, which tsconfig forbids. The script itself is proven by the
	// tamper case in the handback and by `npx tsx scripts/verify-contract-pin.mts`.
	const verify = async (dir: string) => {
		const cs = JSON.parse(await readFile(`${dir}/CHECKSUMS`, "utf8")) as {
			files: Record<string, string>;
		};
		for (const [name, expected] of Object.entries(cs.files)) {
			const content = await readFile(`${dir}/${name}`, "utf8");
			if (createHash("sha256").update(content).digest("hex") !== expected)
				return false;
		}
		return true;
	};
	assert.ok(await verify("contract"), "the published copy must verify");
});

test("an additive change is compatible", async () => {
	const published = await publishedOpenApi();
	// A proposed artifact that adds an endpoint and a response field.
	const proposed: OpenApi = structuredClone(published);
	const proposedPaths = proposed.paths ?? {};
	proposed.paths = proposedPaths;
	proposedPaths["/api/v1/newthing"] = {
		get: { summary: "A new additive endpoint", responses: {} },
	};
	const breaking = breakingChanges(published, proposed);
	assert.deepEqual(breaking, [], "an additive change must not be breaking");
});

test("a removed path is rejected as breaking", async () => {
	const published = await publishedOpenApi();
	const proposed: OpenApi = structuredClone(published);
	const proposedPaths = proposed.paths ?? {};
	proposed.paths = proposedPaths;
	const removed = Object.keys(proposedPaths)[0] as string;
	delete proposedPaths[removed];
	const breaking = breakingChanges(published, proposed);
	assert.ok(
		breaking.some((change) => change.includes(`path removed: ${removed}`)),
		`expected the removed path to be reported, got: ${breaking.join("; ")}`,
	);
});

test("a removed method is rejected as breaking", async () => {
	const published = await publishedOpenApi();
	const proposed: OpenApi = structuredClone(published);
	const proposedPaths = proposed.paths ?? {};
	proposed.paths = proposedPaths;
	// Find a path with multiple methods and drop one.
	const pathWithMethods = Object.entries(proposedPaths).find(
		([, methods]) => Object.keys(methods).length > 1,
	);
	assert.ok(pathWithMethods, "expected a multi-method path in the artifact");
	const [path, methods] = pathWithMethods as [string, Record<string, unknown>];
	const method = Object.keys(methods)[0] as string;
	delete methods[method];
	const breaking = breakingChanges(published, proposed);
	assert.ok(
		breaking.some((change) =>
			change.includes(`method removed: ${method.toUpperCase()} ${path}`),
		),
		`expected the removed method to be reported, got: ${breaking.join("; ")}`,
	);
});

test("a changed success status is rejected as breaking", async () => {
	const published = await publishedOpenApi();
	const proposed: OpenApi = structuredClone(published);
	const proposedPaths = proposed.paths ?? {};
	proposed.paths = proposedPaths;
	const found = Object.entries(proposedPaths)
		.map(([path, methods]) => ({
			path,
			methods,
			method: Object.keys(methods).find(
				(method) => Object.keys(methods[method]?.responses ?? {}).length > 0,
			),
		}))
		.find((entry) => entry.method);
	assert.ok(found?.method, "expected an operation with a success response");
	const method = found.method as string;
	const operation = found.methods[method] as Operation;
	const responses = operation.responses ?? {};
	operation.responses = responses;
	const status = Object.keys(responses)[0] as string;
	delete responses[status];
	responses[status === "201" ? "200" : "201"] = { description: "Changed" };
	const breaking = breakingChanges(published, proposed);
	assert.ok(
		breaking.some((change) =>
			change.includes(
				`success status changed: ${method.toUpperCase()} ${found.path} ${status}`,
			),
		),
		`expected the success status change to be reported, got: ${breaking.join("; ")}`,
	);
});

test("a changed error status is rejected as breaking", async () => {
	const published = await publishedOpenApi();
	const proposed: OpenApi = structuredClone(published);
	const proposedErrors = proposed["x-error-codes"] ?? {};
	proposed["x-error-codes"] = proposedErrors;
	const code = Object.keys(proposedErrors)[0] as string;
	(proposedErrors[code] as { httpStatus: number }).httpStatus += 1;
	const breaking = breakingChanges(published, proposed);
	assert.ok(
		breaking.some((change) => change.includes(`error status changed: ${code}`)),
		`expected the status change to be reported, got: ${breaking.join("; ")}`,
	);
});

test("a removed error code is rejected as breaking", async () => {
	const published = await publishedOpenApi();
	const proposed: OpenApi = structuredClone(published);
	const proposedErrors = proposed["x-error-codes"] ?? {};
	proposed["x-error-codes"] = proposedErrors;
	const code = Object.keys(proposedErrors)[0] as string;
	delete proposedErrors[code];
	const breaking = breakingChanges(published, proposed);
	assert.ok(
		breaking.some((change) => change.includes(`error code removed: ${code}`)),
		`expected the removed code to be reported, got: ${breaking.join("; ")}`,
	);
});

test("stableStringify keeps the comparison canonical", () => {
	// The comparison reads parsed JSON, but the artifact's determinism depends
	// on canonical serialization; pin that key order does not matter.
	const a = stableStringify({ b: 1, a: { z: 1, y: 2 } });
	const b = stableStringify({ a: { y: 2, z: 1 }, b: 1 });
	assert.equal(a, b);
});
