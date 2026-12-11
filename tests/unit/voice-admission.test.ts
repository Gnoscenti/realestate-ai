import { createHmac, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { getSql } from "../../src/lib/db";
import { admitForwardedCall } from "../../src/lib/voice/admission.server";
import { countOverdueVoiceCalls } from "../../src/lib/voice/monitoring.server";
import { ensureVoiceAssistantDraft } from "../../src/lib/voice/repository.server";
import { ensurePersonalWorkspace, saveAgentProfile } from "../../src/lib/workspaces/repository.server";

const key = "admission-fixture";
const reason = "<sip:+18585550111@carrier.example>;reason=no-answer";
function request(to: string, id: string, diversion: string) {
  const raw = JSON.stringify({ event: "call_inbound", call_inbound: {
    call_id: id, to_number: to, custom_sip_headers: { diversion },
  } });
  const ts = Date.now();
  return { raw, sig: `v=${ts},d=${createHmac("sha256", key).update(raw + ts).digest("hex")}` };
}

async function fixture() {
  const sql = await getSql();
  const owner = randomUUID(), workspace = await ensurePersonalWorkspace(owner);
  await saveAgentProfile(owner, workspace.id, {
    displayName: "Beta Tester", businessPhone: "(858) 555-0111", timezone: "America/Los_Angeles",
  });
  const a = await ensureVoiceAssistantDraft(owner, workspace.id, sql);
  const agent = "agent_" + randomUUID(), phoneId = randomUUID();
  const to = "+1858" + String(parseInt(owner.slice(0, 6), 16) % 10000000).padStart(7, "0");
  await sql.query("update voice_assistants set status='active',provider_agent_id=$2,provider_agent_version=3 where id=$1", [a.id, agent]);
  await sql.query(`insert into voice_phone_numbers
    (id,workspace_id,assistant_id,e164,twilio_phone_number_sid,status,retell_imported_at)
    values ($1,$2,$3,$4,$5,'active',now())`, [phoneId, workspace.id, a.id, to, "PN" + owner]);
  await sql.query(`insert into workspace_entitlements (workspace_id,product,status,stripe_subscription_id,
    stripe_price_id,current_period_start,current_period_end,billing_verified_at,billing_event_id)
    values ($1,'voice_assistant','active',$2,$3,now()-interval '1 day',now()+interval '29 days',now(),$4)`,
    [workspace.id, "sub_" + owner, "price_" + owner, "evt_" + owner]);
  async function send(id: string, header = reason) {
    const { raw, sig } = request(to, id, header);
    return admitForwardedCall(raw, sig, key, sql);
  }
  async function complete(callId: string, seconds: number) {
    const id = randomUUID();
    await sql.query(`insert into voice_calls(id,workspace_id,assistant_id,phone_number_id,retell_call_id,status)
      values ($1,$2,$3,$4,$5,'ended')`, [id, workspace.id, a.id, phoneId, callId]);
    await sql.query(`insert into voice_usage_ledger(id,workspace_id,call_id,billable_seconds,occurred_at)
      values ($1,$2,$3,$4,now())`, [randomUUID(), workspace.id, id, seconds]);
  }
  return { sql, workspace, agent, to, send, complete };
}

describe("signed Retell pre-answer admission", () => {
  it("detects a missing terminal usage receipt even if Retell sends no final webhook", async () => {
    const f = await fixture();
    const id = randomUUID();
    await f.send(id);
    const before = await countOverdueVoiceCalls(f.sql);
    await f.sql.query("update voice_call_admissions set admitted_at=now()-interval '25 hours' where provider_call_id=$1", [id]);
    expect(await countOverdueVoiceCalls(f.sql)).toBe(before + 1);
    await f.complete(id, 60);
    expect(await countOverdueVoiceCalls(f.sql)).toBe(before);
  });

  it("refuses direct, unconditional, other-line, canceled and unsigned calls", async () => {
    const f = await fixture();
    const denied = { call_inbound: { reject: true } };
    for (const header of ["", reason.replace("no-answer", "unconditional"), reason.replace("0111", "0199")]) {
      expect(await f.send(randomUUID(), header)).toEqual(denied);
    }
    const { raw } = request(f.to, randomUUID(), reason);
    await expect(admitForwardedCall(raw, null, key, f.sql)).rejects.toThrow("signature");
    await f.sql.query("update workspace_entitlements set status='canceled' where workspace_id=$1", [f.workspace.id]);
    expect(await f.send(randomUUID())).toEqual(denied);
  });

  it("reserves remaining seconds once across races and retries, with no cross-account attribution", async () => {
    const [f, other] = await Promise.all([fixture(), fixture()]);
    await f.complete(randomUUID(), 11920);
    const ids = [randomUUID(), randomUUID()];
    const decisions = await Promise.all(ids.map(id => f.send(id)));
    const accepted = decisions.findIndex(d => "override_agent_id" in d.call_inbound!);
    expect(accepted).toBeGreaterThanOrEqual(0);
    expect(decisions[accepted]).toMatchObject({ call_inbound: {
      override_agent_id: f.agent, override_agent_version: 3,
      agent_override: { agent: { max_call_duration_ms: 80_000 } },
    } });
    expect(decisions[1 - accepted]).toEqual({ call_inbound: { reject: true } });
    expect(await f.send(ids[accepted])).toEqual(decisions[accepted]);
    expect(await other.send(ids[accepted])).toEqual({ call_inbound: { reject: true } });
    await f.complete(ids[accepted], 80);
    expect(await f.send(randomUUID())).toEqual({ call_inbound: { reject: true } });
    expect(await other.send(randomUUID())).toMatchObject({ call_inbound: { override_agent_id: other.agent } });
  });

});
