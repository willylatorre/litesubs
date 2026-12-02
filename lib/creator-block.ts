/**
 * T124 — the per-creator kill switch, as a decision.
 *
 * ## What this is for
 *
 * Litesubs moves money on a creator's behalf: it debits credits, opens Checkout
 * sessions and creates Stripe objects. An abusive or compromised creator account
 * needs to be stopped **without deleting it**, because deleting a creator destroys
 * their customers' credit history and their Stripe onboarding — work and money that
 * are not ours to erase as a side effect of a security hold.
 *
 * ## Why a separate table rather than a column on `user`
 *
 * `user` belongs to Better Auth and is managed by its migration and plugin
 * machinery. A security hold is *our* concept with *our* lifecycle (who placed it,
 * when, why, when it was lifted), and writing our columns into somebody else's
 * table is how a schema upgrade silently drops them. A small table also keeps the
 * history, which matters for the same reason `docs/OBSERVABILITY.md` keeps counts:
 * "why was this creator blocked last Tuesday" is a question someone will ask.
 *
 * ## Why the reason is a code
 *
 * It is shown to the creator. An operator's free text could contain another
 * creator's details, a customer email, or a Stripe id — the class of leak the
 * observability surface already refuses to carry.
 */

/** Reasons an operator may place. An unknown code is refused at read time. */
export const CREATOR_BLOCK_CODES = [
	"abuse_hold",
	"billing_hold",
	"compromised_credentials",
	"creator_requested",
] as const;

export type CreatorBlockCode = (typeof CREATOR_BLOCK_CODES)[number];

/** Shown when the stored code is missing or unrecognised. */
export const CREATOR_BLOCK_FALLBACK_CODE = "account_on_hold";

export type CreatorBlockState = {
	/** When the block was placed, or null when the creator is active. */
	blockedAt: Date | string | null;
	blockedCode?: string | null;
};

export function isCreatorBlocked(state: CreatorBlockState): boolean {
	return state.blockedAt !== null && state.blockedAt !== undefined;
}

/**
 * The code to show the creator, or `null` when the account is active.
 *
 * Returning `null` rather than a default keeps a caller from rendering a reason for
 * an account that is not blocked — the same guard the Plannerie side has, and the
 * reason both exist is that a stale code beside a cleared timestamp *looks* fine in
 * a database browser and is wrong in the product.
 */
export function displayableBlockCode(state: CreatorBlockState): string | null {
	if (!isCreatorBlocked(state)) return null;
	const code = state.blockedCode;
	if (
		typeof code === "string" &&
		(CREATOR_BLOCK_CODES as readonly string[]).includes(code)
	) {
		return code;
	}
	return CREATOR_BLOCK_FALLBACK_CODE;
}

/**
 * Should this operation be refused for the creator?
 *
 * Deliberately **not** applied to the signed Stripe webhook. That distinction is the
 * whole reason this is a function rather than a blanket middleware: a blocked
 * creator's already-paid money still has to be recorded, and refusing the webhook
 * would strand a customer's credit behind a hold intended for abuse. Reads are not
 * blocked either — a creator under review may need to see their own history, and a
 * read spends nothing.
 */
export function blockReason(
	state: CreatorBlockState,
): "creator_blocked" | null {
	return isCreatorBlocked(state) ? "creator_blocked" : null;
}

/** HTTP status for a refused request. 403, not 404: the account exists. */
export const CREATOR_BLOCKED_STATUS = 403;

/** Stable code branchable by a caller. */
export const CREATOR_BLOCKED_CODE = "creator_blocked";
