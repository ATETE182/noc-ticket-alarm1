-- Applied to the Supabase project (migration "noc_worker_support"). Kept here as a record. Safe to run again.
-- The tables, the access rules and the sign-up trigger were created earlier (noc_schema_v03, noc_sla_functions, noc_access_rules).

-- One ETA and one ETR timer per ticket (re-setting a timer updates the same row).
create unique index if not exists timers_ticket_kind_key on public.timers (ticket_id, kind);

-- Admin-editable idle sign-out time (minutes). The page signs a user out after this long without activity.
insert into public.settings (key, value, note)
values ('idle_minutes', '60', 'Sign out after this many minutes without activity')
on conflict (key) do nothing;

-- Audit log for logins, approvals and other non-ticket actions. Ticket actions stay in public.events.
-- Only the Worker (service role) writes it; no browser role can read or write it directly.
create table if not exists public.audit_log (
  id bigint generated always as identity primary key,
  at timestamptz not null default now(),
  actor_email text,
  actor_id bigint,
  action text not null,
  detail text
);
create index if not exists ix_audit_log_at on public.audit_log (at desc);
alter table public.audit_log enable row level security;
revoke all on public.audit_log from anon, authenticated;
