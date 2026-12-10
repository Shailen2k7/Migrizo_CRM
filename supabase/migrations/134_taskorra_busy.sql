-- =============================================================================
-- 134 · Taskorra meetings in the CRM (busy times)
-- Run in the MIGRIZO CRM Supabase project (not Taskorra). Additive and safe to
-- run more than once: one new table, one function. Nothing existing is changed.
--
-- Taskorra sends the meetings in your Taskorra calendar here every minute.
-- They show on the Meetings calendar and the booking page never offers a slot
-- that clashes with them. They are NOT client meetings: no emails, no
-- reminders, no counts on the dashboard, no leads.
--
-- Only Taskorra writes here, through taskorra_sync_busy() with the service key.
-- People in the workspace can read the rows; nobody can change them by hand.
-- =============================================================================

-- refuse to run anywhere except the CRM database
do $$
begin
  if to_regclass('public.scheduler_members') is null or to_regclass('public.meetings') is null
     or to_regclass('public.workspace_members') is null then
    raise exception 'Wrong project: this is not the Migrizo CRM database. Open your MIGRIZO CRM Supabase project (not Taskorra) and run it there.';
  end if;
end $$;

create table if not exists public.external_busy (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null,
  member_id uuid not null references public.scheduler_members (id) on delete cascade,
  source text not null default 'taskorra',
  -- the id in the other app ("m:<taskorra meeting id>")
  external_id text not null,
  title text not null default 'Busy',
  -- 'meeting' = a Taskorra meeting · 'busy' = a Google/Outlook entry (title hidden)
  kind text not null default 'meeting',
  starts_at timestamptz not null,
  ends_at timestamptz not null,
  updated_at timestamptz not null default now(),
  constraint external_busy_one unique (member_id, source, external_id),
  constraint external_busy_times check (ends_at > starts_at),
  constraint external_busy_title check (char_length(title) <= 200),
  constraint external_busy_kind check (kind in ('meeting', 'busy'))
);
create index if not exists idx_external_busy_member_time on public.external_busy (member_id, starts_at);
create index if not exists idx_external_busy_ws_time on public.external_busy (workspace_id, starts_at);

alter table public.external_busy enable row level security;
drop policy if exists "external busy read" on public.external_busy;
create policy "external busy read" on public.external_busy
  for select to authenticated
  using (workspace_id in (select public.user_workspaces()));
-- no insert / update / delete policies: only taskorra_sync_busy() writes
revoke all on public.external_busy from anon;
revoke insert, update, delete, truncate on public.external_busy from authenticated;
grant select on public.external_busy to authenticated;

-- Taskorra sends the full list for a window; this makes the table match it.
--   p_email  the CRM login of the person (their booking page is found from it)
--   p_blocks [{"id":"m:…","title":"…","kind":"meeting","start":"…Z","end":"…Z"}, …]
--   p_from / p_to  the window the list covers (rows in it that weren't sent are removed)
create or replace function public.taskorra_sync_busy(p_email text, p_blocks jsonb, p_from timestamptz, p_to timestamptz)
returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_uid uuid;
  mem record;
  members_n integer := 0;
  upserted integer := 0;
  removed integer := 0;
  n integer;
  names text[] := '{}';
begin
  if p_blocks is null or jsonb_typeof(p_blocks) <> 'array' then
    return jsonb_build_object('ok', false, 'reason', 'bad_blocks');
  end if;
  if jsonb_array_length(p_blocks) > 3000 then
    return jsonb_build_object('ok', false, 'reason', 'too_many');
  end if;
  select id into v_uid from auth.users where lower(email) = lower(trim(p_email)) limit 1;
  if v_uid is null then
    return jsonb_build_object('ok', false, 'reason', 'no_crm_user');
  end if;

  -- every booking page this person has (one per workspace)
  for mem in select id, workspace_id, display_name from public.scheduler_members where user_id = v_uid loop
    members_n := members_n + 1;
    names := names || mem.display_name;

    insert into public.external_busy (workspace_id, member_id, source, external_id, title, kind, starts_at, ends_at, updated_at)
    select mem.workspace_id, mem.id, 'taskorra', b ->> 'id',
           left(coalesce(nullif(trim(b ->> 'title'), ''), 'Busy'), 200),
           case when b ->> 'kind' = 'busy' then 'busy' else 'meeting' end,
           (b ->> 'start')::timestamptz, (b ->> 'end')::timestamptz, now()
      from jsonb_array_elements(p_blocks) b
     where nullif(b ->> 'id', '') is not null
       and (b ->> 'end')::timestamptz > (b ->> 'start')::timestamptz
       -- this CRM's own booking coming back through a calendar copy: already here
       and not exists (select 1 from public.meetings mt
                        where mt.member_id = mem.id and mt.status = 'upcoming'
                          and mt.starts_at = (b ->> 'start')::timestamptz
                          and mt.ends_at = (b ->> 'end')::timestamptz)
    on conflict (member_id, source, external_id) do update set
      title = excluded.title, kind = excluded.kind,
      starts_at = excluded.starts_at, ends_at = excluded.ends_at, updated_at = now()
    where (external_busy.title, external_busy.kind, external_busy.starts_at, external_busy.ends_at)
          is distinct from (excluded.title, excluded.kind, excluded.starts_at, excluded.ends_at);
    get diagnostics n = row_count;
    upserted := upserted + n;

    -- gone from Taskorra (deleted or moved out of the window), or the same as a
    -- CRM booking: removed here
    delete from public.external_busy e
     where e.member_id = mem.id and e.source = 'taskorra'
       and ((e.starts_at < p_to and e.ends_at > p_from
             and not exists (select 1 from jsonb_array_elements(p_blocks) b where b ->> 'id' = e.external_id))
         or exists (select 1 from public.meetings mt
                     where mt.member_id = mem.id and mt.status = 'upcoming'
                       and mt.starts_at = e.starts_at and mt.ends_at = e.ends_at));
    get diagnostics n = row_count;
    removed := removed + n;

    -- tidy: anything long past
    delete from public.external_busy e
     where e.member_id = mem.id and e.source = 'taskorra' and e.ends_at < now() - interval '90 days';
  end loop;

  if members_n = 0 then
    return jsonb_build_object('ok', false, 'reason', 'no_booking_page');
  end if;
  return jsonb_build_object('ok', true, 'pages', members_n, 'names', to_jsonb(names),
                            'sent', jsonb_array_length(p_blocks), 'changed', upserted, 'removed', removed, 'at', now());
end $$;

revoke all on function public.taskorra_sync_busy(text, jsonb, timestamptz, timestamptz) from public, anon, authenticated;
grant execute on function public.taskorra_sync_busy(text, jsonb, timestamptz, timestamptz) to service_role;

notify pgrst, 'reload schema';
