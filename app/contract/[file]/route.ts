import { readFile } from "node:fs/promises";
import { join } from "node:path";

/**
 * T133/LS021: serve the pinned contract artifact at a stable public URL.
 *
 * The artifact is generated from `lib/contract.ts` by `scripts/emit-contract.mts`
 * and carries no tenant data by construction — it is schema metadata. Serving it
 * read-only is what makes the versioned contract discoverable from the site root,
 * which is the discovery gap this task closes; the Plannerie pin (T080) vendors the
 * same bytes, and this URL is the source they are verified against.
 *
 * Only the two files an integrator needs are exposed: the OpenAPI document and
 * its checksums. Fixtures stay in the repository (they are test data, not a
 * discovery surface).
 */

const ALLOWED = new Set(["openapi.json", "CHECKSUMS"]);

export async function GET(
	_request: Request,
	{ params }: { params: Promise<{ file: string }> },
) {
	const { file } = await params;
	if (!ALLOWED.has(file))
		return new Response("Not found", { status: 404 });

	let body: string;
	try {
		body = await readFile(join(process.cwd(), "contract", file), "utf8");
	} catch {
		return new Response("Not found", { status: 404 });
	}

	return new Response(body, {
		headers: {
			"Content-Type": "application/json; charset=utf-8",
			"Cache-Control": "public, max-age=3600, s-maxage=86400",
		},
	});
}