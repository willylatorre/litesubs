import { createHash } from "node:crypto";
import { z } from "zod";
import {
	createInviteSchema,
	createPlanSchema,
	updatePlanSchema,
} from "@/lib/schemas";
import { creditInput } from "@/lib/services/credits";
import { enrollmentInput } from "@/lib/services/enroll";
import { createCustomerSchema } from "@/lib/services/provisioning";
import { repairInput } from "@/lib/services/reconcile";
import { endpointInput, updateEndpointInput } from "@/lib/services/webhooks";

/**
 * T068/LS004: the versioned service contract for `/api/v1`.
 *
 * This module is the single description of what the REST surface offers. It is
 * built from the schemas the services already parse with (imported, never
 * copied) plus explicit descriptors for the response shapes those services
 * return. `scripts/emit-contract.mts` turns it into `contract/openapi.json`,
 * fixtures and checksums; `lib/contract.test.ts` proves the artifact stays
 * truthful. Nothing here may add business rules: if the contract and a service
 * disagree, the service wins and the contract is wrong.
 */

export const CONTRACT_VERSION = "v1";
export const API_BASE = "/api/v1";

/**
 * Every machine error code the services raise, with the HTTP status it leaves
 * the surface with. Pinned by `lib/contract.test.ts` against a grep of the
 * service sources, so an invented or retired code fails the build.
 *
 * `RATE_LIMITED` carries a deliberate honesty note: on the money paths (T124)
 * it is a real 429 with `Retry-After`; for the per-key transport window it
 * currently surfaces as 401 because `apiKeyPrincipal` collapses verification
 * failures (T067 follow-up). The contract describes the behavior that exists.
 */
export const ERROR_CODES = {
	// AuthN / AuthZ
	UNAUTHORIZED: {
		status: 401,
		meaning:
			"A missing or malformed credential, or an OAuth failure that carries no more specific code. Key-verification failures use the credential codes below (T280), not this one.",
	},
	FORBIDDEN: {
		status: 403,
		meaning:
			"Authenticated but not allowed for this action (e.g. an OAuth token attempting credits:consume, or an untrusted origin).",
	},
	INSUFFICIENT_SCOPE: {
		status: 403,
		meaning:
			"The credential lacks the scope this operation requires. Scopes come from the stored key, never the request.",
	},
	// Input / conflicts
	INVALID_INPUT: {
		status: 400,
		meaning:
			"Body failed schema validation, or a field is semantically invalid (e.g. expires_at not ISO-8601).",
	},
	NOT_FOUND: {
		status: 404,
		meaning:
			"No such record for this creator. Also returned for another tenant's records: 404 rather than 403 is deliberate, to avoid an enumeration oracle.",
	},
	AMBIGUOUS: {
		status: 400,
		meaning: "More than one record matches the identifier; use the id.",
	},
	IDEMPOTENCY_REQUIRED: {
		status: 400,
		meaning: "credits/consume requires a stable idempotency_key.",
	},
	IDEMPOTENCY_CONFLICT: {
		status: 409,
		meaning:
			"The idempotency key was already used with different inputs (customer, plan, amount, type or reason differ).",
	},
	ENDPOINT_EXISTS: {
		status: 409,
		meaning: "A webhook endpoint already exists for this URL.",
	},
	KEY_EXISTS: {
		status: 409,
		meaning:
			"An integration key already exists for this connection; reuse or revoke it first.",
	},
	INSUFFICIENT_CREDITS: {
		status: 409,
		meaning:
			"The customer's balance cannot cover the debit. Balances never go negative.",
	},
	INVALID_INVOICE: {
		status: 400,
		meaning: "The invoice reference is not usable for this enrollment.",
	},
	INVALID_REFUND: {
		status: 400,
		meaning: "The refund request does not match a compensable effect.",
	},
	OPERATION_ALREADY_RECORDED: {
		status: 409,
		meaning:
			"T079 — the repair operationId has already been used by this creator; repairs are not replayable. Use a new operationId, or read the recorded outcome.",
	},
	NOT_CONNECTED: {
		status: 409,
		meaning:
			"The creator's Stripe Connect account is not connected/eligible for this operation.",
	},
	// Checkout (T073)
	PLAN_NOT_PUBLISHED: {
		status: 409,
		meaning:
			"The plan has no published version to sell; publish it first. A draft or unpublished plan cannot be checked out.",
	},
	PLAN_NOT_PROVISIONED: {
		status: 409,
		meaning:
			"The published plan carries no Stripe Price/Account; republish it. A plan without them must not be charged.",
	},
	PAYMENTS_NOT_READY: {
		status: 409,
		meaning:
			"The creator cannot accept payments yet (Connect onboarding incomplete).",
	},
	ACCOUNT_MISMATCH: {
		status: 409,
		meaning:
			"The plan was published on a different Stripe account than the creator's current one.",
	},
	UNSUPPORTED_BILLING_MODE: {
		status: 409,
		meaning:
			"This checkout path is one-time only; a monthly plan must be started as a subscription.",
	},
	CHECKOUT_UNAVAILABLE: {
		status: 502,
		meaning:
			"Stripe could not start this checkout, or returned no URL. The pending receipt is marked failed.",
	},
	CUSTOMER_ACCOUNT_MISMATCH: {
		status: 409,
		meaning:
			"The customer's Stripe Customer belongs to a different connected account.",
	},
	RETURN_URL_NOT_ALLOWED: {
		status: 400,
		meaning:
			"The headless checkout's returnUrl is not same-origin or on this deployment's allowlist. Refused before any receipt or provider call.",
	},
	DEAUTHORIZE_FAILED: {
		status: 502,
		meaning: "The provider refused to deauthorize.",
	},
	RATE_LIMITED: {
		status: 429,
		meaning:
			"A domain budget (T124) or a key's per-request window is exhausted. Always answers 429 with Retry-After when the delay is known (T280 mapped the per-key window here; it previously surfaced as 401).",
	},
	// Credential-verification failures (T280). The better-auth api-key plugin
	// distinguishes more states than the surface exposes: a revoked key is
	// reported as INVALID_API_KEY on purpose, because telling "revoked" from
	// "never issued" would confirm a key was once minted (an enumeration oracle).
	INVALID_API_KEY: {
		status: 401,
		meaning:
			"The key is not usable: unknown, malformed, or revoked. Revoked and unknown are deliberately indistinguishable.",
	},
	KEY_EXPIRED: {
		status: 401,
		meaning:
			"The key passed its expiry; the verifier deletes the row. The caller can replace it.",
	},
} as const;

export type ErrorCode = keyof typeof ERROR_CODES;

/** Scopes a credential may hold (lib/services/principal.ts CREATOR_SCOPES + credits:consume). */
export const SCOPES = [
	"plans:read",
	"plans:write",
	"customers:read",
	"customers:write",
	"billing:read",
	"webhooks:manage",
	"credits:consume",
] as const;

export type Endpoint = {
	/** REST path relative to the API base; `:id` is a path parameter. */
	path: string;
	method: "GET" | "POST" | "PATCH" | "DELETE";
	/** HTTP status on success; omitted means 200. */
	successStatus?: 200 | 201;
	/** Scopes the owning service enforces via requireScope. */
	scopes: readonly string[];
	summary: string;
	/** Zod input schema for mutations, when the service parses one. */
	input?: z.ZodType;
	/** Response field descriptors, in the order the service returns them. */
	response: Record<string, string>;
	/** Operations that require or accept an idempotency key. */
	idempotency?: {
		required: boolean;
		keyField: string;
		/** Fields compared for same-key replays, in the service's order. */
		fingerprint: readonly string[];
		note: string;
	};
};

/**
 * The endpoint table. Groups and methods mirror the `case "METHOD group"` arms
 * of `app/api/v1/[...resource]/route.ts`; `lib/contract.test.ts` proves the two
 * cannot drift silently.
 */
export const ENDPOINTS: readonly Endpoint[] = [
	{
		path: "/me",
		method: "GET",
		scopes: ["any authenticated principal with a creator"],
		summary:
			"The credential's creator identity, tier and the credential's own scopes.",
		response: {
			creatorId: "string — the creator this credential acts for",
			name: "string | null",
			tier: "string — 'free' | 'premium'",
			scopes: "string[] — the scopes this credential holds",
		},
	},
	{
		path: "/plans",
		method: "GET",
		scopes: ["plans:read"],
		summary:
			"List the creator's plans (offset pagination: limit 1–100 default 50, offset ≥ 0).",
		input: undefined,
		response: {
			"(array)":
				"Plan[] — id, name, description, createdAt, updatedAt, terms, isDraft",
		},
	},
	{
		path: "/plans",
		method: "POST",
		successStatus: 201,
		scopes: ["plans:write"],
		summary: "Create a plan (draft until published).",
		input: createPlanSchema,
		response: {
			id: "string",
			name: "string",
			description: "string | null",
			terms: "PlanTerms | null",
			isDraft: "boolean — true",
			createdAt: "string (ISO)",
			updatedAt: "string (ISO)",
		},
	},
	{
		path: "/plans/:id",
		method: "GET",
		scopes: ["plans:read"],
		summary: "Read one plan by id or unique name, with its enrollment count.",
		response: {
			"(plan fields)": "as /plans GET",
			enrollmentCount: "number",
		},
	},
	{
		path: "/plans/:id",
		method: "PATCH",
		scopes: ["plans:write"],
		summary: "Update name/description/terms (at least one field).",
		input: updatePlanSchema,
		response: { "(plan fields)": "as /plans GET, updated" },
	},
	{
		path: "/plans/:id/publish",
		method: "POST",
		scopes: ["plans:write"],
		summary: "Publish the draft offer (provisions Stripe product/price).",
		response: {
			"(publish result)": "Plan + published terms; see lib/services/publish.ts",
		},
	},
	{
		path: "/plans/:id/unpublish",
		method: "POST",
		scopes: ["plans:write"],
		summary: "Stop new sales of a published plan.",
		response: { "(unpublish result)": "see lib/services/publish.ts" },
	},
	{
		path: "/customers",
		method: "GET",
		scopes: ["customers:read"],
		summary:
			"Enrolled customers with per-plan balances and money paid (offset pagination).",
		response: {
			"(array)":
				"CustomerView[] — id, userId, externalId, user, credits, money, enrollments, asOf, updatedAt",
		},
	},
	{
		path: "/customers/:id",
		method: "GET",
		scopes: ["customers:read"],
		summary: "One customer's balances and money by currency.",
		response: {
			customer: "CustomerSummary — id, name, email",
			externalId:
				"string — stable opaque per-(creator, customer) reference (cus_ext_…)",
			asOf: "string — ISO instant the balance was computed",
			money:
				"Record<currency, amount> — confirmed money this customer paid this creator",
			enrollments: "Enrollment[] with computed credits and billingSubscription",
		},
	},
	{
		path: "/customers",
		method: "POST",
		successStatus: 201,
		scopes: ["customers:write"],
		summary:
			"Provision an unclaimed customer account (idempotent per (creator, email)); optionally enroll on a plan immediately.",
		input: createCustomerSchema,
		response: {
			customerId: "string",
			email: "string",
			created: "boolean — false when the account already existed",
			enrollment: " Enrollment | null — present when `plan` was named",
		},
		idempotency: {
			required: false,
			keyField: "(none — natural key is (creator, email))",
			fingerprint: [],
			note: "Idempotent by natural key, not by request key: a retry returns the same customer with created=false.",
		},
	},
	{
		path: "/checkouts",
		method: "POST",
		successStatus: 201,
		scopes: ["customers:write"],
		summary:
			"Start headless checkout using a customer reference and an allowlisted return URL. When expectedPlanVersionId is supplied, pin a prepaid or monthly offer and apply a short checkout reservation window. Commercial terms always come from the stored plan.",
		input: z.object({
			planId: z.string().min(1),
			customerId: z.string().min(1).optional(),
			customerEmail: z.string().min(1).optional(),
			returnUrl: z.string().min(1).optional(),
			expectedPlanVersionId: z.string().min(1).optional(),
		}),
		response: {
			status: "string — 'checkout'",
			paymentId: "string — the pending receipt; the idempotency anchor",
			url: "string — the Stripe-hosted checkout URL",
		},
		idempotency: {
			required: false,
			keyField: "(the payment row id anchors the Stripe idempotency key)",
			fingerprint: [],
			note: "Each call creates one pending receipt and one Checkout Session; the receipt id is the Stripe idempotency key, so a retried session creation reuses the original.",
		},
	},
	{
		path: "/checkouts/:id",
		method: "GET",
		scopes: ["customers:write"],
		summary:
			"Read a creator-owned checkout receipt after payment webhook processing.",
		response: {
			status: "pending | paid | failed | expired | refunded",
			customerId: "string",
			planId: "string",
			fulfilledAt: "ISO timestamp or null",
		},
	},
	{
		path: "/enrollments",
		method: "POST",
		scopes: ["customers:write"],
		summary:
			"Enroll a customer on a plan (invoice checkout link, or comp grant).",
		input: enrollmentInput,
		response: {
			"(enrollment result)":
				"invite or enrollment with checkout link; see lib/services/enroll.ts",
		},
	},
	{
		path: "/transactions",
		method: "GET",
		scopes: ["customers:read"],
		summary: "Transaction history (offset pagination).",
		response: {
			"(array)":
				"Transaction[] — see lib/services/customers.ts listTransactions",
		},
	},
	{
		path: "/invites",
		method: "GET",
		scopes: ["customers:read"],
		summary: "List invites (offset pagination).",
		response: {
			"(array)": "Invite[] — see lib/services/enroll.ts listInvites",
		},
	},
	{
		path: "/invites",
		method: "POST",
		scopes: ["customers:write"],
		summary: "Create an enrollment invite.",
		input: createInviteSchema,
		response: {
			"(invite)": "Invite with token; see lib/services/enroll.ts createInvite",
		},
	},
	{
		path: "/credits/consume",
		method: "POST",
		scopes: ["credits:consume"],
		summary:
			"Debit a customer's balance for one usage. Requires an idempotency key; replays return the original receipt.",
		input: creditInput,
		response: {
			transactionId: "string",
			before: "number — balance before the debit",
			after: "number — balance after",
			expiresAt:
				"string | null — expiry of the grant this debit consumed (replays)",
			dryRun: "boolean",
			replayed: "boolean — true when this key was seen before",
			allocations: "Allocation[] — grantId, amount",
		},
		idempotency: {
			required: true,
			keyField: "idempotency_key",
			fingerprint: ["userId", "planId", "amount", "type", "description"],
			note: "Same key + same inputs returns the original result (replayed: true). Same key + different inputs is 409 IDEMPOTENCY_CONFLICT. Enforced by an advisory lock on (creator, key) and a unique partial index on transactions.",
		},
	},
	{
		path: "/credits/grant",
		method: "POST",
		scopes: ["customers:write"],
		summary:
			"Grant credits (comp/adjustment). Not idempotency-keyed at this surface; purchase grants are keyed by the ledger's source-transaction uniqueness (T066).",
		input: creditInput,
		response: {
			transactionId: "string",
			before: "number",
			after: "number",
			expiresAt: "string | null",
			dryRun: "boolean",
			replayed: "boolean",
			allocations: "Allocation[]",
		},
	},
	{
		path: "/webhooks",
		method: "GET",
		scopes: ["webhooks:manage"],
		summary: "List webhook endpoints (signing secrets never returned).",
		response: {
			"(array)":
				"EndpointView[] — id, name, url, events, active, createdAt, updatedAt",
		},
	},
	{
		path: "/webhooks",
		method: "POST",
		successStatus: 201,
		scopes: ["webhooks:manage"],
		summary:
			"Create a webhook endpoint. The signing secret is returned exactly once.",
		input: endpointInput,
		response: {
			"(EndpointView fields)": "as GET /webhooks",
			signingSecret: "string — shown once, never retrievable again",
		},
	},
	{
		path: "/webhooks/:id",
		method: "PATCH",
		scopes: ["webhooks:manage"],
		summary: "Update an endpoint (name/url/events/active).",
		input: updateEndpointInput,
		response: { "(EndpointView)": "as GET /webhooks" },
	},
	{
		path: "/webhooks/:id",
		method: "DELETE",
		scopes: ["webhooks:manage"],
		summary: "Delete an endpoint.",
		response: {
			"(delete result)": "see lib/services/webhooks.ts deleteEndpoint",
		},
	},
	{
		path: "/webhooks/:id/test",
		method: "POST",
		scopes: ["webhooks:manage"],
		summary: "Send a test event to an endpoint.",
		response: {
			"(delivery result)": "see lib/services/webhooks.ts sendTestEvent",
		},
	},
	{
		path: "/webhooks/:id/rotate",
		method: "POST",
		scopes: ["webhooks:manage"],
		summary:
			"Rotate the endpoint's signing secret. The new secret is returned once; the old one keeps verifying for a bounded overlap (24h) so receivers can redeploy.",
		response: {
			id: "string",
			signingSecret:
				"string — the new raw secret, present only in this response",
			overlapEndsAt: "string (ISO) — when the old secret stops verifying",
		},
	},
	{
		path: "/events/:eventId/redeliver",
		method: "POST",
		scopes: ["webhooks:manage"],
		summary:
			"Replay a recorded event to another endpoint of the same creator. Reuses the stored bytes and event id; a duplicate to the same endpoint is a no-op.",
		response: {
			eventId: "string",
			delivered: "number — 0 or 1",
			failed: "number — 0 or 1",
			alreadyDelivered:
				"boolean — true when this endpoint already had the event",
		},
	},
	{
		path: "/deliveries",
		method: "GET",
		scopes: ["webhooks:manage"],
		summary: "Delivery history (offset pagination).",
		response: {
			"(array)": "Delivery[] — see lib/services/webhooks.ts listDeliveries",
		},
	},
	{
		path: "/deliveries/:id/retry",
		method: "POST",
		scopes: ["webhooks:manage"],
		summary: "Retry a failed delivery.",
		response: { "(delivery)": "see lib/services/webhooks.ts retryDelivery" },
	},
	{
		path: "/reconcile",
		method: "GET",
		scopes: ["webhooks:manage"],
		summary:
			"T079 — reconciliation report: findings comparing payments, the credit ledger and webhook deliveries. Ids and counts only; no payloads or secrets. Machine keys refused. Read-only.",
		response: {
			findings:
				"Finding[] — { kind: payment_stuck_pending | paid_without_ledger | grant_without_source | delivery_exhausted, targetId, detail, repairable }",
			counts:
				"{ payment_stuck_pending, paid_without_ledger, grant_without_source, delivery_exhausted }",
			thresholds: "{ stuckPendingAfterHours, exhaustedAttempts }",
			generatedAt: "string (ISO)",
		},
	},
	{
		path: "/repairs",
		method: "POST",
		successStatus: 201,
		scopes: ["webhooks:manage"],
		summary:
			"T079 — run one repair operation. Dry run by default; a live run requires the explicit flag and a never-used operationId (unique per creator, so a replay is refused). Repairs compose the existing primitives only (closePayment, retryDelivery); paid_without_ledger and grant_without_source are report-only. Every operation, dry run included, appends an audit row. Machine keys refused.",
		input: repairInput,
		response: {
			operationId: "string",
			kind: "string",
			targetId: "string",
			dryRun: "boolean",
			outcome: "applied | noop | unsupported | refused",
			applied: "boolean",
		},
	},
	{
		path: "/integrationkeys",
		method: "GET",
		scopes: ["OAuth connection only"],
		summary:
			"List the integration keys this connection minted (metadata only, no secrets).",
		response: {
			"(array)": "{ id, name, start, createdAt } — minted keys only",
		},
	},
	{
		path: "/integrationkeys",
		method: "POST",
		successStatus: 201,
		scopes: ["OAuth connection only"],
		summary:
			"Mint a consume-scoped key for the caller's own creator. Raw key returned once. Premium-gated.",
		response: {
			id: "string",
			name: "string",
			key: "string — the raw key, present only in this response",
		},
	},
	{
		path: "/integrationkeys/:id",
		method: "DELETE",
		scopes: ["OAuth connection only"],
		summary:
			"Revoke a key this connection minted (matched on creator and ownership marker).",
		response: { id: "string", revoked: "boolean — true" },
	},
];

/** Known gaps the artifact must state rather than hide (T067/T068 findings). */
export const KNOWN_GAPS = [
	{
		id: "credential-failure-shapes",
		statement:
			"Resolved by T280: a per-key rate-window refusal now answers 429 with Retry-After, and an expired key reports KEY_EXPIRED. A revoked key is still reported as INVALID_API_KEY rather than a distinct code, deliberately — distinguishing it from an unknown key would confirm a key was once minted. The plugin surfaces more states than the API exposes, and that gap is intentional.",
	},
	{
		id: "pagination",
		statement:
			"List endpoints paginate with limit/offset (limit 1–100, default 50). Cursor pagination is proposed in the target contract (LITESUBS.md §3) but not implemented; changing it is a compatibility event owned by T070/T080.",
	},
	{
		id: "idempotency-coverage",
		statement:
			"Request idempotency keys exist only on POST /credits/consume. Other mutations are either naturally idempotent (POST /customers by (creator, email)) or not keyed (enrollments, invites, webhooks, plans). Extending keys is a behavior change with its own owner.",
	},
	{
		id: "versioning",
		statement:
			"The surface is /api/v1 with no per-request version negotiation. Compatibility rules: additive fields are minor; removing or renaming a field or changing a status code is breaking and requires a version bump and a new artifact tag.",
	},
	{
		id: "webhook-delivery-model",
		statement:
			"Outgoing webhook delivery is inline at the business write, with every attempt recorded and manual retry only. There is deliberately no scheduler or automatic retry (lib/services/webhooks.ts design rules); a failed delivery stays in status 'failed' and is re-sent from the dashboard or POST /webhooks/:id/test. T071 added the versioned envelope (schemaVersion), secret rotation with a 24h overlap, and event replay (POST /events/:eventId/redeliver).",
	},
	{
		id: "business-projection",
		statement:
			"The read projection (T078) exposes externalId — a stable per-(creator, customer) reference distinct from the customer's account id — and asOf on balance reads. asOf is the read instant, because the balance is derived at read; there is no balance cache, so asOf does not imply one. The projection covers commerce and credits only; external workflow state is not projected.",
	},
] as const;

/** Deterministic serialization: stable key order, two-space indent, trailing newline. */
export function stableStringify(value: unknown): string {
	const canonical = (input: unknown): unknown => {
		if (Array.isArray(input)) return input.map(canonical);
		if (input && typeof input === "object") {
			const out: Record<string, unknown> = {};
			for (const key of Object.keys(input as Record<string, unknown>).sort())
				out[key] = canonical((input as Record<string, unknown>)[key]);
			return out;
		}
		return input;
	};
	return `${JSON.stringify(canonical(value), null, 2)}\n`;
}

export function sha256(content: string): string {
	return createHash("sha256").update(content).digest("hex");
}
