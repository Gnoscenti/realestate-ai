import { getSql, type Sql } from "@/lib/db";
import { getVoiceAllowanceStatus } from "./policy.server";
import { verifyRetellSignature } from "./retell.server";

const denied = { call_inbound: { reject: true } } as const;
const MAX_CALL_SECONDS = 20 * 60;

function northAmericanPhone(value: string | null): string | null {
  const digits = value?.replace(/[\s()+.-]/g, "");
  if (digits && /^1?\d{10}$/.test(digits)) return "+1" + digits.slice(-10);
  return null;
}

// Allow only a single unambiguous diversion from the realtor's own line.
// Carrier headers with unknown formats stay closed until verified.
function forwardedLine(header: unknown): string | null {
  if (typeof header !== "string" || header.length > 1024 || header.includes(",")) return null;
  const address = /^\s*<(?:sips?:|tel:)(\+?\d+)(?:@[^>]+|;[^>]*)?>\s*;(.*)$/i.exec(header);
  if (!address) return null;
  const reasons = address[2].split(";").map(s => s.trim()).filter(s => /^reason=/i.test(s));
  return reasons.length === 1 && /^reason=(?:user-busy|no-answer|unavailable)$/i.test(reasons[0])
    ? northAmericanPhone(address[1]) : null;
}

interface AdmissionRow {
  provider_agent_id: string;
  provider_agent_version: number;
  reserved_seconds: number;
}

function allow(row: AdmissionRow) {
  return { call_inbound: {
    override_agent_id: row.provider_agent_id,
    override_agent_version: row.provider_agent_version,
    // Retell requires a 60-second minimum. The final partial minute is
    // reserved in full; any extra seconds are absorbed under the flat price.
    agent_override: { agent: { max_call_duration_ms: Math.max(60, row.reserved_seconds) * 1000 } },
  } };
}

/** Number-level pre-answer webhook. No default inbound agent is configured. */
export async function admitForwardedCall(
  raw: string, signature: string | null, key: string, sqlOverride?: Sql,
) {
  verifyRetellSignature(raw, signature, key);
  let payload;
  try { payload = JSON.parse(raw); } catch { throw new Error("Invalid Retell JSON"); }
  if (payload?.event === "chat_inbound") return { chat_inbound: { reject: true } };
  const call = payload?.call_inbound;
  const line = forwardedLine(call?.custom_sip_headers?.diversion);
  if (payload?.event !== "call_inbound" || !line ||
      typeof call?.call_id !== "string" || !/^[\w-]{1,240}$/.test(call.call_id) ||
      typeof call.to_number !== "string" || !/^\+1\d{10}$/.test(call.to_number)) return denied;

  const sql = sqlOverride ?? await getSql();
  return sql.transaction(async tx => {
    const [target] = await tx.query<{
      workspace_id: string; phone_id: string; business_phone: string | null;
      provider_agent_id: string; provider_agent_version: number;
    }>(
      `select a.workspace_id, p.id as phone_id, profile.business_phone,
              a.provider_agent_id, a.provider_agent_version
         from voice_phone_numbers p
         join voice_assistants a on a.workspace_id=p.workspace_id and a.id=p.assistant_id
         join agent_profiles profile on profile.workspace_id=p.workspace_id
         join workspaces w on w.id=p.workspace_id and w.kind='personal'
         join workspace_entitlements e on e.workspace_id=w.id and e.product='voice_assistant'
        where p.e164=$1 and p.status='active' and a.status='active'
          and p.retell_binding_intent_at is null and p.retell_imported_at is not null
          and a.provider_agent_id is not null and a.provider_agent_version is not null
          and exists (select 1 from workspace_memberships m where m.workspace_id=w.id
                        and m.role='owner' and w.id='personal:' || m.user_id)
          and not exists (select 1 from workspace_memberships m where m.workspace_id=w.id
                            and w.id <> 'personal:' || m.user_id)
        for update of e for share of profile`, [call.to_number],
    );
    if (!target || line !== northAmericanPhone(target.business_phone)) return denied;

    const [prior] = await tx.query<AdmissionRow & { phone_id: string; completed: boolean }>(
      `select r.*, exists (select 1 from voice_calls c
                           where c.retell_call_id=r.provider_call_id and c.status <> 'started') as completed
         from voice_call_admissions r where provider_call_id=$1`, [call.call_id],
    );
    if (prior && (prior.phone_id !== target.phone_id || prior.completed)) return denied;

    // Read outstanding reservations BEFORE completed usage. If a completion
    // races these statements, capacity can only be temporarily understated.
    const [pending] = await tx.query<{ seconds: number }>(
      `select coalesce(sum(r.reserved_seconds),0)::int as seconds
         from voice_call_admissions r
         join workspace_entitlements e on e.workspace_id=r.workspace_id and e.product='voice_assistant'
        where r.workspace_id=$1 and r.admitted_at>=e.current_period_start and r.admitted_at<e.current_period_end
          and not exists (select 1 from voice_calls c join voice_usage_ledger u
                            on u.workspace_id=c.workspace_id and u.call_id=c.id
                           where c.workspace_id=r.workspace_id and c.retell_call_id=r.provider_call_id)`,
      [target.workspace_id],
    );
    const allowance = await getVoiceAllowanceStatus(target.workspace_id, tx);
    if (allowance.state !== "active") return denied;
    if (prior) return allow(prior);
    const seconds = Math.min(MAX_CALL_SECONDS, allowance.remainingSeconds - Number(pending.seconds));
    if (seconds <= 0) return denied;
    const rows = await tx.query<AdmissionRow>(
      `insert into voice_call_admissions
         (provider_call_id,workspace_id,phone_id,provider_agent_id,provider_agent_version,reserved_seconds,forwarding_profile_updated_at)
       select $1,$2,$3,$4,$5,$6,updated_at from agent_profiles where workspace_id=$2
       on conflict (provider_call_id) do nothing
       returning provider_agent_id,provider_agent_version,reserved_seconds`,
      [call.call_id, target.workspace_id, target.phone_id, target.provider_agent_id,
        target.provider_agent_version, seconds],
    );
    return rows[0] ? allow(rows[0]) : denied;
  });
}
