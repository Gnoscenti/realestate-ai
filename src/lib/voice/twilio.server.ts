import { createHash } from "node:crypto";
import type {
  LocalNumberRequest,
  ReservedPhoneNumber,
  SipRoutingResult,
  TelephonyProvider,
} from "./providers.server";
import { AmbiguousVoiceProviderMutationError, VoiceProviderError } from "./retell.server";

type FetchLike = typeof fetch;

interface TwilioNumber {
  sid?: string;
  phone_number?: string;
  friendly_name?: string;
}

interface TwilioTrunk {
  sid?: string;
  domain_name?: string;
  recording?: { mode?: string };
  transfer_mode?: string;
  disaster_recovery_url?: string | null;
}

interface TwilioOriginationUrl {
  sid?: string;
  sip_url?: string;
  enabled?: boolean;
}

function asObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function optionalString(value: unknown): string | null {
  return typeof value === "string" && value ? value : null;
}

export class TwilioTelephonyProvider implements TelephonyProvider {
  constructor(
    private readonly options: {
      accountSid: string;
      username: string;
      password: string;
      trunkSid?: string;
      trunkDomain?: string;
      defaultAreaCode?: string;
      fetchImpl?: FetchLike;
    },
  ) {}

  private authHeader(): string {
    return `Basic ${Buffer.from(
      `${this.options.username}:${this.options.password}`,
    ).toString("base64")}`;
  }

  private async request<T>(
    url: string,
    init: RequestInit,
  ): Promise<T> {
    const response = await (this.options.fetchImpl ?? fetch)(url, {
      ...init,
      signal: init.signal ?? AbortSignal.timeout(20_000),
      headers: {
        authorization: this.authHeader(),
        ...init.headers,
      },
    });
    const text = await response.text();
    let payload: unknown = null;
    if (text) {
      try {
        payload = JSON.parse(text);
      } catch {
        payload = text;
      }
    }
    if (!response.ok) {
      const object = asObject(payload);
      throw new VoiceProviderError(
        "twilio",
        response.status,
        optionalString(object?.message) ?? "Unexpected provider response",
      );
    }
    return payload as T;
  }

  private form(fields: Record<string, string>): URLSearchParams {
    const body = new URLSearchParams();
    for (const [key, value] of Object.entries(fields)) body.set(key, value);
    return body;
  }

  async reserveLocalNumber(input: LocalNumberRequest): Promise<ReservedPhoneNumber> {
    const areaCode = input.areaCode ?? this.options.defaultAreaCode;
    if (!areaCode || !/^\d{3}$/.test(areaCode)) {
      throw new Error("A three-digit area code is required to provision a number");
    }
    const suffix = createHash("sha256")
      .update(input.idempotencyKey)
      .digest("hex")
      .slice(0, 16);
    const friendlyName = `cloud-realtor-${suffix}`;
    const accountBase = `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(
      this.options.accountSid,
    )}`;

    // Twilio has no idempotency header for number purchases. A deterministic
    // FriendlyName lets an ambiguous retry reconcile the first purchase.
    const query = new URLSearchParams({
      FriendlyName: friendlyName,
      PageSize: "20",
    });
    const findReservedNumber = async (): Promise<ReservedPhoneNumber | null> => {
      const inventory = await this.request<{ incoming_phone_numbers?: TwilioNumber[] }>(
        `${accountBase}/IncomingPhoneNumbers.json?${query}`, { method: "GET" },
      );
      const matches = inventory?.incoming_phone_numbers?.filter(
        (number) => number.friendly_name === friendlyName,
      );
      if (!matches || matches.length > 1) {
        throw new AmbiguousVoiceProviderMutationError("Twilio number inventory");
      }
      const [number] = matches;
      if (!number) return null;
      if (!number.sid || !number.phone_number) {
        throw new AmbiguousVoiceProviderMutationError("Twilio number inventory");
      }
      return { phoneNumberSid: number.sid, e164: number.phone_number };
    };

    const existing = await findReservedNumber();
    if (existing) return existing;
    if (input.reconcileOnly) throw new AmbiguousVoiceProviderMutationError("Twilio number purchase");

    await input.setPurchaseAttempted(true);
    let created: TwilioNumber;
    try {
      created = await this.request<TwilioNumber>(
        `${accountBase}/IncomingPhoneNumbers.json`,
        {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: this.form({ AreaCode: areaCode, FriendlyName: friendlyName }),
        },
      );
    } catch (error) {
      // A timeout or 5xx can occur after Twilio has charged for the number.
      // Re-list using the deterministic name before allowing a retry.
      if (error instanceof VoiceProviderError && [400, 401, 403, 404, 422, 429].includes(error.status)) {
        await input.setPurchaseAttempted(false);
        throw error;
      }
      const purchased = await findReservedNumber().catch(() => null);
      if (purchased) return purchased;
      throw new AmbiguousVoiceProviderMutationError("Twilio number purchase", { cause: error });
    }
    if (!created.sid || !created.phone_number) {
      throw new AmbiguousVoiceProviderMutationError("Twilio number purchase");
    }
    return { phoneNumberSid: created.sid, e164: created.phone_number };
  }

  private async ensureTrunk(): Promise<TwilioTrunk> {
    if (this.options.trunkSid) {
      const trunk = await this.request<TwilioTrunk>(
        `https://trunking.twilio.com/v1/Trunks/${encodeURIComponent(
          this.options.trunkSid,
        )}`,
        { method: "GET" },
      );
      if (!trunk.sid || !trunk.domain_name) {
        throw new Error("Twilio trunk is missing its SID or domain");
      }
      return trunk;
    }

    const domain = this.options.trunkDomain;
    if (!domain) throw new Error("Twilio SIP trunk domain is not configured");
    const page = await this.request<{ trunks?: TwilioTrunk[] }>(
      "https://trunking.twilio.com/v1/Trunks?PageSize=1000",
      { method: "GET" },
    );
    const existing = page.trunks?.find(
      (trunk) => trunk.domain_name?.toLowerCase() === domain.toLowerCase(),
    );
    if (existing?.sid && existing.domain_name) return existing;

    const created = await this.request<TwilioTrunk>(
      "https://trunking.twilio.com/v1/Trunks",
      {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: this.form({
          FriendlyName: "Cloud Realtor Retell inbound",
          DomainName: domain,
        }),
      },
    );
    if (!created.sid || !created.domain_name) {
      throw new Error("Twilio did not return the created SIP trunk");
    }
    return created;
  }

  async configureRetellSipRouting(input: {
    phoneNumberSid: string;
    retellSipUri: string;
  }): Promise<SipRoutingResult> {
    if (input.retellSipUri !== "sip:sip.retellai.com") {
      throw new Error("Unexpected Retell origination address");
    }
    const trunk = await this.ensureTrunk();
    if (trunk.recording?.mode !== "do-not-record" || trunk.transfer_mode !== "disable-all" ||
        trunk.disaster_recovery_url) {
      throw new Error("Verify dedicated Twilio trunk recording, transfers, and fallback are disabled");
    }
    const urls = await this.request<{ origination_urls?: TwilioOriginationUrl[] }>(
      `https://trunking.twilio.com/v1/Trunks/${encodeURIComponent(
        trunk.sid as string,
      )}/OriginationUrls?PageSize=1000`,
      { method: "GET" },
    );
    if (!Array.isArray(urls.origination_urls) || urls.origination_urls.some(
      entry => entry.enabled !== false && entry.sip_url !== input.retellSipUri,
    )) throw new Error("Unexpected Twilio SIP origination route");
    let origination = urls.origination_urls.find(
      (entry) => entry.sip_url === input.retellSipUri,
    );
    if (origination && !origination.enabled) throw new Error("Retell SIP origination route is disabled");
    if (!origination?.sid) {
      origination = await this.request<TwilioOriginationUrl>(
        `https://trunking.twilio.com/v1/Trunks/${encodeURIComponent(
          trunk.sid as string,
        )}/OriginationUrls`,
        {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: this.form({
            SipUrl: input.retellSipUri,
            FriendlyName: "Retell inbound",
            Priority: "10",
            Weight: "10",
            Enabled: "true",
          }),
        },
      );
    }
    if (!origination.sid) {
      throw new Error("Twilio did not return the SIP origination URL");
    }

    const accountBase = `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(
      this.options.accountSid,
    )}`;
    await this.request(
      `${accountBase}/IncomingPhoneNumbers/${encodeURIComponent(
        input.phoneNumberSid,
      )}.json`,
      {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: this.form({ TrunkSid: trunk.sid as string }),
      },
    );

    return {
      trunkSid: trunk.sid as string,
      terminationUri: trunk.domain_name as string,
      originationUrlSid: origination.sid,
    };
  }

  async releaseNumber(phoneNumberSid: string): Promise<void> {
    try {
      await this.request(
        `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(
          this.options.accountSid,
        )}/IncomingPhoneNumbers/${encodeURIComponent(phoneNumberSid)}.json`,
        { method: "DELETE" },
      );
    } catch (error) {
      if (error instanceof VoiceProviderError && error.status === 404) return;
      throw error;
    }
  }
}
