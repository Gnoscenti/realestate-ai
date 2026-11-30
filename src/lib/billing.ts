/**
 * Pricing + access codes for RealEstate AI launch.
 *
 * Pricing: a single one-time $9.99 charge that unlocks 30 days of access.
 * There is no subscription and nothing renews automatically.
 * Five free beta codes unlock full access + feedback board.
 *
 * Beta round: everyone who paid or redeemed a code before
 * BETA_LIFETIME_CUTOFF_ISO keeps access for life and is never charged for it
 * again. The terms above apply to everyone who arrives after that.
 */

export const INTRO_PRICE_CENTS = 999;
export const INTRO_DAYS = 30;
export const CURRENCY = "usd";

/**
 * End of the beta round: the end of November 10, 2026, Pacific time. A payment
 * or code redemption before this instant is a lifetime grant.
 */
export const BETA_LIFETIME_CUTOFF_ISO = "2026-11-11T08:00:00.000Z";

/** Whether a purchase made at `atMs` still earns the beta round's lifetime access. */
export function betaLifetimeOfferOpen(atMs: number = Date.now()): boolean {
  return atMs < Date.parse(BETA_LIFETIME_CUTOFF_ISO);
}

export const PLAN = {
  id: "pro",
  name: "RealEstate AI Pro",
  introLabel: "$9.99",
  introPeriod: "30 days of access",
  // Shown to a buyer deciding whether to pay: benefits in plain words, no
  // internal feature or vendor names.
  features: [
    "CiteLock: check how AI answer engines describe you in your market",
    "Ranked fixes, with drafted pages, FAQs and profile checklists",
    "Social Desk: posts drafted from facts, fair-housing review, then publish or hand off",
    "Command Center, lead reply drafts, CMA notes, calendar and vendors",
    "Priority support during the beta",
    "Send suggestions to the team from any page",
  ],
} as const;

/** Exactly 5 free codes for pre-launch feedback testers */
export const FREE_ACCESS_CODES = [
  {
    code: "RSF-BETA-01",
    label: "Rancho Santa Fe pilot #1",
    unlocks: ["app", "feedback"] as const,
  },
  {
    code: "RSF-BETA-02",
    label: "Rancho Santa Fe pilot #2",
    unlocks: ["app", "feedback"] as const,
  },
  {
    code: "COVENANT-AI",
    label: "Covenant corridor advisor",
    unlocks: ["app", "feedback"] as const,
  },
  {
    code: "LISTINGPRO",
    label: "Listing content specialist",
    unlocks: ["app", "feedback"] as const,
  },
  {
    code: "AGENTOS-X",
    label: "Agent OS early access",
    unlocks: ["app", "feedback"] as const,
  },
] as const;

export type FreeCode = (typeof FREE_ACCESS_CODES)[number]["code"];

export type AccessSource =
  | "none"
  | "stripe_intro"
  | "stripe_active"
  | "demo_checkout"
  | "free_code"
  /** A seat on a brokerage license; ends on the license end date. */
  | "org_license";

export type SubscriptionStatus =
  | "none"
  | "trialing"
  | "active"
  | "past_due"
  | "canceled"
  | "code";

export type BillingState = {
  status: SubscriptionStatus;
  source: AccessSource;
  /** ISO — end of the paid access window */
  introEndsAt: string | null;
  /**
   * ISO — access paid-through. Nothing renews automatically. Null on active
   * access means a beta-round lifetime grant: there is no end date.
   */
  currentPeriodEnd: string | null;
  /** Stripe session / sub ids when available */
  stripeCustomerId: string | null;
  stripeSubscriptionId: string | null;
  lastCheckoutSessionId: string | null;
  /** Free code redeemed (normalized uppercase) */
  redeemedCode: string | null;
  /** When access was granted */
  activatedAt: string | null;
  /** Demo mode flag */
  isDemo: boolean;
};

export function emptyBilling(): BillingState {
  return {
    status: "none",
    source: "none",
    introEndsAt: null,
    currentPeriodEnd: null,
    stripeCustomerId: null,
    stripeSubscriptionId: null,
    lastCheckoutSessionId: null,
    redeemedCode: null,
    activatedAt: null,
    isDemo: false,
  };
}

export function normalizeCode(raw: string): string {
  return raw.trim().toUpperCase().replace(/\s+/g, "");
}

export function findFreeCode(raw: string) {
  const n = normalizeCode(raw);
  return FREE_ACCESS_CODES.find((c) => c.code === n) ?? null;
}

/** Where the server says access comes from (see entitlement.server.ts). */
export type ServerAccessSource = "none" | "stripe" | "demo" | "code" | "org_license";

/**
 * How a server grant is mirrored in the browser. A brokerage seat is mirrored
 * as dated "active" access, never as "code", which the browser treats as
 * open-ended.
 */
export function mirrorAccessFor(
  source: ServerAccessSource,
): Pick<BillingState, "status" | "source"> {
  if (source === "code") return { status: "code", source: "free_code" };
  if (source === "org_license") return { status: "active", source: "org_license" };
  if (source === "demo") return { status: "trialing", source: "demo_checkout" };
  return { status: "trialing", source: "stripe_intro" };
}

/**
 * The browser billing state after the server reports `entitlement`, or null
 * when nothing needs to change. Shared by the app shell's access check and
 * every place that grants access, so they can never mirror a grant differently.
 */
export function mirrorEntitlement(
  billing: BillingState,
  entitlement: { active: boolean; source: ServerAccessSource; currentPeriodEnd: string | null },
  now: Date = new Date(),
): BillingState | null {
  if (!entitlement.active) return null;
  const fromOrg = entitlement.source === "org_license";
  const changed =
    !hasAppAccess(billing) ||
    billing.currentPeriodEnd !== entitlement.currentPeriodEnd ||
    (billing.source === "org_license") !== fromOrg;
  if (!changed) return null;
  return {
    ...billing,
    ...mirrorAccessFor(entitlement.source),
    currentPeriodEnd: entitlement.currentPeriodEnd,
    introEndsAt: entitlement.source === "code" || fromOrg ? null : entitlement.currentPeriodEnd,
    redeemedCode: fromOrg ? null : billing.redeemedCode,
    activatedAt: billing.activatedAt || now.toISOString(),
    isDemo: entitlement.source === "demo",
  };
}

/** Has paid / code access to the product */
export function hasAppAccess(b: BillingState | null | undefined): boolean {
  if (!b) return false;
  if (b.status === "code") return true;
  if (b.status === "trialing" || b.status === "active") {
    if (b.currentPeriodEnd) {
      return new Date(b.currentPeriodEnd).getTime() > Date.now();
    }
    return true;
  }
  return false;
}

/** Feedback board + comments (codes always; paid also during beta) */
export function hasFeedbackAccess(b: BillingState | null | undefined): boolean {
  if (!b) return false;
  if (b.redeemedCode) return true;
  return hasAppAccess(b);
}

export function formatMoney(cents: number): string {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
  }).format(cents / 100);
}

export function startIntroAccess(opts?: {
  source?: AccessSource;
  sessionId?: string;
  isDemo?: boolean;
}): BillingState {
  const now = new Date();
  const end = new Date(now.getTime() + INTRO_DAYS * 24 * 60 * 60 * 1000);
  return {
    status: "trialing",
    source: opts?.source ?? "demo_checkout",
    introEndsAt: end.toISOString(),
    currentPeriodEnd: end.toISOString(),
    stripeCustomerId: null,
    stripeSubscriptionId: null,
    lastCheckoutSessionId: opts?.sessionId ?? null,
    redeemedCode: null,
    activatedAt: now.toISOString(),
    isDemo: opts?.isDemo ?? true,
  };
}

/** Browser mirror of a beta-round lifetime purchase: access has no end date. */
export function startLifetimeAccess(opts?: { sessionId?: string }): BillingState {
  return {
    status: "active",
    source: "stripe_active",
    introEndsAt: null,
    currentPeriodEnd: null,
    stripeCustomerId: null,
    stripeSubscriptionId: null,
    lastCheckoutSessionId: opts?.sessionId ?? null,
    redeemedCode: null,
    activatedAt: new Date().toISOString(),
    isDemo: false,
  };
}

/** True when this browser's access has no end date (a beta-round lifetime grant). */
export function hasLifetimeAccess(b: BillingState | null | undefined): boolean {
  return Boolean(b) && hasAppAccess(b) && !b!.currentPeriodEnd && !b!.isDemo;
}

export function activateFreeCode(code: string): BillingState | null {
  const match = findFreeCode(code);
  if (!match) return null;
  const now = new Date();
  // Codes grant 1 year pilot access
  const end = new Date(now.getTime() + 365 * 24 * 60 * 60 * 1000);
  return {
    status: "code",
    source: "free_code",
    introEndsAt: null,
    currentPeriodEnd: end.toISOString(),
    stripeCustomerId: null,
    stripeSubscriptionId: null,
    lastCheckoutSessionId: null,
    redeemedCode: match.code,
    activatedAt: now.toISOString(),
    isDemo: false,
  };
}

export function daysLeft(iso: string | null): number | null {
  if (!iso) return null;
  const ms = new Date(iso).getTime() - Date.now();
  return Math.max(0, Math.ceil(ms / (24 * 60 * 60 * 1000)));
}
