import { getAppUrl } from "@/lib/app-url";

/**
 * T133/LS021: the plain-text variant of the integration docs, for agents that
 * read markdown instead of rendered HTML.
 *
 * This is a **pointer document, not a second copy of the docs.** The rendered
 * page at /docs stays the single authored source; this route exists so an agent
 * that follows /llms.txt can reach the same material in a format it parses
 * directly, and so the HTML page can advertise the variant with
 * rel="alternate". Duplicating the content here would be the documentation-drift
 * failure the ticket's STOP condition names, so the route renders the section
 * inventory and links every section to its anchor on the HTML page.
 */

const SECTIONS: { id: string; title: string; blurb: string }[] = [
	{
		id: "quickstart",
		title: "Quickstart",
		blurb: "Create a plan, enroll a customer, consume a credit.",
	},
	{
		id: "mcp",
		title: "Connect an AI assistant",
		blurb: "Remote MCP endpoint, client configuration, install commands.",
	},
	{
		id: "authentication",
		title: "Authentication",
		blurb: "OAuth for creators, API keys for machine callers; scopes come from the stored credential.",
	},
	{
		id: "api",
		title: "REST API",
		blurb: "Endpoints, request bodies, error shapes. The versioned contract is the authority.",
	},
	{
		id: "credits",
		title: "Credits and retries",
		blurb: "Balances, idempotency keys, dry runs, receipts, expiry order.",
	},
	{
		id: "enrollment",
		title: "Enrollment",
		blurb: "Invoice checkout links, complimentary grants, invites, pay links.",
	},
];

export function GET() {
	const base = getAppUrl();
	const lines: string[] = [
		"# liteSubs integration docs (plain text)",
		"",
		"> This is the plain-text index of the integration documentation. The rendered",
		"> page is the authored source; every section links to its anchor there. It is",
		"> an index, not a copy: duplicating the content would drift.",
		"",
		`Rendered docs: ${base}/docs`,
		`Machine-readable index: ${base}/llms.txt`,
		`Versioned contract: ${base}/contract/openapi.json`,
		"",
		"## Sections",
		"",
	];
	for (const s of SECTIONS) {
		lines.push(
			`- [${s.title}](${base}/docs#${s.id}): ${s.blurb}`,
		);
	}
	lines.push(
		"",
		"---",
		// The pairing the HTML page advertises with rel="alternate"; stated
		// here too so an agent that arrives at the markdown first can walk
		// back to the rendered source (rel="describedby" in spirit).
		`Rendered source of these sections: ${base}/docs (rel=alternate)`,
		"",
	);
	return new Response(lines.join("\n"), {
		headers: {
			"Content-Type": "text/markdown; charset=utf-8",
			"Cache-Control": "public, max-age=3600, s-maxage=86400",
		},
	});
}