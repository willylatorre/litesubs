import { randomBytes, randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { db } from "@/app/db";
import { apikey } from "@/app/db/mcp-auth-schema";
import { session, user } from "@/app/db/schema";
import { getEntitlement } from "./entitlements";
import { setSponsorship } from "./sponsorship";
import { ServiceError } from "./principal";

/**
 * T296 — the platform channel: a platform connects a creator to liteSubs with
 * **one click and no API key, no second account, no dashboard visit**.
 *
 * A platform that owns liteSubs can enable commerce for a creator: the whole
 * liteSubs account, Premium entitlement and credential are provisioned behind
 * the scenes. What the creator sees is the platform's own UI — create a plan,
 * publish it, sell — and liteSubs is the engine, not a product they must learn.
 *
 * ## What this endpoint is trusted to do
 *
 * The caller is the **platform**, authenticated with the same shared secret
 * that guards `/api/platform/sponsorship` (`PLATFORM_SPONSORSHIP_SECRET`,
 * Bearer, constant-time compared in the route). It may:
 *
 *   - create or reuse the liteSubs account for the creator's email;
 *   - mint a **scoped** API key (plans, customers, billing, credits:consume)
 *     that the platform stores encrypted on the creator's behalf;
 *   - optionally mint a short-lived **browser session** for a transparent
 *     handoff (used by a platform's Stripe Connect return, see below).
 *
 * A request without the secret cannot name a creator at all, so there is no
 * per-field impersonation surface to police.
 *
 * ## The one thing that is deliberately NOT automatic
 *
 * Stripe Connect onboarding — KYC, bank details, payouts — stays with the
 * creator, on Stripe's hosted flow. That is a legal requirement, not a UX
 * choice. The flow is therefore:
 *
 *   1. The creator clicks "Enable" in the platform → this endpoint creates
 *      everything. Plans can be created immediately.
 *   2. Publishing a paid plan requires a payment-ready account
 *      (`PAYMENTS_NOT_READY` from `provisionOffer`), so the platform offers
 *      "Finish money setup", which calls the platform onboarding endpoint
 *      (`startNewAccountOnboarding`) and sends the creator to Stripe.
 *   3. Stripe returns them to liteSubs' `/dashboard/payments` with the session
 *      cookie from this handoff; the readiness webhook then unblocks
 *      publishing, and the creator goes back to the platform.
 *
 * ## Provisioning is deliberate, not an account merge
 *
 * An unknown email creates a `user` row **without a password**, in the same
 * shape `provisionCustomer` uses for unclaimed customers: the account exists so
 * plans and customers can attach to it, and the creator sets a credential
 * later only if they ever want the liteSubs dashboard on its own.
 * `emailVerified` is set because the platform verified this address as the
 * creator's before calling — leaving it false would contradict the session we
 * are about to hand out.
 *
 * An existing liteSubs account under the same email is **reused**, not merged
 * or overwritten: no password, name or username is touched. Same-email is the
 * documented identity rule of the sponsorship contract (D077), so a creator
 * who already signed up gets connected to their own data.
 *
 * ## Key rotation, not key accumulation
 *
 * Minting is idempotent **in intent, not in secret value**: the raw key exists
 * only in this response, so a repeat call cannot return the same one. Any
 * previous platform-minted key is disabled before the replacement is issued,
 * and the platform stores the new key atomically inside the same connect action.
 * Keys the creator created themselves are never touched.
 */

export const PLATFORM_KEY_NAME = "Plannerie connection";

/** Scopes a platform needs: plan management, customers, and spending credits. */
export const PLATFORM_KEY_PERMISSIONS: Readonly<Record<string, string[]>> = {
	plans: ["read", "write"],
	customers: ["read", "write"],
	billing: ["read"],
	credits: ["consume"],
};

export const PLATFORM_SESSION_TTL_SECONDS = 60 * 60 * 24 * 7;

export type PlatformConnectInput = {
	email?: unknown;
	name?: unknown;
	/** Request a browser handoff (used for the Stripe Connect return). */
	session?: unknown;
	/** Monotonic platform revision for the sponsorship record. */
	revision?: unknown;
	/** Paid-period boundary for the sponsorship record. */
	expiresAt?: unknown;
};

export type PlatformConnectResult = {
	creatorId: string;
	email: string;
	tier: "premium" | "free";
	apiKeyId: string;
	/** Shown once, at mint. Stored encrypted by the platform; never logged here. */
	apiKey: string;
	created: boolean;
	session?: {
		cookieName: string;
		cookieValue: string;
		maxAge: number;
		expiresAt: string;
	};
};

/** Better Auth's own default hasher (`defaultKeyHasher` in the api-key plugin:
 * SHA-256, base64url **without padding**). Reproduced byte-for-byte so the
 * stored row is exactly what `auth.api.verifyApiKey` looks up — including the
 * padding, which the `base64url` convenience encoding keeps and the plugin
 * strips. Verified against the plugin's own digest in the integration test. */
async function hashApiKey(raw: string): Promise<string> {
	const { createHash } = await import("@better-auth/utils/hash");
	const { base64Url } = await import("@better-auth/utils/base64");
	const bytes = await createHash("SHA-256").digest(new TextEncoder().encode(raw));
	return base64Url.encode(new Uint8Array(bytes), { padding: false });
}

export async function connectPlatformCreator(
	input: PlatformConnectInput,
): Promise<PlatformConnectResult> {
	const email =
		typeof input.email === "string" ? input.email.trim().toLowerCase() : "";
	if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 320) {
		throw new ServiceError("INVALID_INPUT", "A valid creator email is required", 400);
	}
	const displayName =
		typeof input.name === "string" && input.name.trim()
			? input.name.trim().slice(0, 200)
			: (email.split("@")[0] ?? "Creator").replace(/[._-]+/g, " ").trim() ||
				"Creator";

	// Validate the versioned sponsorship fields before creating an account so an
	// invalid request cannot leave a user row behind.
	const revision = input.revision === undefined ? Date.now() : input.revision;
	if (
		typeof revision !== "number" ||
		!Number.isSafeInteger(revision) ||
		revision < 0
	) {
		throw new ServiceError(
			"INVALID_INPUT",
			"revision must be a non-negative integer",
			400,
		);
	}
	let expiresAt: Date | null = null;
	if (input.expiresAt !== undefined && input.expiresAt !== null) {
		if (typeof input.expiresAt !== "string" && !(input.expiresAt instanceof Date)) {
			throw new ServiceError("INVALID_INPUT", "expiresAt must be an ISO date", 400);
		}
		const parsed =
			input.expiresAt instanceof Date
				? input.expiresAt
				: new Date(input.expiresAt);
		if (Number.isNaN(parsed.getTime())) {
			throw new ServiceError("INVALID_INPUT", "expiresAt must be an ISO date", 400);
		}
		expiresAt = parsed;
	}

	const target = await db.transaction(async (tx) => {
		const existing = await tx.query.user.findFirst({
			where: eq(user.email, email),
			columns: { id: true, email: true, emailVerified: true },
		});
		if (existing) {
			// Never rewrite an existing account's identity fields. The only write
			// is `emailVerified`, recording what the platform has already proved:
			// same-email is the identity rule of the sponsorship contract.
			if (!existing.emailVerified) {
				await tx
					.update(user)
					.set({ emailVerified: true })
					.where(eq(user.id, existing.id));
			}
			return { id: existing.id, email: existing.email, created: false };
		}
		const [created] = await tx
			.insert(user)
			.values({
				id: randomUUID(),
				email,
				name: displayName,
				// Verified by the platform, which owns the address. No password row
				// is created: the creator claims a direct login later if they want one.
				emailVerified: true,
			})
			.onConflictDoNothing({ target: user.email })
			.returning({ id: user.id, email: user.email });
		if (created) return { ...created, created: true };
		// A concurrent connect for the same email won; reuse that account.
		const winner = await tx.query.user.findFirst({
			where: eq(user.email, email),
			columns: { id: true, email: true },
		});
		if (!winner)
			throw new ServiceError("UNAVAILABLE", "Could not provision the creator", 503);
		return { ...winner, created: false };
	});

	// Grant the sponsored Premium in the same action, so one click really is the
	// whole setup: the platform has already decided this creator is entitled
	// (D077 — platform Premium confers liteSubs Premium). The row is the same
	// one `/api/platform/sponsorship` writes, so both entry points agree on the
	// entitlement instead of drifting. `setSponsorship` is idempotent.
	await setSponsorship({
		creatorId: target.id,
		source: "plannerie",
		active: true,
		revision,
		expiresAt,
	});
	const entitlement = await getEntitlement(target.id);
	if (!entitlement.canUseDeveloperFeatures) {
		throw new ServiceError(
			"PREMIUM_REQUIRED",
			"The creator has no liteSubs Premium entitlement after sponsorship.",
			402,
		);
	}

	// Disable any previous platform key. `key` stores only the hash, so a raw
	// key cannot be recovered or reused — rotation is the only honest answer to
	// "connect again". Non-platform keys the creator made themselves are left
	// strictly alone.
	await revokePlatformKeys(target.id);

	const rawKey = `ls_${randomBytes(32).toString("hex")}`;
	const hashedKey = await hashApiKey(rawKey);
	const keyId = randomUUID();
	const now = new Date();
	await db.insert(apikey).values({
		id: keyId,
		configId: "default",
		// No DB default on these columns: the plugin's adapter always supplies
		// them, so the platform channel must too.
		createdAt: now,
		updatedAt: now,
		name: PLATFORM_KEY_NAME,
		prefix: "ls_",
		start: rawKey.slice(0, 11),
		key: hashedKey,
		enabled: true,
		referenceId: target.id,
		permissions: JSON.stringify(PLATFORM_KEY_PERMISSIONS),
		// The column is `text`, matching the plugin's adapter (which stringifies
		// metadata on write and parses it on read).
		metadata: JSON.stringify({
			litesubsIntegrationKey: "plannerie-platform",
			mintedBy: "platform",
		}),
		rateLimitEnabled: true,
		rateLimitMax: 1000,
		rateLimitTimeWindow: 60000,
		requestCount: 0,
	});

	const sessionHandoff =
		input.session === true ? await mintBrowserSession(target.id) : undefined;

	const freshEntitlement = await getEntitlement(target.id);
	return {
		creatorId: target.id,
		email: target.email,
		tier: freshEntitlement.tier,
		apiKeyId: keyId,
		apiKey: rawKey,
		created: target.created,
		...(sessionHandoff ? { session: sessionHandoff } : {}),
	};
}

/** Whether a stored key was minted by this platform channel (metadata marker). */
export function isPlatformKey(metadata: unknown): boolean {
	let parsed = metadata;
	if (typeof parsed === "string") {
		try {
			parsed = JSON.parse(parsed);
		} catch {
			return false;
		}
	}
	return (
		typeof parsed === "object" &&
		parsed !== null &&
		(parsed as Record<string, unknown>).litesubsIntegrationKey ===
			"plannerie-platform"
	);
}

async function revokePlatformKeys(creatorId: string): Promise<number> {
	const rows = await db.query.apikey.findMany({
		where: eq(apikey.referenceId, creatorId),
		columns: { id: true, metadata: true, enabled: true },
	});
	let revoked = 0;
	for (const row of rows) {
		if (!row.enabled || !isPlatformKey(row.metadata)) continue;
		await db.update(apikey).set({ enabled: false }).where(eq(apikey.id, row.id));
		revoked += 1;
	}
	return revoked;
}

/**
 * A transparent browser sign-in for the platform's Stripe Connect return.
 *
 * Better Auth's session cookie is `<token>.<HMAC-SHA256 base64>` of the token,
 * signed with `BETTER_AUTH_SECRET`, and the `session` table row is the
 * authority (`getSession` looks the token up server-side). We insert a real
 * session row and return the exact signed cookie value the auth stack itself
 * would set — no token forging, no second session format.
 *
 * `__Secure-` matches the cookie name the production deployment uses
 * (`createCookieGetter`: secure prefix whenever baseURL is https or NODE_ENV
 * is production). The caller sets the cookie on the liteSubs host with
 * `Secure; HttpOnly; SameSite=Lax; Path=/`.
 */
async function mintBrowserSession(
	creatorId: string,
): Promise<NonNullable<PlatformConnectResult["session"]>> {
	const secret = process.env.BETTER_AUTH_SECRET;
	if (!secret) {
		throw new ServiceError("NOT_CONFIGURED", "Browser handoff is not configured", 503);
	}
	const token = randomBytes(32).toString("hex");
	const expiresAt = new Date(Date.now() + PLATFORM_SESSION_TTL_SECONDS * 1000);
	await db.insert(session).values({
		id: randomUUID(),
		token,
		userId: creatorId,
		expiresAt,
	});

	const encoder = new TextEncoder();
	const cryptoKey = await crypto.subtle.importKey(
		"raw",
		encoder.encode(secret),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign"],
	);
	const signature = await crypto.subtle.sign("HMAC", cryptoKey, encoder.encode(token));
	const base64 = Buffer.from(signature).toString("base64");

	const secure =
		process.env.NODE_ENV === "production" ||
		(process.env.BETTER_AUTH_URL ?? "").startsWith("https://");
	return {
		cookieName: `${secure ? "__Secure-" : ""}better-auth.session_token`,
		cookieValue: `${token}.${base64}`,
		maxAge: PLATFORM_SESSION_TTL_SECONDS,
		expiresAt: expiresAt.toISOString(),
	};
}

/** Revoke the platform's credentials for a creator (disconnect). */
export async function disconnectPlatformCreator(input: {
	email?: unknown;
	creatorId?: unknown;
}) {
	const email =
		typeof input.email === "string" ? input.email.trim().toLowerCase() : "";
	const creatorId = typeof input.creatorId === "string" ? input.creatorId : "";
	if (!email && !creatorId) {
		throw new ServiceError("INVALID_INPUT", "Provide creatorId or email", 400);
	}
	const target = await db.query.user.findFirst({
		where: creatorId ? eq(user.id, creatorId) : eq(user.email, email),
		columns: { id: true },
	});
	if (!target)
		throw new ServiceError("NOT_FOUND", "No liteSubs account for that creator", 404);

	const revoked = await revokePlatformKeys(target.id);
	// Browser handoffs die with the connection too: a disconnect that left a
	// live session would still be a working login.
	await db.delete(session).where(eq(session.userId, target.id));
	return { creatorId: target.id, revoked };
}
