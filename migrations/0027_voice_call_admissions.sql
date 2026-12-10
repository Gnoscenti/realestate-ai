-- Reserve capacity before Retell connects the inbound call. The provider's
-- stable call ID deduplicates HTTP retries. No caller number or SIP headers
-- are retained here.
create table if not exists voice_call_admissions (
  provider_call_id text primary key,
  workspace_id text not null,
  phone_id text not null,
  provider_agent_id text not null,
  provider_agent_version integer not null,
  admitted_at timestamptz not null default now(),
  forwarding_profile_updated_at timestamptz not null,
  reserved_seconds integer not null check (reserved_seconds between 1 and 1200),
  foreign key (phone_id, workspace_id)
    references voice_phone_numbers (id, workspace_id) on delete cascade
);
create index if not exists voice_call_admissions_period_idx
  on voice_call_admissions (workspace_id, admitted_at);

-- An interrupted number purchase may already have billed the Twilio account.
alter table voice_provisioning_jobs add column if not exists number_purchase_attempted_at timestamptz;
