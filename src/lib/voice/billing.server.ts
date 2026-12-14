import { createHash } from "node:crypto";
import { getSql, type Sql } from "@/lib/db";
import { hasSoleVoiceOwner, requireSoloVoiceWorkspace } from "./repository.server";
import { getRetellWebhookApiKey, getVoiceEnvironment, getVoiceRecordingOrigin } from "./config.server";
import { isVoiceAlertingConfigured } from "./monitoring.server";
import { VOICE_BETA_ALLOWANCE_SECONDS } from "./policy.server";

export const VOICE_BILLING_PRODUCT = "voice_assistant" as const;
export const VOICE_MONTHLY_PRICE_CENTS = 2_300 as const;
export const VOICE_INCLUDED_MINUTES = 200 as const;
const VOICE_CURRENCY = "usd";

type Metadata = Record<string, string | undefined>;

export interface StripePriceLike {
  id: string;
  active: boolean;
  livemode: boolean;
  currency: string;
  type: string;
  unit_amount: number | null;
  billing_scheme?: string;
  product?: string | { active?: boolean; deleted?: boolean; livemode?: boolean } | null;
  recurring: {
    interval: string;
    interval_count: number;
    usage_type?: string;
  } | null;
}

interface StripeCheckoutSessionLike {
  id: string;
  url: string | null;
}

interface StripePortalSessionLike {
  url: string;
}

interface StripeSubscriptionItemLike {
  quantity?: number | null;
  current_period_start?: number;
  current_period_end?: number;
  price: string | { id?: string };
}

export interface StripeSubscriptionLike {
  id: string;
  status: string;
  customer: string | { id?: string } | null;
  metadata?: Metadata | null;
  current_period_start?: number;
  current_period_end?: number;
  items?: { data?: StripeSubscriptionItemLike[] } | null;
}

interface StripeInvoiceLineLike {
  id: string;
  pricing?: { price_details?: { price?: string | { id?: string } } | null } | null;
  price?: string | { id?: string } | null;
}

export interface StripeInvoiceLike {
  id: string;
  customer?: string | { id?: string } | null;
  livemode?: boolean;
  paid?: boolean;
  status?: string | null;
  period_start?: number;
  period_end?: number;
  lines?: {
    has_more: boolean;
    data: StripeInvoiceLineLike[];
  };
  parent?: {
    type?: string;
    subscription_details?: {
      subscription?: string | { id?: string } | null;
      metadata?: Metadata | null;
    } | null;
  } | null;
  // Backward compatibility for webhook endpoints pinned before 2025-03-31.
  subscription?: string | { id?: string } | null;
  subscription_details?: { metadata?: Metadata | null } | null;
}

export interface StripeEventLike {
  id: string;
  type: string;
  created: number;
  livemode: boolean;
  api_version?: string | null;
  data: { object: Record<string, unknown> };
}

export interface StripeClientLike {
  prices: { retrieve(id: string, params?: { expand: string[] }): Promise<StripePriceLike> };
  checkout: {
    sessions: {
      create(
        params: Record<string, unknown>,
        options?: { idempotencyKey?: string },
      ): Promise<StripeCheckoutSessionLike>;
    };
  };
  billingPortal: {
    sessions: {
      create(params: {
        customer: string;
        return_url: string;
      }): Promise<StripePortalSessionLike>;
    };
  };
  subscriptions: {
    retrieve(id: string): Promise<StripeSubscriptionLike>;
  };
  invoices: {
    retrieve(id: string): Promise<StripeInvoiceLike>;
    listLineItems(id: string, params: { starting_after: string; limit: number }): AsyncIterable<StripeInvoiceLineLike>;
  };
  webhooks: {
    constructEvent(
      rawBody: string | Buffer,
      signature: string,
      secret: string,
    ): StripeEventLike;
  };
}

export interface VoiceStripeConfig {
  secretKey: string;
  webhookSecret: string;
  priceId: string;
  expectedLivemode: boolean;
}

function envValue(key: string): string | null {
  const value = process.env[key]?.trim();
  return value || null;
}

export function getVoiceStripeConfig(): VoiceStripeConfig | null {
  const secretKey = envValue("STRIPE_SECRET_KEY");
  const webhookSecret = envValue("STRIPE_WEBHOOK_SECRET");
  const priceId = envValue("STRIPE_VOICE_PRICE_ID");
  if (!secretKey || !webhookSecret || !priceId) return null;
  const expectedLivemode = /^(?:sk|rk)_live_/.test(secretKey)
    ? true
    : /^(?:sk|rk)_test_/.test(secretKey)
      ? false
      : null;
  if (expectedLivemode === null) return null;
  return { secretKey, webhookSecret, priceId, expectedLivemode };
}

export async function createVoiceStripeClient(
  secretKey = getVoiceStripeConfig()?.secretKey,
): Promise<StripeClientLike> {
  if (!secretKey) throw new Error("Voice billing is not configured");
  const Stripe = (await import("stripe")).default;
  return new Stripe(secretKey) as unknown as StripeClientLike;
}

export function assertVoicePrice(
  price: StripePriceLike,
  configuredPriceId: string,
  expectedLivemode: boolean,
  requireActive = true,
): void {
  if (
    price.id !== configuredPriceId ||
    (requireActive && !price.active) ||
    price.livemode !== expectedLivemode ||
    price.currency.toLowerCase() !== VOICE_CURRENCY ||
    price.type !== "recurring" ||
    price.unit_amount !== VOICE_MONTHLY_PRICE_CENTS ||
    price.billing_scheme !== "per_unit" ||
    price.recurring?.interval !== "month" ||
    price.recurring.interval_count !== 1 ||
    price.recurring.usage_type !== "licensed"
  ) {
    throw new Error(
      "Voice billing is unavailable because the configured Stripe price is not the expected $23 USD monthly plan.",
    );
  }
}

async function verifyCheckoutOffer(config: VoiceStripeConfig, stripe: StripeClientLike) {
  const price = await stripe.prices.retrieve(config.priceId, { expand: ["product"] });
  assertVoicePrice(price, config.priceId, config.expectedLivemode);
  const product = price.product;
  if (!product || typeof product !== "object" || product.deleted ||
      product.active !== true || product.livemode !== config.expectedLivemode) {
    throw new Error("Voice Assistant beta enrollment is closed for this Stripe product.");
  }
}

interface BillingBindingRow {
  stripe_customer_id: string | null;
  customer_shared: boolean;
  stripe_subscription_id: string | null;
  status: string | null;
  billing_verified_at: string | Date | null;
  billing_event_id: string | null;
}

async function getBillingBinding(
  workspaceId: string,
  sql: Sql,
): Promise<BillingBindingRow | null> {
  const rows = await sql.query<BillingBindingRow>(
    `select e.stripe_customer_id, e.stripe_subscription_id, e.status,
            e.billing_verified_at, e.billing_event_id,
            (exists (select 1 from workspace_entitlements other
                      where other.stripe_customer_id = e.stripe_customer_id
                        and other.workspace_id <> e.workspace_id)
             or exists (select 1 from social_stripe_customers social
                         where social.stripe_customer_id = e.stripe_customer_id
                           and social.workspace_id <> e.workspace_id)) as customer_shared
       from workspace_entitlements e
      where e.workspace_id = $1 and e.product = 'voice_assistant'
      limit 1`,
    [workspaceId],
  );
  return rows[0] ?? null;
}

async function invoiceIncludesPrice(invoice: StripeInvoiceLike, priceId: string, stripe: StripeClientLike) {
  const lines = invoice.lines;
  if (!lines) return false;
  const matches = (line: StripeInvoiceLineLike) =>
    objectId(line.pricing?.price_details?.price ?? line.price) === priceId;
  if (lines.data.some(matches)) return true;
  const lastLineId = lines.data.at(-1)?.id;
  if (!lines.has_more || !lastLineId) return false;
  for await (const line of stripe.invoices.listLineItems(invoice.id, { starting_after: lastLineId, limit: 100 })) {
    if (matches(line)) return true;
  }
  return false;
}

// Enrollment is separate from servicing existing subscriptions. A staged
// rollout needs a signed invoice receipt from this database and Stripe mode.
async function betaCheckoutVerified(
  userId: string,
  workspaceId: string,
  config: VoiceStripeConfig,
  sql: Sql,
  stripeOverride?: StripeClientLike,
): Promise<boolean> {
  const invited = envValue("VOICE_BETA_INVITED_USER_IDS")
    ?.split(",")
    .some((id) => id.trim() === userId);
  const eventId = envValue("VOICE_BETA_VERIFIED_STRIPE_EVENT_ID");
  if (
    !invited ||
    !eventId ||
    !isVoiceAlertingConfigured() ||
    !getVoiceRecordingOrigin() ||
    !envValue("CRON_SECRET") ||
    (process.env.VERCEL_ENV === "production" && !config.expectedLivemode)
  ) {
    return false;
  }
  if (!(await hasSoleVoiceOwner(workspaceId, sql))) return false;
  try {
    getVoiceEnvironment();
    getRetellWebhookApiKey();
  } catch {
    return false;
  }
  const rows = await sql.query<{
    object_id: string | null;
    workspace_id: string;
    stripe_subscription_id: string;
    stripe_customer_id: string;
  }>(
    `select e.object_id, e.workspace_id, e.stripe_subscription_id, e.stripe_customer_id
       from voice_stripe_events e
       join workspace_entitlements b on b.workspace_id = e.workspace_id
         and b.product = 'voice_assistant'
         and b.stripe_subscription_id = e.stripe_subscription_id
         and b.stripe_customer_id = e.stripe_customer_id
      where e.event_id = $1 and e.livemode = $2
        and e.event_type = 'invoice.paid'
        and e.processing_state = 'processed' and e.outcome_code = 'ENTITLEMENT_SYNCED'
        and e.policy_reconciliation_state = 'completed'
        and b.stripe_price_id = $3`,
    [eventId, config.expectedLivemode, config.priceId],
  );
  const receipt = rows[0];
  if (!receipt?.object_id) return false;
  try {
    const stripe = stripeOverride ?? await createVoiceStripeClient(config.secretKey);
    const invoice = await stripe.invoices.retrieve(receipt.object_id);
    const metadata =
      invoice.parent?.subscription_details?.metadata ?? invoice.subscription_details?.metadata;
    // The current subscription may have changed price or workspace since this
    // invoice was paid. Verify the finalized invoice's own metadata and lines.
    return (
      invoice.id === receipt.object_id &&
      invoice.status === "paid" &&
      invoice.livemode === config.expectedLivemode &&
      objectId(invoice.customer) === receipt.stripe_customer_id &&
      subscriptionIdFromInvoice(invoice) === receipt.stripe_subscription_id &&
      metadata?.product === VOICE_BILLING_PRODUCT &&
      metadata.workspace_id === receipt.workspace_id &&
      receipt.workspace_id === `personal:${metadata.user_id}` &&
      await invoiceIncludesPrice(invoice, config.priceId, stripe)
    );
  } catch {
    console.error("[voice-billing] beta invoice verification failed");
    return false;
  }
}

export async function getVoiceBillingAvailability(
  userId: string,
  workspaceId: string,
  sqlOverride?: Sql,
  stripeOverride?: StripeClientLike,
): Promise<{
  monthlyPriceCents: 2300;
  includedMinutes: 200;
  checkoutAvailable: boolean;
  portalAvailable: boolean;
  message: string;
}> {
  const sql = sqlOverride ?? (await getSql());
  const workspace = await requireSoloVoiceWorkspace(userId, workspaceId, sql);
  const binding = await getBillingBinding(workspace.id, sql);
  const config = getVoiceStripeConfig();
  const portalAvailable = Boolean(
    config &&
      binding?.stripe_customer_id &&
      !binding.customer_shared &&
      binding.billing_verified_at,
  );
  const existingSubscription = Boolean(
    binding?.stripe_subscription_id &&
      binding.status &&
      !["inactive", "canceled"].includes(binding.status),
  );
  let checkoutAvailable = false;
  if (
    config &&
    !existingSubscription &&
    !binding?.customer_shared &&
    (await betaCheckoutVerified(userId, workspace.id, config, sql, stripeOverride))
  ) {
    try {
      const stripe = stripeOverride ?? await createVoiceStripeClient(config.secretKey);
      await verifyCheckoutOffer(config, stripe);
      checkoutAvailable = true;
    } catch {
      console.error("[voice-billing] beta price verification failed");
    }
  }
  let message =
    "$23 per month includes 200 inbound AI minutes. New calls pause when all minutes are used or reserved for active calls. Any calls already in progress may finish. No overage is charged.";
  if (binding?.customer_shared) {
    message += " Contact beta support to review your billing account.";
  } else if (existingSubscription) {
    message += " Manage payment details or cancellation through Stripe.";
  } else if (!checkoutAvailable) {
    message += " Enrollment is closed for this account.";
  }
  return {
    monthlyPriceCents: VOICE_MONTHLY_PRICE_CENTS,
    includedMinutes: VOICE_INCLUDED_MINUTES,
    checkoutAvailable,
    portalAvailable,
    message,
  };
}

export async function createVoiceCheckoutForBinding(
  input: {
    workspaceId: string;
    userId: string;
    customerId: string | null;
    checkoutGeneration: string;
    successUrl: string;
    cancelUrl: string;
  },
  config: VoiceStripeConfig,
  stripe: StripeClientLike,
): Promise<{ url: string; sessionId: string }> {
  await verifyCheckoutOffer(config, stripe);

  const metadata = {
    product: VOICE_BILLING_PRODUCT,
    workspace_id: input.workspaceId,
    user_id: input.userId,
    included_seconds: String(VOICE_BETA_ALLOWANCE_SECONDS),
    overage_authorized: "false",
  };
  const params: Record<string, unknown> = {
    mode: "subscription",
    success_url: input.successUrl,
    cancel_url: input.cancelUrl,
    client_reference_id: input.userId.slice(0, 200),
    billing_address_collection: "auto",
    line_items: [{ price: config.priceId, quantity: 1 }],
    metadata,
    subscription_data: { metadata },
  };
  if (input.customerId) params.customer = input.customerId;

  const idempotencyKey = createHash("sha256")
    .update(
      `voice-checkout-v1\0${input.workspaceId}\0${VOICE_BILLING_PRODUCT}\0${config.priceId}\0${input.checkoutGeneration}`,
    )
    .digest("hex");
  const session = await stripe.checkout.sessions.create(params, {
    idempotencyKey,
  });
  if (!session.url || !session.id) {
    throw new Error("Stripe did not return a Voice Assistant checkout URL");
  }
  return { url: session.url, sessionId: session.id };
}

export async function createVoiceCheckoutSession(
  input: {
    workspaceId: string;
    userId: string;
    successUrl: string;
    cancelUrl: string;
  },
  deps: {
    sql?: Sql;
    config?: VoiceStripeConfig;
    stripe?: StripeClientLike;
  } = {},
): Promise<{ url: string; sessionId: string }> {
  const sql = deps.sql ?? (await getSql());
  const workspace = await requireSoloVoiceWorkspace(input.userId, input.workspaceId, sql);
  const config = deps.config ?? getVoiceStripeConfig();
  if (!config) {
    throw new Error(
      "Voice checkout is unavailable until Stripe price and webhook settings are configured.",
    );
  }
  if (!(await betaCheckoutVerified(input.userId, workspace.id, config, sql, deps.stripe))) {
    throw new Error("Voice Assistant beta enrollment is closed for this account.");
  }
  const binding = await getBillingBinding(workspace.id, sql);
  if (binding?.customer_shared) {
    throw new Error("Contact beta support to review your billing account.");
  }
  if (
    binding?.stripe_subscription_id &&
    binding.status &&
    !["inactive", "canceled"].includes(binding.status)
  ) {
    throw new Error(
      "This workspace already has a Voice Assistant subscription. Use Manage billing instead.",
    );
  }
  const stripe = deps.stripe ?? (await createVoiceStripeClient(config.secretKey));
  return createVoiceCheckoutForBinding(
    {
      ...input,
      workspaceId: workspace.id,
      customerId: binding?.stripe_customer_id ?? null,
      checkoutGeneration:
        binding?.billing_event_id ??
        binding?.stripe_subscription_id ??
        "initial",
    },
    config,
    stripe,
  );
}

export async function createVoicePortalSession(
  input: { workspaceId: string; userId: string; returnUrl: string },
  deps: {
    sql?: Sql;
    config?: VoiceStripeConfig;
    stripe?: StripeClientLike;
  } = {},
): Promise<{ url: string }> {
  const sql = deps.sql ?? (await getSql());
  const workspace = await requireSoloVoiceWorkspace(input.userId, input.workspaceId, sql);
  const config = deps.config ?? getVoiceStripeConfig();
  if (!config) throw new Error("Voice billing is not configured");
  const binding = await getBillingBinding(workspace.id, sql);
  if (!binding?.stripe_customer_id || !binding.billing_verified_at || binding.customer_shared) {
    throw new Error("No verified Voice Assistant billing account was found");
  }
  const stripe = deps.stripe ?? (await createVoiceStripeClient(config.secretKey));
  const session = await stripe.billingPortal.sessions.create({
    customer: binding.stripe_customer_id,
    return_url: input.returnUrl,
  });
  if (!session.url) throw new Error("Stripe did not return a billing portal URL");
  return { url: session.url };
}

const SUPPORTED_EVENTS = new Set([
  "customer.subscription.created",
  "customer.subscription.updated",
  "customer.subscription.deleted",
  "invoice.paid",
  "invoice.payment_failed",
]);

const eventRank: Record<string, number> = {
  "customer.subscription.created": 1,
  "invoice.payment_failed": 2,
  "customer.subscription.updated": 3,
  "invoice.paid": 4,
  "customer.subscription.deleted": 5,
};

function objectId(value: unknown): string | null {
  if (typeof value === "string" && value.trim()) return value;
  if (
    value &&
    typeof value === "object" &&
    "id" in value &&
    typeof value.id === "string" &&
    value.id.trim()
  ) {
    return value.id;
  }
  return null;
}

function hasControlCharacter(value: string): boolean {
  return Array.from(value).some(
    (character) => (character.codePointAt(0) ?? 0) < 32,
  );
}

function subscriptionIdFromInvoice(invoice: StripeInvoiceLike): string | null {
  if (invoice.parent?.type === "subscription_details") {
    const current = objectId(invoice.parent.subscription_details?.subscription);
    if (current) return current;
  }
  return objectId(invoice.subscription);
}

function mapSubscriptionStatus(status: string):
  | "inactive"
  | "trialing"
  | "active"
  | "past_due"
  | "paused"
  | "canceled" {
  if (status === "trialing") return "trialing";
  if (status === "active") return "active";
  if (status === "past_due" || status === "unpaid") return "past_due";
  if (status === "paused") return "paused";
  if (status === "canceled") return "canceled";
  return "inactive";
}

function unixIso(value: number | undefined): string | null {
  if (!Number.isInteger(value) || (value ?? 0) <= 0) return null;
  return new Date((value as number) * 1000).toISOString();
}

export interface ResolvedVoiceBillingEvent {
  eventId: string;
  eventType: string;
  eventCreated: number;
  eventOrder: number;
  livemode: boolean;
  apiVersion: string | null;
  objectId: string | null;
  workspaceId: string;
  userId: string;
  customerId: string;
  subscriptionId: string;
  priceId: string;
  status: "inactive" | "trialing" | "active" | "past_due" | "paused" | "canceled";
  periodStart: string | null;
  periodEnd: string | null;
  payloadSha256: string;
}

export type VoiceBillingResolution =
  | { kind: "apply"; update: ResolvedVoiceBillingEvent }
  | {
      kind: "ignore";
      eventId: string;
      eventType: string;
      eventCreated: number;
      eventOrder: number;
      livemode: boolean;
      apiVersion: string | null;
      objectId: string | null;
      payloadSha256: string;
      outcomeCode: string;
      workspaceId?: string;
      customerId?: string;
      subscriptionId?: string;
    };

function ignored(
  event: StripeEventLike,
  payloadSha256: string,
  outcomeCode: string,
  extra: Partial<{
    workspaceId: string;
    customerId: string;
    subscriptionId: string;
  }> = {},
): VoiceBillingResolution {
  return {
    kind: "ignore",
    eventId: event.id,
    eventType: event.type,
    eventCreated: event.created,
    eventOrder: Math.max(0, event.created * 10 + (eventRank[event.type] ?? 0)),
    livemode: event.livemode,
    apiVersion: event.api_version ?? null,
    objectId: objectId(event.data?.object),
    payloadSha256,
    outcomeCode,
    ...extra,
  };
}

function validEventEnvelope(event: StripeEventLike): boolean {
  return Boolean(
    event &&
      /^evt_[A-Za-z0-9_]+$/.test(event.id) &&
      event.id.length <= 255 &&
      typeof event.type === "string" &&
      event.type.length <= 120 &&
      Number.isInteger(event.created) &&
      event.created >= 0 &&
      typeof event.livemode === "boolean" &&
      event.data &&
      event.data.object &&
      typeof event.data.object === "object",
  );
}

export async function resolveVoiceBillingEvent(
  event: StripeEventLike,
  payloadSha256: string,
  config: VoiceStripeConfig,
  stripe: StripeClientLike,
): Promise<VoiceBillingResolution> {
  if (!validEventEnvelope(event) || !/^[a-f0-9]{64}$/.test(payloadSha256)) {
    throw new Error("Invalid verified Stripe event envelope");
  }
  if (!SUPPORTED_EVENTS.has(event.type)) {
    return ignored(event, payloadSha256, "UNSUPPORTED_EVENT");
  }
  if (event.livemode !== config.expectedLivemode) {
    return ignored(event, payloadSha256, "LIVEMODE_MISMATCH");
  }
  const configuredPrice = await stripe.prices.retrieve(config.priceId);
  assertVoicePrice(
    configuredPrice,
    config.priceId,
    config.expectedLivemode,
    false,
  );

  let subscription: StripeSubscriptionLike;
  let invoice: StripeInvoiceLike | null = null;
  if (event.type.startsWith("invoice.")) {
    const invoiceId = objectId(event.data.object);
    if (!invoiceId) return ignored(event, payloadSha256, "INVALID_INVOICE");
    invoice = await stripe.invoices.retrieve(invoiceId);
    const subscriptionId = subscriptionIdFromInvoice(invoice);
    if (!subscriptionId) {
      return ignored(event, payloadSha256, "INVOICE_WITHOUT_SUBSCRIPTION");
    }
    subscription = await stripe.subscriptions.retrieve(subscriptionId);
  } else {
    const subscriptionId = objectId(event.data.object);
    if (!subscriptionId) {
      return ignored(event, payloadSha256, "INVALID_SUBSCRIPTION");
    }
    subscription = await stripe.subscriptions.retrieve(subscriptionId);
  }

  const customerId = objectId(subscription.customer);
  const metadata = subscription.metadata ?? {};
  const workspaceId = metadata.workspace_id ?? "";
  const userId = metadata.user_id ?? "";
  const product = metadata.product ?? "";
  const items = subscription.items?.data ?? [];
  const matchingItems = items.filter(
    (item) => objectId(item.price) === config.priceId,
  );
  const subscriptionId = objectId(subscription);
  if (
    !subscriptionId ||
    !customerId ||
    !workspaceId ||
    workspaceId.length > 240 ||
    workspaceId !== workspaceId.trim() ||
    hasControlCharacter(workspaceId) ||
    !userId ||
    userId.length > 240 ||
    userId !== userId.trim() ||
    hasControlCharacter(userId) ||
    product !== VOICE_BILLING_PRODUCT
  ) {
    return ignored(event, payloadSha256, "METADATA_MISMATCH", {
      workspaceId: workspaceId || undefined,
      customerId: customerId || undefined,
      subscriptionId: subscriptionId || undefined,
    });
  }
  if (
    items.length !== 1 ||
    matchingItems.length !== 1 ||
    (matchingItems[0]?.quantity ?? 1) !== 1
  ) {
    return ignored(event, payloadSha256, "PRICE_MISMATCH", {
      workspaceId,
      customerId,
      subscriptionId,
    });
  }

  const item = matchingItems[0]!;
  const periodStart = unixIso(
    item.current_period_start ?? subscription.current_period_start,
  );
  const periodEnd = unixIso(
    item.current_period_end ?? subscription.current_period_end,
  );
  let status = mapSubscriptionStatus(subscription.status);
  if (event.type === "customer.subscription.deleted") status = "canceled";
  if (event.type === "invoice.payment_failed") {
    const invoicePeriodEnd = invoice?.period_end;
    const currentPeriodStart =
      item.current_period_start ?? subscription.current_period_start;
    const failedOlderPeriod =
      Number.isInteger(invoicePeriodEnd) &&
      Number.isInteger(currentPeriodStart) &&
      (invoicePeriodEnd as number) <= (currentPeriodStart as number);
    if (!failedOlderPeriod) {
      status = ["canceled", "paused", "inactive"].includes(status)
        ? status
        : "past_due";
    }
  }
  if (event.type === "invoice.paid") {
    const invoicePaid = invoice?.paid === true || invoice?.status === "paid";
    if (!invoicePaid || !["active", "trialing"].includes(status)) {
      status = status === "canceled" ? "canceled" : "inactive";
    }
  }

  return {
    kind: "apply",
    update: {
      eventId: event.id,
      eventType: event.type,
      eventCreated: event.created,
      eventOrder: event.created * 10 + (eventRank[event.type] ?? 0),
      livemode: event.livemode,
      apiVersion: event.api_version ?? null,
      objectId: objectId(event.data.object),
      workspaceId,
      userId,
      customerId,
      subscriptionId,
      priceId: config.priceId,
      status,
      periodStart,
      periodEnd,
      payloadSha256,
    },
  };
}

async function recordIgnoredEvent(
  resolution: Extract<VoiceBillingResolution, { kind: "ignore" }>,
  sql: Sql,
): Promise<"ignored" | "duplicate"> {
  const rows = await sql.query<{ event_id: string }>(
    `insert into voice_stripe_events (
       event_id, event_type, event_created, event_order, livemode,
       api_version, object_id, workspace_id, stripe_customer_id,
       stripe_subscription_id, payload_sha256, processing_state, outcome_code
     ) values ($1,$2,$3,$4,$5,$6,$7,
       case when exists (select 1 from workspaces where id = $8) then $8 else null end,
       $9,$10,$11,'ignored',$12)
     on conflict (event_id) do nothing
     returning event_id`,
    [
      resolution.eventId,
      resolution.eventType,
      resolution.eventCreated,
      resolution.eventOrder,
      resolution.livemode,
      resolution.apiVersion,
      resolution.objectId,
      resolution.workspaceId ?? null,
      resolution.customerId ?? null,
      resolution.subscriptionId ?? null,
      resolution.payloadSha256,
      resolution.outcomeCode,
    ],
  );
  return rows[0] ? "ignored" : "duplicate";
}

async function applyResolvedVoiceBillingEventUnlocked(
  resolution: VoiceBillingResolution,
  sql: Sql,
  queuePolicyReconciliation = false,
): Promise<{ state: "processed" | "ignored" | "duplicate"; outcomeCode: string }> {
  if (resolution.kind === "ignore") {
    const state = await recordIgnoredEvent(resolution, sql);
    return { state, outcomeCode: resolution.outcomeCode };
  }
  const update = resolution.update;

  const membership = await sql.query<{ ok: boolean }>(
    `select true as ok
       from workspace_memberships m join workspaces w on w.id = m.workspace_id
      where w.kind = 'personal' and w.id = ('personal:' || m.user_id)
        and m.workspace_id = $1 and m.user_id = $2 and m.role = 'owner'
      limit 1`,
    [update.workspaceId, update.userId],
  );
  if (!membership[0]?.ok) {
    const state = await recordIgnoredEvent(
      {
        kind: "ignore",
        eventId: update.eventId,
        eventType: update.eventType,
        eventCreated: update.eventCreated,
        eventOrder: update.eventOrder,
        livemode: update.livemode,
        apiVersion: update.apiVersion,
        objectId: update.objectId,
        payloadSha256: update.payloadSha256,
        outcomeCode: "WORKSPACE_SCOPE_MISMATCH",
        workspaceId: update.workspaceId,
        customerId: update.customerId,
        subscriptionId: update.subscriptionId,
      },
      sql,
    );
    return { state, outcomeCode: "WORKSPACE_SCOPE_MISMATCH" };
  }

  // The audit insert intentionally comes after the entitlement CTE. PostgreSQL
  // data-modifying CTEs share one snapshot, so a sibling UPDATE cannot see a
  // row inserted earlier in the same WITH. Computing the final audit state from
  // entitlement RETURNING keeps the first delivery atomic while the event key
  // still turns every replay into a no-op/duplicate.
  const rows = await sql.query<{
    processing_state: "processed" | "ignored";
    outcome_code: string;
  }>(
    `with allowed as (
       select 1
         from workspace_memberships m join workspaces w on w.id = m.workspace_id
        where w.kind = 'personal' and w.id = ('personal:' || m.user_id)
          and m.workspace_id = $8 and m.user_id = $9 and m.role = 'owner'
        limit 1
     ), entitlement as (
       insert into workspace_entitlements (
         workspace_id, product, status, stripe_customer_id,
         stripe_subscription_id, stripe_price_id, included_units,
         hard_limit_units, overage_authorized, current_period_start,
         current_period_end, billing_verified_at, billing_event_id,
         billing_event_order, updated_at
       )
       select $8,'voice_assistant',$13,$10,$11,$14,$15,$15,false,
              $16::timestamptz,$17::timestamptz,now(),$1,$4,now()
         from allowed
        where not exists (
          select 1 from voice_stripe_events where event_id = $1
        )
       on conflict (workspace_id, product) do update set
         status = excluded.status,
         stripe_customer_id = excluded.stripe_customer_id,
         stripe_subscription_id = excluded.stripe_subscription_id,
         stripe_price_id = excluded.stripe_price_id,
         included_units = excluded.included_units,
         hard_limit_units = excluded.hard_limit_units,
         overage_authorized = false,
         current_period_start = excluded.current_period_start,
         current_period_end = excluded.current_period_end,
         billing_verified_at = excluded.billing_verified_at,
         billing_event_id = case
           when excluded.billing_event_order >= coalesce(workspace_entitlements.billing_event_order, -1)
             then excluded.billing_event_id
           else workspace_entitlements.billing_event_id
         end,
         billing_event_order = greatest(
           excluded.billing_event_order,
           coalesce(workspace_entitlements.billing_event_order, -1)
         ),
         updated_at = now()
       where (
         workspace_entitlements.stripe_customer_id is null
         or workspace_entitlements.stripe_customer_id = excluded.stripe_customer_id
       ) and (
         workspace_entitlements.stripe_subscription_id is null
         or workspace_entitlements.stripe_subscription_id = excluded.stripe_subscription_id
         or (
           workspace_entitlements.status in ('inactive', 'canceled')
           and excluded.billing_event_order > coalesce(workspace_entitlements.billing_event_order, -1)
         )
       ) and excluded.billing_event_order >= coalesce(workspace_entitlements.billing_event_order, -1)
       returning workspace_id
     ), inserted_event as (
       insert into voice_stripe_events (
         event_id, event_type, event_created, event_order, livemode,
         api_version, object_id, workspace_id, stripe_customer_id,
         stripe_subscription_id, payload_sha256, processing_state, outcome_code,
         policy_reconciliation_state, policy_reconcile_after
       )
       select $1,$2,$3,$4,$5,$6,$7,$8,$10,$11,$12,
              case
                when exists (select 1 from entitlement) then 'processed'
                else 'ignored'
              end,
              case
                when exists (select 1 from entitlement) then 'ENTITLEMENT_SYNCED'
                when exists (
                  select 1
                    from workspace_entitlements
                   where workspace_id = $8 and product = 'voice_assistant'
                     and billing_event_order > $4
                ) then 'STALE_EVENT'
                else 'BINDING_CONFLICT'
              end,
              case when exists (select 1 from entitlement) and $18::boolean
                   then 'pending' else 'not_required' end,
              case when exists (select 1 from entitlement) and $18::boolean
                   then now() else null end
         from allowed
       on conflict (event_id) do nothing
       returning processing_state, outcome_code
     )
     select processing_state, outcome_code from inserted_event`,
    [
      update.eventId,
      update.eventType,
      update.eventCreated,
      update.eventOrder,
      update.livemode,
      update.apiVersion,
      update.objectId,
      update.workspaceId,
      update.userId,
      update.customerId,
      update.subscriptionId,
      update.payloadSha256,
      update.status,
      update.priceId,
      VOICE_BETA_ALLOWANCE_SECONDS,
      update.periodStart,
      update.periodEnd,
      queuePolicyReconciliation,
    ],
  );
  const row = rows[0];
  if (!row) return { state: "duplicate", outcomeCode: "DUPLICATE_EVENT" };
  return { state: row.processing_state, outcomeCode: row.outcome_code };
}

/**
 * Commit the verified, monotonically ordered billing truth before provider
 * reconciliation. A contended Retell/Twilio step can then observe and
 * compensate to the newest policy without requiring Stripe redelivery.
 */
export async function applyResolvedVoiceBillingEvent(
  resolution: VoiceBillingResolution,
  sqlOverride?: Sql,
  queuePolicyReconciliation = false,
): Promise<{ state: "processed" | "ignored" | "duplicate"; outcomeCode: string }> {
  const sql = sqlOverride ?? (await getSql());
  const event = resolution.kind === "apply" ? resolution.update : resolution;
  return sql.transaction(async tx => {
    // Two parallel deliveries can resolve different current Stripe snapshots.
    // Serialize their database writes before testing the durable event key.
    await tx.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [event.eventId]);
    let effective = resolution;
    const lostPlan = resolution.kind === "ignore" &&
      ["METADATA_MISMATCH", "PRICE_MISMATCH"].includes(resolution.outcomeCode);
    if (event.customerId && event.subscriptionId &&
        (event.eventType === "customer.subscription.deleted" ||
          (event.eventType === "customer.subscription.updated" && lostPlan))) {
      // Removal events can arrive after the voice item or its metadata has
      // disappeared. Only the established customer/subscription pair can revoke.
      const [binding] = await tx.query<{
        workspace_id: string; user_id: string; stripe_price_id: string;
        period_start: string | null; period_end: string | null;
      }>(
        `select e.workspace_id, m.user_id, e.stripe_price_id,
                e.current_period_start::text as period_start, e.current_period_end::text as period_end
           from workspace_entitlements e
           join workspace_memberships m on m.workspace_id=e.workspace_id and m.role='owner'
               and e.workspace_id='personal:' || m.user_id
          where e.product='voice_assistant' and e.stripe_customer_id=$1 and e.stripe_subscription_id=$2
            and e.stripe_price_id is not null
          for update of e`, [event.customerId, event.subscriptionId],
      );
      if (binding) {
        effective = { kind: "apply", update: {
          ...event,
          customerId: event.customerId, subscriptionId: event.subscriptionId,
          workspaceId: binding.workspace_id, userId: binding.user_id, priceId: binding.stripe_price_id,
          status: event.eventType === "customer.subscription.deleted" ? "canceled" : "inactive",
          periodStart: binding.period_start, periodEnd: binding.period_end,
        } };
      }
    }
    return applyResolvedVoiceBillingEventUnlocked(effective, tx, queuePolicyReconciliation);
  });
}

async function recordVoiceStripePolicyResult(
  eventId: string,
  success: boolean,
  error: string | null,
  sql: Sql,
): Promise<void> {
  await sql.query(
    `update voice_stripe_events
        set policy_reconciliation_state = case when $2 then 'completed' else 'pending' end,
            policy_reconcile_attempts = policy_reconcile_attempts + 1,
            policy_reconcile_after = case when $2 then null
                                          else now() + interval '1 minute' end,
            policy_reconciled_at = case when $2 then now() else null end,
            policy_error = case when $2 then null else $3 end
      where event_id = $1 and processing_state = 'processed' and policy_reconciliation_state = 'pending'`,
    [eventId, success, error?.slice(0, 1_000) ?? null],
  );
}

export async function drainPendingVoiceStripePolicies(
  sqlOverride?: Sql,
  limit = 25,
  reconcileOverride?: (
    workspaceId: string,
    sqlOverride?: Sql,
  ) => Promise<{ failed: number }>,
): Promise<{ checked: number; completed: number; pending: number }> {
  const sql = sqlOverride ?? (await getSql());
  const rows = await sql.query<{ event_id: string; workspace_id: string }>(
    `select distinct on (workspace_id) event_id, workspace_id
       from voice_stripe_events
      where policy_reconciliation_state = 'pending'
        and workspace_id is not null
        and (policy_reconcile_after is null or policy_reconcile_after <= now())
      order by workspace_id, event_order desc
      limit $1`,
    [Math.max(1, Math.min(100, Math.trunc(limit)))],
  );
  const result = { checked: rows.length, completed: 0, pending: 0 };
  const reconcile =
    reconcileOverride ??
    (await import("./maintenance.server")).reconcileWorkspaceVoicePolicy;
  for (const row of rows) {
    try {
      const policy = await reconcile(row.workspace_id, sql);
      const success = policy.failed === 0;
      await recordVoiceStripePolicyResult(
        row.event_id,
        success,
        success ? null : "Voice provider policy reconciliation is still pending",
        sql,
      );
      if (success) result.completed += 1;
      else result.pending += 1;
    } catch (error) {
      await recordVoiceStripePolicyResult(
        row.event_id,
        false,
        error instanceof Error ? error.message : "Unknown policy error",
        sql,
      );
      result.pending += 1;
    }
  }
  return result;
}

export async function processVoiceStripeEvent(
  event: StripeEventLike,
  rawBody: string,
  deps: {
    sql?: Sql;
    config?: VoiceStripeConfig;
    stripe?: StripeClientLike;
    reconcileWorkspacePolicy?: (
      workspaceId: string,
      sqlOverride?: Sql,
    ) => Promise<{ failed: number }>;
  } = {},
): Promise<{ state: "processed" | "ignored" | "duplicate"; outcomeCode: string }> {
  const config = deps.config ?? getVoiceStripeConfig();
  if (!config) throw new Error("Voice billing is not configured");
  if (!validEventEnvelope(event)) throw new Error("Invalid verified Stripe event envelope");
  const sql = deps.sql ?? await getSql();
  const [receipt] = await sql.query<{ event_id: string }>(
    "select event_id from voice_stripe_events where event_id=$1", [event.id],
  );
  let applied: Awaited<ReturnType<typeof applyResolvedVoiceBillingEvent>> = {
    state: "duplicate", outcomeCode: "DUPLICATE_EVENT",
  };
  if (!receipt) {
    const stripe = deps.stripe ?? await createVoiceStripeClient(config.secretKey);
    const payloadSha256 = createHash("sha256").update(rawBody).digest("hex");
    const resolution = await resolveVoiceBillingEvent(event, payloadSha256, config, stripe);
    applied = await applyResolvedVoiceBillingEvent(resolution, sql, true);
  }
  if (applied.state === "ignored" || event.livemode !== config.expectedLivemode) return applied;
  const [pending] = await sql.query<{ workspace_id: string }>(
    `select workspace_id from voice_stripe_events where event_id=$1 and livemode=$2 and workspace_id is not null
       and processing_state='processed' and policy_reconciliation_state='pending'`, [event.id, event.livemode],
  );
  if (pending) {
    const reconcile =
      deps.reconcileWorkspacePolicy ??
      (await import("./maintenance.server")).reconcileWorkspaceVoicePolicy;
    try {
      const policy = await reconcile(pending.workspace_id, sql);
      await recordVoiceStripePolicyResult(
        event.id,
        policy.failed === 0,
        policy.failed === 0
          ? null
          : "Voice provider policy reconciliation is still pending",
        sql,
      );
    } catch (error) {
      // The signed event and entitlement are already durable. Leave its policy
      // work pending for the internal worker instead of depending on Stripe to
      // redeliver the original event.
      await recordVoiceStripePolicyResult(
        event.id,
        false,
        error instanceof Error ? error.message : "Unknown policy error",
        sql,
      );
    }
  }
  return applied;
}
