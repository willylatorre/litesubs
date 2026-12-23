"use client";

import { ArrowRight } from "lucide-react";
import Link from "next/link";
import { Callout } from "@/components/docs/callout";
import { CodeBlock } from "@/components/docs/code-block";
import { type DocSection, DocsNav } from "@/components/docs/docs-nav";
import { McpInstall } from "@/components/docs/mcp-install";
import { Button } from "@/components/ui/button";
import { getAppUrl } from "@/lib/app-url";
import { mcpResource } from "@/lib/mcp-config";

const endpoints = [
	["GET / POST", "/api/v1/plans", "Read or create plans"],
	["GET / PATCH", "/api/v1/plans/:id", "Read or update a plan"],
	["POST", "/api/v1/plans/:id/publish", "Publish the draft offer"],
	["POST", "/api/v1/plans/:id/unpublish", "Stop new sales"],
	["GET", "/api/v1/customers", "Read enrolled customers"],
	["GET", "/api/v1/customers/:id", "Read a customer's per-plan balances"],
	["POST", "/api/v1/enrollments", "Enroll or invite a customer"],
	["POST", "/api/v1/checkouts", "Start a headless prepaid-pack checkout"],
	["POST", "/api/v1/credits/grant", "Grant credits"],
	["POST", "/api/v1/credits/consume", "Consume credits with a machine key"],
	["GET", "/api/v1/transactions", "Read transaction history"],
	["GET / POST", "/api/v1/invites", "Read or create invites"],
	["GET / POST", "/api/v1/webhooks", "List or create your webhook endpoints"],
	["PATCH / DELETE", "/api/v1/webhooks/:id", "Update or delete an endpoint"],
	["POST", "/api/v1/webhooks/:id/test", "Send a test event"],
	["GET", "/api/v1/deliveries", "Read delivery history"],
	["POST", "/api/v1/deliveries/:id/retry", "Retry a failed delivery"],
];

const sections: DocSection[] = [
	{ id: "quickstart", title: "Quickstart" },
	{ id: "mcp", title: "Connect an AI assistant" },
	{ id: "authentication", title: "Authentication" },
	{ id: "api", title: "REST API" },
	{ id: "credits", title: "Credits and retries" },
	{ id: "enrollment", title: "Enrollment" },
];

function Section({
	id,
	title,
	children,
}: {
	id: string;
	title: string;
	children: React.ReactNode;
}) {
	return (
		<section id={id} className="scroll-mt-24 space-y-4">
			<h2 className="text-xl font-semibold tracking-tight">{title}</h2>
			<div className="space-y-4 text-sm leading-relaxed text-foreground/90">
				{children}
			</div>
		</section>
	);
}

export function IntegrationDocs({ embedded = false }: { embedded?: boolean }) {
	const base = getAppUrl();

	return (
		<div className="grid gap-10 lg:grid-cols-[13rem_minmax(0,1fr)] lg:gap-16">
			<div className="lg:sticky lg:top-24 lg:self-start">
				<p className="mb-3 hidden text-[11px] font-semibold uppercase tracking-wider text-muted-foreground lg:block">
					On this page
				</p>
				<DocsNav sections={sections} />
				{!embedded && (
					<div className="mt-6 hidden border-t pt-4 lg:block">
						<Link
							href="/dashboard/developers/api-keys"
							className="group inline-flex items-center gap-1.5 text-sm font-medium text-foreground underline-offset-4 hover:underline"
						>
							Manage API tokens
							<ArrowRight className="size-3.5 transition-transform group-hover:translate-x-0.5" />
						</Link>
					</div>
				)}
			</div>

			<div className="min-w-0 space-y-14">
				<Section id="quickstart" title="Quickstart">
					<p className="text-muted-foreground">
						Three steps take you from an empty account to credits being consumed
						by your own app. Each step is useful on its own.
					</p>

					<ol className="grid gap-3">
						{[
							{
								title: "Create a plan",
								body: "A plan is a bundle of credits at a price: “Algebra Tutoring, 10 credits, $100”. It starts as a draft until you connect Stripe and publish.",
								href: "/dashboard/plans",
								cta: "Create a plan",
							},
							{
								title: "Enroll a customer",
								body: "Send a checkout link or grant complimentary credits. The balance belongs to that customer and that plan.",
								href: "/dashboard/customers",
								cta: "See customers",
							},
							{
								title: "Consume a credit",
								body: "Call the consume endpoint with a machine key whenever the customer uses the service.",
								href: "/dashboard/developers/api-keys",
								cta: "Generate a key",
							},
						].map((step, index) => (
							<li
								key={step.title}
								className="flex gap-4 rounded-xl border bg-card p-4"
							>
								<span className="flex size-7 shrink-0 items-center justify-center rounded-full bg-primary/10 text-xs font-semibold text-primary">
									{index + 1}
								</span>
								<div className="space-y-1.5">
									<p className="font-medium">{step.title}</p>
									<p className="text-sm text-muted-foreground">{step.body}</p>
									<Link
										href={step.href}
										className="inline-flex items-center gap-1 text-sm font-medium underline underline-offset-4"
									>
										{step.cta}
										<ArrowRight className="size-3.5" />
									</Link>
								</div>
							</li>
						))}
					</ol>

					<Callout type="tip" title="Want to see it filled in first?">
						The dashboard can load a sample plan and a sample customer with a
						worked ledger. Remove them in one click when you are ready for your
						own data.{" "}
						<Link href="/dashboard" className="underline underline-offset-4">
							Open the dashboard
						</Link>
						.
					</Callout>
				</Section>

				<Section id="mcp" title="Connect an AI assistant">
					<p>
						liteSubs is a remote MCP server. Add this endpoint to a compatible
						client and your assistant can manage plans, enroll customers and
						grant credits for you:
					</p>
					<CodeBlock language="endpoint" code={mcpResource} />

					<p>
						Pick your client below. Each one is a few steps, and the browser
						sign-in is the only part you could call &ldquo;installation&rdquo;:
						the server is hosted, so nothing runs on your machine.
					</p>

					<McpInstall />

					<p>
						Example prompts:{" "}
						<q>Create an Algebra draft plan with 10 credits for $100.</q>{" "}
						<q>
							Enroll ana@example.com in Algebra and give me the payment link.
						</q>
					</p>

					<p>
						The server implements the stateless MCP 2026-07-28 profile with CIMD
						client identification. Legacy session-based and DCR-only clients are
						not currently supported; if your client cannot connect, check its
						protocol support.
					</p>

					<p>
						Creator tools: <code>list_plans</code>, <code>get_plan</code>,{" "}
						<code>create_plan</code>, <code>update_plan</code>,{" "}
						<code>publish_plan</code>, <code>unpublish_plan</code>,{" "}
						<code>list_customers</code>, <code>get_customer</code>,{" "}
						<code>enroll_customer</code>, <code>list_invites</code>,{" "}
						<code>create_invite</code>, <code>grant_credits</code>,{" "}
						<code>list_transactions</code>, <code>list_webhooks</code>,{" "}
						<code>create_webhook</code>, <code>update_webhook</code>,{" "}
						<code>delete_webhook</code>, <code>list_webhook_deliveries</code>,{" "}
						<code>retry_webhook_delivery</code>, and{" "}
						<code>send_test_webhook</code>. An API key sees whatever its minted
						scopes allow: a dashboard key starts at <code>credits:consume</code>{" "}
						and sees <code>consume_credits</code> alone, while a key minted with
						creator scopes sees those tools too. No refund, payout, or
						billing-charge tools are exposed. Scope failures return structured
						tool errors.
					</p>
					<p>
						Invites and webhooks work over MCP <em>and</em> REST, with the same
						rules: an invite&apos;s email is optional and only decides whose
						dashboard it appears in, and a signing secret is returned once at
						creation. Webhook tools need the <code>webhooks:manage</code> scope,
						which no mint path grants to an API key — a delegated key must not
						choose where a tenant&apos;s data is sent.
					</p>
				</Section>

				<Section id="authentication" title="Authentication">
					<p>
						<strong>Creator operations:</strong> use OAuth through your MCP
						client. The scopes are <code>plans:read</code>,{" "}
						<code>plans:write</code>, <code>customers:read</code>,{" "}
						<code>customers:write</code>, <code>billing:read</code>, and{" "}
						<code>webhooks:manage</code>. An OAuth access token can also call
						REST endpoints with <code>Authorization: Bearer &lt;token&gt;</code>
						.
					</p>
					<p>
						<strong>Machine callers:</strong> generate an API key and send it in
						the <code>x-api-key</code> header. A key holds the scopes it was
						minted with: dashboard keys start at consumption only, and a key
						minted with creator scopes can manage plans and customers through
						the same authorization every other transport uses. Nothing a caller
						sends can widen its own reach. Keep keys on your backend, never in
						public frontend code.
					</p>
					<Button asChild variant="outline" size="sm">
						<Link href="/dashboard/developers/api-keys">
							Generate an API token
						</Link>
					</Button>
					<CodeBlock
						language="http"
						code={`Authorization: Bearer <oauth token>   # creator operations
x-api-key: <api key>                  # scopes the key was minted with`}
					/>
					<p>
						Tokens are shown once when generated. Save them securely; revoke and
						replace a lost or exposed token. Token expiration and rate limits
						are enforced on verification.
					</p>
				</Section>

				<Section id="api" title="REST API">
					<p>
						Base URL: <code>{base}</code>. Send JSON bodies with{" "}
						<code>Content-Type: application/json</code>. List routes accept{" "}
						<code>limit</code> (1–100, default 50) and <code>offset</code>.
					</p>
					<div className="overflow-x-auto rounded-xl border">
						<table className="w-full text-left text-sm">
							<caption className="sr-only">REST API endpoints</caption>
							<thead className="bg-muted/50">
								<tr>
									<th scope="col" className="px-4 py-2.5 font-medium">
										Method
									</th>
									<th scope="col" className="px-4 py-2.5 font-medium">
										Path
									</th>
									<th scope="col" className="px-4 py-2.5 font-medium">
										Purpose
									</th>
								</tr>
							</thead>
							<tbody>
								{endpoints.map(([method, path, purpose]) => (
									<tr key={path} className="border-t">
										<td className="whitespace-nowrap px-4 py-2.5 font-mono text-[12px] text-muted-foreground">
											{method}
										</td>
										<td className="whitespace-nowrap px-4 py-2.5">
											<code className="text-[12.5px]">{path}</code>
										</td>
										<td className="px-4 py-2.5 text-muted-foreground">
											{purpose}
										</td>
									</tr>
								))}
							</tbody>
						</table>
					</div>

					<p>
						Plan creation takes{" "}
						<code>
							{
								'{"name":"Algebra","terms":{"billingMode":"one_time","currency":"usd","price":100,"credits":10}}'
							}
						</code>
						. Input prices are in major units ($100); returned prices are in
						minor units (10000 cents). Currencies: USD and EUR.
					</p>
					<p>
						A new plan is a <strong>draft</strong>: visible and editable, but
						not purchasable and not enrollable. Publishing provisions it on the
						creator&apos;s Stripe account; until then enrollment, invites, and
						consumption return <code>PLAN_NOT_PUBLISHED</code>. Monthly plans
						use <code>billingMode: "recurring"</code> with{" "}
						<code>interval: "month"</code>; yearly offers are not supported yet.
					</p>
					<CodeBlock
						language="curl · publish the offer"
						code={`curl -X POST '${base}/api/v1/plans/<plan id>/publish' \\
  -H 'Authorization: Bearer <oauth token>'

# Later, stop new sales (existing customers keep their credits)
curl -X POST '${base}/api/v1/plans/<plan id>/unpublish' \\
  -H 'Authorization: Bearer <oauth token>'`}
					/>
					<p>
						Publishing needs a payment-ready Stripe account and creates the
						Product/Price on that creator account. Publishing new terms
						supersedes the previous version, so existing customers keep exactly
						what they bought.
					</p>
					<CodeBlock
						language="curl · create a plan"
						code={`curl -X POST '${base}/api/v1/plans' \\
  -H 'Authorization: Bearer <oauth token>' \\
  -H 'Content-Type: application/json' \\
  -d '{"name":"Algebra","terms":{"billingMode":"one_time","currency":"usd","price":100,"credits":10}}'`}
					/>
					<p>
						Errors return <code>error</code>, <code>code</code>, and optional{" "}
						<code>details</code> or <code>fieldErrors</code>. Expect 400 for
						invalid input, 401 for failed authentication, 403 for missing
						access, 404 for missing resources, and 409 for ambiguous identifiers
						or credit conflicts.
					</p>
				</Section>

				<Section id="credits" title="Credits and retries">
					<p>
						Balances belong to a customer and a specific plan, not a shared
						wallet. Use exact names, emails, or IDs; ambiguous names require an
						explicit ID. Credits cannot go negative.
					</p>
					<CodeBlock
						language="curl · consume one credit"
						code={`curl -X POST '${base}/api/v1/credits/consume' \\
  -H 'x-api-key: <your token>' \\
  -H 'Content-Type: application/json' \\
  -d '{"customer":"ana@example.com","plan":"Algebra","amount":1,"reason":"Service completed","idempotency_key":"delivery_8812"}'`}
					/>
					<p>
						A stable <code>idempotency_key</code> is required for consumption.
						Reuse it when retrying the same event: the original receipt is
						returned without another debit. A different payload using the same
						key returns a conflict. Grants accept an optional key.
					</p>
					<p>
						<code>reason</code> is required and visible in the customer ledger.
						Set <code>dry_run: true</code> to preview a before/after balance
						without writing or reserving a key. Receipts contain{" "}
						<code>transactionId</code>, <code>before</code>, <code>after</code>,{" "}
						<code>dryRun</code>, and <code>replayed</code>.
					</p>
					<CodeBlock
						language="json · response"
						code={`{
  "transactionId": "f2c1…",
  "before": 10,
  "after": 9,
  "dryRun": false,
  "replayed": false
}`}
					/>
					<Callout type="warning" title="Retry safety">
						Generate the key from the event that caused the debit (an order ID,
						a message ID), not from a timestamp. A new key for the same event
						charges the customer twice.
					</Callout>
				</Section>

				<Section id="enrollment" title="Enrollment">
					<p>
						Send{" "}
						<code>
							{
								'{"customer":"ana@example.com","plan":"Algebra","mode":"invoice"}'
							}
						</code>{" "}
						to <code>/api/v1/enrollments</code>, or use{" "}
						<code>enroll_customer</code> in MCP. Invoice mode is the default; it
						returns a checkout link and grants credits only after payment.
					</p>
					<CodeBlock
						language="curl · enroll a customer"
						code={`curl -X POST '${base}/api/v1/enrollments' \\
  -H 'Authorization: Bearer <oauth token>' \\
  -H 'Content-Type: application/json' \\
  -d '{"customer":"ana@example.com","plan":"Algebra","mode":"invoice"}'`}
					/>
					<p>
						For complimentary access, set <code>mode: "comp"</code> and provide
						a reason. An existing enrollment cannot be comped again; use a
						separate credit grant. Complimentary credits on a monthly plan
						expire with the current paid period, and require{" "}
						<code>expires_at</code> when no period is paid yet.
					</p>
					<p>
						If the customer has no account, the result is <code>invited</code>{" "}
						with an expiring claim link. Complimentary credits are granted once
						on claim. <strong>No email is sent.</strong> Forward the returned
						invitation or payment link yourself.
					</p>
				</Section>
			</div>
		</div>
	);
}
