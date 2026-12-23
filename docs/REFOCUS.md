# Scope: subscriptions and credits only

Status: **implemented**; Premium billing uses `@better-auth/stripe`.

liteSubs is a focused commerce and credit platform. A creator prepares a plan —
a one-time pack or a monthly allowance — publishes immutable terms on their own
Stripe account, and customers spend credits through the dashboard, API, or MCP.
liteSubs owns the price, the credit grant, and the ledger; the lifecycle that
consumes credits belongs to the platform or application using them.

## Pricing model

| | Free | Premium — $5/month |
| --- | --- | --- |
| Published one-time packs | 2 | Unlimited |
| Monthly / recurring plans | No | Yes |
| API keys and webhooks | No | Yes |
| MCP (the assistant transport) | Yes | Yes |
| Stripe Connect onboarding | Yes | Yes |

Rates: no application fee on either tier. The creator keeps the whole sale
minus Stripe's own processing fee, on their own connected account. The platform
is paid for by a subscription, not by a cut of each sale.

MCP is on both tiers on purpose. It is a transport over the same services the
dashboard calls, so every capability behind it is gated exactly once, by the
tier. Gating the transport instead would sell *access to an interface* rather
than access to a feature. What Premium adds is the machine-facing capability:
`credits:consume` requires an API key, and webhooks are a paid feature.

Constraints that keep this honest:

- **The tier is enforced server-side.** A cap that only hides a button is not a
  cap. `createPlan` and plan editing consult the entitlement service before the
  insert, which is where the plan cap and the recurring switch are decided; API-key
  creation and webhook creation consult the same service. `publishPlan`
  deliberately does **not**, and that is the downgrade rule below: a creator who
  already holds a draft may still publish it after their tier lapses, because the
  cap governs how many plans you may *create*, not whether money already on offer
  may be taken. MCP is also not in that list, because it is a transport rather
  than a capability: it calls these same services, so it is gated by them instead
  of beside them.
- **Downgrading never deletes data.** Published packs beyond the free cap stay
  live and sellable, and existing monthly subscriptions keep renewing. Only
  **new** plan creation is refused, plus editing a plan *into* a recurring one.
  Taking a live offer away from a creator to enforce a pricing change would be
  removing money from their hands, so it is deliberately not done.
- **The premium subscription is on the platform's Stripe account**, not a
  connected account. It is the one charge in the product that is not a direct
  charge, and its webhook events are distinguished by the absence of
  `event.account`.

## Related

- `docs/PLATFORM-BILLING.md` — the creator's own $5/mo tier.
- `docs/INTEGRATION.md` — how any platform drives liteSubs: the enable flow,
  credential split, and customer provisioning.

## Non-goals

- Per-seat pricing, trials, proration policy, annual terms.
- A second money ledger anywhere.
- A native scheduling or calendar product.
