import { createHmac, randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { receiveRetellWebhook } from "../../src/routes/api/webhooks/retell";
import { sweepVoiceRetention } from "../../src/lib/voice/maintenance.server";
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
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("requires broker approval on public prompt saves", () => {
    expect(() =>
      approvedVoicePromptCustomizationSchema.parse({
        greeting: "Thanks for calling. How can I help today?",
        brokerApprovalConfirmed: false,
      }),
    ).toThrow();
  });

  it("keeps provider activation separate from verified field readiness", async () => {
    const signingKey = randomUUID();
    vi.stubEnv("RETELL_WEBHOOK_API_KEY", signingKey);
    vi.stubEnv("VOICE_OPS_ALERT_WEBHOOK_URL", "");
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
    const agentId = `agent_${randomUUID()}`;
    await sql.query(
      `update voice_assistants
          set status = 'active', provider_agent_id = $2, provider_agent_version = 1
        where id = $1`,
      [assistant.id, agentId],
    );
    const [phone] = await sql.query<{ e164: string }>(
      `insert into voice_phone_numbers (
         id, workspace_id, assistant_id, e164, twilio_phone_number_sid,
         status, assigned_at, retell_imported_at
       ) values ($1,$2,$3,$4,$5,'active',now(),now()) returning e164`,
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
    async function postSigned(payload: object, admission = false) {
      const body = JSON.stringify(payload);
      const timestamp = Date.now();
      const digest = createHmac("sha256", signingKey).update(body + timestamp).digest("hex");
      const url = "https://app.example/api/webhooks/retell" + (admission ? "?admission=1" : "");
      return receiveRetellWebhook(new Request(url, {
        method: "POST", body, headers: { "x-retell-signature": `v=${timestamp},d=${digest}` },
      }));
    }
    async function forwardedCall(consent?: "accepted" | "declined") {
      const call = { call_id: randomUUID(), to_number: phone.e164, from_number: caller };
      const decision = await postSigned({
        event: "call_inbound",
        call_inbound: {
          ...call,
          custom_sip_headers: { diversion: "<sip:+16195550101@carrier.example>;reason=no-answer" },
        },
      }, true);
      expect(await decision.json()).toMatchObject({
        call_inbound: { override_agent_id: agentId, override_agent_version: 1 },
      });
      const ended = {
        ...call, agent_id: agentId, call_type: "phone_call", direction: "inbound",
        duration_ms: 30_000, end_timestamp: Date.now(),
      };
      expect((await postSigned({ event: "call_ended", call: ended })).status).toBe(204);
      if (consent) {
        const result = await postSigned({
          event: "call_analyzed",
          call: { ...ended, call_analysis: { custom_analysis_data: { recording_consent: consent } } },
        });
        expect(result.status).toBe(204);
      }
      return call.call_id;
    }
    const verify = () => verifyForwardedTestCall(userId, workspace.id, caller, sql);
    const deleteCall = vi.fn<(id: string) => Promise<void>>().mockResolvedValue(undefined);
    await forwardedCall("accepted");
    await expect(verify()).rejects.toThrow("unverified");
    const declinedId = await forwardedCall("declined");
    await expect(verify()).rejects.toThrow("unverified");
    await sweepVoiceRetention(sql, { deleteCall });
    expect(deleteCall).toHaveBeenCalledWith(declinedId);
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
    await forwardedCall("accepted");
    await expect(verifyForwardedTestCall(userId, workspace.id, caller, sql)).rejects.toThrow("unverified");
    await forwardedCall("declined");
    await sweepVoiceRetention(sql, { deleteCall });
    await verifyForwardedTestCall(userId, workspace.id, caller, sql);
    expect((await getVoiceConsoleState(userId, workspace.id, sql)).readyForMissedCalls).toBe(true);
    // A settled call with no analysis must still reach the operator and deletion worker.
    const missingId = await forwardedCall();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    await sweepVoiceRetention(sql, { deleteCall });
    expect(deleteCall).not.toHaveBeenCalledWith(missingId);
    await sql.query(
      `update voice_webhook_events set received_at = now() - interval '11 minutes'
        where workspace_id = $1 and event_type = 'call_ended'`, [workspace.id],
    );
    expect((await sweepVoiceRetention(sql, { deleteCall })).missingAnalyses).toBe(1);
    expect(log).toHaveBeenCalledWith("[voice-ops]", expect.objectContaining({
      kind: "call_processing_error", operation: "missing_call_analysis",
    }));
    expect(deleteCall).toHaveBeenCalledWith(missingId);
    expect((await sweepVoiceRetention(sql, { deleteCall })).missingAnalyses).toBe(0);
    await sql.query(
      "update agent_profiles set business_phone = $2, updated_at = now() where workspace_id = $1",
      [workspace.id, "+16195550104"],
    );
    expect((await getVoiceConsoleState(userId, workspace.id, sql)).readyForMissedCalls).toBe(false);
  });
});
