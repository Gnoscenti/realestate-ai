import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getSql } from "@/lib/db";
import { ensurePersonalWorkspace } from "@/lib/workspaces/repository.server";
import { BETA_LIFETIME_CUTOFF_ISO, hasAppAccess, emptyBilling, mirrorAccessFor, mirrorEntitlement } from "@/lib/billing";
import {
  getEntitlement,
  grantVerifiedCheckout,
  joinOrgLicense,
  redeemAccessCode,
  requireEntitlement,
} from "@/lib/billing/entitlement.server";
import {
  createOrgLicense,
  dailyOrgSeatCounts,
  generateOrgLicenseCode,
  getOrgLicense,
  hashAccessCode,
  listOrgLicenseSeats,
  orgSeatsToCsv,
  readmitOrgLicenseAgent,
  releaseOrgLicenseSeats,
  resetOrgLicenseSchemaCheck,
  rotateOrgLicenseCode,
  updateOrgLicense,
} from "@/lib/billing/org-license.server";

const DAY = 86_400_000;
const OPERATOR = "test-operator";

afterEach(() => vi.unstubAllEnvs());

async function agent(prefix: string, name?: string) {
  const userId = `${prefix}-${randomUUID()}`;
  const workspace = await ensurePersonalWorkspace(userId);
  const email = `${userId}@example.test`;
  if (name) {
    const sql = await getSql();
    await sql.query(`insert into "user" ("id", "name", "email", "emailVerified") values ($1, $2, $3, true)`, [
      userId,
      name,
      email,
    ]);
  }
  return { userId, workspace, email };
}

async function newLicense(seatCap = 3, overrides: Partial<Parameters<typeof createOrgLicense>[1]> = {}) {
  return createOrgLicense(await getSql(), {
    orgName: "Pilot Brokerage",
    codePrefix: "PILOT",
    seatCap,
    startsAt: new Date(Date.now() - DAY),
    endsAt: new Date(Date.now() + 90 * DAY),
    actor: OPERATOR,
    ...overrides,
  });
}

async function ownRow(workspaceId: string) {
  const sql = await getSql();
  const rows = await sql.query(
    `select status, stripe_customer_id, current_period_end, created_at
       from workspace_entitlements where workspace_id = $1 and product = 'realestate-ai-pro'`,
    [workspaceId],
  );
  return rows[0] ?? null;
}

describe("brokerage license codes", () => {
  it("issues a prefixed, unambiguous code and stores only its hash", async () => {
    expect(generateOrgLicenseCode("acme")).toMatch(/^ACME-[A-HJKMNP-Z2-9]{4}-[A-HJKMNP-Z2-9]{4}-[A-HJKMNP-Z2-9]{4}$/);
    const { license, code } = await newLicense();
    const sql = await getSql();
    const [row] = await sql.query<{ code_hash: string; code_prefix: string }>(
      "select code_hash, code_prefix from org_licenses where id = $1",
      [license.id],
    );
    expect(row.code_hash).toBe(hashAccessCode(code));
    expect(row.code_prefix).toBe("PILOT");
    expect(JSON.stringify(row)).not.toContain(code);
  });

  it("grants dated access through the normal code field", async () => {
    const { license, code } = await newLicense();
    const a = await agent("org-redeem");
    const result = await redeemAccessCode(a.userId, a.workspace.id, ` ${code.toLowerCase()} `);
    expect(result.entitlement).toMatchObject({
      active: true,
      source: "org_license",
      lifetime: false,
      currentPeriodEnd: license.endsAt,
      orgLicense: { licenseId: license.id, orgName: "Pilot Brokerage", endsAt: license.endsAt },
    });
    await expect(requireEntitlement(a.userId, a.workspace.id)).resolves.toMatchObject({ active: true });
    // A brokerage seat never writes the workspace's own grant.
    expect(await ownRow(a.workspace.id)).toBeNull();
  });

  // PGLite runs these transactions one at a time, so here this proves the cap
  // check. `npm run test:postgres` runs this file on real Postgres, where the
  // redemptions overlap and the license row lock is what holds the cap.
  it("(a) rejects redemption beyond the seat cap when redemptions are issued together", async () => {
    const { license, code } = await newLicense(2);
    const agents = await Promise.all([agent("cap-1"), agent("cap-2"), agent("cap-3")]);
    const results = await Promise.allSettled(
      agents.map((a) => redeemAccessCode(a.userId, a.workspace.id, code)),
    );
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(2);
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    expect(rejected).toHaveLength(1);
    expect(String(rejected[0].reason?.message)).toMatch(/All 2 seats .* are in use/);
    expect((await getOrgLicense(await getSql(), license.id)).seatsInUse).toBe(2);
  });

  it("(b) ends access at the license end date and refuses later redemptions", async () => {
    const { license, code } = await newLicense(5, { startsAt: new Date(Date.now() - 10 * DAY) });
    const a = await agent("end-a");
    await redeemAccessCode(a.userId, a.workspace.id, code);
    await updateOrgLicense(await getSql(), license.id, { endsAt: new Date(Date.now() - 60_000) }, OPERATOR);
    expect(await getEntitlement(a.userId, a.workspace.id)).toMatchObject({
      active: false,
      source: "none",
      orgLicense: null,
    });
    await expect(requireEntitlement(a.userId, a.workspace.id)).rejects.toThrow(/active plan/);
    const b = await agent("end-b");
    await expect(redeemAccessCode(b.userId, b.workspace.id, code)).rejects.toThrow(/has ended/);
  });

  it("does not open before the license start date", async () => {
    const { code } = await newLicense(5, { startsAt: new Date(Date.now() + DAY) });
    const a = await agent("not-yet");
    await expect(redeemAccessCode(a.userId, a.workspace.id, code)).rejects.toThrow(/not active yet/);
  });

  it("(c) canceling a license removes access for every redeemed workspace and closes their seats", async () => {
    const { license, code } = await newLicense(5);
    const agents = await Promise.all([agent("cancel-1"), agent("cancel-2")]);
    for (const a of agents) await redeemAccessCode(a.userId, a.workspace.id, code);
    const sql = await getSql();
    const canceled = await updateOrgLicense(sql, license.id, { status: "canceled" }, OPERATOR);
    expect(canceled).toMatchObject({ status: "canceled", seatsInUse: 0 });
    for (const a of agents) {
      expect(await getEntitlement(a.userId, a.workspace.id)).toMatchObject({ active: false, orgLicense: null });
    }
    const seats = await listOrgLicenseSeats(sql, license.id);
    expect(seats).toHaveLength(2);
    expect(seats.every((s) => s.endReason === "license_canceled" && s.seatEndedAt)).toBe(true);
    const closedEvents = await sql.query<{ seat_id: string }>(
      "select seat_id from org_license_events where license_id = $1 and kind = 'seat_released' order by seat_id",
      [license.id],
    );
    expect(closedEvents.map((e) => e.seat_id)).toEqual(seats.map((seat) => seat.seatId).sort());
    await expect(updateOrgLicense(sql, license.id, { status: "active" }, OPERATOR)).rejects.toThrow(/canceled/);
    const late = await agent("cancel-late");
    await expect(redeemAccessCode(late.userId, late.workspace.id, code)).rejects.toThrow(/no longer active/);
  });

  it("suspending pauses every seat and resuming restores them without re-redemption", async () => {
    const { license, code } = await newLicense(5);
    const a = await agent("suspend");
    await redeemAccessCode(a.userId, a.workspace.id, code);
    const sql = await getSql();
    await updateOrgLicense(sql, license.id, { status: "suspended" }, OPERATOR);
    expect((await getEntitlement(a.userId, a.workspace.id)).active).toBe(false);
    expect((await getOrgLicense(sql, license.id)).seatsInUse).toBe(1);
    await updateOrgLicense(sql, license.id, { status: "active" }, OPERATOR);
    expect(await getEntitlement(a.userId, a.workspace.id)).toMatchObject({ active: true, source: "org_license" });
  });

  it("(d)(f) leaves beta-round and paid lifetime grants untouched, and still gives those agents a separate, revocable seat", async () => {
    vi.stubEnv("BETA_LIFETIME_CUTOFF", BETA_LIFETIME_CUTOFF_ISO);
    const sql = await getSql();
    const beforeCutoff = new Date(Date.parse(BETA_LIFETIME_CUTOFF_ISO) - 5 * DAY).toISOString();
    const tester = await agent("lifetime-code");
    const payer = await agent("lifetime-paid");
    for (const [who, customer] of [
      [tester, "code"],
      [payer, `stripe:cs_legacy_${randomUUID()}`],
    ] as const) {
      await sql.query(
        `insert into workspace_entitlements
           (workspace_id, product, status, stripe_customer_id, current_period_start, current_period_end, created_at)
         values ($1, 'realestate-ai-pro', 'active', $2, $3::timestamptz, $3::timestamptz + interval '30 days', $3::timestamptz)`,
        [who.workspace.id, customer, beforeCutoff],
      );
    }
    const { license, code } = await newLicense(5);
    for (const who of [tester, payer]) {
      const before = await ownRow(who.workspace.id);
      const joined = await joinOrgLicense(who.userId, who.workspace.id, code);
      expect(joined.entitlement).toMatchObject({
        active: true,
        lifetime: true,
        currentPeriodEnd: null,
        orgLicense: { licenseId: license.id },
      });
      expect(["code", "stripe"]).toContain(joined.entitlement.source);
      expect(await ownRow(who.workspace.id)).toEqual(before);
    }
    expect((await getOrgLicense(sql, license.id)).seatsInUse).toBe(2);
    expect(await listOrgLicenseSeats(sql, license.id)).toHaveLength(2);

    await updateOrgLicense(sql, license.id, { status: "canceled" }, OPERATOR);
    for (const who of [tester, payer]) {
      expect(await getEntitlement(who.userId, who.workspace.id)).toMatchObject({
        active: true,
        lifetime: true,
        orgLicense: null,
      });
    }
  });

  it("(d) keeps the beta code list working beside brokerage codes", async () => {
    const a = await agent("beta-beside");
    const redeemed = await redeemAccessCode(a.userId, a.workspace.id, "RSF-BETA-01");
    expect(redeemed.entitlement).toMatchObject({ active: true, source: "code", orgLicense: null });
  });

  it("reports a brokerage seat that outlasts the agent's own 30-day purchase", async () => {
    const a = await agent("outlast");
    const paid = await grantVerifiedCheckout(a.userId, a.workspace.id, {
      sessionId: `cs_${randomUUID()}`,
      paid: true,
      demo: false,
    });
    expect(paid).toMatchObject({ source: "stripe", lifetime: false });
    const { license, code } = await newLicense(5);
    const joined = await joinOrgLicense(a.userId, a.workspace.id, code);
    expect(joined.entitlement).toMatchObject({ source: "org_license", currentPeriodEnd: license.endsAt });
  });

  it("joining from the Billing page accepts only brokerage codes", async () => {
    const a = await agent("join-only");
    await expect(joinOrgLicense(a.userId, a.workspace.id, "RSF-BETA-01")).rejects.toThrow(/not a brokerage code/);
    expect(await ownRow(a.workspace.id)).toBeNull();
  });

  it("allows one open seat per workspace across all licenses", async () => {
    const first = await newLicense(5);
    const second = await newLicense(5, { orgName: "Other Brokerage", codePrefix: "OTHER" });
    const a = await agent("one-seat");
    await redeemAccessCode(a.userId, a.workspace.id, first.code);
    await expect(redeemAccessCode(a.userId, a.workspace.id, first.code)).rejects.toThrow(/already active/);
    await expect(redeemAccessCode(a.userId, a.workspace.id, second.code)).rejects.toThrow(/another brokerage/);
  });

  it("never redeems across tenants", async () => {
    const { code } = await newLicense(5);
    const owner = await agent("tenant-owner");
    await expect(redeemAccessCode("stranger", owner.workspace.id, code)).rejects.toThrow("Workspace not found");
    await expect(joinOrgLicense("stranger", owner.workspace.id, code)).rejects.toThrow("Workspace not found");
  });

  it("(e)(g) releasing one agent ends only that seat, frees it, and keeps the history row", async () => {
    const { license, code } = await newLicense(2);
    const leaving = await agent("release-a", "Leaving Agent");
    const staying = await agent("release-b", "Staying Agent");
    await redeemAccessCode(leaving.userId, leaving.workspace.id, code);
    await redeemAccessCode(staying.userId, staying.workspace.id, code);
    const sql = await getSql();

    const released = await releaseOrgLicenseSeats(sql, {
      licenseId: license.id,
      agentEmail: leaving.email.toUpperCase(),
      actor: OPERATOR,
    });
    expect(released).toHaveLength(1);
    expect(released[0]).toMatchObject({ agentUserId: leaving.userId, endReason: "released" });
    expect(released[0].seatEndedAt).not.toBeNull();

    expect((await getEntitlement(leaving.userId, leaving.workspace.id)).active).toBe(false);
    expect(await getEntitlement(staying.userId, staying.workspace.id)).toMatchObject({ active: true });
    expect((await getOrgLicense(sql, license.id)).seatsInUse).toBe(1);

    // The shared code cannot undo the release: the agent stays out.
    await expect(redeemAccessCode(leaving.userId, leaving.workspace.id, code)).rejects.toThrow(/released your seat/);
    const replacement = await agent("release-c");
    await expect(redeemAccessCode(replacement.userId, replacement.workspace.id, code)).resolves.toMatchObject({
      entitlement: { active: true },
    });
    await expect(
      releaseOrgLicenseSeats(sql, { licenseId: license.id, workspaceId: leaving.workspace.id, actor: OPERATOR }),
    ).rejects.toThrow(/No open seat/);

    const history = await listOrgLicenseSeats(sql, license.id);
    expect(history.map((s) => [s.agentUserId, s.seatEndedAt === null])).toEqual([
      [leaving.userId, false],
      [staying.userId, true],
      [replacement.userId, true],
    ]);
    expect(history[0]).toMatchObject({ agentName: "Leaving Agent", agentEmail: leaving.email });
  });

  it("(g) exports seat history as CSV with spreadsheet formulas neutralized", async () => {
    const { license, code } = await newLicense(3);
    const tricky = await agent("csv", '=HYPERLINK("http://evil.test","Click")');
    await redeemAccessCode(tricky.userId, tricky.workspace.id, code);
    const rows = await listOrgLicenseSeats(await getSql(), license.id);
    const [header, line] = orgSeatsToCsv(rows).trim().split("\n");
    // The brokerage's version holds only what the contract promises.
    expect(header).toBe("agent_name,agent_email,seat_started_at,seat_ended_at,end_reason");
    expect(line).toContain(`"'=HYPERLINK(""http://evil.test"",""Click"")"`);
    expect(line).toContain(`"${tricky.email}"`);
    // Test emails embed the user id, so the seat id shows that ids are left out.
    expect(line).not.toContain(rows[0].seatId);
    const [operatorHeader, operatorLine] = orgSeatsToCsv(rows, { includeIds: true }).trim().split("\n");
    expect(operatorHeader).toBe(
      "agent_name,agent_email,seat_started_at,seat_ended_at,end_reason,seat_id,agent_user_id,workspace_id,readmitted_at",
    );
    expect(operatorLine).toContain(rows[0].seatId);
    expect(operatorLine).toContain(tricky.workspace.id);
  });

  it("(h) lets an operator change the end date and seat cap in place, without re-redemption", async () => {
    const { license, code } = await newLicense(2);
    const agents = await Promise.all([agent("edit-1"), agent("edit-2")]);
    for (const a of agents) await redeemAccessCode(a.userId, a.workspace.id, code);
    const sql = await getSql();
    const newEnd = new Date(Date.now() + 400 * DAY).toISOString();
    const updated = await updateOrgLicense(sql, license.id, { endsAt: newEnd, seatCap: 150 }, OPERATOR);
    expect(updated).toMatchObject({ seatCap: 150, endsAt: newEnd, seatsInUse: 2 });
    for (const a of agents) {
      expect(await getEntitlement(a.userId, a.workspace.id)).toMatchObject({ active: true, currentPeriodEnd: newEnd });
    }
    await expect(updateOrgLicense(sql, license.id, { seatCap: 1 }, OPERATOR)).rejects.toThrow(/Release seats first/);
    await expect(updateOrgLicense(sql, license.id, { seatCap: 150 }, OPERATOR)).rejects.toThrow(/Nothing to change/);
    await expect(
      updateOrgLicense(sql, license.id, { endsAt: new Date(Date.now() - 30 * DAY) }, OPERATOR),
    ).rejects.toThrow(/after the start date/);
  });

  it("records who created, changed, and redeemed seats", async () => {
    const { license, code } = await newLicense(3);
    const a = await agent("audit");
    await redeemAccessCode(a.userId, a.workspace.id, code);
    const sql = await getSql();
    await updateOrgLicense(sql, license.id, { seatCap: 4 }, "owner@example.test");
    await releaseOrgLicenseSeats(sql, { licenseId: license.id, workspaceId: a.workspace.id, actor: OPERATOR });
    const events = await sql.query<{ kind: string; actor: string; detail: unknown }>(
      "select kind, actor, detail from org_license_events where license_id = $1 order by created_at, kind",
      [license.id],
    );
    expect(events.map((e) => e.kind)).toEqual(["created", "seat_redeemed", "updated", "seat_released"]);
    expect(events[1].actor).toBe(`user:${a.userId}`);
    expect(events[2]).toMatchObject({ actor: "owner@example.test", detail: { seatCap: { from: 3, to: 4 } } });
  });

  it("ends access on its own when the end date passes", async () => {
    // Wide enough for a remote Postgres under test:postgres.
    const { code } = await newLicense(2, { endsAt: new Date(Date.now() + 3_000) });
    const a = await agent("natural-end");
    await redeemAccessCode(a.userId, a.workspace.id, code);
    expect((await getEntitlement(a.userId, a.workspace.id)).active).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 3_200));
    expect(await getEntitlement(a.userId, a.workspace.id)).toMatchObject({ active: false, orgLicense: null });
  });

  it("lets an operator re-admit a released agent, or release without blocking a rejoin", async () => {
    const { license, code } = await newLicense(3);
    const sql = await getSql();
    const back = await agent("readmit", "Returning Agent");
    await redeemAccessCode(back.userId, back.workspace.id, code);
    await releaseOrgLicenseSeats(sql, { licenseId: license.id, workspaceId: back.workspace.id, actor: OPERATOR });
    await expect(redeemAccessCode(back.userId, back.workspace.id, code)).rejects.toThrow(/released your seat/);
    const readmitted = await readmitOrgLicenseAgent(sql, { licenseId: license.id, agentEmail: back.email, actor: OPERATOR });
    expect(readmitted[0].readmittedAt).not.toBeNull();
    await expect(redeemAccessCode(back.userId, back.workspace.id, code)).resolves.toMatchObject({
      entitlement: { active: true, source: "org_license" },
    });
    await expect(
      readmitOrgLicenseAgent(sql, { licenseId: license.id, workspaceId: back.workspace.id, actor: OPERATOR }),
    ).rejects.toThrow(/No released agent/);
    // A re-admission is used once: a second release blocks the agent again.
    await releaseOrgLicenseSeats(sql, { licenseId: license.id, workspaceId: back.workspace.id, actor: OPERATOR });
    await expect(redeemAccessCode(back.userId, back.workspace.id, code)).rejects.toThrow(/released your seat/);

    const mistaken = await agent("allow-rejoin");
    await redeemAccessCode(mistaken.userId, mistaken.workspace.id, code);
    await releaseOrgLicenseSeats(sql, {
      licenseId: license.id,
      workspaceId: mistaken.workspace.id,
      allowRejoin: true,
      actor: OPERATOR,
    });
    await expect(redeemAccessCode(mistaken.userId, mistaken.workspace.id, code)).resolves.toMatchObject({
      entitlement: { active: true },
    });
  });

  it("rotates a leaked code without touching seats already taken", async () => {
    const { license, code } = await newLicense(3);
    const seated = await agent("rotate-seated");
    await redeemAccessCode(seated.userId, seated.workspace.id, code);
    const sql = await getSql();
    const rotated = await rotateOrgLicenseCode(sql, license.id, OPERATOR);
    expect(rotated.code).not.toBe(code);
    expect(rotated.code.startsWith("PILOT-")).toBe(true);
    expect((await getEntitlement(seated.userId, seated.workspace.id)).active).toBe(true);
    const late = await agent("rotate-late");
    await expect(redeemAccessCode(late.userId, late.workspace.id, code)).rejects.toThrow(/Invalid code/);
    await expect(redeemAccessCode(late.userId, late.workspace.id, rotated.code)).resolves.toMatchObject({
      entitlement: { active: true },
    });
    await updateOrgLicense(sql, license.id, { status: "canceled" }, OPERATOR);
    await expect(rotateOrgLicenseCode(sql, license.id, OPERATOR)).rejects.toThrow(/canceled/);
  });

  it("closes a seat on an ended or suspended license when the agent joins another brokerage", async () => {
    const sql = await getSql();
    const ended = await newLicense(3, { startsAt: new Date(Date.now() - 10 * DAY) });
    const paused = await newLicense(3, { orgName: "Paused Brokerage", codePrefix: "PAUSE" });
    const next = await newLicense(3, { orgName: "Next Brokerage", codePrefix: "NEXT" });
    const mover = await agent("supersede-ended");
    const other = await agent("supersede-paused");
    await redeemAccessCode(mover.userId, mover.workspace.id, ended.code);
    await redeemAccessCode(other.userId, other.workspace.id, paused.code);
    await updateOrgLicense(sql, ended.license.id, { endsAt: new Date(Date.now() - 60_000) }, OPERATOR);
    await updateOrgLicense(sql, paused.license.id, { status: "suspended" }, OPERATOR);
    for (const [who, old] of [
      [mover, ended],
      [other, paused],
    ] as const) {
      await expect(joinOrgLicense(who.userId, who.workspace.id, next.code)).resolves.toMatchObject({
        entitlement: { active: true, orgLicense: { licenseId: next.license.id } },
      });
      const [closed] = await listOrgLicenseSeats(sql, old.license.id);
      expect(closed).toMatchObject({ agentUserId: who.userId, endReason: "superseded" });
      expect(closed.seatEndedAt).not.toBeNull();
      // The brokerage's roster says the agent ended it, not where they went.
      expect(orgSeatsToCsv([closed])).toContain('"ended_by_agent"');
    }
  });

  it("keeps the old seat when a redemption that would supersede it is refused", async () => {
    const sql = await getSql();
    const home = await newLicense(3, { orgName: "Home Brokerage", codePrefix: "HOME" });
    const full = await newLicense(1, { orgName: "Full Brokerage", codePrefix: "FULL" });
    const seated = await agent("full-target-seated");
    const mover = await agent("full-target-mover");
    await redeemAccessCode(seated.userId, seated.workspace.id, full.code);
    await redeemAccessCode(mover.userId, mover.workspace.id, home.code);
    await updateOrgLicense(sql, home.license.id, { status: "suspended" }, OPERATOR);
    await expect(joinOrgLicense(mover.userId, mover.workspace.id, full.code)).rejects.toThrow(/All 1 seats/);
    const [stillOpen] = await listOrgLicenseSeats(sql, home.license.id);
    expect(stillOpen).toMatchObject({ agentUserId: mover.userId, seatEndedAt: null, endReason: null });
    const released = await sql.query(
      "select 1 from org_license_events where license_id = $1 and kind = 'seat_released'",
      [home.license.id],
    );
    expect(released).toHaveLength(0);
    await updateOrgLicense(sql, home.license.id, { status: "active" }, OPERATOR);
    expect(await getEntitlement(mover.userId, mover.workspace.id)).toMatchObject({
      active: true,
      orgLicense: { licenseId: home.license.id },
    });
  });

  it("says which kind of code was redeemed, so the browser never guesses", async () => {
    const { code } = await newLicense(2);
    const a = await agent("kind-brokerage");
    await expect(redeemAccessCode(a.userId, a.workspace.id, code)).resolves.toMatchObject({ kind: "brokerage" });
    const b = await agent("kind-beta");
    await expect(redeemAccessCode(b.userId, b.workspace.id, "RSF-BETA-01")).resolves.toMatchObject({ kind: "beta" });
  });

  it("logs refused redemptions against the license for support", async () => {
    const { license, code } = await newLicense(1);
    const first = await agent("refused-1");
    const second = await agent("refused-2");
    await redeemAccessCode(first.userId, first.workspace.id, code);
    await expect(redeemAccessCode(second.userId, second.workspace.id, code)).rejects.toThrow(/All 1 seats/);
    const sql = await getSql();
    const refused = await sql.query<{ actor: string; detail: { reason: string; workspaceId: string } }>(
      "select actor, detail from org_license_events where license_id = $1 and kind = 'seat_refused'",
      [license.id],
    );
    expect(refused).toHaveLength(1);
    expect(refused[0]).toMatchObject({ actor: `user:${second.userId}`, detail: { workspaceId: second.workspace.id } });
    expect(refused[0].detail.reason).toMatch(/All 1 seats/);
    expect(JSON.stringify(refused)).not.toContain(code);
    // Re-entering an active code is refused without an audit row per attempt.
    await expect(redeemAccessCode(first.userId, first.workspace.id, code)).rejects.toThrow(/already active/);
    const after = await sql.query("select 1 from org_license_events where license_id = $1 and kind = 'seat_refused'", [
      license.id,
    ]);
    expect(after).toHaveLength(1);
  });

  it("refuses to delete a workspace that holds seat history", async () => {
    const { code } = await newLicense(2);
    const a = await agent("keep-history");
    await redeemAccessCode(a.userId, a.workspace.id, code);
    const sql = await getSql();
    await expect(sql.query("delete from workspaces where id = $1", [a.workspace.id])).rejects.toThrow();
  });

  it("keeps everyone's own access working if code deploys before migration 0026", async () => {
    const a = await agent("deploy-order");
    await redeemAccessCode(a.userId, a.workspace.id, "RSF-BETA-01");
    const sql = await getSql();
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const rollback = new Error("roll back the simulated missing migration");
    resetOrgLicenseSchemaCheck();
    await expect(
      sql.transaction(async (tx) => {
        await tx.query("alter table org_license_seats rename to org_license_seats_not_yet_migrated");
        expect(await getEntitlement(a.userId, a.workspace.id, tx)).toMatchObject({
          active: true,
          source: "code",
          orgLicense: null,
        });
        // The caller's transaction must still be usable afterwards (callers
        // such as startVisibilityBatch check access inside one).
        await expect(tx.query("select 1 as still_usable")).resolves.toEqual([{ still_usable: 1 }]);
        throw rollback;
      }),
    ).rejects.toBe(rollback);
    expect(errors).toHaveBeenCalledWith(expect.stringMatching(/0026_org_licenses\.sql is not applied/));
    errors.mockRestore();
    resetOrgLicenseSchemaCheck();
    // The rename was rolled back.
    expect((await getEntitlement(a.userId, a.workspace.id)).active).toBe(true);
  });

  it("mirrors a seat that outlasts the agent's own purchase after joining", () => {
    const ownEnd = new Date(Date.now() + 5 * DAY).toISOString();
    const seatEnd = new Date(Date.now() + 90 * DAY).toISOString();
    const paid = { ...emptyBilling(), ...mirrorAccessFor("stripe"), currentPeriodEnd: ownEnd, introEndsAt: ownEnd };
    const next = mirrorEntitlement(paid, { active: true, source: "org_license", currentPeriodEnd: seatEnd });
    expect(next).toMatchObject({ status: "active", source: "org_license", currentPeriodEnd: seatEnd, introEndsAt: null });
    // Nothing to change when the browser already matches the server.
    expect(mirrorEntitlement(next!, { active: true, source: "org_license", currentPeriodEnd: seatEnd })).toBeNull();
    expect(mirrorEntitlement(paid, { active: false, source: "none", currentPeriodEnd: null })).toBeNull();
    // A beta code keeps its existing mirror and code.
    const beta = mirrorEntitlement({ ...emptyBilling(), redeemedCode: "RSF-BETA-01" }, {
      active: true,
      source: "code",
      currentPeriodEnd: null,
    });
    expect(beta).toMatchObject({ status: "code", source: "free_code", redeemedCode: "RSF-BETA-01" });
  });

  it("mirrors a brokerage seat in the browser as dated access", () => {
    expect(mirrorAccessFor("org_license")).toEqual({ status: "active", source: "org_license" });
    expect(mirrorAccessFor("code")).toEqual({ status: "code", source: "free_code" });
    const ended = { ...emptyBilling(), ...mirrorAccessFor("org_license"), currentPeriodEnd: new Date(Date.now() - 1_000).toISOString() };
    expect(hasAppAccess(ended)).toBe(false);
    const running = { ...ended, currentPeriodEnd: new Date(Date.now() + DAY).toISOString() };
    expect(hasAppAccess(running)).toBe(true);
  });

  it("validates operator input", async () => {
    const sql = await getSql();
    const base = { orgName: "X", codePrefix: "XX", seatCap: 1, endsAt: new Date(Date.now() + DAY), actor: OPERATOR };
    await expect(createOrgLicense(sql, { ...base, codePrefix: "P!" })).rejects.toThrow(/prefix/);
    await expect(createOrgLicense(sql, { ...base, seatCap: 0 })).rejects.toThrow(/seat cap/);
    await expect(createOrgLicense(sql, { ...base, seatCap: 2.5 })).rejects.toThrow(/seat cap/);
    await expect(createOrgLicense(sql, { ...base, orgName: "  " })).rejects.toThrow(/name/);
    await expect(createOrgLicense(sql, { ...base, actor: " " })).rejects.toThrow(/who is making/);
    await expect(
      createOrgLicense(sql, { ...base, startsAt: new Date(Date.now() - 2 * DAY), endsAt: new Date(Date.now() - DAY) }),
    ).rejects.toThrow(/future/);
    await expect(createOrgLicense(sql, { ...base, endsAt: new Date(Date.now() - DAY) })).rejects.toThrow(/after the start/);
    await expect(createOrgLicense(sql, { ...base, endsAt: "not a date" })).rejects.toThrow(/valid date/);
    const { license } = await newLicense(1);
    await expect(
      releaseOrgLicenseSeats(sql, { licenseId: license.id, seatId: "a", workspaceId: "b", actor: OPERATOR }),
    ).rejects.toThrow(/exactly one/);
    await expect(
      updateOrgLicense(sql, license.id, { status: "revoked" as never }, OPERATOR),
    ).rejects.toThrow(/Status must be/);
  });
});

describe("brokerage roster counts", () => {
  it("counts the highest number of seats active on any single local day", async () => {
    const sql = await getSql();
    // Midnight 2026-01-01 in Los Angeles.
    const { license } = await newLicense(10, { startsAt: "2026-01-01T08:00:00.000Z" });
    const seat = async (startedAt: string, endedAt: string | null) => {
      const a = await agent("peak");
      await sql.query(
        `insert into org_license_seats (id, license_id, workspace_id, agent_user_id, seat_started_at, seat_ended_at, end_reason)
         values ($1, $2, $3, $4, $5::timestamptz, $6::timestamptz, $7)`,
        [randomUUID(), license.id, a.workspace.id, a.userId, startedAt, endedAt, endedAt ? "released" : null],
      );
    };
    await seat("2026-01-02T18:00:00.000Z", "2026-01-04T10:00:00.000Z"); // LA Jan 2 10:00 to Jan 4 02:00
    await seat("2026-01-03T20:00:00.000Z", null); // LA Jan 3 12:00, still open
    await seat("2026-01-03T07:30:00.000Z", "2026-01-03T08:30:00.000Z"); // LA Jan 2 23:30 to Jan 3 00:30

    const counts = await dailyOrgSeatCounts(sql, license.id, { from: "2026-01-01", to: "2026-01-05" });
    expect(counts.days).toEqual([
      { day: "2026-01-01", seats: 0 },
      { day: "2026-01-02", seats: 2 },
      { day: "2026-01-03", seats: 3 },
      { day: "2026-01-04", seats: 2 },
      { day: "2026-01-05", seats: 1 },
    ]);
    expect(counts).toMatchObject({ peak: 3, peakDay: "2026-01-03" });

    // The same seats counted on UTC days peak differently, so the zone matters.
    const utc = await dailyOrgSeatCounts(sql, license.id, { from: "2026-01-01", to: "2026-01-05", timeZone: "UTC" });
    expect(utc.days.map((d) => d.seats)).toEqual([0, 1, 3, 2, 1]);

    // Days before the license starts and days that have not begun are not counted.
    const before = await dailyOrgSeatCounts(sql, license.id, { from: "2025-12-30", to: "2025-12-31" });
    expect(before.days.map((d) => d.seats)).toEqual([0, 0]);
    const future = new Date(Date.now() + 5 * DAY).toISOString().slice(0, 10);
    expect((await dailyOrgSeatCounts(sql, license.id, { from: future, to: future })).days).toEqual([]);

    // A release and rejoin on the same local day is one agent, not two.
    const rejoiner = await agent("peak-rejoin");
    for (const [start, end] of [
      ["2026-01-05T17:00:00.000Z", "2026-01-05T18:00:00.000Z"],
      ["2026-01-05T19:00:00.000Z", "2026-01-05T20:00:00.000Z"],
    ]) {
      await sql.query(
        `insert into org_license_seats (id, license_id, workspace_id, agent_user_id, seat_started_at, seat_ended_at, end_reason, readmitted_at)
         values ($1, $2, $3, $4, $5::timestamptz, $6::timestamptz, 'released', $6::timestamptz)`,
        [randomUUID(), license.id, rejoiner.workspace.id, rejoiner.userId, start, end],
      );
    }
    const withRejoin = await dailyOrgSeatCounts(sql, license.id, { from: "2026-01-05", to: "2026-01-05" });
    expect(withRejoin.days).toEqual([{ day: "2026-01-05", seats: 2 }]);

    await expect(dailyOrgSeatCounts(sql, license.id, { from: "2026-01-05", to: "2026-01-01" })).rejects.toThrow(
      /on or after/,
    );
    await expect(
      dailyOrgSeatCounts(sql, license.id, { from: "2026-01-01", to: "2026-01-02", timeZone: "Mars/Olympus" }),
    ).rejects.toThrow(/time zone/);
    // Intl accepts numeric offsets, but Postgres would flip their sign.
    await expect(
      dailyOrgSeatCounts(sql, license.id, { from: "2026-01-01", to: "2026-01-02", timeZone: "+05:00" }),
    ).rejects.toThrow(/time zone name/);
  });
});
