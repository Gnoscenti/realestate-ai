import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { getSql } from "../../src/lib/db";
import { verifyForwardedTestCall } from "../../src/lib/voice/forwarding.server";
import {
  getVoiceConsoleState,
  saveVoiceSetupChecklist,
} from "../../src/lib/voice/console.server";
import {
  ensureVoiceAssistantDraft,
  savePromptVersion,
} from "../../src/lib/voice/repository.server";
import {
  approvedVoicePromptCustomizationSchema,
  voiceSetupChecklistSchema,
} from "../../src/lib/voice/types";
import {
  ensurePersonalWorkspace,
  saveAgentProfile,
} from "../../src/lib/workspaces/repository.server";

const completeChecklist = voiceSetupChecklistSchema.parse({
  carrier: "verizon",
  devicePlatform: "iphone",
  conditionalForwardingConfigured: true,
  disclosureVerified: true,
  declinedConsentVerified: true,
  testCallCompleted: true,
  callLogVerified: true,
  rollbackUnderstood: true,
  brokerApprovalConfirmed: true,
});

describe("voice console persistence", () => {
  it("requires broker approval on public prompt saves", () => {
    expect(() =>
      approvedVoicePromptCustomizationSchema.parse({
        greeting: "Thanks for calling. How can I help today?",
        brokerApprovalConfirmed: false,
      }),
    ).toThrow();
  });

  it("keeps provider activation separate from verified field readiness", async () => {
    const userId = `voice-console-${randomUUID()}`;
    const workspace = await ensurePersonalWorkspace(userId);
    await saveAgentProfile(userId, workspace.id, {
      displayName: "Alex Agent",
      businessName: "Alex Realty",
      businessPhone: "+16195550101",
      timezone: "America/Los_Angeles",
    });
    const assistant = await ensureVoiceAssistantDraft(userId, workspace.id);
    const sql = await getSql();
    await sql.query(
      `insert into workspace_entitlements (
         workspace_id, product, status, stripe_subscription_id,
         stripe_price_id, billing_verified_at, billing_event_id,
         current_period_start, current_period_end
       ) values ($1, 'voice_assistant', 'active', $2, $3, now(), $4,
                 now(), now() + interval '30 days')`,
      [
        workspace.id,
        `sub_${randomUUID().replaceAll("-", "")}`,
        `price_${randomUUID().replaceAll("-", "")}`,
        `evt_${randomUUID().replaceAll("-", "")}`,
      ],
    );
    const prompt = await savePromptVersion(
      userId,
      workspace.id,
      {
        systemPrompt:
          "You are a disclosed inbound AI receptionist. Request consent before collecting a caller name or message. Never make outbound calls, send texts, transfer calls, negotiate, or provide regulated advice.",
        greeting: "Thanks for calling Alex Realty. How can I help today?",
        recordingDisclosure:
          "I am an AI assistant. This call may be recorded and transcribed. Do you consent?",
      },
      sql,
      {
        greeting: "Thanks for calling Alex Realty. How can I help today?",
        additionalInstructions: "Ask whether the caller is buying or selling.",
        collectLead: true,
        requestAppointment: true,
      },
    );
    await sql.query(
      `update voice_prompt_versions
          set provider_sync_state = 'synced'
        where id = $1`,
      [prompt.id],
    );
    await sql.query(
      `update voice_assistants
          set status = 'active', provider_agent_id = 'agent_test', provider_agent_version = 1
        where id = $1`,
      [assistant.id],
    );
    await sql.query(
      `insert into voice_phone_numbers (
         id, workspace_id, assistant_id, e164, twilio_phone_number_sid,
         status, assigned_at
       ) values ($1,$2,$3,$4,$5,'active',now())`,
      [
        `phone_${randomUUID()}`,
        workspace.id,
        assistant.id,
        `+1503${Math.floor(Math.random() * 10_000_000)
          .toString()
          .padStart(7, "0")}`,
        `PN${randomUUID().replaceAll("-", "")}`,
      ],
    );

    const providerOnly = await getVoiceConsoleState(userId, workspace.id, sql);
    expect(providerOnly.setup.assistant.status).toBe("active");
    expect(providerOnly.readyForMissedCalls).toBe(false);
    expect(providerOnly.customization.additionalInstructions).toContain("buying");
    expect(providerOnly.push.status).toBe("not_configured");

    await saveVoiceSetupChecklist(userId, workspace.id, completeChecklist, sql);
    const checklistOnly = await getVoiceConsoleState(userId, workspace.id, sql);
    expect(checklistOnly.checklist).toEqual(completeChecklist);
    expect(checklistOnly.readyForMissedCalls).toBe(false);

    const caller = "+16195550102";
    async function completedTest(consent: "accepted" | "declined", from: string | null) {
      const retellId = `test-${randomUUID()}`;
      await sql.query(
        `insert into voice_calls (id, workspace_id, assistant_id, phone_number_id, retell_call_id,
         from_number, to_number, status, consent_state, duration_seconds, started_at, ended_at)
       select $2, workspace_id, assistant_id, id, $2, $3, e164, 'analyzed', $4, 30, now(), now()
         from voice_phone_numbers where workspace_id = $1`,
        [workspace.id, retellId, from, consent],
      );
      await sql.query(
        `insert into voice_webhook_events (id, provider, workspace_id, event_key, provider_call_id,
         event_type, signature_verified, processing_state, payload)
       values ($1,'retell',$2,$1,$1,'call_analyzed',true,'completed','{}')`,
        [retellId, workspace.id],
      );
      return retellId;
    }
    async function admit(retellId: string) {
      await sql.query(
        `insert into voice_call_admissions (provider_call_id, workspace_id, phone_id, provider_agent_id,
         provider_agent_version, reserved_seconds, forwarding_profile_updated_at)
       select $2, n.workspace_id, n.id, 'agent_test', 1, 60, ap.updated_at
         from voice_phone_numbers n join agent_profiles ap on ap.workspace_id = n.workspace_id
        where n.workspace_id = $1`,
        [workspace.id, retellId],
      );
    }
    const acceptedId = await completedTest("accepted", caller);
    const declinedId = await completedTest("declined", null);
    // A signed completed call without evidence of carrier forwarding cannot pass.
    await expect(verifyForwardedTestCall(userId, workspace.id, caller, sql)).rejects.toThrow(
      "unverified",
    );
    await admit(acceptedId);
    await expect(verifyForwardedTestCall(userId, workspace.id, caller, sql)).rejects.toThrow(
      "unverified",
    );
    await admit(declinedId);
    await expect(
      verifyForwardedTestCall("another-realtor", workspace.id, caller, sql),
    ).rejects.toThrow("Workspace not found");
    await expect(
      verifyForwardedTestCall(userId, workspace.id, "+16195550103", sql),
    ).rejects.toThrow("unverified");
    await verifyForwardedTestCall(userId, workspace.id, caller, sql);
    expect((await getVoiceConsoleState(userId, workspace.id, sql)).readyForMissedCalls).toBe(true);
    await saveVoiceSetupChecklist(userId, workspace.id, { ...completeChecklist, carrier: "att" }, sql);
    expect((await getVoiceConsoleState(userId, workspace.id, sql)).readyForMissedCalls).toBe(false);
    await expect(verifyForwardedTestCall(userId, workspace.id, caller, sql)).rejects.toThrow("unverified");
    await admit(await completedTest("accepted", caller));
    await expect(verifyForwardedTestCall(userId, workspace.id, caller, sql)).rejects.toThrow("unverified");
    await admit(await completedTest("declined", null));
    await verifyForwardedTestCall(userId, workspace.id, caller, sql);
    expect((await getVoiceConsoleState(userId, workspace.id, sql)).readyForMissedCalls).toBe(true);
    await sql.query(
      "update agent_profiles set business_phone = $2, updated_at = now() where workspace_id = $1",
      [workspace.id, "+16195550104"],
    );
    expect((await getVoiceConsoleState(userId, workspace.id, sql)).readyForMissedCalls).toBe(false);
  });
});
