import { getSql, type Sql } from "@/lib/db";
import { getAgentProfile } from "@/lib/workspaces/repository.server";
import { isVoiceChecklistComplete } from "./console";
import { getVoiceBillingAvailability } from "./billing.server";
import { getVoiceAllowanceStatus } from "./policy.server";
import { getLatestPromptVersion, getVoiceSetup, hasSoleVoiceOwner, requireSoloVoiceWorkspace } from "./repository.server";
import {
  northAmericanPhone,
  voicePromptCustomizationSchema,
  voiceSetupChecklistSchema,
  type VoiceConsoleState,
  type VoiceSetupChecklist,
} from "./types";

interface ChecklistRow {
  carrier: VoiceSetupChecklist["carrier"];
  device_platform: VoiceSetupChecklist["devicePlatform"];
  conditional_forwarding_configured: boolean;
  disclosure_verified: boolean;
  declined_consent_verified: boolean;
  test_call_completed: boolean;
  call_log_verified: boolean;
  rollback_understood: boolean;
  broker_approval_confirmed: boolean;
  verified_prompt_version?: number;
  current_field_call?: boolean;
}

function toChecklist(row?: ChecklistRow): VoiceSetupChecklist {
  return voiceSetupChecklistSchema.parse(
    row
      ? {
          carrier: row.carrier,
          devicePlatform: row.device_platform,
          conditionalForwardingConfigured:
            row.conditional_forwarding_configured,
          disclosureVerified: row.disclosure_verified,
          declinedConsentVerified: row.declined_consent_verified,
          testCallCompleted: row.test_call_completed,
          callLogVerified: row.call_log_verified,
          rollbackUnderstood: row.rollback_understood,
          brokerApprovalConfirmed: row.broker_approval_confirmed,
        }
      : {},
  );
}

export async function getVoiceConsoleState(
  userId: string,
  workspaceId: string,
  sqlOverride?: Sql,
): Promise<VoiceConsoleState> {
  const sql = sqlOverride ?? (await getSql());
  const workspace = await requireSoloVoiceWorkspace(userId, workspaceId, sql);
  const [profile, setup, prompt, allowance, billing, soleOwner, checklistRows, pushRows] =
    await Promise.all([
      getAgentProfile(userId, workspace.id, sql),
      getVoiceSetup(userId, workspace.id, sql),
      getLatestPromptVersion(userId, workspace.id, sql),
      getVoiceAllowanceStatus(workspace.id, sql),
      getVoiceBillingAvailability(userId, workspace.id, sql),
      hasSoleVoiceOwner(workspace.id, sql),
      sql.query<ChecklistRow>(
        `select carrier, device_platform, conditional_forwarding_configured,
                disclosure_verified, declined_consent_verified,
                test_call_completed, call_log_verified, rollback_understood,
                broker_approval_confirmed, verified_prompt_version,
                (ready_at is not null and exists (
                   select 1 from voice_phone_numbers n join voice_calls c
                     on c.phone_number_id = n.id and c.workspace_id = n.workspace_id
                    and c.assistant_id = n.assistant_id
                   join voice_call_admissions d on d.provider_call_id = c.retell_call_id
                    and d.workspace_id = n.workspace_id and d.phone_id = n.id
                   join agent_profiles ap on ap.workspace_id = n.workspace_id
                    and ap.updated_at = d.forwarding_profile_updated_at
                   join voice_assistants a on a.id = n.assistant_id and a.workspace_id = n.workspace_id
                    and a.provider_agent_id = d.provider_agent_id and a.provider_agent_version = d.provider_agent_version
                  where n.status = 'active'
                    and n.workspace_id = s.workspace_id and n.assistant_id = s.assistant_id
                    and c.id = s.verified_call_id and c.status = 'analyzed'
                    and c.consent_state = 'accepted'
                )) as current_field_call
           from voice_setup_checklists s
          where s.workspace_id = $1
          limit 1`,
        [workspace.id],
      ),
      sql.query<{ count: number }>(
        `select count(*)::bigint as count
           from push_subscriptions
          where workspace_id = $1 and user_id = $2 and revoked_at is null`,
        [workspace.id, userId],
      ),
    ]);

  const checklist = toChecklist(checklistRows[0]);
  const pushSaved = (pushRows[0]?.count ?? 0) > 0;

  return {
    workspaceId: workspace.id,
    profile: {
      ready: Boolean((profile?.businessName || profile?.displayName) && northAmericanPhone(profile.businessPhone)),
      label: profile?.businessName ?? profile?.displayName ?? null,
    },
    setup,
    entitlement: {
      ...allowance,
      reason: soleOwner ? allowance.reason : "VOICE_SOLE_MEMBERSHIP_REQUIRED",
      canProvision: allowance.state === "active" && soleOwner,
    },
    billing,
    customization: prompt?.customization ?? voicePromptCustomizationSchema.parse({}),
    checklist,
    readyForMissedCalls:
      soleOwner &&
      allowance.state === "active" &&
      setup.assistant.status === "active" &&
      Boolean(setup.phoneNumber) &&
      setup.promptSyncState === "synced" &&
      checklistRows[0]?.current_field_call === true &&
      checklistRows[0].verified_prompt_version === setup.promptVersion &&
      isVoiceChecklistComplete(checklist),
    push: pushSaved
      ? {
          status: "subscription_saved_delivery_not_configured",
          message:
            "A device subscription is stored, but this release has no push delivery worker. Check Call Logs for completed calls.",
        }
      : {
          status: "not_configured",
          message:
            "Native push is not configured in this release. Completed calls still appear in Call Logs.",
        },
  };
}

export async function saveVoiceSetupChecklist(
  userId: string,
  workspaceId: string,
  rawChecklist: VoiceSetupChecklist,
  sqlOverride?: Sql,
): Promise<VoiceSetupChecklist> {
  const sql = sqlOverride ?? (await getSql());
  const workspace = await requireSoloVoiceWorkspace(userId, workspaceId, sql);
  const setup = await getVoiceSetup(userId, workspace.id, sql);
  const checklist = voiceSetupChecklistSchema.parse(rawChecklist);
  const complete = isVoiceChecklistComplete(checklist);
  const rows = await sql.query<ChecklistRow>(
    `insert into voice_setup_checklists (
       workspace_id, assistant_id, carrier, device_platform,
       conditional_forwarding_configured, disclosure_verified,
       declined_consent_verified, test_call_completed, call_log_verified,
       rollback_understood, broker_approval_confirmed, ready_at,
       updated_by_user_id
     ) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,
               null,$13)
     on conflict (workspace_id) do update set
       assistant_id = excluded.assistant_id,
       carrier = excluded.carrier,
       device_platform = excluded.device_platform,
       conditional_forwarding_configured = excluded.conditional_forwarding_configured,
       disclosure_verified = excluded.disclosure_verified,
       declined_consent_verified = excluded.declined_consent_verified,
       test_call_completed = excluded.test_call_completed,
       call_log_verified = excluded.call_log_verified,
       rollback_understood = excluded.rollback_understood,
       broker_approval_confirmed = excluded.broker_approval_confirmed,
       forwarding_changed_at = case
         when voice_setup_checklists.carrier <> excluded.carrier
           or voice_setup_checklists.device_platform <> excluded.device_platform
           then now()
         else voice_setup_checklists.forwarding_changed_at
       end,
       ready_at = case
         when $12 and voice_setup_checklists.carrier = excluded.carrier
              and voice_setup_checklists.device_platform = excluded.device_platform
           then voice_setup_checklists.ready_at
         else null
       end,
       updated_by_user_id = excluded.updated_by_user_id,
       updated_at = now()
     returning carrier, device_platform, conditional_forwarding_configured,
               disclosure_verified, declined_consent_verified,
               test_call_completed, call_log_verified, rollback_understood,
               broker_approval_confirmed`,
    [
      workspace.id,
      setup.assistant.id,
      checklist.carrier,
      checklist.devicePlatform,
      checklist.conditionalForwardingConfigured,
      checklist.disclosureVerified,
      checklist.declinedConsentVerified,
      checklist.testCallCompleted,
      checklist.callLogVerified,
      checklist.rollbackUnderstood,
      checklist.brokerApprovalConfirmed,
      complete,
      userId,
    ],
  );
  return toChecklist(rows[0]);
}
