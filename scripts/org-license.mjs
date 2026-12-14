#!/usr/bin/env node
/**
 * Operator tool for brokerage (organization) licenses.
 *
 *   node scripts/org-license.mjs <command> [options]
 *
 * Reads DATABASE_URL. Run it against a Preview database first; production is
 * owner-only. Every write, and the roster export (agent names and emails),
 * needs --target <database host>, which must match the host in DATABASE_URL, so
 * a command pasted into the wrong shell refuses to run.
 *
 * Commands
 *   list
 *   show     --license <id>
 *   create   --org "<name>" --prefix ACME --seats 50 --ends 2027-03-01T08:00:00Z
 *            [--starts <iso>] --actor "<you>" --target <host>
 *   update   --license <id> [--seats N] [--ends <iso>] [--org "<name>"]
 *            [--status active|suspended|canceled] --actor "<you>" --target <host>
 *   release  --license <id> (--seat <id> | --workspace <id> | --email <agent email>)
 *            [--allow-rejoin] --actor "<you>" --target <host>
 *   readmit  --license <id> (--workspace <id> | --email <agent email>)
 *            --actor "<you>" --target <host>
 *   rotate-code --license <id> --actor "<you>" --target <host>
 *   roster   --license <id> [--from <iso>] [--to <iso>] [--with-ids] --target <host>
 *            (CSV on stdout; without --with-ids it holds only what the
 *            brokerage is promised: name, email, seat dates)
 *   peak     --license <id> --month 2027-01 [--tz America/Los_Angeles]
 *
 * A released agent cannot redeem the code again until `readmit` (or release
 * with --allow-rejoin). The code printed by `create` and `rotate-code` is shown
 * once and never stored: hand it to the brokerage from that output, and clear
 * your terminal scrollback afterwards. The actor recorded in the audit trail
 * is --actor plus this machine's user name.
 */
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { hostname, userInfo } from "node:os";
import { parseArgs } from "node:util";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const GUARDED_COMMANDS = new Set(["create", "update", "release", "readmit", "rotate-code", "roster"]);

function fail(message) {
  console.error(`org-license: ${message}`);
  process.exit(1);
}

function usage() {
  console.log(`Usage: node scripts/org-license.mjs <list|show|create|update|release|readmit|rotate-code|roster|peak> [options]
See the header of scripts/org-license.mjs for every option.`);
}

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    license: { type: "string" },
    org: { type: "string" },
    prefix: { type: "string" },
    seats: { type: "string" },
    starts: { type: "string" },
    ends: { type: "string" },
    status: { type: "string" },
    seat: { type: "string" },
    workspace: { type: "string" },
    email: { type: "string" },
    from: { type: "string" },
    to: { type: "string" },
    month: { type: "string" },
    tz: { type: "string" },
    actor: { type: "string" },
    target: { type: "string" },
    "allow-rejoin": { type: "boolean" },
    "with-ids": { type: "boolean" },
    help: { type: "boolean", short: "h" },
  },
});

const command = positionals[0];
if (values.help || !command) {
  usage();
  process.exit(values.help ? 0 : 1);
}

const databaseUrl = (process.env.DATABASE_URL || "").trim();
if (!databaseUrl) fail("DATABASE_URL is not set. Point it at a Preview database first.");
let host;
try {
  host = new URL(databaseUrl).hostname;
} catch {
  fail("DATABASE_URL is not a valid URL.");
}
// Never print the URL itself: it carries the password.
console.error(`org-license: database host ${host}`);
if (GUARDED_COMMANDS.has(command) && values.target !== host) {
  fail(`'${command}' changes or exports data. Re-run with --target ${host} to confirm this database.`);
}

function need(name) {
  const value = values[name];
  if (!value || !String(value).trim()) fail(`--${name} is required for '${command}'.`);
  return String(value).trim();
}

/** --actor plus the local user, so the audit trail is not only self-asserted. */
function actor() {
  let local = "unknown";
  try {
    local = `${userInfo().username}@${hostname()}`;
  } catch {
    // Some sandboxes have no passwd entry; keep "unknown".
  }
  // Trim the operator's text, never the machine suffix (the column holds 200).
  const suffix = ` (${local.slice(0, 80)})`;
  return `${need("actor").slice(0, 200 - suffix.length)}${suffix}`;
}

/**
 * Write to stdout and wait until it is flushed. Exiting right after a large
 * write to a pipe would silently cut a roster CSV at the 64 KB pipe buffer.
 */
function out(text) {
  return new Promise((resolveWrite, rejectWrite) => {
    process.stdout.write(text, (error) => (error ? rejectWrite(error) : resolveWrite()));
  });
}

function seatCount(raw) {
  if (!/^\d+$/.test(raw)) fail("--seats must be a whole number.");
  return Number(raw);
}

function monthRange(month) {
  const match = /^(\d{4})-(\d{2})$/.exec(month);
  if (!match) fail("--month must look like 2027-01.");
  const year = Number(match[1]);
  const monthIndex = Number(match[2]);
  if (monthIndex < 1 || monthIndex > 12) fail("--month must look like 2027-01.");
  const lastDay = new Date(Date.UTC(year, monthIndex, 0)).getUTCDate();
  return { from: `${month}-01`, to: `${month}-${String(lastDay).padStart(2, "0")}` };
}

const { createJiti } = await import("jiti");
const jiti = createJiti(import.meta.url, { alias: { "@": resolve(root, "src") } });
const { getSql } = await jiti.import(resolve(root, "src/lib/db.ts"));
const licenses = await jiti.import(resolve(root, "src/lib/billing/org-license.server.ts"));

const sql = await getSql();
const print = (value) => out(`${JSON.stringify(value, null, 2)}\n`);

try {
  switch (command) {
    case "list":
      await print(await licenses.listOrgLicenses(sql));
      break;
    case "show":
      await print(await licenses.getOrgLicense(sql, need("license")));
      break;
    case "create": {
      const result = await licenses.createOrgLicense(sql, {
        orgName: need("org"),
        codePrefix: need("prefix"),
        seatCap: seatCount(need("seats")),
        endsAt: need("ends"),
        startsAt: values.starts,
        actor: actor(),
      });
      await print(result.license);
      await out(`\nBrokerage code (shown once, not stored): ${result.code}\n`);
      break;
    }
    case "update": {
      const changes = {};
      if (values.seats !== undefined) changes.seatCap = seatCount(values.seats);
      if (values.ends !== undefined) changes.endsAt = values.ends;
      if (values.org !== undefined) changes.orgName = values.org;
      if (values.status !== undefined) changes.status = values.status;
      await print(await licenses.updateOrgLicense(sql, need("license"), changes, actor()));
      break;
    }
    case "release":
      await print(
        await licenses.releaseOrgLicenseSeats(sql, {
          licenseId: need("license"),
          seatId: values.seat,
          workspaceId: values.workspace,
          agentEmail: values.email,
          allowRejoin: Boolean(values["allow-rejoin"]),
          actor: actor(),
        }),
      );
      break;
    case "readmit":
      await print(
        await licenses.readmitOrgLicenseAgent(sql, {
          licenseId: need("license"),
          workspaceId: values.workspace,
          agentEmail: values.email,
          actor: actor(),
        }),
      );
      break;
    case "rotate-code": {
      const result = await licenses.rotateOrgLicenseCode(sql, need("license"), actor());
      await print(result.license);
      await out(`\nNew brokerage code (shown once, not stored; the old code no longer works): ${result.code}\n`);
      break;
    }
    case "roster": {
      const rows = await licenses.listOrgLicenseSeats(sql, need("license"), { from: values.from, to: values.to });
      await out(licenses.orgSeatsToCsv(rows, { includeIds: Boolean(values["with-ids"]) }));
      break;
    }
    case "peak": {
      const range = monthRange(need("month"));
      await print(await licenses.dailyOrgSeatCounts(sql, need("license"), { ...range, timeZone: values.tz }));
      break;
    }
    default:
      fail(`unknown command '${command}'.`);
  }
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
}
process.exit(0);
