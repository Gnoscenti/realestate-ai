# Brokerage licenses (operator runbook)

A brokerage license is one code that a brokerage hands to its agents. Each
agent who redeems it takes a seat. Access through a seat requires all of the
following:

- the seat is open;
- the license status is `active`;
- the current time is between the license's `starts_at` and `ends_at`.

Seats are stored apart from each workspace's own access (`org_licenses`,
`org_license_seats` and `org_license_events`, created by migration 0026).
Releasing a seat or ending a license never changes an agent's own paid, code
or beta-round lifetime access, and the agent always keeps their workspace.

Code: `src/lib/billing/org-license.server.ts`. Tests:
`tests/unit/org-license.test.ts`.

## Where agents enter the code

- **Agents with no access:** the paywall's "Have a beta or brokerage code?" field.
- **Agents who already have access,** such as beta-round lifetime holders: Billing &
  Access, then the "Brokerage license" card. That card accepts brokerage codes only.

## Safety rules

- Run every command against a **Preview** database first. Production is
  owner-only.
- The tool reads `DATABASE_URL` and prints only the database host, never the
  URL.
- Every write (`create`, `update`, `release`, `readmit`, `rotate-code`) and the
  `roster` export needs `--target <host>`. That host must match `DATABASE_URL`,
  so a command pasted into the wrong shell refuses to run.
- `create` and `rotate-code` print the code once. Copy it to the brokerage,
  then clear your terminal scrollback. Never run these in CI, where logs are
  kept.
- Apply migration 0026 to the target first: `npm run db:migrate`.
- **Deploy order for production: apply migration 0026, then deploy the code.**
  - The migration only adds tables, so it is safe on the current code.
  - If the code ever runs ahead of the migration, brokerage seats are simply
    unavailable and a server error is logged. Everyone's own access keeps
    working, but no brokerage code can be redeemed until the migration lands.
- `--actor` is recorded in `org_license_events` on every change, together with
  this machine's user name. Use your email.

## Commands

```bash
node scripts/org-license.mjs list
```

**Create a license.** The code is printed once and is never stored:

```bash
node scripts/org-license.mjs create --org "Example Realty" --prefix ACME --seats 50 --starts 2026-12-15T08:00:00Z --ends 2027-03-15T07:00:00Z --actor you@example.com --target <host>
```

`--starts` defaults to now. Put midnight Los Angeles time in UTC (08:00Z in
winter, 07:00Z in summer) so the term lines up with local days.

**Extend the term, raise the seat cap, or convert to a full license.** Nobody
needs to redeem again:

```bash
node scripts/org-license.mjs update --license <id> --ends 2027-04-01T07:00:00Z --seats 150 --actor you@example.com --target <host>
```

The seat cap cannot go below the number of seats in use. Release seats first.

**Pause access, for example for an unpaid invoice.** This keeps every seat, and
`--status active` restores it:

```bash
node scripts/org-license.mjs update --license <id> --status suspended --actor you@example.com --target <host>
```

**End the license permanently.** This closes every open seat and cannot be undone:

```bash
node scripts/org-license.mjs update --license <id> --status canceled --actor you@example.com --target <host>
```

**Release a departing agent's seat.** Select it by sign-in email, workspace id
or seat id. The seat row is kept with an end date, and the seat is freed. The
agent's account **cannot redeem this code again** until you re-admit them.
That blocks the same account only. A departed agent who signs up with a new
email could redeem the unchanged code. So when a departing agent may reuse it,
also run `rotate-code` and send the new code to the brokerage. The monthly
roster shows every name and email holding a seat, so the brokerage can spot
anyone unexpected:

```bash
node scripts/org-license.mjs release --license <id> --email agent@example.com --actor you@example.com --target <host>
```

If you released a seat by mistake and want the agent able to redeem again
right away, add `--allow-rejoin`. To let a released agent back in
later:

```bash
node scripts/org-license.mjs readmit --license <id> --email agent@example.com --actor you@example.com --target <host>
```

**Replace a leaked code.** Seats already taken stay, the old code stops
working, and the new code is printed once:

```bash
node scripts/org-license.mjs rotate-code --license <id> --actor you@example.com --target <host>
```

**Export the roster as CSV.** This lists every seat open during the window,
including released ones. The default file is the one you may send to the
brokerage. It has agent name, email, seat start, seat end and end reason, and
nothing internal. An agent who left for another license appears as
`ended_by_agent`, never with where they went. Add `--with-ids` for your own
records only, which adds seat, user and workspace ids:

```bash
node scripts/org-license.mjs roster --license <id> --from 2027-01-01T08:00:00Z --to 2027-02-01T08:00:00Z --target <host> > roster-2027-01.csv
```

**Get the highest number of seats active on any single day of a month,**
counted in Los Angeles days by default:

```bash
node scripts/org-license.mjs peak --license <id> --month 2027-01
```

## How counting works

- A seat counts for a day if it was open at any moment of that local day while
  the license term covered that day. Each agent counts once a day, even if
  released and re-admitted that day.
- Days that have not started yet are left out.
- Suspended seats still count, because they are still assigned.
- The fee formula is up to each contract; `peak` gives the seat count it
  needs.

## Limits

- One open seat per workspace across all licenses. If the agent's old license
  still grants access, the old brokerage must release them first. If it has
  ended or is suspended, redeeming the new code closes the old seat as
  `superseded`.
- Seat rows are billing records. The database refuses to delete a workspace
  that holds one, so any future account-deletion feature must decide what
  happens to the roster history first. If a user account is deleted, the
  roster keeps the seat dates but loses the name and email.
- A brokerage seat adds access on top of the agent's own grant. Revoking the
  agent's own grant does not end brokerage access. To cut someone off
  completely, also release their seat.
- Failed redemptions of a known code are logged as `seat_refused`, so you can
  answer "my code doesn't work". Unknown codes are not logged, and redemption
  has no rate limit yet. This is a pre-existing gap shared with beta codes.
- The status history of a license (when it was suspended) is in
  `org_license_events`. Peak counts do not subtract suspended periods.
