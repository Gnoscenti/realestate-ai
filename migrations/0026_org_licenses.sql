-- Brokerage (organization) licenses: seat-capped, dated, revocable access.
--
-- Kept apart from workspace_entitlements on purpose. That table's primary key
-- is (workspace_id, product) and it holds a workspace's own paid, code, or
-- beta-round lifetime grant. A brokerage seat never writes to it, so releasing
-- a seat or ending a license can never take away an agent's own access, and an
-- agent who already holds lifetime access still gets a separate, revocable
-- brokerage seat that the brokerage's roster and bill can count.
--
-- Access from a seat requires all of: the seat is open (seat_ended_at is
-- null), the license status is 'active', and starts_at <= now() < ends_at.

create table if not exists org_licenses (
  id text primary key,
  org_name text not null check (char_length(btrim(org_name)) between 1 and 200),
  -- sha256 of the normalized code. The code itself is shown once, at creation.
  code_hash text not null unique check (code_hash ~ '^[0-9a-f]{64}$'),
  -- The code's non-secret prefix (for example 'ACME'), so an operator can tell
  -- licenses apart without the code.
  code_prefix text not null check (code_prefix ~ '^[A-Z0-9]{2,8}$'),
  seat_cap integer not null check (seat_cap between 1 and 10000),
  starts_at timestamptz not null default now(),
  ends_at timestamptz not null,
  -- 'suspended' pauses access and keeps every seat (for example, unpaid
  -- invoice). 'canceled' is final: it ends access and closes every open seat.
  status text not null default 'active'
    check (status in ('active', 'suspended', 'canceled')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (ends_at > starts_at)
);

-- One row per seat assignment. Releasing a seat records seat_ended_at and keeps
-- the row, so the roster history (agent, seat start, seat end) can be exported
-- and the highest number of seats active on any single day can be counted.
-- Seat rows are billing records: deleting a workspace that holds one is
-- refused rather than silently erasing the history.
create table if not exists org_license_seats (
  id text primary key,
  license_id text not null references org_licenses(id) on delete restrict,
  workspace_id text not null references workspaces(id) on delete restrict,
  agent_user_id text not null,
  seat_started_at timestamptz not null default now(),
  seat_ended_at timestamptz,
  -- released: the brokerage released the seat (the agent cannot rejoin this
  --   license until an operator re-admits them).
  -- license_canceled: the license was canceled.
  -- superseded: the license had stopped granting access (ended or suspended)
  --   and the agent joined another brokerage's license.
  end_reason text check (end_reason in ('released', 'license_canceled', 'superseded')),
  -- Set when an operator lets a released agent rejoin this license.
  readmitted_at timestamptz,
  check ((seat_ended_at is null) = (end_reason is null)),
  check (seat_ended_at is null or seat_ended_at >= seat_started_at),
  check (readmitted_at is null or end_reason = 'released')
);

-- A workspace holds at most one open brokerage seat across all licenses, so an
-- agent is never billed to two brokerages at once.
create unique index if not exists org_license_seats_one_open_per_workspace
  on org_license_seats (workspace_id) where seat_ended_at is null;

create index if not exists org_license_seats_license_idx
  on org_license_seats (license_id, seat_started_at);

-- Operator and redemption audit trail: who changed a license or seat, and when.
create table if not exists org_license_events (
  id text primary key,
  license_id text not null references org_licenses(id) on delete restrict,
  seat_id text references org_license_seats(id) on delete restrict,
  kind text not null check (kind in (
    'created', 'updated', 'canceled', 'code_rotated',
    'seat_redeemed', 'seat_refused', 'seat_released', 'seat_readmitted'
  )),
  actor text not null check (char_length(btrim(actor)) between 1 and 200),
  detail jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index if not exists org_license_events_license_idx
  on org_license_events (license_id, created_at);
