/**
 * Brokerage (organization) licenses: seat-capped, dated, revocable access.
 *
 * A brokerage gets one code. Each agent who redeems it takes a seat until the
 * seat is released, the license is canceled, or the license end date passes.
 * Seats live in their own tables (migration 0026), never in
 * `workspace_entitlements`, so an agent's own paid, code, or beta-round
 * lifetime grant is untouched by anything that happens to a brokerage seat.
 *
 * Operators manage licenses with `scripts/org-license.mjs`, which calls the
 * functions below. Every operator change and every redemption is written to
 * `org_license_events`.
 */
import { createHash, randomInt, randomUUID } from "node:crypto";
import type { Sql } from "@/lib/db";
import { normalizeCode } from "@/lib/billing";

/** Brokerage billing days are counted in the brokerage's local time. */
export const ORG_LICENSE_TIME_ZONE = "America/Los_Angeles";
// No 0/O, 1/I/L: codes are read aloud and typed from printed onboarding sheets.
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const CODE_GROUPS = 3;
const CODE_GROUP_LENGTH = 4;
const MAX_SEAT_CAP = 10_000;
const MAX_REPORT_DAYS = 400;

export type OrgLicenseStatus = "active" | "suspended" | "canceled";

export type OrgLicense = {
  id: string;
  orgName: string;
  codePrefix: string;
  seatCap: number;
  seatsInUse: number;
  startsAt: string;
  endsAt: string;
  status: OrgLicenseStatus;
  createdAt: string;
  updatedAt: string;
};

/** The open, currently valid seat that gives a workspace brokerage access. */
export type OrgSeat = {
  seatId: string;
  licenseId: string;
  orgName: string;
  endsAt: string;
};

export type OrgSeatRecord = {
  seatId: string;
  licenseId: string;
  workspaceId: string;
  agentUserId: string;
  agentName: string | null;
  agentEmail: string | null;
  seatStartedAt: string;
  seatEndedAt: string | null;
  endReason: "released" | "license_canceled" | "superseded" | null;
  /** When an operator let this released agent rejoin the license. */
  readmittedAt: string | null;
};

/** A refusal whose message is safe to show the person who caused it. */
export class OrgLicenseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OrgLicenseError";
  }
}

/** sha256 of the normalized code; the same hash beta codes use. */
export function hashAccessCode(code: string): string {
  return createHash("sha256").update(normalizeCode(code)).digest("hex");
}

/** A new code such as `ACME-7KQM-X3VT-9HNC` (about 59 bits of randomness). */
export function generateOrgLicenseCode(prefix: string): string {
  const groups = Array.from({ length: CODE_GROUPS }, () =>
    Array.from({ length: CODE_GROUP_LENGTH }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join(""),
  );
  return [normalizePrefix(prefix), ...groups].join("-");
}

function normalizePrefix(prefix: string): string {
  const value = normalizeCode(prefix);
  if (!/^[A-Z0-9]{2,8}$/.test(value)) {
    throw new OrgLicenseError("The code prefix must be 2 to 8 letters or digits, for example ACME.");
  }
  return value;
}

function iso(value: string | Date): string {
  return (value instanceof Date ? value : new Date(value)).toISOString();
}

function isoOrNull(value: string | Date | null): string | null {
  return value == null ? null : iso(value);
}

function parseInstant(value: string | Date, label: string): Date {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) throw new OrgLicenseError(`${label} is not a valid date.`);
  return date;
}

function parseSeatCap(value: number): number {
  if (!Number.isInteger(value) || value < 1 || value > MAX_SEAT_CAP) {
    throw new OrgLicenseError(`The seat cap must be a whole number from 1 to ${MAX_SEAT_CAP}.`);
  }
  return value;
}

function parseOrgName(value: string): string {
  const name = value.trim();
  if (!name || name.length > 200) throw new OrgLicenseError("The brokerage name must be 1 to 200 characters.");
  return name;
}

function parseActor(value: string): string {
  const actor = value.trim();
  if (!actor || actor.length > 200) throw new OrgLicenseError("Say who is making this change (1 to 200 characters).");
  return actor;
}

type LicenseRow = {
  id: string;
  org_name: string;
  code_prefix: string;
  seat_cap: number;
  seats_in_use: number;
  starts_at: string | Date;
  ends_at: string | Date;
  status: OrgLicenseStatus;
  created_at: string | Date;
  updated_at: string | Date;
};

const LICENSE_SELECT = `select l.id, l.org_name, l.code_prefix, l.seat_cap, l.starts_at, l.ends_at,
         l.status, l.created_at, l.updated_at,
         (select count(*) from org_license_seats s
           where s.license_id = l.id and s.seat_ended_at is null) as seats_in_use
    from org_licenses l`;

function toLicense(row: LicenseRow): OrgLicense {
  return {
    id: row.id,
    orgName: row.org_name,
    codePrefix: row.code_prefix,
    seatCap: Number(row.seat_cap),
    seatsInUse: Number(row.seats_in_use),
    startsAt: iso(row.starts_at),
    endsAt: iso(row.ends_at),
    status: row.status,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

async function logEvent(
  sql: Sql,
  event: { licenseId: string; seatId?: string | null; kind: string; actor: string; detail?: Record<string, unknown> },
): Promise<void> {
  await sql.query(
    `insert into org_license_events (id, license_id, seat_id, kind, actor, detail)
     values ($1, $2, $3, $4, $5, $6::jsonb)`,
    [randomUUID(), event.licenseId, event.seatId ?? null, event.kind, event.actor, JSON.stringify(event.detail ?? {})],
  );
}

/** Lock a license row for the rest of the transaction, or refuse an unknown id. */
async function lockLicense(sql: Sql, licenseId: string): Promise<void> {
  const rows = await sql.query("select id from org_licenses where id = $1 for update", [licenseId]);
  if (!rows[0]) throw new OrgLicenseError(`No brokerage license has id ${licenseId}.`);
}

async function loadLicense(sql: Sql, licenseId: string): Promise<OrgLicense> {
  const rows = await sql.query<LicenseRow>(`${LICENSE_SELECT} where l.id = $1`, [licenseId]);
  if (!rows[0]) throw new OrgLicenseError(`No brokerage license has id ${licenseId}.`);
  return toLicense(rows[0]);
}

/**
 * Create a license. The plaintext code is returned once and never stored, so
 * the operator must hand it to the brokerage from this result.
 */
export async function createOrgLicense(
  sql: Sql,
  input: {
    orgName: string;
    codePrefix: string;
    seatCap: number;
    endsAt: string | Date;
    startsAt?: string | Date;
    actor: string;
  },
): Promise<{ license: OrgLicense; code: string }> {
  const orgName = parseOrgName(input.orgName);
  const prefix = normalizePrefix(input.codePrefix);
  const seatCap = parseSeatCap(input.seatCap);
  const actor = parseActor(input.actor);
  const startsAt = input.startsAt ? parseInstant(input.startsAt, "The start date") : new Date();
  const endsAt = parseInstant(input.endsAt, "The end date");
  if (endsAt <= startsAt) throw new OrgLicenseError("The end date must be after the start date.");
  if (endsAt.getTime() <= Date.now()) throw new OrgLicenseError("The end date must be in the future.");
  const code = generateOrgLicenseCode(prefix);
  const id = randomUUID();
  const license = await sql.transaction(async (tx) => {
    await tx.query(
      `insert into org_licenses (id, org_name, code_hash, code_prefix, seat_cap, starts_at, ends_at)
       values ($1, $2, $3, $4, $5, $6::timestamptz, $7::timestamptz)`,
      [id, orgName, hashAccessCode(code), prefix, seatCap, startsAt.toISOString(), endsAt.toISOString()],
    );
    await logEvent(tx, {
      licenseId: id,
      kind: "created",
      actor,
      detail: { orgName, seatCap, startsAt: startsAt.toISOString(), endsAt: endsAt.toISOString() },
    });
    return loadLicense(tx, id);
  });
  return { license, code };
}

export async function getOrgLicense(sql: Sql, licenseId: string): Promise<OrgLicense> {
  return loadLicense(sql, licenseId);
}

export async function listOrgLicenses(sql: Sql): Promise<OrgLicense[]> {
  const rows = await sql.query<LicenseRow>(`${LICENSE_SELECT} order by l.created_at`);
  return rows.map(toLicense);
}

/**
 * Change a license in place: end date, seat cap, name, or status. Seats and
 * redemptions are kept, so extending a pilot or converting it to a full
 * license never asks agents to redeem again.
 *
 * - The seat cap cannot drop below the seats in use; release seats first.
 * - `suspended` pauses access for every seat and keeps them; `active` restores it.
 * - `canceled` is final. It ends access and closes every open seat.
 */
export async function updateOrgLicense(
  sql: Sql,
  licenseId: string,
  changes: { orgName?: string; seatCap?: number; endsAt?: string | Date; status?: OrgLicenseStatus },
  actorInput: string,
): Promise<OrgLicense> {
  const actor = parseActor(actorInput);
  return sql.transaction(async (tx) => {
    const locked = await tx.query<LicenseRow>(
      `select id, org_name, code_prefix, seat_cap, starts_at, ends_at, status, created_at, updated_at,
              0 as seats_in_use
         from org_licenses where id = $1 for update`,
      [licenseId],
    );
    const row = locked[0];
    if (!row) throw new OrgLicenseError(`No brokerage license has id ${licenseId}.`);
    if (row.status === "canceled") throw new OrgLicenseError("This license is canceled and can no longer be changed.");
    const before = toLicense(row);
    const after = { ...before };
    if (changes.orgName !== undefined) after.orgName = parseOrgName(changes.orgName);
    if (changes.seatCap !== undefined) after.seatCap = parseSeatCap(changes.seatCap);
    if (changes.endsAt !== undefined) after.endsAt = parseInstant(changes.endsAt, "The end date").toISOString();
    if (changes.status !== undefined) {
      if (!["active", "suspended", "canceled"].includes(changes.status)) {
        throw new OrgLicenseError("Status must be active, suspended, or canceled.");
      }
      after.status = changes.status;
    }
    const changed = (["orgName", "seatCap", "endsAt", "status"] as const).filter((key) => after[key] !== before[key]);
    if (!changed.length) throw new OrgLicenseError("Nothing to change.");
    if (Date.parse(after.endsAt) <= Date.parse(after.startsAt)) {
      throw new OrgLicenseError("The end date must be after the start date.");
    }
    const [{ open }] = await tx.query<{ open: number }>(
      "select count(*) as open from org_license_seats where license_id = $1 and seat_ended_at is null",
      [licenseId],
    );
    if (after.status !== "canceled" && after.seatCap < Number(open)) {
      throw new OrgLicenseError(
        `${open} seats are in use, more than the new cap of ${after.seatCap}. Release seats first.`,
      );
    }
    await tx.query(
      `update org_licenses
          set org_name = $2, seat_cap = $3, ends_at = $4::timestamptz, status = $5, updated_at = now()
        where id = $1`,
      [licenseId, after.orgName, after.seatCap, after.endsAt, after.status],
    );
    const detail: Record<string, unknown> = {};
    for (const key of changed) detail[key] = { from: before[key], to: after[key] };
    await logEvent(tx, { licenseId, kind: "updated", actor, detail });
    if (after.status === "canceled") {
      const closed = await tx.query<{ id: string }>(
        `update org_license_seats
            set seat_ended_at = greatest(now(), seat_started_at), end_reason = 'license_canceled'
          where license_id = $1 and seat_ended_at is null
          returning id`,
        [licenseId],
      );
      for (const seat of closed) {
        await logEvent(tx, { licenseId, seatId: seat.id, kind: "seat_released", actor, detail: { reason: "license_canceled" } });
      }
      await logEvent(tx, { licenseId, kind: "canceled", actor, detail: { seatsClosed: closed.length } });
    }
    return loadLicense(tx, licenseId);
  });
}

type SeatRow = { seat_id: string; license_id: string; org_name: string; ends_at: string | Date };

/** The workspace's open seat on a license that grants access right now, if any. */
export async function activeOrgSeat(sql: Sql, workspaceId: string): Promise<OrgSeat | null> {
  if (!(await orgLicenseSchemaAvailable(sql))) return null;
  const rows = await sql.query<SeatRow>(
    `select s.id as seat_id, l.id as license_id, l.org_name, l.ends_at
       from org_license_seats s
       join org_licenses l on l.id = s.license_id
      where s.workspace_id = $1
        and s.seat_ended_at is null
        and l.status = 'active'
        and l.starts_at <= now()
        and l.ends_at > now()
      limit 1`,
    [workspaceId],
  );
  const row = rows[0];
  return row ? { seatId: row.seat_id, licenseId: row.license_id, orgName: row.org_name, endsAt: iso(row.ends_at) } : null;
}

// Once the tables exist they stay, so a positive check is cached per process.
let orgLicenseSchemaReady = false;
let warnedMissingSchema = false;

/**
 * Whether migration 0026 has been applied. A deploy that runs ahead of its
 * migration must take away brokerage access only, never every user's access.
 * `to_regclass` never raises, so this is safe inside a caller's transaction,
 * where a failed query (42P01) would abort everything that follows.
 */
async function orgLicenseSchemaAvailable(sql: Sql): Promise<boolean> {
  if (orgLicenseSchemaReady) return true;
  const [row] = await sql.query<{ ready: boolean }>(
    "select (to_regclass('org_licenses') is not null and to_regclass('org_license_seats') is not null) as ready",
  );
  if (row?.ready) {
    orgLicenseSchemaReady = true;
    return true;
  }
  if (!warnedMissingSchema) {
    warnedMissingSchema = true;
    console.error("org-license: migration 0026_org_licenses.sql is not applied; brokerage seats are unavailable");
  }
  return false;
}

/** Test hook: forget the cached schema check so a test can simulate a missing migration. */
export function resetOrgLicenseSchemaCheck(): void {
  orgLicenseSchemaReady = false;
  warnedMissingSchema = false;
}

function isUniqueViolation(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && (error as { code?: unknown }).code === "23505");
}

/** Thrown inside the redemption transaction so a refusal always rolls back. */
class RedemptionRefused extends Error {
  constructor(
    message: string,
    readonly licenseId: string,
    readonly audited: boolean,
  ) {
    super(message);
  }
}

/**
 * Take a seat on the license whose code this is. Returns null when no license
 * has this code, so the caller can report an unknown code the same way for
 * every kind of code. The license row is locked for the count and insert, so
 * concurrent redemptions can never exceed the seat cap.
 *
 * Every refusal throws inside the transaction, so nothing it did is kept (in
 * particular a stale seat elsewhere is only closed when the new seat is
 * actually taken). Refusals for a known license are then written to the audit
 * trail, so a brokerage can be told why an agent could not join.
 */
export async function redeemOrgLicenseSeat(
  sql: Sql,
  input: { code: string; workspaceId: string; userId: string },
): Promise<OrgSeat | null> {
  // Before migration 0026 no brokerage code exists, so treat it as unknown.
  if (!(await orgLicenseSchemaAvailable(sql))) return null;
  try {
    return await sql.transaction(async (tx): Promise<OrgSeat | null> => {
      const licenses = await tx.query<{
        id: string;
        org_name: string;
        seat_cap: number;
        status: OrgLicenseStatus;
        ends_at: string | Date;
        not_started: boolean;
        ended: boolean;
      }>(
        `select id, org_name, seat_cap, status, ends_at,
                now() < starts_at as not_started, now() >= ends_at as ended
           from org_licenses where code_hash = $1 for update`,
        [hashAccessCode(input.code)],
      );
      const license = licenses[0];
      if (!license) return null;
      const refuse = (message: string, audited = true): never => {
        throw new RedemptionRefused(message, license.id, audited);
      };
      if (license.status !== "active") refuse("This brokerage code is no longer active. Ask your brokerage for help.");
      if (license.not_started) refuse("This brokerage code is not active yet. Try again on your start date.");
      if (license.ended) refuse("This brokerage code has ended. Ask your brokerage for help.");
      // A released agent stays out until an operator re-admits them. This
      // blocks the same account; a departed agent with a new account is only
      // stopped by rotating the code.
      const released = await tx.query(
        `select 1 from org_license_seats
          where license_id = $1 and (workspace_id = $2 or agent_user_id = $3)
            and end_reason = 'released' and readmitted_at is null
          limit 1`,
        [license.id, input.workspaceId, input.userId],
      );
      if (released.length) {
        refuse("Your brokerage released your seat on this license. Ask your brokerage to re-admit you.");
      }
      const held = await tx.query<{ id: string; license_id: string; granting: boolean }>(
        `select s.id, s.license_id,
                (l.status = 'active' and l.starts_at <= now() and l.ends_at > now()) as granting
           from org_license_seats s
           join org_licenses l on l.id = s.license_id
          where s.workspace_id = $1 and s.seat_ended_at is null`,
        [input.workspaceId],
      );
      const current = held[0];
      // Re-entering an active code is not worth an audit row per attempt.
      if (current?.license_id === license.id) refuse("This code is already active on this workspace.", false);
      if (current?.granting) {
        refuse("This workspace already has a seat on another brokerage license. Ask that brokerage to release it first.");
      }
      const [{ open }] = await tx.query<{ open: number }>(
        "select count(*) as open from org_license_seats where license_id = $1 and seat_ended_at is null",
        [license.id],
      );
      if (Number(open) >= Number(license.seat_cap)) {
        refuse(`All ${license.seat_cap} seats on this brokerage code are in use. Ask your brokerage to free a seat.`);
      }
      if (current) {
        // The other license no longer grants access (ended or suspended), so
        // its seat is closed instead of locking the agent out of a new one.
        // Lock that license and re-check under the lock, so a concurrent
        // release, cancel, or re-activation is never overwritten.
        const [other] = await tx.query<{ granting: boolean }>(
          `select (status = 'active' and starts_at <= now() and ends_at > now()) as granting
             from org_licenses where id = $1 for update`,
          [current.license_id],
        );
        if (other?.granting) {
          refuse("This workspace already has a seat on another brokerage license. Ask that brokerage to release it first.");
        }
        const closed = await tx.query<{ id: string }>(
          `update org_license_seats
              set seat_ended_at = greatest(now(), seat_started_at), end_reason = 'superseded'
            where id = $1 and seat_ended_at is null
            returning id`,
          [current.id],
        );
        if (closed.length) {
          await logEvent(tx, {
            licenseId: current.license_id,
            seatId: current.id,
            kind: "seat_released",
            actor: `user:${input.userId}`,
            detail: { reason: "superseded", joinedLicenseId: license.id },
          });
        }
      }
      const seatId = randomUUID();
      await tx.query(
        `insert into org_license_seats (id, license_id, workspace_id, agent_user_id)
         values ($1, $2, $3, $4)`,
        [seatId, license.id, input.workspaceId, input.userId],
      );
      await logEvent(tx, {
        licenseId: license.id,
        seatId,
        kind: "seat_redeemed",
        actor: `user:${input.userId}`,
        detail: { workspaceId: input.workspaceId },
      });
      return { seatId, licenseId: license.id, orgName: license.org_name, endsAt: iso(license.ends_at) };
    });
  } catch (error) {
    if (error instanceof RedemptionRefused) {
      if (error.audited) {
        try {
          await logEvent(sql, {
            licenseId: error.licenseId,
            kind: "seat_refused",
            actor: `user:${input.userId}`,
            detail: { workspaceId: input.workspaceId, reason: error.message },
          });
        } catch (logError) {
          // Best effort: the agent still gets the reason they were refused.
          console.error("org-license: could not record a refused redemption", logError);
        }
      }
      throw new OrgLicenseError(error.message);
    }
    // The one-open-seat-per-workspace index caught a concurrent redemption.
    if (isUniqueViolation(error)) throw new OrgLicenseError("This workspace already has a brokerage seat.");
    throw error;
  }
}

/**
 * Replace a license's code, for example after it leaked. Seats already taken
 * stay; only the new code can be redeemed from now on. The new code is
 * returned once and never stored.
 */
export async function rotateOrgLicenseCode(
  sql: Sql,
  licenseId: string,
  actorInput: string,
): Promise<{ license: OrgLicense; code: string }> {
  const actor = parseActor(actorInput);
  return sql.transaction(async (tx) => {
    const rows = await tx.query<{ status: OrgLicenseStatus; code_prefix: string }>(
      "select status, code_prefix from org_licenses where id = $1 for update",
      [licenseId],
    );
    if (!rows[0]) throw new OrgLicenseError(`No brokerage license has id ${licenseId}.`);
    if (rows[0].status === "canceled") throw new OrgLicenseError("This license is canceled and can no longer be changed.");
    const code = generateOrgLicenseCode(rows[0].code_prefix);
    await tx.query("update org_licenses set code_hash = $2, updated_at = now() where id = $1", [
      licenseId,
      hashAccessCode(code),
    ]);
    await logEvent(tx, { licenseId, kind: "code_rotated", actor });
    return { license: await loadLicense(tx, licenseId), code };
  });
}

type SeatRecordRow = {
  seat_id: string;
  license_id: string;
  workspace_id: string;
  agent_user_id: string;
  agent_name: string | null;
  agent_email: string | null;
  seat_started_at: string | Date;
  seat_ended_at: string | Date | null;
  end_reason: OrgSeatRecord["endReason"];
  readmitted_at: string | Date | null;
};

const SEAT_RECORD_SELECT = `select s.id as seat_id, s.license_id, s.workspace_id, s.agent_user_id,
         u."name" as agent_name, u."email" as agent_email,
         s.seat_started_at, s.seat_ended_at, s.end_reason, s.readmitted_at
    from org_license_seats s
    left join "user" u on u."id" = s.agent_user_id`;

function toSeatRecord(row: SeatRecordRow): OrgSeatRecord {
  return {
    seatId: row.seat_id,
    licenseId: row.license_id,
    workspaceId: row.workspace_id,
    agentUserId: row.agent_user_id,
    agentName: row.agent_name,
    agentEmail: row.agent_email,
    seatStartedAt: iso(row.seat_started_at),
    seatEndedAt: isoOrNull(row.seat_ended_at),
    endReason: row.end_reason,
    readmittedAt: isoOrNull(row.readmitted_at),
  };
}

/**
 * Release open seats on a license, chosen by seat id, workspace id, or the
 * agent's sign-in email. The rows are kept with a seat end date, and the
 * agent's own workspace and any access of their own stay as they were.
 *
 * A released agent cannot redeem this license's code again until an operator
 * re-admits them (`readmitOrgLicenseAgent`), unless `allowRejoin` is set here,
 * for example when a seat was released by mistake.
 */
export async function releaseOrgLicenseSeats(
  sql: Sql,
  input: {
    licenseId: string;
    seatId?: string;
    workspaceId?: string;
    agentEmail?: string;
    allowRejoin?: boolean;
    actor: string;
  },
): Promise<OrgSeatRecord[]> {
  const actor = parseActor(input.actor);
  const selectors = [input.seatId, input.workspaceId, input.agentEmail].filter((value) => value?.trim());
  if (selectors.length !== 1) throw new OrgLicenseError("Choose exactly one of seat id, workspace id, or agent email.");
  return sql.transaction(async (tx) => {
    // Same lock order as redemption (license, then seats), so a release and a
    // re-entry of the code cannot interleave.
    await lockLicense(tx, input.licenseId);
    const released = await tx.query<{ id: string }>(
      `update org_license_seats s
          set seat_ended_at = greatest(now(), s.seat_started_at), end_reason = 'released',
              readmitted_at = case when $5::boolean then now() else null end
        where s.license_id = $1
          and s.seat_ended_at is null
          and (($2::text is not null and s.id = $2)
            or ($3::text is not null and s.workspace_id = $3)
            or ($4::text is not null and s.agent_user_id in (
                  select u."id" from "user" u where lower(u."email") = lower($4))))
        returning s.id`,
      [
        input.licenseId,
        input.seatId?.trim() || null,
        input.workspaceId?.trim() || null,
        input.agentEmail?.trim() || null,
        Boolean(input.allowRejoin),
      ],
    );
    if (!released.length) throw new OrgLicenseError("No open seat on this license matches.");
    for (const seat of released) {
      await logEvent(tx, {
        licenseId: input.licenseId,
        seatId: seat.id,
        kind: "seat_released",
        actor,
        detail: { reason: "released", rejoinAllowed: Boolean(input.allowRejoin) },
      });
    }
    const rows = await tx.query<SeatRecordRow>(
      `${SEAT_RECORD_SELECT} where s.id = any($1::text[]) order by s.seat_started_at`,
      [released.map((seat) => seat.id)],
    );
    return rows.map(toSeatRecord);
  });
}

/**
 * Let a released agent redeem this license's code again, chosen by workspace
 * id or sign-in email. It does not give them a seat; they redeem the code.
 */
export async function readmitOrgLicenseAgent(
  sql: Sql,
  input: { licenseId: string; workspaceId?: string; agentEmail?: string; actor: string },
): Promise<OrgSeatRecord[]> {
  const actor = parseActor(input.actor);
  const selectors = [input.workspaceId, input.agentEmail].filter((value) => value?.trim());
  if (selectors.length !== 1) throw new OrgLicenseError("Choose exactly one of workspace id or agent email.");
  return sql.transaction(async (tx) => {
    await lockLicense(tx, input.licenseId);
    const readmitted = await tx.query<{ id: string }>(
      `update org_license_seats s
          set readmitted_at = now()
        where s.license_id = $1
          and s.end_reason = 'released'
          and s.readmitted_at is null
          and (($2::text is not null and s.workspace_id = $2)
            or ($3::text is not null and s.agent_user_id in (
                  select u."id" from "user" u where lower(u."email") = lower($3))))
        returning s.id`,
      [input.licenseId, input.workspaceId?.trim() || null, input.agentEmail?.trim() || null],
    );
    if (!readmitted.length) throw new OrgLicenseError("No released agent on this license matches.");
    for (const seat of readmitted) {
      await logEvent(tx, { licenseId: input.licenseId, seatId: seat.id, kind: "seat_readmitted", actor });
    }
    const rows = await tx.query<SeatRecordRow>(
      `${SEAT_RECORD_SELECT} where s.id = any($1::text[]) order by s.seat_started_at`,
      [readmitted.map((seat) => seat.id)],
    );
    return rows.map(toSeatRecord);
  });
}

/**
 * Seat history for a license: every seat open at any moment in [from, to), or
 * every seat ever when no window is given. Released seats keep their rows, so
 * this is the roster the brokerage report and invoice are built from.
 */
export async function listOrgLicenseSeats(
  sql: Sql,
  licenseId: string,
  window: { from?: string | Date; to?: string | Date } = {},
): Promise<OrgSeatRecord[]> {
  const from = window.from ? parseInstant(window.from, "The report start").toISOString() : null;
  const to = window.to ? parseInstant(window.to, "The report end").toISOString() : null;
  const rows = await sql.query<SeatRecordRow>(
    `${SEAT_RECORD_SELECT}
      where s.license_id = $1
        and ($3::timestamptz is null or s.seat_started_at < $3::timestamptz)
        and ($2::timestamptz is null or s.seat_ended_at is null or s.seat_ended_at > $2::timestamptz)
      order by s.seat_started_at, s.id`,
    [licenseId, from, to],
  );
  return rows.map(toSeatRecord);
}

/** One CSV cell, quoted, with spreadsheet formulas neutralized. */
function csvCell(value: string | null): string {
  const text = value ?? "";
  const safe = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
  return `"${safe.replace(/"/g, '""')}"`;
}

/** How a seat's end reads in the brokerage's roster; never says where an agent went. */
const BROKERAGE_END_REASON: Record<NonNullable<OrgSeatRecord["endReason"]>, string> = {
  released: "released",
  license_canceled: "license_canceled",
  superseded: "ended_by_agent",
};

/**
 * The roster as CSV. By default it has only what the brokerage is promised:
 * agent name, email, and seat dates. `includeIds` adds internal seat, user,
 * and workspace ids for the operator's own records; never send that version
 * to a brokerage.
 */
export function orgSeatsToCsv(rows: OrgSeatRecord[], options: { includeIds?: boolean } = {}): string {
  const header = ["agent_name", "agent_email", "seat_started_at", "seat_ended_at", "end_reason"];
  if (options.includeIds) header.push("seat_id", "agent_user_id", "workspace_id", "readmitted_at");
  const lines = rows.map((row) => {
    const cells = [
      row.agentName,
      row.agentEmail,
      row.seatStartedAt,
      row.seatEndedAt,
      options.includeIds ? row.endReason : row.endReason && BROKERAGE_END_REASON[row.endReason],
    ];
    if (options.includeIds) cells.push(row.seatId, row.agentUserId, row.workspaceId, row.readmittedAt);
    return cells.map(csvCell).join(",");
  });
  return [header.join(","), ...lines].join("\n") + "\n";
}

function parseDay(value: string, label: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(Date.parse(`${value}T00:00:00Z`))) {
    throw new OrgLicenseError(`${label} must be a date like 2026-12-01.`);
  }
  return value;
}

/**
 * IANA zone names only. Numeric offsets are refused: Intl accepts "+05:00",
 * but Postgres reads it as a POSIX zone with the opposite sign.
 */
function parseTimeZone(value: string): string {
  const known = (() => {
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: value });
      return true;
    } catch {
      return false;
    }
  })();
  if (!known || !/^[A-Za-z][A-Za-z_]*(\/[A-Za-z][A-Za-z0-9_+-]*)*$/.test(value)) {
    throw new OrgLicenseError(`${value} is not a known time zone name, such as America/Los_Angeles.`);
  }
  return value;
}

/**
 * Seats active on each local day from `from` to `to` (inclusive), and the
 * highest of those counts. A seat counts for a day when it was open at any
 * moment of that day while the license term covered it; each agent counts
 * once a day. Days that have not started yet are left out. Suspensions are not subtracted: a suspended seat
 * is still assigned.
 */
export async function dailyOrgSeatCounts(
  sql: Sql,
  licenseId: string,
  range: { from: string; to: string; timeZone?: string },
): Promise<{ days: Array<{ day: string; seats: number }>; peak: number; peakDay: string | null }> {
  const from = parseDay(range.from, "The first day");
  const to = parseDay(range.to, "The last day");
  const timeZone = parseTimeZone(range.timeZone ?? ORG_LICENSE_TIME_ZONE);
  const span = (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000;
  if (span < 0) throw new OrgLicenseError("The last day must be on or after the first day.");
  if (span >= MAX_REPORT_DAYS) throw new OrgLicenseError(`Report on at most ${MAX_REPORT_DAYS} days at a time.`);
  await loadLicense(sql, licenseId);
  const rows = await sql.query<{ day: string; seats: number }>(
    `with lic as (select starts_at, ends_at from org_licenses where id = $1),
          days as (
            select d::date as day,
                   (d::date::timestamp at time zone $4) as day_start,
                   ((d::date + 1)::timestamp at time zone $4) as day_end
              from generate_series($2::date, $3::date, interval '1 day') as d
          ),
          windows as (
            select days.day,
                   greatest(days.day_start, lic.starts_at) as w_start,
                   least(days.day_end, lic.ends_at, now()) as w_end
              from days, lic
             where days.day_start < now()
          )
     select to_char(w.day, 'YYYY-MM-DD') as day,
            case when w.w_start >= w.w_end then 0 else (
              -- Agents, not seat rows: a release and rejoin on one day is one agent.
              select count(distinct s.workspace_id) from org_license_seats s
               where s.license_id = $1
                 and s.seat_started_at < w.w_end
                 and coalesce(s.seat_ended_at, 'infinity'::timestamptz) > w.w_start
            ) end as seats
       from windows w
      order by w.day`,
    [licenseId, from, to, timeZone],
  );
  const days = rows.map((row) => ({ day: row.day, seats: Number(row.seats) }));
  let peak = 0;
  let peakDay: string | null = null;
  for (const entry of days) {
    if (entry.seats > peak) {
      peak = entry.seats;
      peakDay = entry.day;
    }
  }
  return { days, peak, peakDay };
}
