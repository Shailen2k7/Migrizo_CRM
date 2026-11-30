-- =============================================================================
-- 133 — AI COO: a read-only question engine over the whole database.
--
-- The AI COO could only answer what its nine fixed tools were built for. This
-- gives it one general tool: public.ai_sql(query) runs a single SELECT and
-- returns the rows as JSON, so it can join leads, notes, payments, meetings,
-- cases and the WhatsApp (relay_*) tables in any way a question needs — and
-- the same query can be turned into an Excel file.
--
-- WHY THIS IS SAFE
--   • SECURITY INVOKER: the query runs as the signed-in team member, so the
--     existing row-level security decides what they can see. It can never read
--     more than that person already can in the CRM.
--   • READ ONLY, three times over: the function is STABLE (the API opens a
--     read-only transaction for it, and Postgres itself refuses writes inside
--     a non-volatile function), it switches the transaction to read-only
--     itself, and it refuses any statement that is not a single SELECT.
--   • One statement, no comments, no dollar-quoting, no system schemas, no
--     functions that reach outside the database or change session identity.
--   • Tables holding credentials or other apps' data (integration tokens,
--     finance books, raw webhook logs) are refused outright.
--   • Row cap (default 500, max 20,000) and an 8 second time limit.
--
-- Adds no tables and changes no data. Safe to run twice.
-- =============================================================================

create or replace function public.ai_sql(q text, max_rows integer default 500)
returns json
language plpgsql
stable
security invoker
set search_path = public
set statement_timeout = '8s'
as $fn$
declare
  cleaned text;
  scan    text := '';      -- the query with string literals blanked out
  code    text := '';      -- the same, with "quoted names" blanked out too
  ch      text;
  nxt     text;
  state   integer := 0;    -- 0 code · 1 inside '...' · 2 inside "..."
  i       integer := 1;
  len     integer;
  lim     integer := greatest(1, least(coalesce(max_rows, 500), 20000));
  out_rows json;
begin
  if coalesce(auth.role(), '') not in ('authenticated', 'service_role') then
    raise exception 'ai_sql: sign in first';
  end if;

  cleaned := regexp_replace(btrim(coalesce(q, '')), ';\s*$', '');
  len := length(cleaned);
  if len = 0 then raise exception 'ai_sql: empty query'; end if;
  if len > 12000 then raise exception 'ai_sql: query too long (max 12000 characters)'; end if;

  -- Walk the text once so every check below looks at code, never at the inside
  -- of a string. Searching notes for the word "delete" must stay possible.
  while i <= len loop
    ch := substr(cleaned, i, 1);
    nxt := substr(cleaned, i + 1, 1);
    if state = 0 then
      if ch = '''' then
        -- E'..' strings use backslash escapes this walker does not follow.
        if i > 1 and lower(substr(cleaned, i - 1, 1)) = 'e'
           and (i = 2 or substr(cleaned, i - 2, 1) !~ '[A-Za-z0-9_]') then
          raise exception 'ai_sql: E''..'' strings are not allowed — use a normal ''..'' string';
        end if;
        state := 1; scan := scan || ' '; code := code || ' ';
      elsif ch = '"' then
        state := 2; scan := scan || ' '; code := code || ' ';
      else
        scan := scan || ch; code := code || ch;
      end if;
    elsif state = 1 then
      if ch = '''' then
        if nxt = '''' then i := i + 1; else state := 0; scan := scan || ' '; code := code || ' '; end if;
      end if;
    else
      if ch = '"' then
        if nxt = '"' then i := i + 1; else state := 0; scan := scan || ' '; code := code || ' '; end if;
      else
        scan := scan || ch;          -- quoted names stay visible to the name checks…
      end if;                        -- …but not to the keyword checks: "Call date" is a fine column heading
    end if;
    i := i + 1;
  end loop;
  if state <> 0 then raise exception 'ai_sql: unterminated quote'; end if;
  scan := lower(scan);
  code := lower(code);

  if code !~ '^\s*(select|with)\M' then
    raise exception 'ai_sql: only SELECT queries are allowed';
  end if;
  if position(';' in code) > 0 then
    raise exception 'ai_sql: one statement only (remove the semicolon)';
  end if;
  if position('--' in code) > 0 or position('/*' in code) > 0 then
    raise exception 'ai_sql: SQL comments are not allowed';
  end if;
  if position('$' in code) > 0 then
    raise exception 'ai_sql: "$" is not allowed outside a string';
  end if;
  if code ~ '\m(insert|update|delete|merge|truncate|drop|alter|create|grant|revoke|copy|call|do|execute|prepare|deallocate|listen|notify|vacuum|refresh|reindex|cluster|lock|set|reset|begin|commit|rollback|savepoint|into)\M' then
    raise exception 'ai_sql: read-only — remove the write/command keyword (only SELECT is allowed)';
  end if;
  if scan ~ '\m(auth|vault|storage|net|cron|pgsodium|supabase_functions|extensions|graphql|realtime)\s*\.' then
    raise exception 'ai_sql: that schema is off limits — use the public tables';
  end if;
  if scan ~ '\mpg_[a-z0-9_]*'
     or scan ~ '\m(set_config|dblink[a-z_]*|query_to_xml[a-z_]*|cursor_to_xml[a-z_]*|table_to_xml[a-z_]*|schema_to_xml[a-z_]*|database_to_xml[a-z_]*|ts_stat|nextval|setval|ai_sql|lo_[a-z_]+|http[a-z_]*)\s*\(' then
    raise exception 'ai_sql: that function or system table is not allowed';
  end if;

  -- Tables that hold credentials or belong to other apps sharing this database
  -- (finance books, integration tokens, raw webhook logs) are not CRM data.
  if scan ~ '\m(zoho_tokens|push_subscriptions|relay_settings|relay_webhook_log|ingest_log|events_cache|leads_cache|tasks_cache|ffos_[a-z0-9_]*)\M' then
    raise exception 'ai_sql: that table is not part of the CRM data and cannot be queried';
  end if;

  -- Belt and braces: make the transaction read-only ourselves, then confirm.
  perform set_config('transaction_read_only', 'on', true);
  if current_setting('transaction_read_only') <> 'on' then
    raise exception 'ai_sql: could not switch to read-only';
  end if;

  -- One extra row is fetched so the caller can tell "exactly N" from "more".
  execute format(
    'select coalesce(json_agg(row_to_json(t)), ''[]''::json) from (select * from (%s) as ai_q limit %s) t',
    cleaned, lim + 1
  ) into out_rows;

  return json_build_object('rows', out_rows, 'limit', lim);
end
$fn$;

comment on function public.ai_sql(text, integer) is
  'AI COO: runs one read-only SELECT as the signed-in user (row-level security applies) and returns rows as JSON.';

revoke all on function public.ai_sql(text, integer) from public;
revoke all on function public.ai_sql(text, integer) from anon;
grant execute on function public.ai_sql(text, integer) to authenticated, service_role;

notify pgrst, 'reload schema';
