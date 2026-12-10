-- Legacy ready_at values only attest to user-entered checklist answers.
-- Field readiness now also requires a matched, completed carrier call.
alter table voice_setup_checklists
  add column verified_prompt_version integer,
  add column verified_call_id text;

update voice_setup_checklists set ready_at = null where ready_at is not null;
