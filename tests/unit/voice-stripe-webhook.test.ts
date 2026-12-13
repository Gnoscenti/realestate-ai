import { randomUUID } from "node:crypto";
import Stripe from "stripe";
import { describe, expect, it, vi } from "vitest";
import { getSql } from "../../src/lib/db";
import { ensurePersonalWorkspace } from "../../src/lib/workspaces/repository.server";
import type {
  StripeClientLike,
  StripeEventLike,
  VoiceStripeConfig,
} from "../../src/lib/voice/billing.server";
import { receiveStripeWebhook } from "../../src/routes/api/webhooks/stripe";

const config: VoiceStripeConfig = {
  secretKey: "sk_test_voice",
  webhookSecret: "whsec_voice",
  priceId: "price_voice_monthly_23",
  expectedLivemode: false,
};

function stripeWithVerifier(
  verifier: StripeClientLike["webhooks"]["constructEvent"],
): StripeClientLike {
  return {
    webhooks: { constructEvent: verifier },
  } as unknown as StripeClientLike;
}

describe("Stripe voice webhook HTTP boundary", () => {
  it("applies one paid-invoice receipt and entitlement across signed HTTP replays", async () => {
    const sql = await getSql();
    const fixtureId = randomUUID().replaceAll("-", "");
    const userId = `voice-invoice-${fixtureId}`;
    const workspace = await ensurePersonalWorkspace(userId, sql);
    const invoiceId = `in_${fixtureId}`;
    const subscriptionId = `sub_${fixtureId}`;
    const customerId = `cus_${fixtureId}`;
    const eventId = `evt_${fixtureId}`;
    const periodStart = Math.floor(Date.now() / 1000) - 60;
    const periodEnd = periodStart + 30 * 86_400;
    const sdk = new Stripe(config.secretKey);
    const stripe = {
      webhooks: sdk.webhooks as unknown as StripeClientLike["webhooks"],
      prices: { retrieve: vi.fn().mockResolvedValue({
        id: config.priceId, active: true, livemode: false, currency: "usd",
        type: "recurring", unit_amount: 2_300, billing_scheme: "per_unit",
        recurring: { interval: "month", interval_count: 1, usage_type: "licensed" },
      }) },
      invoices: { listLineItems: vi.fn(), retrieve: vi.fn().mockResolvedValue({
        id: invoiceId, status: "paid", customer: customerId,
        parent: { type: "subscription_details", subscription_details: { subscription: subscriptionId } },
      }) },
      subscriptions: { retrieve: vi.fn().mockResolvedValue({
        id: subscriptionId, customer: customerId, status: "active",
        metadata: { product: "voice_assistant", workspace_id: workspace.id, user_id: userId },
        items: { data: [{ price: config.priceId, quantity: 1, current_period_start: periodStart, current_period_end: periodEnd }] },
      }) },
      checkout: { sessions: { create: vi.fn() } },
      billingPortal: { sessions: { create: vi.fn() } },
    } satisfies StripeClientLike;
    const raw = JSON.stringify({
      id: eventId, type: "invoice.paid", created: periodStart, livemode: false,
      data: { object: { id: invoiceId } },
    });
    const signature = sdk.webhooks.generateTestHeaderString({ payload: raw, secret: config.webhookSecret });
    const receive = (body: string) => receiveStripeWebhook(
      new Request("https://app.example/api/webhooks/stripe", {
        method: "POST",
        headers: { "stripe-signature": signature },
        body,
      }),
      { config, stripe },
    );
    const readReceipt = () => sql.query(
      `select r.event_type, r.object_id, r.workspace_id, r.outcome_code, r.policy_reconciliation_state,
              e.status, e.stripe_customer_id, e.stripe_subscription_id, e.stripe_price_id,
              e.included_units, e.overage_authorized, e.billing_verified_at,
              extract(epoch from e.current_period_start)::double precision as period_start,
              extract(epoch from e.current_period_end)::double precision as period_end
         from voice_stripe_events r
         join workspace_entitlements e on e.workspace_id = r.workspace_id and e.billing_event_id = r.event_id
        where r.event_id = $1 and e.product = 'voice_assistant'`,
      [eventId],
    );

    expect((await receive(raw + " ")).status).toBe(400);
    expect(stripe.invoices.retrieve).not.toHaveBeenCalled();
    expect((await receive(raw)).status).toBe(204);
    expect(stripe.prices.retrieve).toHaveBeenCalledWith(config.priceId);
    expect(stripe.invoices.retrieve).toHaveBeenCalledWith(invoiceId);
    expect(stripe.subscriptions.retrieve).toHaveBeenCalledWith(subscriptionId);
    const first = await readReceipt();
    expect(first).toEqual([{
      event_type: "invoice.paid", object_id: invoiceId, workspace_id: workspace.id,
      outcome_code: "ENTITLEMENT_SYNCED", policy_reconciliation_state: "completed",
      status: "active", stripe_customer_id: customerId, stripe_subscription_id: subscriptionId,
      stripe_price_id: config.priceId, included_units: 12_000, overage_authorized: false,
      billing_verified_at: expect.anything(), period_start: periodStart, period_end: periodEnd,
    }]);
    expect((await receive(raw)).status).toBe(204);
    expect(await readReceipt()).toEqual(first);
  });

  it("verifies the exact raw body before acknowledging and deduplicates replay", async () => {
    const raw = '{"id":"payload","nested":{"spacing":true}}\n';
    const stripeEvent: StripeEventLike = {
      id: `evt_${randomUUID().replaceAll("-", "")}`,
      type: "checkout.session.completed",
      created: 1_787_000_100,
      livemode: false,
      data: { object: { id: "cs_test_voice" } },
    };
    const constructEvent = vi.fn(
      (body: string | Buffer, signature: string, secret: string) => {
        expect(body).toBe(raw);
        expect(signature).toBe("t=1,v1=test");
        expect(secret).toBe(config.webhookSecret);
        return stripeEvent;
      },
    );
    const stripe = stripeWithVerifier(constructEvent);
    const makeRequest = () =>
      new Request("https://cloud-realtor.grok.me/api/webhooks/stripe", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "stripe-signature": "t=1,v1=test",
        },
        body: raw,
      });

    const first = await receiveStripeWebhook(makeRequest(), { config, stripe });
    const replay = await receiveStripeWebhook(makeRequest(), { config, stripe });
    expect(first.status).toBe(204);
    expect(replay.status).toBe(204);
    expect(constructEvent).toHaveBeenCalledTimes(2);
  });

  it("rejects a missing or invalid signature before any event write", async () => {
    const unusedVerifier = vi.fn(
      (): StripeEventLike => ({
        id: "evt_unused",
        type: "unused",
        created: 0,
        livemode: false,
        data: { object: {} },
      }),
    );
    const missing = await receiveStripeWebhook(
      new Request("https://cloud-realtor.grok.me/api/webhooks/stripe", {
        method: "POST",
        body: "{}",
      }),
      {
        config,
        stripe: stripeWithVerifier(unusedVerifier),
      },
    );
    expect(missing.status).toBe(400);

    const invalid = await receiveStripeWebhook(
      new Request("https://cloud-realtor.grok.me/api/webhooks/stripe", {
        method: "POST",
        headers: { "stripe-signature": "bad" },
        body: "{}",
      }),
      {
        config,
        stripe: stripeWithVerifier(
          vi.fn(() => {
            throw new Error("signature mismatch");
          }),
        ),
      },
    );
    expect(invalid.status).toBe(400);
  });

  it("rejects an oversized declared payload without reading it", async () => {
    const verifier = vi.fn(
      (): StripeEventLike => ({
        id: "evt_unused",
        type: "unused",
        created: 0,
        livemode: false,
        data: { object: {} },
      }),
    );
    const response = await receiveStripeWebhook(
      new Request("https://cloud-realtor.grok.me/api/webhooks/stripe", {
        method: "POST",
        headers: {
          "content-length": "1000001",
          "stripe-signature": "test",
        },
        body: "{}",
      }),
      { config, stripe: stripeWithVerifier(verifier) },
    );
    expect(response.status).toBe(413);
    expect(verifier).not.toHaveBeenCalled();
  });
});
