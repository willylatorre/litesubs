/**
 * T068/LS004: emit the versioned contract artifact.
 *
 * Writes `contract/openapi.json`, one fixture per endpoint group, and
 * `contract/CHECKSUMS`, all deterministically from `lib/contract.ts`. P vendors
 * this directory with its source tag and checksums (LITESUBS.md §LS004); no
 * registry, no submodule. Re-running with unchanged inputs must produce
 * byte-identical output — `lib/contract.test.ts` pins that.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { z } from "zod";

import {
	API_BASE,
	CONTRACT_VERSION,
	ENDPOINTS,
	ERROR_CODES,
	KNOWN_GAPS,
	SCOPES,
	sha256,
	stableStringify,
	type Endpoint,
} from "@/lib/contract";

function inputSchema(endpoint: Endpoint): Record<string, unknown> | undefined {
	if (!endpoint.input) return undefined;
	// Zod 4's native JSON Schema conversion. `io: "input"` because the contract
	// describes what a caller sends; transformations on output are the service's
	// business, not the request's.
	return z.toJSONSchema(endpoint.input, { io: "input", target: "draft-2020-12" });
}

function openapiDocument() {
	const paths: Record<string, Record<string, Record<string, unknown>>> = {};
	const operationOf = (
		openapiPath: string,
		method: string,
	): Record<string, unknown> => {
		paths[openapiPath] ??= {};
		paths[openapiPath][method] ??= {};
		return paths[openapiPath][method];
	};

	for (const endpoint of ENDPOINTS) {
		const openapiPath = endpoint.path
			.replace(/:id/g, "{id}")
			.replace(/^/, API_BASE);
		const method = endpoint.method.toLowerCase();
		const operation = operationOf(openapiPath, method);
		operation.summary = endpoint.summary;
		operation.operationId = `${method}${endpoint.path.replaceAll("/", "_").replaceAll(":id", "ById")}`;
		// The surface's auth model: a scoped credential in x-api-key, an
		// OAuth bearer, or the creator's session. Documented, not enforced
		// by a securitySchemes block, because the same path accepts all
		// three and the scope check is per-operation in the services.
		operation.security = [{ apiKey: [] }, { bearerAuth: [] }, { cookieAuth: [] }];
		const successStatus = endpoint.successStatus ?? 200;
		operation.responses = {
			[String(successStatus)]: {
				description: successStatus === 201 ? "Created" : "Success",
				content: {
					"application/json": {
						schema: {
							type: "object",
							description: "Field contract (descriptive):",
							properties: Object.fromEntries(
								Object.entries(endpoint.response).map(([field, meaning]) => [
									field,
									{ type: "string", description: meaning },
								]),
							),
						},
					},
				},
			},
		};
		const body = inputSchema(endpoint);
		if (body)
			operation.requestBody = {
				required: true,
				content: { "application/json": { schema: body } },
			};
		if (endpoint.idempotency) operation["x-idempotency"] = endpoint.idempotency;
	}

	return {
		openapi: "3.1.0",
		info: {
			title: "liteSubs REST API",
			version: CONTRACT_VERSION,
			description:
				"Versioned contract for /api/v1. Additive field changes are minor; removing, renaming, or re-statusing a field is breaking and requires a version bump and a new artifact tag.",
		},
		servers: [{ url: API_BASE }],
		components: {
			securitySchemes: {
				apiKey: {
					type: "apiKey",
					in: "header",
					name: "x-api-key",
					description:
						"A scoped machine credential. Scopes come from the stored key, never the request.",
				},
				bearerAuth: {
					type: "http",
					scheme: "bearer",
					description: "OAuth 2.1 access token (creators' connected clients).",
				},
				cookieAuth: {
					type: "apiKey",
					in: "cookie",
					name: "better-auth.session_token",
					description:
						"Creator browser session. Mutations additionally require a trusted Origin.",
				},
			},
		},
		paths,
		"x-error-codes": Object.fromEntries(
			Object.entries(ERROR_CODES).map(([code, meta]) => [
				code,
				{ httpStatus: meta.status, meaning: meta.meaning },
			]),
		),
		"x-scopes": SCOPES,
		"x-known-gaps": KNOWN_GAPS,
	};
}

/** One fixture per group: the response field contract, ready to eyeball. */
function fixtures(): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	for (const endpoint of ENDPOINTS) {
		const group = endpoint.path.split("/")[1] ?? endpoint.path;
		const key = `${endpoint.method.toLowerCase()}_${group}${endpoint.path.includes(":id") ? "_by_id" : ""}${endpoint.path.endsWith("/publish") || endpoint.path.endsWith("/unpublish") || endpoint.path.endsWith("/test") || endpoint.path.endsWith("/retry") || endpoint.path.endsWith("/consume") || endpoint.path.endsWith("/grant") ? `_${endpoint.path.split("/").pop()}` : ""}`;
		out[key] = {
			method: endpoint.method,
			path: `${API_BASE}${endpoint.path}`,
			successStatus: endpoint.successStatus ?? 200,
			scopes: endpoint.scopes,
			responseFields: endpoint.response,
			...(endpoint.idempotency ? { idempotency: endpoint.idempotency } : {}),
		};
	}
	return out;
}

async function main() {
	const openapi = stableStringify(openapiDocument());
	const fixtureDoc = stableStringify(fixtures());
	await mkdir("contract", { recursive: true });
	await writeFile("contract/openapi.json", openapi);
	await writeFile("contract/fixtures.json", fixtureDoc);
	const checksums = stableStringify({
		version: CONTRACT_VERSION,
		generatedFrom: "lib/contract.ts (schemas imported from the services)",
		files: {
			"openapi.json": sha256(openapi),
			"fixtures.json": sha256(fixtureDoc),
		},
	});
	await writeFile("contract/CHECKSUMS", checksums);
	console.log(
		`contract ${CONTRACT_VERSION}: openapi.json ${openapi.length} bytes, fixtures.json ${fixtureDoc.length} bytes`,
	);
}

main().catch((error) => {
	console.error(error);
	process.exit(1);
});