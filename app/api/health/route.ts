import { handleObservabilityRequest } from "@/lib/observability";
import { loadObservabilityReport } from "@/lib/services/observability";
import { sweepRateLimitEntries } from "@/lib/services/rate-limit";

export const runtime = "nodejs";

/**
 * Redacted operator health report.
 *
 * This is **not** a public liveness probe: it answers platform-wide questions
 * (stalled checkouts, uncredited invoices, duplicate grants, Connect accounts
 * Stripe will not sell on), so the report itself is the thing worth protecting.
 * There is no admin role in this application, and inventing one for a machine
 * caller would mean a new user table column, a new session claim, and a new way
 * to escalate — so the gate is a single shared secret supplied as
 * `Authorization: Bearer <OBSERVABILITY_SECRET>`, compared in constant time.
 *
 * An unset or short secret disables the endpoint (503) rather than opening it.
 * A wrong secret is a 401. Both are stable codes with generic messages.
 *
 * The one thing these two codes do disclose is that the endpoint exists but is
 * unconfigured; that is deliberate rather than an oversight, because it reaches
 * only a caller who already found the route, and the alternative — returning 401
 * for a server with no secret — makes a misconfiguration look like a bad
 * credential and sends an operator looking in the wrong place. Neither response
 * says anything about the secret itself.
 */
export async function GET(request: Request) {
	return handleObservabilityRequest({
		request,
		load: () => loadObservabilityReport(),
		/**
		 * T124 — age out rate-limit rows from this operator path.
		 *
		 * There is no scheduled worker in this repository (see
		 * `sweepRateLimitEntries`), so the sweep rides on the one periodic
		 * authenticated request an operator already makes. It is after the gate and
		 * after the report, and its failure never changes the response.
		 */
		sweep: () => sweepRateLimitEntries(),
	});
}
