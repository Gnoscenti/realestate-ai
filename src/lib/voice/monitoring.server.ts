import { createHash } from "node:crypto";
import { getSql, type Sql } from "@/lib/db";

type VoiceIncidentKind =
  | "provisioning_failure"
  | "webhook_failure"
  | "usage_limit_pause"
  | "call_processing_error";

function alertEndpoint(): URL | null {
  try {
    const url = new URL(process.env.VOICE_OPS_ALERT_WEBHOOK_URL ?? "");
    return url.protocol === "https:" && !url.username && !url.password ? url : null;
  } catch {
    return null;
  }
}

export function isVoiceAlertingConfigured(): boolean {
  return Boolean(alertEndpoint());
}

/** An admitted call should reach a terminal event even if its analysis is delayed. */
export async function countOverdueVoiceCalls(sqlOverride?: Sql): Promise<number> {
  const sql = sqlOverride ?? await getSql();
  const [row] = await sql.query<{ count: number }>(
    `select count(*)::int as count from voice_call_admissions d
      where d.admitted_at >= now() - interval '24 hours'
        and d.admitted_at + d.reserved_seconds * interval '1 second' + interval '10 minutes' < now()
        and not exists (select 1 from voice_calls c join voice_usage_ledger u
          on u.call_id = c.id and u.workspace_id = c.workspace_id
          where c.workspace_id = d.workspace_id and c.retell_call_id = d.provider_call_id
            and c.status in ('ended','analyzed','failed'))`,
  );
  if (row.count) await reportVoiceOperationalEvent("call_processing_error", { operation: "missing_terminal_call" });
  return row.count;
}

/** Only pass fixed operation names. Never send caller data, provider payloads or error text. */
export async function reportVoiceOperationalEvent(
  kind: VoiceIncidentKind,
  context: { operation?: string; workspaceId?: string } = {},
): Promise<void> {
  const operation = /^[a-z0-9_]{1,64}$/.test(context.operation ?? "")
    ? context.operation : "unspecified";
  const workspace = context.workspaceId
    ? createHash("sha256").update(context.workspaceId).digest("hex").slice(0, 16)
    : null;
  const event = {
    service: "realestate-ai.voice",
    environment: process.env.VERCEL_ENV ?? "local",
    kind, operation, workspace,
    occurredAt: new Date().toISOString(),
  };
  console.error("[voice-ops]", event);
  const endpoint = alertEndpoint();
  if (!endpoint) return;
  try {
    const response = await fetch(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(event),
      redirect: "error",
      signal: AbortSignal.timeout(1500),
    });
    if (response.ok) return;
  } catch {
    // The independent deployment-log alert covers an unavailable notification relay.
  }
  console.error("[voice-ops-delivery-failed]", { kind, operation, workspace });
}
