-- Calls placed before a change of carrier or handset cannot verify the new setup.
alter table voice_setup_checklists add column forwarding_changed_at timestamptz;
