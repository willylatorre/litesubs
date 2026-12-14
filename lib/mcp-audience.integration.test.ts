import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { createServer, get as httpGet, type Server } from "node:http";
import { buffer } from "node:stream/consumers";
import { test } from "node:test";
import {
	CLIENT_CAPABILITIES_META_KEY,
	CLIENT_INFO_META_KEY,
	PROTOCOL_VERSION_META_KEY,
} from "@modelcontextprotocol/server";
import { eq } from "drizzle-orm";

/**
 * T072/LS008: the audience rule — a token minted for a different resource is
 * rejected by the MCP endpoint.
 *
 * The MCP route binds `requireMcpAuth(..., { resource: mcpResource })`, which
 * verifies the access token's `aud` against that resource. This test runs the
 * real OAuth flow twice against the real provider — once bound to the MCP
 * resource (accepted) and once bound to a different resource identifier
 * (refused) — and proves the endpoint enforces the binding rather than
 * accepting any validly-signed token.
 *
 * Pattern copied from `lib/oauth.integration.test.ts`: a real server on
 * loopback, real sign-up, real consent, real token endpoint. No mocks.
 *
 * Opt-in: set MCP_TEST_DATABASE_URL to a disposable PostgreSQL database.
 */
test("the MCP endpoint rejects tokens minted for another audience", {
	skip: !process.env.MCP_TEST_DATABASE_URL,
}, async () => {
	assert.equal(process.env.DATABASE_URL, process.env.MCP_TEST_DATABASE_URL);

	let base = "";
	let handle: (request: Request) => Promise<Response> = async () => {
		throw new Error("server not started");
	};
	const server: Server = createServer(async (incoming, outgoing) => {
		try {
			const headers = new Headers();
			for (const [key, value] of Object.entries(incoming.headers))
				if (value !== undefined)
					for (const entry of Array.isArray(value) ? value : [value])
						headers.append(key, entry);
			const method = incoming.method ?? "GET";
			const request = new Request(new URL(incoming.url ?? "/", base), {
				method,
				headers,
				...(method === "GET" || method === "HEAD"
					? {}
					: { body: await buffer(incoming) }),
			});
			const response = await handle(request);
			outgoing.writeHead(response.status, {
				...Object.fromEntries(response.headers),
				...(response.headers.getSetCookie().length
					? { "set-cookie": response.headers.getSetCookie() }
					: {}),
			});
			outgoing.end(Buffer.from(await response.arrayBuffer()));
		} catch (error) {
			outgoing.writeHead(500);
			outgoing.end(String(error));
		}
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	assert.ok(address && typeof address !== "string");
	base = `http://127.0.0.1:${address.port}`;
	process.env.BETTER_AUTH_URL = base;
	process.env.NEXT_PUBLIC_APP_URL = base;
	process.env.MCP_RESOURCE_URL = `${base}/api/mcp`;
	process.env.BETTER_AUTH_SECRET ??=
		"litesubs-integration-test-only-key-encryption-secret";

	const { auth } = await import("@/lib/auth");
	const { POST } = await import("@/app/api/mcp/route");
	const { db } = await import("@/app/db");
	const { user, oauthClient, oauthClientResource, oauthResource } =
		await import("@/app/db/schema");
	handle = (request) =>
		new URL(request.url).pathname === "/api/mcp"
			? POST(request)
			: auth.handler(request);

	const mcpResource = `${base}/api/mcp`;
	const foreignResource = `${base}/api/some-other-service`;
	const clientId = `t072-audience-${crypto.randomUUID()}`;
	const callback = `${base}/callback`;
	let userId: string | undefined;

	/** Run the full OAuth flow bound to `resource`; return the access token. */
	async function mintToken(resource: string, cookie: string): Promise<string> {
		const verifier = randomBytes(32).toString("base64url");
		const state = crypto.randomUUID();
		const query = new URLSearchParams({
			client_id: clientId,
			response_type: "code",
			redirect_uri: callback,
			scope: "plans:read",
			resource,
			state,
			code_challenge: createHash("sha256").update(verifier).digest("base64url"),
			code_challenge_method: "S256",
		});
		// Node fetch stamps sec-fetch-mode=cors; use plain HTTP for the browser
		// navigation leg so the real provider returns a Location redirect.
		const authorization = await new Promise<{
			status: number;
			location: string;
			body: string;
		}>((resolve, reject) => {
			const request = httpGet(
				`${base}/api/auth/oauth2/authorize?${query}`,
				{
					headers: {
						cookie,
						accept: "text/html",
						"sec-fetch-mode": "navigate",
					},
				},
				(response) => {
					let body = "";
					response.on("data", (chunk) => {
						body += chunk;
					});
					response.on("end", () =>
						resolve({
							status: response.statusCode ?? 0,
							location: response.headers.location ?? "",
							body,
						}),
					);
				},
			);
			request.on("error", reject);
		});
		assert.equal(authorization.status, 302, authorization.body);
		const consentUrl = new URL(authorization.location, base);
		assert.equal(consentUrl.pathname, "/oauth/consent");
		// The consent endpoint verifies a signature over the query it is given,
		// so only the signed parameters may be forwarded verbatim.
		const signed = new Set([
			"sig",
			"ba_param",
			...consentUrl.searchParams.getAll("ba_param"),
		]);
		const oauth_query = new URLSearchParams(
			[...consentUrl.searchParams].filter(([key]) => signed.has(key)),
		).toString();
		const consent = await fetch(`${base}/api/auth/oauth2/consent`, {
			method: "POST",
			headers: { cookie, origin: base, "content-type": "application/json" },
			body: JSON.stringify({ accept: true, oauth_query }),
			redirect: "manual",
		});
		const consentData = (await consent.json()) as { url?: string };
		assert.equal(consent.status, 200, JSON.stringify(consentData));
		assert.ok(consentData.url, "consent must return a redirect url");
		const redirect = new URL(consentData.url);
		assert.equal(redirect.searchParams.get("state"), state);
		const code = redirect.searchParams.get("code");
		assert.ok(code, "consent must issue a code");
		const token = await fetch(`${base}/api/auth/oauth2/token`, {
			method: "POST",
			headers: { "content-type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({
				grant_type: "authorization_code",
				client_id: clientId,
				code,
				redirect_uri: callback,
				code_verifier: verifier,
				resource,
			}),
		});
		const tokens = (await token.json()) as { access_token?: string };
		assert.equal(token.status, 200, JSON.stringify(tokens));
		assert.ok(tokens.access_token, "the token endpoint must return a token");
		return tokens.access_token;
	}

	const mcpRequest = (accessToken: string) =>
		new Request(`${base}/api/mcp`, {
			method: "POST",
			headers: {
				authorization: `Bearer ${accessToken}`,
				"content-type": "application/json",
				accept: "application/json, text/event-stream",
				"MCP-Protocol-Version": "2026-07-28",
				"Mcp-Method": "tools/list",
			},
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method: "tools/list",
				params: {
					_meta: {
						[PROTOCOL_VERSION_META_KEY]: "2026-07-28",
						[CLIENT_INFO_META_KEY]: { name: "audience-test", version: "1" },
						[CLIENT_CAPABILITIES_META_KEY]: {},
					},
				},
			}),
		});

	try {
		const signup = await fetch(`${base}/api/auth/sign-up/email`, {
			method: "POST",
			headers: { "content-type": "application/json", origin: base },
			body: JSON.stringify({
				email: `${crypto.randomUUID()}@example.test`,
				name: "Audience test",
				password: randomBytes(24).toString("base64url"),
			}),
		});
		const signupData = await signup.json();
		assert.equal(signup.status, 200, JSON.stringify(signupData));
		userId = signupData.user.id;
		const cookie = signup.headers
			.getSetCookie()
			.map((value) => value.split(";")[0])
			.join("; ");
		assert.ok(cookie);

		await db.insert(oauthClient).values({
			id: clientId,
			clientId,
			name: "Audience test client",
			scopes: ["plans:read"],
			redirectUris: [callback],
			grantTypes: ["authorization_code", "refresh_token"],
			responseTypes: ["code"],
			tokenEndpointAuthMethod: "none",
			applicationType: "native",
			requirePKCE: true,
		});
		await db
			.insert(oauthResource)
			.values([
				{
					id: crypto.randomUUID(),
					identifier: mcpResource,
					name: "liteSubs MCP",
				},
				{
					id: crypto.randomUUID(),
					identifier: foreignResource,
					name: "Some other service",
				},
			])
			.onConflictDoNothing();
		// The client is registered against BOTH resources: the point is not that
		// the client is unknown, but that the token's audience is checked.
		await db.insert(oauthClientResource).values([
			{ id: crypto.randomUUID(), clientId, resourceId: mcpResource },
			{ id: crypto.randomUUID(), clientId, resourceId: foreignResource },
		]);

		// The correctly-bound token is accepted.
		const goodToken = await mintToken(mcpResource, cookie);
		const accepted = await POST(mcpRequest(goodToken));
		if (accepted.status !== 200) {
			const body = await accepted.text();
			assert.fail(
				`a correctly-bound token must work: ${accepted.status} ${body}`,
			);
		}

		// The foreign-audience token is refused: the endpoint's audience check
		// rejects it with the RFC 9728 challenge, not with a tool result.
		const foreignToken = await mintToken(foreignResource, cookie);
		const refused = await POST(mcpRequest(foreignToken));
		assert.notEqual(
			refused.status,
			200,
			"a token minted for another audience must not be accepted",
		);
		assert.ok(
			refused.headers.get("www-authenticate"),
			"the refusal must carry the WWW-Authenticate challenge",
		);
	} finally {
		await db.delete(oauthClient).where(eq(oauthClient.clientId, clientId));
		if (userId) await db.delete(user).where(eq(user.id, userId));
		await db
			.delete(oauthResource)
			.where(eq(oauthResource.identifier, mcpResource));
		await db
			.delete(oauthResource)
			.where(eq(oauthResource.identifier, foreignResource));
		await new Promise<void>((resolve, reject) =>
			server.close((error) => (error ? reject(error) : resolve())),
		);
		await db.$client.end();
	}
});
