import { afterEach, describe, expect, it, vi } from "vitest";
import { isVoiceAlertingConfigured, reportVoiceOperationalEvent } from "@/lib/voice/monitoring.server";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("voice operator alerts", () => {
  it.each(["", "https-reference", "http://example.invalid/notify"])(
    "keeps checkout closed without a valid HTTPS relay (%s)", (url) => {
      vi.stubEnv("VOICE_OPS_ALERT_WEBHOOK_URL", url);
      expect(isVoiceAlertingConfigured()).toBe(false);
    },
  );

  it("delivers all incident types with redacted workspace context", async () => {
    vi.stubEnv("VOICE_OPS_ALERT_WEBHOOK_URL", "https://relay.example.invalid/voice");
    const relay = vi.fn().mockResolvedValue(new Response(null, { status: 202 }));
    vi.stubGlobal("fetch", relay);
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(isVoiceAlertingConfigured()).toBe(true);
    for (const kind of ["provisioning_failure", "webhook_failure", "usage_limit_pause", "call_processing_error"] as const) {
      await reportVoiceOperationalEvent(kind, { operation: "drill", workspaceId: "private-owner-id" });
      const { body, redirect } = relay.mock.lastCall![1];
      expect(redirect).toBe("error");
      expect(JSON.parse(body)).toMatchObject({ kind, operation: "drill", workspace: expect.stringMatching(/^[a-f0-9]{16}$/) });
      expect(body).not.toContain("private-owner-id");
    }
  });

  it("marks delivery failure without leaking the secret URL or interrupting the worker", async () => {
    vi.stubEnv("VOICE_OPS_ALERT_WEBHOOK_URL", "https://relay.example.invalid/private-key");
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("private provider message")));
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    await reportVoiceOperationalEvent("webhook_failure", { operation: "stripe_delivery" });
    expect(log).toHaveBeenCalledWith("[voice-ops-delivery-failed]", expect.objectContaining({ kind: "webhook_failure" }));
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/private provider|private-key/);
  });
});
