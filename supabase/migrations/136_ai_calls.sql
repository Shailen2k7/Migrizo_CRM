-- =============================================================================
-- 136 · AI calls (pilot)
-- Run once in the MIGRIZO CRM Supabase project. Additive and safe to run more
-- than once: two new tables and one 2-minute clock. Nothing existing changes.
--
--   ai_call_settings  one row per workspace: the on/off switch, daily cap,
--                     calling hours, the Retell agent and the caller number.
--   ai_calls          one row per call attempt: queued → dialing → ongoing →
--                     ended / not_connected / failed / cancelled, with the
--                     outcome, summary and transcript Retell sends back.
--
-- Only the server (service key) writes. People in the workspace can read.
-- The switch starts OFF: nothing is dialled until an admin turns it on.
-- =============================================================================

do $$
begin
  if to_regclass('public.leads') is null or to_regclass('public.meetings') is null
     or to_regclass('public.workspace_members') is null then
    raise exception 'Wrong project: this is not the Migrizo CRM database. Open your MIGRIZO CRM Supabase project and run it there.';
  end if;
end $$;

create table if not exists public.ai_call_settings (
  workspace_id    uuid primary key,
  enabled         boolean not null default false,
  daily_cap       integer not null default 30 check (daily_cap between 0 and 500),
  max_concurrent  integer not null default 2  check (max_concurrent between 1 and 10),
  max_attempts    integer not null default 2  check (max_attempts between 1 and 4),
  window_start    text not null default '11:00',
  window_end      text not null default '19:00',
  -- ISO weekdays the dialer may call on: 1 = Monday … 7 = Sunday
  call_days       integer[] not null default '{1,2,3,4,5,6}',
  timezone        text not null default 'Asia/Kolkata',
  from_number     text,
  booking_slug    text not null default 'shailen',
  agent_id        text,
  llm_id          text,
  voice_id        text,
  agent_synced_at timestamptz,
  updated_at      timestamptz not null default now(),
  updated_by      uuid
);

create table if not exists public.ai_calls (
  id                   uuid primary key default gen_random_uuid(),
  workspace_id         uuid not null,
  lead_id              uuid references public.leads (id) on delete set null,
  name                 text,
  phone_e164           text not null,
  attempt              integer not null default 1,
  is_test              boolean not null default false,
  status               text not null default 'queued'
                       check (status in ('queued','dialing','ongoing','ended','not_connected','failed','cancelled')),
  due_at               timestamptz not null default now(),
  dialed_at            timestamptz,
  retell_call_id       text unique,
  started_at           timestamptz,
  ended_at             timestamptz,
  duration_s           integer,
  disconnection_reason text,
  outcome              text,
  summary              text,
  analysis             jsonb,
  transcript           text,
  cost_cents           numeric,
  meeting_id           uuid references public.meetings (id) on delete set null,
  callback_note        text,
  error                text,
  processed_at         timestamptz,
  created_by           uuid,
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now()
);

create index if not exists ai_calls_due_idx  on public.ai_calls (workspace_id, status, due_at);
create index if not exists ai_calls_lead_idx on public.ai_calls (lead_id, created_at desc);
-- at most one waiting call per person (the dialer also skips anyone already on a call)
create unique index if not exists ai_calls_one_queued_per_lead
  on public.ai_calls (lead_id) where lead_id is not null and status = 'queued';

alter table public.ai_call_settings enable row level security;
alter table public.ai_calls         enable row level security;

drop policy if exists ai_call_settings_read on public.ai_call_settings;
create policy ai_call_settings_read on public.ai_call_settings
  for select using (workspace_id in (select public.user_workspaces()));

drop policy if exists ai_calls_read on public.ai_calls;
create policy ai_calls_read on public.ai_calls
  for select using (workspace_id in (select public.user_workspaces()));

-- ── The clock: every 2 minutes ask the CRM to place any due calls. ──────────
-- The secret header is copied from the existing sequences clock, so it is
-- never written into this file.
create extension if not exists pg_cron;
create extension if not exists pg_net;
do $$
declare sec text;
begin
  select substring(command from 'x-cron-secret"\s*:\s*"([^"]+)"') into sec
    from cron.job where jobname = 'migrizo-sequences-tick' limit 1;
  if sec is null then
    raise exception 'Could not find the migrizo-sequences-tick clock to copy its secret from.';
  end if;
  begin perform cron.unschedule('migrizo-ai-calls-dial'); exception when others then null; end;
  perform cron.schedule('migrizo-ai-calls-dial', '*/2 * * * *', format(
    $f$ select net.http_post(
          url     := 'https://crm.migrizo.com/api/ai-calls/dial',
          headers := %L::jsonb,
          body    := '{}'::jsonb,
          timeout_milliseconds := 25000
        ); $f$,
    json_build_object('Content-Type', 'application/json', 'x-cron-secret', sec)::text));
end $$;

notify pgrst, 'reload schema';

select 'ai_call_settings' as object, count(*) from public.ai_call_settings
union all select 'ai_calls', count(*) from public.ai_calls
union all select 'cron job', count(*) from cron.job where jobname = 'migrizo-ai-calls-dial';
