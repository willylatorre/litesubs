import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { and, eq } from "drizzle-orm";
import { db } from "@/app/db";
import {
	planVersions,
	user,
	webhookDeliveries,
	webhookEndpoints,
} from "@/app/db/schema";
import { enrollCustomer } from "@/lib/services/enroll";
import { createPlan } from "@/lib/services/plans";
import { type Principal, sessionPrincipal } from "@/lib/services/principal";
import {
	createEndpoint,
	emitWebhookEvent,
	redeliverEvent,
	retryDelivery,
	rotateEndpointSecret,
	SECRET_ROTATION_OVERLAP_MS,
	verifySignature,
} from "@/lib/services/webhooks";
import { grantTestPremium } from "@/lib/test-premium";
import { WEBHOOK_ENVELOPE_SCHEMA_VERSION } from "@/lib/webhook-events";

type Received = {
	body: string;
	headers: Record<string, string | string[] | undefined>;
};

/** The most recent request a receiver saw; fails the test if it saw none. */
function lastReceived(
	receiver: { received: Received[] },
	what: string,
): Received {
	const entry = receiver.received.at(-1);
	assert.ok(entry, `expected a delivery: ${what}`);
	return entry;
}

/** The first request a receiver saw; fails the test if it saw none. */
function firstReceived(
	receiver: { received: Received[] },
	what: string,
): Received {
	const entry = receiver.received[0];
	assert.ok(entry, `expected a delivery: ${what}`);
	return entry;
}

/**
 * T071/LS007: the proof cases the acceptance names and the existing webhooks
 * suite did not cover — envelope version, secret rotation with a bounded
 * overlap, and event replay. Same pattern as `lib/webhooks.integration.test.ts`:
 * real service, real database, real HTTP receiver on loopback.
 *
 * Opt-in: set MCP_TEST_DATABASE_URL to a disposable PostgreSQL database.
 */
test("webhook events are versioned, rotatable, and replayable", {
	skip: !process.env.MCP_TEST_DATABASE_URL,
}, async (t) => {
	assert.equal(process.env.DATABASE_URL, process.env.MCP_TEST_DATABASE_URL);

	async function receiver(status: () => number = () => 200): Promise<{
		url: string;
		received: Received[];
		close: () => Promise<void>;
	}> {
		const received: Received[] = [];
		const server: Server = createServer((request, response) => {
			const chunks: Buffer[] = [];
			request.on("data", (chunk: Buffer) => chunks.push(chunk));
			request.on("end", () => {
				received.push({
					body: Buffer.concat(chunks).toString("utf8"),
					headers: request.headers as Record<string, string>,
				});
				response.writeHead(status(), { "Content-Type": "application/json" });
				response.end("{}");
			});
		});
		await new Promise<void>((resolve) =>
			server.listen(0, "127.0.0.1", resolve),
		);
		const { port } = server.address() as AddressInfo;
		return {
			url: `http://127.0.0.1:${port}/hook`,
			received,
			close: () =>
				new Promise<void>((resolve, reject) =>
					server.close((error) => (error ? reject(error) : resolve())),
				),
		};
	}

	const creatorId = crypto.randomUUID();
	const otherCreatorId = crypto.randomUUID();
	const studentId = crypto.randomUUID();
	const studentEmail = `${studentId}@example.test`;
	await db.insert(user).values([
		{
			id: creatorId,
			name: "Event creator",
			email: `${creatorId}@example.test`,
		},
		{
			id: otherCreatorId,
			name: "Other",
			email: `${otherCreatorId}@example.test`,
		},
		{ id: studentId, name: "Student", email: studentEmail },
	]);
	await grantTestPremium(creatorId);
	const creator: Principal = sessionPrincipal(creatorId);
	const other: Principal = sessionPrincipal(otherCreatorId);

	// A funded enrollment so a credits.changed emission has a real balance.
	const plan = await createPlan(creator, {
		name: "Event proof plan",
		terms: {
			billingMode: "one_time",
			currency: "usd",
			price: 10,
			credits: 5,
		},
	});
	await db
		.update(planVersions)
		.set({ status: "published", publishedAt: new Date() })
		.where(
			and(eq(planVersions.planId, plan.id), eq(planVersions.status, "draft")),
		);
	await enrollCustomer(creator, {
		plan: plan.id,
		customer: studentEmail,
		mode: "comp",
		reason: "Seed",
	});

	let primary: Awaited<ReturnType<typeof receiver>> | undefined;
	let secondary: Awaited<ReturnType<typeof receiver>> | undefined;
	try {
		primary = await receiver();
		// Narrowed once: every case below runs against this receiver, and the
		// non-null assertions Biome flags are all reads of it.
		const sink = primary;
		const endpoint = await createEndpoint(creator, {
			name: "Primary",
			url: primary.url,
			events: ["credits.changed"],
		});

		const emit = () =>
			emitWebhookEvent({
				creatorId,
				type: "credits.changed",
				data: {
					creatorId,
					customerId: studentId,
					planId: plan.id,
					transactionId: null,
					amount: -1,
					balance: 4,
					amountMoney: null,
					currency: null,
				},
			});

		await t.test("emitted envelopes carry schemaVersion 1", async () => {
			const result = await emit();
			assert.equal(result.delivered, 1);
			assert.equal(sink.received.length, 1);
			const envelope = JSON.parse(
				firstReceived(sink, "envelope case").body,
			) as {
				schemaVersion?: string;
				id?: string;
			};
			assert.equal(
				envelope.schemaVersion,
				WEBHOOK_ENVELOPE_SCHEMA_VERSION,
				"the envelope must state its schema version",
			);
			assert.equal(envelope.schemaVersion, "1");
			assert.ok(envelope.id, "the envelope must carry its stable event id");
		});

		await t.test(
			"rotation: the new secret verifies, the old one verifies only inside the overlap",
			async () => {
				const [row] = await db
					.select({
						signingSecret: webhookEndpoints.signingSecret,
						previousSigningSecret: webhookEndpoints.previousSigningSecret,
						previousSecretExpiresAt: webhookEndpoints.previousSecretExpiresAt,
					})
					.from(webhookEndpoints)
					.where(eq(webhookEndpoints.id, endpoint.id))
					.limit(1);
				assert.ok(row);
				assert.equal(
					row.previousSigningSecret,
					null,
					"no rotation has happened yet",
				);

				const rotated = await rotateEndpointSecret(creator, endpoint.id);
				assert.ok(
					rotated.signingSecret.startsWith("whsec_"),
					"the new secret is returned once, in full",
				);
				assert.ok(rotated.overlapEndsAt instanceof Date);

				const [after] = await db
					.select({
						signingSecret: webhookEndpoints.signingSecret,
						previousSigningSecret: webhookEndpoints.previousSigningSecret,
						previousSecretExpiresAt: webhookEndpoints.previousSecretExpiresAt,
					})
					.from(webhookEndpoints)
					.where(eq(webhookEndpoints.id, endpoint.id))
					.limit(1);
				assert.ok(after);
				assert.equal(after.signingSecret, rotated.signingSecret);
				assert.notEqual(after.previousSigningSecret, rotated.signingSecret);
				assert.ok(
					after.previousSigningSecret,
					"the old secret is kept for the overlap",
				);
				const oldSecret = after.previousSigningSecret;
				const overlapEnd = after.previousSecretExpiresAt?.getTime() ?? 0;
				assert.ok(
					Math.abs(overlapEnd - (Date.now() + SECRET_ROTATION_OVERLAP_MS)) <
						60_000,
					"the overlap is bounded, not open-ended",
				);

				// A delivery signed during the overlap carries both signatures.
				const beforeCount = sink.received.length;
				await emit();
				assert.equal(sink.received.length, beforeCount + 1);
				const overlapDelivery = lastReceived(sink, "overlap delivery");
				const signature = overlapDelivery.headers["x-litesubs-signature"];
				assert.ok(typeof signature === "string");
				const body = overlapDelivery.body;
				const timestamp = Number(
					overlapDelivery.headers["x-litesubs-timestamp"],
				);
				// The new secret verifies on its own…
				assert.ok(
					verifySignature({
						secret: rotated.signingSecret,
						timestamp,
						body,
						signature,
					}),
					"the new secret must verify",
				);
				// …and so does the old one, inside the overlap…
				assert.ok(
					verifySignature({
						secret: [rotated.signingSecret, oldSecret],
						timestamp,
						body,
						signature,
					}),
					"the overlap must verify for a receiver that has not redeployed",
				);
				// …but a stranger's secret never does.
				assert.ok(
					!verifySignature({
						secret: "whsec_not_the_endpoints_secret",
						timestamp,
						body,
						signature,
					}),
					"an unrelated secret must not verify",
				);

				// The bound that matters: once the overlap has expired, a delivery
				// is signed with the new secret alone, so the old one no longer
				// verifies. Backdate the expiry rather than sleeping — the check
				// is `previousSecretExpiresAt > now`, and this proves the guard,
				// not the clock.
				await db
					.update(webhookEndpoints)
					.set({ previousSecretExpiresAt: new Date(Date.now() - 1000) })
					.where(eq(webhookEndpoints.id, endpoint.id));
				const afterExpiryCount = sink.received.length;
				await emit();
				assert.equal(sink.received.length, afterExpiryCount + 1);
				const expiredDelivery = lastReceived(sink, "post-overlap delivery");
				const expiredSignature =
					expiredDelivery.headers["x-litesubs-signature"];
				assert.ok(typeof expiredSignature === "string");
				const expiredBody = expiredDelivery.body;
				const expiredTimestamp = Number(
					expiredDelivery.headers["x-litesubs-timestamp"],
				);
				assert.ok(
					!verifySignature({
						secret: oldSecret,
						timestamp: expiredTimestamp,
						body: expiredBody,
						signature: expiredSignature,
					}),
					"after the overlap the old secret alone must not verify",
				);
				assert.ok(
					verifySignature({
						secret: rotated.signingSecret,
						timestamp: expiredTimestamp,
						body: expiredBody,
						signature: expiredSignature,
					}),
					"the new secret still verifies after the overlap",
				);
			},
		);

		await t.test(
			"rotation is creator-scoped: another creator cannot rotate it",
			async () => {
				await assert.rejects(
					() => rotateEndpointSecret(other, endpoint.id),
					(error: unknown) =>
						error instanceof Error &&
						"code" in error &&
						(error as { code: string }).code === "NOT_FOUND",
				);
			},
		);

		await t.test(
			"replay: a recorded event re-delivers to a second endpoint with the same bytes and id",
			async () => {
				secondary = await receiver();
				const second = await createEndpoint(creator, {
					name: "Secondary",
					url: secondary.url,
					events: ["credits.changed"],
				});
				// The event recorded by the previous case.
				const [recorded] = await db
					.select({ eventId: webhookDeliveries.eventId })
					.from(webhookDeliveries)
					.where(eq(webhookDeliveries.creatorId, creatorId))
					.limit(1);
				assert.ok(recorded);

				const result = await redeliverEvent(
					creator,
					recorded.eventId,
					second.id,
				);
				assert.equal(result.alreadyDelivered, false);
				assert.equal(result.delivered, 1);
				assert.equal(secondary.received.length, 1);
				// Same bytes and same event id as the *recorded* delivery — the
				// replay reuses the stored payload verbatim, so a receiver that
				// dedupes on the id sees the same event, not a new one.
				const [originalDelivery] = await db
					.select({ payload: webhookDeliveries.payload })
					.from(webhookDeliveries)
					.where(
						and(
							eq(webhookDeliveries.eventId, recorded.eventId),
							eq(webhookDeliveries.endpointId, endpoint.id),
						),
					)
					.limit(1);
				assert.ok(originalDelivery);
				assert.equal(
					firstReceived(secondary, "replay delivery").body,
					originalDelivery.payload,
				);
				assert.equal(
					firstReceived(secondary, "replay delivery").headers[
						"x-litesubs-event-id"
					],
					recorded.eventId,
				);

				// Replaying to the same endpoint is a no-op, not a second send.
				const again = await redeliverEvent(
					creator,
					recorded.eventId,
					second.id,
				);
				assert.equal(again.alreadyDelivered, true);
				assert.equal(secondary.received.length, 1);
			},
		);

		await t.test(
			"replay is scoped: another creator's endpoint cannot receive it, and an unsubscribed type is refused",
			async () => {
				const [recorded] = await db
					.select({ eventId: webhookDeliveries.eventId })
					.from(webhookDeliveries)
					.where(eq(webhookDeliveries.creatorId, creatorId))
					.limit(1);
				assert.ok(recorded);
				// The other creator has no endpoint at all: NOT_FOUND, not a leak.
				await assert.rejects(
					() => redeliverEvent(other, recorded.eventId, endpoint.id),
					(error: unknown) =>
						error instanceof Error &&
						"code" in error &&
						(error as { code: string }).code === "NOT_FOUND",
				);
				// A subscribed-endpoint check: an endpoint listening only to
				// purchase.completed refuses a credits.changed replay.
				const wrongType = await receiver();
				const mismatched = await createEndpoint(creator, {
					name: "Wrong type",
					url: wrongType.url,
					events: ["purchase.completed"],
				});
				await assert.rejects(
					() => redeliverEvent(creator, recorded.eventId, mismatched.id),
					(error: unknown) =>
						error instanceof Error &&
						"code" in error &&
						(error as { code: string }).code === "EVENT_NOT_SUBSCRIBED",
				);
				await wrongType.close();
			},
		);

		await t.test(
			"a recorded-but-unsent delivery retries with the original bytes (crash analog)",
			async () => {
				// Simulate the crash window: a delivery row exists (the business
				// write committed) but was never sent. Retry must deliver the
				// stored bytes verbatim, exactly once.
				let status = 500;
				const flaky = await receiver(() => status);
				const failing = await createEndpoint(creator, {
					name: "Flaky replay",
					url: flaky.url,
					events: ["credits.changed"],
				});
				const [recorded] = await db
					.select({
						id: webhookDeliveries.id,
						eventId: webhookDeliveries.eventId,
						payload: webhookDeliveries.payload,
					})
					.from(webhookDeliveries)
					.where(eq(webhookDeliveries.creatorId, creatorId))
					.limit(1);
				assert.ok(recorded);
				// Point a fresh delivery row at the flaky receiver without sending.
				await db.insert(webhookDeliveries).values({
					endpointId: failing.id,
					creatorId,
					eventId: `${recorded.eventId}-crash-analog`,
					eventType: "credits.changed",
					payload: recorded.payload,
					status: "pending",
				});
				const [pending] = await db
					.select({ id: webhookDeliveries.id })
					.from(webhookDeliveries)
					.where(
						and(
							eq(webhookDeliveries.endpointId, failing.id),
							eq(webhookDeliveries.eventId, `${recorded.eventId}-crash-analog`),
						),
					)
					.limit(1);
				assert.ok(pending);
				const failed = await retryDelivery(creator, pending.id);
				assert.equal(failed.succeeded, false, "the receiver is still failing");
				assert.equal(flaky.received.length, 1);
				assert.equal(
					firstReceived(flaky, "first flaky delivery").body,
					recorded.payload,
					"the retry must send the stored bytes verbatim",
				);
				// Now the receiver heals; the same delivery succeeds on retry.
				status = 200;
				const healed = await retryDelivery(creator, pending.id);
				assert.equal(healed.succeeded, true);
				assert.equal(flaky.received.length, 2);
				const healedDelivery = flaky.received[1];
				assert.ok(healedDelivery, "the healed retry must have been received");
				assert.equal(healedDelivery.body, recorded.payload);
				await flaky.close();
			},
		);
	} finally {
		await primary?.close();
		await secondary?.close();
		for (const id of [creatorId, otherCreatorId, studentId])
			await db.delete(user).where(eq(user.id, id));
	}
});
