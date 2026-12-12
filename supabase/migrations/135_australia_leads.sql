-- =============================================================================
-- 135 — AUSTRALIA LEADS: tag them, keep them out of the GTV emails
-- -----------------------------------------------------------------------------
-- Owner's instruction, 12 Dec 2026: leads from the Australia Meta campaigns
-- (AUS_PR_Dec26 and any later AUS_ campaign) must be visibly tagged, and must
-- NOT receive the GTV emails. An Australia email track will be built later.
--
--   1. Any form submission whose campaign, ad or form name says AUS /
--      Australia tags its lead 'australia' — automatically, from now on.
--   2. The leads that already came in are tagged now (8 on 12 Dec).
--   3. GTV nurture series: Australia leads are never auto-enrolled, never
--      enrolled by hand, and never sent a step (checked again at send time).
--      Any Australia lead already in a series is paused.
--   4. One-off email blasts: an Australia lead added to a blast is marked
--      'skipped' instead of queued, so the drain never sends to it.
--
-- NOTHING ELSE MOVES
--   * Make, the ingest route, GTV/IFV settings, stages, eligibility, visa and
--     WhatsApp are not touched. Meta CAPI only watches stage / eligibility /
--     meta_leadgen_id, so adding a tag sends nothing to Meta.
--   * The three sequence functions are the live versions (026 / 129 / 033)
--     with one extra line each, marked "135".
--
-- To build the Australia email track later, remove the "135" lines (or give
-- the Australia series its own audience) — the tag itself stays.
-- Safe to run twice.
-- =============================================================================

begin;

-- ── 1. tag from the form submission ─────────────────────────────────────────
create or replace function public.is_australia_campaign(p text)
returns boolean language sql immutable as $$
  -- AUS as its own word (AUS_PR_Dec26, PR-AUS, "AUS PR") or the word Australia.
  -- Not Austria, not Austin.
  select coalesce(p, '') ~* '(^|[^a-z])aus([^a-z]|$)' or coalesce(p, '') ~* 'australia';
$$;

create or replace function public.tag_australia_lead()
returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.lead_id is not null
     and (public.is_australia_campaign(new.campaign_name)
          or public.is_australia_campaign(new.ad_name)
          or public.is_australia_campaign(new.form_name)) then
    update public.leads
       set tags = array_append(coalesce(tags, '{}'), 'australia')
     where id = new.lead_id
       and not ('australia' = any(coalesce(tags, '{}')));
    -- already queued in a GTV series (an existing lead re-applying) → pause
    update public.lead_sequences
       set status = 'paused', updated_at = now()
     where lead_id = new.lead_id
       and status in ('active', 'reengagement', 'sleeping');
  end if;
  return new;
exception when others then
  -- Tagging must never fail the lead intake.
  raise warning 'tag_australia_lead failed: %', sqlerrm;
  return new;
end $$;

drop trigger if exists trg_tag_australia_lead on public.form_submissions;
create trigger trg_tag_australia_lead
  after insert or update of lead_id, campaign_name, ad_name, form_name on public.form_submissions
  for each row execute function public.tag_australia_lead();

-- ── 2. tag the leads already in ─────────────────────────────────────────────
update public.leads l
   set tags = array_append(coalesce(l.tags, '{}'), 'australia')
 where not ('australia' = any(coalesce(l.tags, '{}')))
   and exists (select 1 from public.form_submissions f
                where f.lead_id = l.id
                  and (public.is_australia_campaign(f.campaign_name)
                       or public.is_australia_campaign(f.ad_name)
                       or public.is_australia_campaign(f.form_name)));

-- ── 3a. pause any Australia lead already in a GTV series ────────────────────
update public.lead_sequences ls
   set status = 'paused', updated_at = now()
  from public.leads l
 where l.id = ls.lead_id
   and 'australia' = any(coalesce(l.tags, '{}'))
   and ls.status in ('active', 'reengagement', 'sleeping');

-- ── 3b. send time (026 + one line) ──────────────────────────────────────────
create or replace function public.sequence_pick_due(p_limit int)
returns table (
  enrolment_id uuid, workspace_id uuid, lead_id uuid, sequence_id uuid,
  step_no int, day_offset int, template_id uuid,
  lead_name text, lead_email text, subject text, html text
)
language sql security definer set search_path = public as $fn$
  select ls.id, ls.workspace_id, ls.lead_id, ls.sequence_id,
         st.step_no, st.day_offset, st.template_id,
         l.full_name, l.email, t.subject, t.html
    from public.lead_sequences ls
    join public.sequences  sq on sq.id = ls.sequence_id and sq.active
    join public.sequence_steps st on st.sequence_id = ls.sequence_id
                                 and st.step_no = ls.current_step + 1
    join public.leads l on l.id = ls.lead_id
    join public.email_templates t on t.id = st.template_id
   where ls.status in ('active','reengagement')
     and ls.next_send_at <= now()
     and l.stage in ('cold','hot')                        -- whitelist at send time too
     and l.retired_at is null
     and not ('australia' = any(coalesce(l.tags, '{}'))) -- 135: GTV copy, not for Australia leads
     and coalesce(l.email,'') like '%@%'
     and not exists (select 1 from public.email_suppressions s
                      where s.workspace_id = ls.workspace_id
                        and lower(s.email) = lower(l.email))
     and not exists (select 1 from public.sequence_sends ss  -- guarantee 2, pre-checked
                      where ss.lead_id = ls.lead_id and ss.template_id = st.template_id)
   order by ls.current_step desc, ls.next_send_at asc
   limit greatest(p_limit, 0);
$fn$;

-- ── 3c. daily auto-enrol (129 + one line) ───────────────────────────────────
create or replace function public.sequence_auto_enrol()
returns table (workspace_id uuid, cold_added int, hot_added int)
language plpgsql security definer set search_path = public as $fn$
declare
  s record; seq record; lead record;
  today date; want int; made int; start_at timestamptz;
begin
  today := (now() at time zone 'Asia/Kolkata')::date;

  for s in
    select * from public.sequence_settings
     where auto_enrol
       and (last_enrolled_on is null or last_enrolled_on < today)
       and (cold_per_day > 0 or hot_per_day > 0)
  loop
    cold_added := 0;
    hot_added := 0;
    start_at := public.sequence_next_window_start(s.workspace_id);

    for seq in
      select sq.id, sq.audience,
             case sq.audience when 'cold' then s.cold_per_day else s.hot_per_day end as target
        from public.sequences sq
       where sq.workspace_id = s.workspace_id
         and sq.active
         and sq.audience in ('cold','hot')
    loop
      want := seq.target;
      made := 0;
      if want > 0 then
        for lead in
          select l.id
            from public.leads l
           where l.workspace_id = s.workspace_id
             and l.stage = seq.audience
             and l.is_sample is not true
             and l.retired_at is null
             and coalesce(l.visa_type, '') <> 'ifv'   -- nurture copy is GTV-only
             and not ('australia' = any(coalesce(l.tags, '{}')))   -- 135
             and coalesce(l.email, '') like '%@%'
             and not exists (select 1 from public.email_suppressions x
                              where x.workspace_id = s.workspace_id
                                and lower(x.email) = lower(l.email))
             and not exists (select 1 from public.lead_sequences ls
                              where ls.lead_id = l.id)
           order by l.last_touched_at asc nulls first, l.created_at asc
           limit want
        loop
          insert into public.lead_sequences (workspace_id, lead_id, sequence_id, next_send_at)
          values (s.workspace_id, lead.id, seq.id, start_at)
          on conflict do nothing;
          made := made + 1;
        end loop;
      end if;

      if seq.audience = 'cold' then cold_added := made; else hot_added := made; end if;
    end loop;

    update public.sequence_settings
       set last_enrolled_on = today, updated_at = now()
     where sequence_settings.workspace_id = s.workspace_id;

    workspace_id := s.workspace_id;
    return next;
  end loop;
end;
$fn$;

-- ── 3d. "Enrol fresh leads" button (033 + one line) ─────────────────────────
create or replace function public.enroll_fresh_leads(
  p_workspace_id uuid, p_sequence_id uuid, p_count int
)
returns table (enrolled int, reason text)
language plpgsql security definer set search_path = public as $fn$
declare
  v_seq record; v_lead record; v_made int := 0; v_start timestamptz;
begin
  if not public.is_campaign_admin(p_workspace_id) then
    enrolled := 0; reason := 'forbidden'; return next; return;
  end if;
  if p_count is null or p_count < 1 then
    enrolled := 0; reason := 'bad_count'; return next; return;
  end if;

  select * into v_seq from public.sequences
   where id = p_sequence_id and workspace_id = p_workspace_id;
  if v_seq is null then enrolled := 0; reason := 'no_sequence'; return next; return; end if;
  if v_seq.audience = 'reengagement' then
    enrolled := 0; reason := 'reengagement_is_automatic'; return next; return;
  end if;

  v_start := public.sequence_next_window_start(p_workspace_id);

  for v_lead in
    select l.id
      from public.leads l
     where l.workspace_id = p_workspace_id
       and l.stage = v_seq.audience
       and l.is_sample is not true
       and l.retired_at is null
       and not ('australia' = any(coalesce(l.tags, '{}')))   -- 135
       and coalesce(l.email, '') like '%@%'
       and not exists (select 1 from public.email_suppressions s
                        where s.workspace_id = p_workspace_id
                          and lower(s.email) = lower(l.email))
       and not exists (select 1 from public.lead_sequences ls
                        where ls.lead_id = l.id)
     order by l.last_touched_at asc nulls first, l.created_at asc
     limit p_count
  loop
    insert into public.lead_sequences (workspace_id, lead_id, sequence_id, next_send_at)
    values (p_workspace_id, v_lead.id, p_sequence_id, v_start)
    on conflict do nothing;
    v_made := v_made + 1;
  end loop;

  enrolled := v_made;
  reason := case when v_made = 0 then 'none_available'
                 when v_made < p_count then 'partial' else 'ok' end;
  return next;
end;
$fn$;
grant execute on function public.enroll_fresh_leads(uuid, uuid, int) to authenticated;

-- ── 4. one-off email blasts ──────────────────────────────────────────────────
create or replace function public.skip_australia_recipient()
returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.status = 'queued' and new.lead_id is not null and exists (
       select 1 from public.leads l
        where l.id = new.lead_id and 'australia' = any(coalesce(l.tags, '{}'))) then
    new.status := 'skipped';
    new.error  := 'australia lead — GTV email not sent';
  end if;
  return new;
end $$;

drop trigger if exists trg_skip_australia_recipient on public.campaign_recipients;
create trigger trg_skip_australia_recipient
  before insert on public.campaign_recipients
  for each row execute function public.skip_australia_recipient();

update public.campaign_recipients r
   set status = 'skipped', error = 'australia lead — GTV email not sent'
  from public.leads l
 where l.id = r.lead_id
   and r.status = 'queued'
   and 'australia' = any(coalesce(l.tags, '{}'));

commit;

-- Check: tagged leads, and Australia leads still able to get a GTV email (must be 0).
select
  (select count(*) from public.leads where 'australia' = any(coalesce(tags, '{}'))) as australia_leads,
  (select count(*) from public.lead_sequences ls join public.leads l on l.id = ls.lead_id
    where 'australia' = any(coalesce(l.tags, '{}'))
      and ls.status in ('active', 'reengagement', 'sleeping'))                       as still_in_gtv_emails;
