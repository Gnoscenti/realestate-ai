import { getSql, type Sql } from "@/lib/db";
import { requireSoloVoiceWorkspace } from "./repository.server";
import { northAmericanPhone } from "./types";

/** Bind the checklist to a real forwarded, consented call on this number. */
export async function verifyForwardedTestCall(
  userId: string,
  workspaceId: string,
  testCaller: string,
  sqlOverride?: Sql,
): Promise<void> {
  const sql = sqlOverride ?? (await getSql());
  await requireSoloVoiceWorkspace(userId, workspaceId, sql);
  const caller = northAmericanPhone(testCaller);
  if (!caller)
    throw new Error("Enter the US number used for the consented test.");

  // Only the signed pre-answer webhook creates an admission. It validates
  // conditional diversion from the realtor's original business line.
  const result = await sql.query(
    `with checklist as (
       select workspace_id, forwarding_changed_at from voice_setup_checklists
        where workspace_id = $1 for update
     ), completed_tests as (
       select c.id, c.assistant_id, c.phone_number_id, c.consent_state, c.from_number,
              c.ended_at, c.provider_deleted_at, c.provider_delete_required, prompt.version
         from voice_call_admissions d
         join checklist on checklist.workspace_id = d.workspace_id
          and (checklist.forwarding_changed_at is null or d.admitted_at >= checklist.forwarding_changed_at)
         join voice_calls c on c.workspace_id = d.workspace_id and c.retell_call_id = d.provider_call_id
          and c.phone_number_id = d.phone_id
         join voice_phone_numbers n on n.id = d.phone_id and n.workspace_id = c.workspace_id
          and n.assistant_id = c.assistant_id
         join voice_assistants a on a.id = c.assistant_id and a.workspace_id = c.workspace_id
         join agent_profiles ap on ap.workspace_id = c.workspace_id
         join lateral (select version, provider_sync_state, created_at from voice_prompt_versions
           where assistant_id = a.id and workspace_id = a.workspace_id order by version desc limit 1) prompt on true
        where c.workspace_id = $1 and n.status = 'active' and a.status = 'active'
          and d.provider_agent_id = a.provider_agent_id and d.provider_agent_version = a.provider_agent_version
          and d.forwarding_profile_updated_at = ap.updated_at
          and prompt.provider_sync_state = 'synced' and d.admitted_at >= prompt.created_at
          and d.admitted_at >= n.assigned_at and d.admitted_at >= now() - interval '30 minutes'
          and c.duration_seconds > 0 and c.ended_at is not null
          and c.to_number = n.e164 and c.status = 'analyzed'
          and exists (select 1 from voice_webhook_events e where e.workspace_id = c.workspace_id
            and e.provider = 'retell' and e.provider_call_id = c.retell_call_id
            and e.event_type = 'call_analyzed' and e.signature_verified and e.processing_state = 'completed')
     ), field_call as (
       select accepted.* from completed_tests accepted
        where accepted.consent_state = 'accepted' and accepted.from_number = $2
          and exists (select 1 from completed_tests declined
            where declined.phone_number_id = accepted.phone_number_id
              and declined.consent_state = 'declined' and declined.from_number is null
              and declined.provider_deleted_at is not null and not declined.provider_delete_required)
        order by accepted.ended_at desc limit 1
     ) update voice_setup_checklists s set ready_at = now(), verified_call_id = f.id,
          verified_prompt_version = f.version
       from field_call f where s.workspace_id = $1 and s.assistant_id = f.assistant_id
        and s.conditional_forwarding_configured and s.disclosure_verified
        and s.declined_consent_verified and s.test_call_completed and s.call_log_verified
        and s.rollback_understood and s.broker_approval_confirmed returning s.workspace_id`,
    [workspaceId, caller],
  );
  if (!result.length)
    throw new Error(
      "Forwarding is unverified. Save the checklist and check both forwarded calls in Call Logs. Allow five minutes for the provider to delete the declined call, then verify within 30 minutes.",
    );
}
