import { createFileRoute } from "@tanstack/react-router";
import { requireCronAuthorization } from "@/lib/voice/config.server";
import { processVoiceWebhookBatch } from "@/lib/voice/webhooks.server";
import {
  reconcileVoicePolicies,
  sweepVoiceRetention,
} from "@/lib/voice/maintenance.server";
import { processVoiceProvisioningBatch } from "@/lib/voice/provisioning.server";
import { drainPendingVoiceStripePolicies } from "@/lib/voice/billing.server";
import { countOverdueVoiceCalls, reportVoiceOperationalEvent } from "@/lib/voice/monitoring.server";

async function safeRun<T>(operation: string, work: () => Promise<T>): Promise<T | { error: true }> {
  try {
    return await work();
  } catch {
    await reportVoiceOperationalEvent("call_processing_error", { operation });
    return { error: true };
  }
}

async function runWebhookProcessor(request: Request): Promise<Response> {
  try {
    requireCronAuthorization(request);
  } catch {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }
  const provisioning = await safeRun("provisioning_worker", () => processVoiceProvisioningBatch());
  const webhooks = await safeRun("retell_worker", () => processVoiceWebhookBatch());
  const stripePolicies = await safeRun("stripe_worker", () => drainPendingVoiceStripePolicies());
  const policies = await safeRun("policy_worker", () => reconcileVoicePolicies());
  const retention = await safeRun("retention_worker", () => sweepVoiceRetention());
  const overdueCalls = await safeRun("call_completion_monitor", () => countOverdueVoiceCalls());
  const failed =
    "error" in provisioning || provisioning.deadLettered > 0 ||
    "error" in webhooks || webhooks.deadLettered > 0 || webhooks.quarantined > 0 ||
    "error" in stripePolicies || stripePolicies.pending > 0 ||
    "error" in policies || policies.failed > 0 ||
    "error" in retention || retention.providerDeletesFailed > 0 ||
    retention.missingAnalyses > 0 || overdueCalls !== 0;
  if (failed) {
    await reportVoiceOperationalEvent("call_processing_error", { operation: "maintenance_degraded" });
  }
  return Response.json({
    provisioning, webhooks, stripePolicies, policies, retention, overdueCalls,
  }, {
    status: failed ? 503 : 200,
    headers: { "cache-control": "no-store" },
  });
}

export const Route = createFileRoute("/api/internal/voice/process-webhooks")({
  server: {
    handlers: {
      GET: async ({ request }: { request: Request }) =>
        runWebhookProcessor(request),
      POST: async ({ request }: { request: Request }) =>
        runWebhookProcessor(request),
    },
  },
});
