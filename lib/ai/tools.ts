// =============================================================================
// AI COO v4 — DATABASE TOOLS
// The model answers by querying the live database itself. Every tool is
// read-only, workspace-scoped and runs as the signed-in team member.
//
// v4 adds the two things v3 could not do:
//   • run_sql      — any read-only question over CRM + WhatsApp (relay_*) data
//   • export_excel — turn a lead filter or a query into a downloadable .xlsx
// and repoints the WhatsApp tools at the relay_* tables (the old whatsapp_*
// tables were removed in migration 082, so those tools had been dead).
// =============================================================================
import {
  type DB, type Row,
  safeTerm, istDay, istMonth, istStamp, allPages, cleanLeadFilters, fetchLeads,
  LEAD_COLS, LEAD_EXPORT_COLUMNS, DEFAULT_LEAD_EXPORT, describeFilters, visaLabel,
} from './leads';
import { type ExportSpec, EXPORT_PURPOSE, MAX_EXPORT_ROWS, SqlNotInstalled, runSql, runDataset } from './export';
import { seal } from './sign';

/** A file the answer hands to the user. The token is the signed recipe. */
export interface CooFile { name: string; rows: number; columns: string[]; about: string; token: string }
export interface ToolContext { db: DB; ws: string; files: CooFile[] }

// ---------- helpers ----------------------------------------------------------

function clip(s: unknown, n: number): string {
  const str = String(s ?? '');
  return str.length > n ? str.slice(0, n) + '…' : str;
}

const tally = (rows: Row[], key: (r: Row) => string): Record<string, number> => {
  const t: Record<string, number> = {};
  for (const r of rows) { const k = key(r) || '(blank)'; t[k] = (t[k] || 0) + 1; }
  return Object.fromEntries(Object.entries(t).sort((a, b) => b[1] - a[1]));
};

const terms = (v: unknown, max: number) =>
  (Array.isArray(v) ? v : [v]).map((t) => safeTerm(String(t ?? ''))).filter((t) => t.length >= 2).slice(0, max);

function dateArg(p: Row, k: string): string | null {
  const v = p[k];
  if (v == null || v === '') return null;
  const t = new Date(String(v));
  if (Number.isNaN(t.getTime())) throw new Error(`${k} is not a valid date: "${v}". Use ISO, e.g. 2026-10-01T00:00:00+05:30`);
  return t.toISOString();
}

const num = (v: unknown, dflt: number, max: number) => Math.max(1, Math.min(Number(v) || dflt, max));

/** Keep a row list inside a character budget; say how many were dropped. */
function fit<T>(rows: T[], budget: number): { rows: T[]; dropped: number } {
  let used = 0; const out: T[] = [];
  for (const r of rows) {
    used += JSON.stringify(r).length + 1;
    if (used > budget && out.length) break;
    out.push(r);
  }
  return { rows: out, dropped: rows.length - out.length };
}

// ---------- run_sql ------------------------------------------------------------

async function toolRunSql(c: ToolContext, p: Row): Promise<Row> {
  const sql = String(p.sql || '').trim();
  if (!sql) return { error: 'Provide the SELECT statement in "sql".' };
  const max = num(p.max_rows, 200, 1000);
  const { rows, truncated } = await runSql(c.db, sql, max);
  // Long text cells are clipped for reading; export_excel carries them in full.
  const slim = rows.map((r) => {
    const o: Row = {};
    for (const [k, v] of Object.entries(r)) o[k] = typeof v === 'string' && v.length > 500 ? v.slice(0, 500) + '…' : v;
    return o;
  });
  const { rows: shown, dropped } = fit(slim, 26000);
  return {
    row_count: rows.length,
    more_rows_exist: truncated || undefined,
    rows_shown: shown.length,
    note: dropped || truncated
      ? `Showing ${shown.length} of ${truncated ? `more than ${rows.length}` : rows.length} rows. For totals use count(*)/GROUP BY; to give the user every row use export_excel with this same sql.`
      : undefined,
    rows: shown,
  };
}

// ---------- notes ----------------------------------------------------------------

async function searchNotes(c: ToolContext, p: Row): Promise<Row> {
  const ts = terms(p.terms, 12);
  if (!ts.length) return { error: 'Provide at least one search term (2+ characters).' };
  const limit = num(p.limit, 80, 200);
  const from = dateArg(p, 'date_from'); const to = dateArg(p, 'date_to');

  let q = c.db.from('notes')
    .select('body, created_at, lead:leads(full_name, phone, stage, visa_type, next_follow_up)', { count: 'exact' })
    .eq('workspace_id', c.ws).or(ts.map((t) => `body.ilike.*${t}*`).join(','));
  if (from) q = q.gte('created_at', from);
  if (to) q = q.lt('created_at', to);
  const { data: notes, error, count } = await q.order('created_at', { ascending: false }).limit(limit);
  if (error) return { error: error.message };

  let mq = c.db.from('meetings').select('client_name, starts_at, status, notes')
    .eq('workspace_id', c.ws).or(ts.map((t) => `notes.ilike.*${t}*`).join(','));
  if (from) mq = mq.gte('starts_at', from);
  if (to) mq = mq.lt('starts_at', to);
  const { data: mnotes } = await mq.order('starts_at', { ascending: false }).limit(30);

  const rows = (notes || []).map((n) => {
    const l = n.lead as unknown as Row | null;
    return { lead: l?.full_name, phone: l?.phone, stage: l?.stage, visa: visaLabel(l?.visa_type), next_follow_up: l?.next_follow_up ? istStamp(l.next_follow_up) : undefined, note_at: istStamp(n.created_at), note: clip(n.body, 320) };
  });
  const { rows: shown, dropped } = fit(rows, 22000);
  return {
    terms: ts, total_matching_notes: count ?? rows.length, showing: shown.length,
    hint: (count ?? 0) > shown.length || dropped ? 'More notes match than shown — narrow the dates/terms, or use export_excel (source "sql") for the full list.' : undefined,
    notes: shown,
    meeting_notes: (mnotes || []).map((m) => ({ client: m.client_name, meeting_at: istStamp(m.starts_at), status: m.status, note: clip(m.notes, 300) })),
  };
}

// ---------- leads ----------------------------------------------------------------

const leadLine = (l: Row) => ({
  name: l.full_name, phone: l.phone, email: l.email || undefined, stage: l.stage,
  visa: visaLabel(l.visa_type) || undefined, category: l.industry || undefined,
  eligibility: l.eligibility || undefined, eligibility_by: l.eligibility ? l.eligibility_source || undefined : undefined,
  wtp: l.investment_readiness || undefined, source: l.source || undefined,
  score: l.score ?? undefined, spotlight: l.is_spotlight || undefined, cv: l.profile_received || undefined,
  created: istDay(String(l.created_at)), next_follow_up: l.next_follow_up ? istStamp(l.next_follow_up) : undefined,
  last_note: l.last_note ? clip(l.last_note, 140) : undefined,
  fee: l.amount_total ? `${l.currency || ''} ${l.amount_total} (paid ${l.amount_paid || 0}, ${l.payment_status})` : undefined,
});

async function searchLeads(c: ToolContext, p: Row): Promise<Row> {
  const f = cleanLeadFilters(p);
  const limit = num(p.limit, 40, 150);
  const rows = await fetchLeads(c.db, c.ws, f);
  const { rows: shown } = fit(rows.slice(0, limit).map(leadLine), 24000);
  return {
    filters: describeFilters(f), total_matching: rows.length, showing: shown.length,
    hint: rows.length > shown.length ? 'Only part of the list is shown. If the user wants the whole list, call export_excel with the same filters.' : undefined,
    leads: shown,
  };
}

async function countLeads(c: ToolContext, p: Row): Promise<Row> {
  const f = cleanLeadFilters(p);
  const rows = await fetchLeads(c.db, c.ws, f, 'id, stage, visa_type, industry, eligibility, eligibility_source, investment_readiness, source, payment_status, profile_received, created_at');
  const g = String(p.group_by || 'stage');
  const key = (r: Row): string => {
    switch (g) {
      case 'none': return 'all';
      case 'visa': case 'visa_type': return visaLabel(r.visa_type);
      case 'month_created': return istMonth(String(r.created_at));
      case 'day_created': return istDay(String(r.created_at));
      case 'week_created': { const d = new Date(String(r.created_at)); const day = (d.getUTCDay() + 6) % 7; return 'wk of ' + istDay(new Date(d.getTime() - day * 864e5)); }
      case 'cv': return r.profile_received ? 'CV/profile received' : 'no CV';
      default: return String(r[g] ?? '');
    }
  };
  return { filters: describeFilters(f), total: rows.length, group_by: g, counts: tally(rows, key) };
}

async function getLead(c: ToolContext, p: Row): Promise<Row> {
  const t = safeTerm(String(p.query || ''));
  if (t.length < 2) return { error: 'Provide a name, phone or email in query.' };
  const digits = t.replace(/\D/g, '');
  const ors = [`full_name.ilike.*${t}*`, `email.ilike.*${t}*`, `phone.ilike.*${t}*`];
  if (digits.length >= 6) ors.push(`phone.ilike.*${digits.slice(-10)}*`);
  const { data: foundRaw, error } = await c.db.from('leads').select(LEAD_COLS + ', profile_ai, offer_type, offer_amount, offer_currency, offer_note')
    .eq('workspace_id', c.ws).or(ors.join(',')).order('updated_at', { ascending: false }).limit(3);
  if (error) return { error: error.message };
  const found = (foundRaw || []) as unknown as Row[];
  if (!found.length) return { matches: 0, hint: `No lead matches "${t}". Try part of the name or the phone's last digits.` };

  const dossiers = await Promise.all(found.map(async (l) => {
    const [notes, acts, pays, meets, cs, subs, fus, docs, conv] = await Promise.all([
      c.db.from('notes').select('body, created_at').eq('lead_id', l.id).order('created_at', { ascending: false }).limit(30),
      c.db.from('activity').select('action, meta, created_at').eq('lead_id', l.id).order('created_at', { ascending: false }).limit(20),
      c.db.from('payments').select('amount, currency, status, milestone, paid_at, due_date, note').eq('lead_id', l.id),
      c.db.from('meetings').select('starts_at, status, notes').eq('lead_id', l.id).order('starts_at', { ascending: false }).limit(8),
      c.db.from('cases').select('case_no, status, delivery_stage, current_phase, owner_name, target_submission_at, endorsement_status, visa_status').eq('lead_id', l.id).maybeSingle(),
      c.db.from('form_submissions').select('submitted_at, ad_name, campaign_name, form_name, is_new_lead').eq('lead_id', l.id).order('submitted_at', { ascending: false }).limit(6),
      c.db.from('follow_ups').select('title, channel, status, scheduled_at, outcome, notes').eq('lead_id', l.id).order('scheduled_at', { ascending: false }).limit(8),
      c.db.from('sent_documents').select('email_type, subject, to_email, created_at').eq('lead_id', l.id).order('created_at', { ascending: false }).limit(10),
      c.db.from('relay_conversations').select('id, phone_e164, last_inbound_at, last_outbound_at, unread_count').eq('lead_id', l.id).limit(1).maybeSingle(),
    ]);
    let whatsapp: Row | string = 'no WhatsApp conversation linked';
    const cv = conv.data as Row | null;
    if (cv?.id) {
      const { data: msgs } = await c.db.from('relay_messages')
        .select('direction, body, template_name, media_type, media_name, status, created_at')
        .eq('conversation_id', cv.id).neq('is_internal', true).order('created_at', { ascending: false }).limit(30);
      whatsapp = {
        phone: cv.phone_e164, last_inbound: istStamp(cv.last_inbound_at), last_outbound: istStamp(cv.last_outbound_at), unread: cv.unread_count,
        latest_messages_newest_first: (msgs || []).map((m) => ({
          at: istStamp(m.created_at), dir: m.direction, status: m.direction === 'out' ? m.status : undefined,
          template: m.template_name || undefined, file: m.media_type ? `${m.media_type}${m.media_name ? `: ${m.media_name}` : ''}` : undefined,
          text: clip(m.body, 260),
        })),
      };
    }
    const ai = l.profile_ai as Row | null;
    const { profile_ai: _drop, ...rest } = l; void _drop;
    return {
      ...rest,
      created_at: istStamp(l.created_at), updated_at: istStamp(l.updated_at), next_follow_up: istStamp(l.next_follow_up),
      cv_ai_verdict: ai ? { eligible: ai.eligible, route: ai.route, reason: clip(ai.reason, 500) } : undefined,
      notes: (notes.data || []).map((n) => ({ at: istStamp(n.created_at), note: clip(n.body, 380) })),
      payments: pays.data || [], meetings: (meets.data || []).map((m) => ({ at: istStamp(m.starts_at), status: m.status, notes: clip(m.notes, 240) })),
      case: cs.data || null, follow_ups: fus.data || [],
      emails_and_documents_sent: (docs.data || []).map((d) => ({ at: istStamp(d.created_at), type: d.email_type, subject: d.subject, to: d.to_email })),
      form_submissions: subs.data || [],
      whatsapp,
      recent_activity: (acts.data || []).map((a) => ({ at: istStamp(a.created_at), action: a.action, meta: a.meta ? clip(JSON.stringify(a.meta), 140) : undefined })),
    };
  }));
  return { matches: found.length, dossiers };
}

// ---------- period metrics ---------------------------------------------------------

async function periodMetrics(c: ToolContext, p: Row): Promise<Row> {
  const from = dateArg(p, 'date_from'); const to = dateArg(p, 'date_to');
  if (!from || !to) return { error: 'date_from and date_to are required (ISO).' };
  const head = { count: 'exact' as const, head: true };
  const wa = () => c.db.from('relay_messages').select('id', head).eq('workspace_id', c.ws).neq('is_internal', true).gte('created_at', from).lt('created_at', to);

  const [leads, pays, meets, cases, subs, notesCount, waIn, waOut, waFailed, waTemplates, cvs, replied] = await Promise.all([
    fetchLeads(c.db, c.ws, { created_from: from, created_to: to }, 'id, stage, visa_type, industry, eligibility, source, investment_readiness, created_at'),
    allPages<Row>((a, b) => c.db.from('payments').select('amount, currency, status, milestone, paid_at, created_at').eq('workspace_id', c.ws).range(a, b), 5000),
    allPages<Row>((a, b) => c.db.from('meetings').select('status, starts_at, client_name').eq('workspace_id', c.ws).gte('starts_at', from).lt('starts_at', to).range(a, b), 3000),
    allPages<Row>((a, b) => c.db.from('cases').select('client_name, visa_type, created_at').eq('workspace_id', c.ws).gte('created_at', from).lt('created_at', to).range(a, b), 1000),
    c.db.from('form_submissions').select('id', head).eq('workspace_id', c.ws).gte('submitted_at', from).lt('submitted_at', to),
    c.db.from('notes').select('id', head).eq('workspace_id', c.ws).gte('created_at', from).lt('created_at', to),
    wa().eq('direction', 'in'),
    wa().eq('direction', 'out'),
    wa().eq('direction', 'out').eq('status', 'failed'),
    wa().eq('direction', 'out').not('template_name', 'is', null),
    c.db.from('relay_cv_captures').select('id', head).eq('workspace_id', c.ws).gte('received_at', from).lt('received_at', to),
    allPages<Row>((a, b) => c.db.from('relay_messages').select('conversation_id').eq('workspace_id', c.ws).neq('is_internal', true).eq('direction', 'in').gte('created_at', from).lt('created_at', to).order('id').range(a, b), 20000),
  ]);

  const paidInRange = pays.filter((x) => { const t = new Date(String(x.paid_at || x.created_at)).toISOString(); return x.status === 'paid' && t >= from && t < to; });
  const collected: Record<string, number> = {};
  for (const x of paidInRange) { const cur = String(x.currency || 'INR'); collected[cur] = (collected[cur] || 0) + Number(x.amount || 0); }
  const waOk = !waIn.error && !waOut.error;

  return {
    period_ist: { from: istStamp(from), to_exclusive: istStamp(to) },
    leads_created: leads.length,
    leads_by_source: tally(leads, (r) => String(r.source ?? '')),
    leads_by_stage_now: tally(leads, (r) => String(r.stage ?? '')),
    leads_by_visa: tally(leads, (r) => visaLabel(r.visa_type)),
    leads_by_category: tally(leads, (r) => String(r.industry ?? '')),
    leads_by_eligibility_now: tally(leads, (r) => String(r.eligibility ?? 'not reviewed')),
    leads_by_wtp: tally(leads, (r) => String(r.investment_readiness ?? '')),
    form_submissions: subs.count ?? 0,
    payments_received: { count: paidInRange.length, by_currency: collected },
    meetings_in_period: { total: meets.length, by_status: tally(meets, (r) => String(r.status ?? '')) },
    new_clients_cases_opened: cases.length,
    client_names: cases.map((x) => x.client_name),
    notes_written: notesCount.count ?? 0,
    whatsapp: waOk
      ? { received: waIn.count ?? 0, people_who_wrote_to_us: new Set(replied.map((r) => r.conversation_id)).size, sent: waOut.count ?? 0, of_sent_templates_or_automation: waTemplates.count ?? 0, of_sent_failed: waFailed.count ?? 0, cvs_received_on_whatsapp: cvs.count ?? 0 }
      : 'WhatsApp tables are not readable for this user',
  };
}

// ---------- activity / payments / meetings ------------------------------------------

async function searchActivity(c: ToolContext, p: Row): Promise<Row> {
  const limit = num(p.limit, 60, 150);
  const from = dateArg(p, 'date_from'); const to = dateArg(p, 'date_to');
  let q = c.db.from('activity').select('action, meta, created_at, lead:leads(full_name, phone, stage)', { count: 'exact' }).eq('workspace_id', c.ws);
  if (Array.isArray(p.actions) && p.actions.length) q = q.in('action', p.actions.map(String));
  if (from) q = q.gte('created_at', from);
  if (to) q = q.lt('created_at', to);
  const { data, error, count } = await q.order('created_at', { ascending: false }).limit(limit);
  if (error) return { error: error.message };
  return {
    total_matching: count ?? (data || []).length, showing: (data || []).length,
    activity: (data || []).map((a) => {
      const l = a.lead as unknown as Row | null;
      return { at: istStamp(a.created_at), action: a.action, lead: l?.full_name, stage: l?.stage, meta: a.meta ? clip(JSON.stringify(a.meta), 160) : undefined };
    }),
  };
}

async function paymentsReport(c: ToolContext, p: Row): Promise<Row> {
  const from = dateArg(p, 'date_from'); const to = dateArg(p, 'date_to');
  const rows = await allPages<Row>((a, b) =>
    c.db.from('payments').select('amount, currency, status, milestone, paid_at, due_date, created_at, note, lead:leads(full_name, visa_type)').eq('workspace_id', c.ws).range(a, b), 5000);
  const inRange = rows.filter((r) => {
    const t = new Date(String(r.paid_at || r.created_at)).toISOString();
    return (!from || t >= from) && (!to || t < to);
  });
  const byCur = (list: Row[]) => {
    const o: Record<string, number> = {};
    for (const r of list) { const cur = String(r.currency || 'INR'); o[cur] = (o[cur] || 0) + Number(r.amount || 0); }
    return o;
  };
  const paid = inRange.filter((r) => r.status === 'paid');
  const unpaid = inRange.filter((r) => r.status !== 'paid');
  return {
    period_ist: { from: from ? istStamp(from) : 'beginning', to_exclusive: to ? istStamp(to) : 'now' },
    payments: inRange.length,
    paid: { count: paid.length, by_currency: byCur(paid) },
    pending_or_overdue: { count: unpaid.length, by_currency: byCur(unpaid), overdue: unpaid.filter((r) => r.status === 'overdue').length },
    by_milestone: tally(inRange, (r) => String(r.milestone ?? '')),
    rows: inRange.sort((a, b) => String(b.paid_at || b.created_at).localeCompare(String(a.paid_at || a.created_at))).slice(0, 80).map((r) => {
      const l = r.lead as unknown as Row | null;
      return { lead: l?.full_name, visa: visaLabel(l?.visa_type) || undefined, amount: `${r.currency} ${r.amount}`, status: r.status, milestone: r.milestone, paid_at: r.paid_at ? istDay(String(r.paid_at)) : undefined, due: r.due_date || undefined };
    }),
  };
}

async function listMeetings(c: ToolContext, p: Row): Promise<Row> {
  const from = dateArg(p, 'date_from'); const to = dateArg(p, 'date_to');
  let q = c.db.from('meetings').select('client_name, client_email, client_phone, starts_at, status, notes, member:scheduler_members(display_name)', { count: 'exact' }).eq('workspace_id', c.ws);
  if (from) q = q.gte('starts_at', from);
  if (to) q = q.lt('starts_at', to);
  if (Array.isArray(p.status) && p.status.length) q = q.in('status', p.status.map(String));
  const { data, error, count } = await q.order('starts_at', { ascending: false }).limit(num(p.limit, 80, 200));
  if (error) return { error: error.message };
  const all = data || [];
  const { rows: shown } = fit(all.map((m) => ({
    at: istStamp(m.starts_at), client: m.client_name, phone: m.client_phone || undefined, email: m.client_email || undefined,
    with: (m.member as unknown as Row | null)?.display_name || undefined, status: m.status, notes: m.notes ? clip(m.notes, 180) : undefined,
  })), 22000);
  return {
    total_matching: count ?? all.length, showing: shown.length,
    by_status_of_shown: tally(all as unknown as Row[], (r) => String(r.status ?? '')),
    note: 'Meetings link to leads by client phone/email (meetings.lead_id may be empty). To see what happened to those clients afterwards (stage, payments), use run_sql joining leads on lead_id or phone.',
    meetings: shown,
  };
}

// ---------- WhatsApp (Relay) ---------------------------------------------------------

async function searchWhatsapp(c: ToolContext, p: Row): Promise<Row> {
  const ts = terms(p.terms, 8);
  if (!ts.length) return { error: 'Provide at least one search term (2+ characters).' };
  const from = dateArg(p, 'date_from'); const to = dateArg(p, 'date_to');
  let q = c.db.from('relay_messages')
    .select('body, direction, status, template_name, created_at, conversation:relay_conversations(phone_e164, lead:leads(full_name, stage, eligibility))', { count: 'exact' })
    .eq('workspace_id', c.ws).neq('is_internal', true).or(ts.map((t) => `body.ilike.*${t}*`).join(','));
  const dir = String(p.direction || '');
  if (dir === 'in' || dir === 'out') q = q.eq('direction', dir);
  if (p.exclude_templates === true) q = q.is('template_name', null);
  if (from) q = q.gte('created_at', from);
  if (to) q = q.lt('created_at', to);
  const { data, error, count } = await q.order('created_at', { ascending: false }).limit(num(p.limit, 60, 150));
  if (error) return { error: error.message };
  const { rows: shown } = fit((data || []).map((m) => {
    const cv = m.conversation as unknown as Row | null; const l = cv?.lead as Row | null;
    return { at: istStamp(m.created_at), dir: m.direction, lead: l?.full_name || undefined, phone: cv?.phone_e164, stage: l?.stage || undefined, template: m.template_name || undefined, text: clip(m.body, 240) };
  }), 22000);
  return {
    terms: ts, total_matching: count ?? shown.length, showing: shown.length,
    hint: (count ?? 0) > shown.length ? 'More messages match than shown — narrow the dates/terms or set direction "in" (clients\' own words).' : undefined,
    messages: shown,
  };
}

// ---------- export_excel ----------------------------------------------------------------

async function exportExcel(c: ToolContext, p: Row): Promise<Row> {
  const title = clip(String(p.title || '').trim() || 'Migrizo export', 80);
  const source = String(p.source || (p.sql ? 'sql' : 'leads'));
  let spec: ExportSpec;
  if (source === 'sql') {
    const sql = String(p.sql || '').trim();
    if (!sql) return { error: 'source "sql" needs the SELECT statement in "sql".' };
    spec = { v: 1, ws: c.ws, title, source: 'sql', sql };
  } else if (source === 'leads') {
    const asked = Array.isArray(p.columns) ? p.columns.map(String) : [];
    const unknown = asked.filter((k) => !(k in LEAD_EXPORT_COLUMNS));
    if (unknown.length) return { error: `Unknown lead column(s): ${unknown.join(', ')}. Available: ${Object.keys(LEAD_EXPORT_COLUMNS).join(', ')}.` };
    spec = { v: 1, ws: c.ws, title, source: 'leads', filters: cleanLeadFilters(p.filters ?? {}), columns: asked.length ? asked : undefined };
  } else {
    return { error: 'source must be "leads" or "sql".' };
  }

  // Run it now: proves the recipe works and gives the true row count.
  const ds = await runDataset(c.db, spec, MAX_EXPORT_ROWS);
  if (!ds.rows.length) {
    return { file_created: false, rows: 0, what_was_searched: ds.about, note: 'Nothing matches, so no file was made. Tell the user plainly, and suggest the nearest filter that does have rows (check with count_leads / run_sql).' };
  }
  const file: CooFile = { name: `${title}.xlsx`, rows: ds.rows.length, columns: ds.columns, about: clip(ds.about, 300), token: seal(EXPORT_PURPOSE, spec) };
  c.files.push(file);
  return {
    file_created: true, file_name: file.name, rows: ds.rows.length, columns: ds.columns,
    capped: ds.truncated ? `Only the first ${MAX_EXPORT_ROWS} rows are in the file.` : undefined,
    preview_first_rows: ds.rows.slice(0, 5).map((r) => r.map((v) => (typeof v === 'string' ? clip(v, 60) : v))),
    note: 'A "Download Excel" button for this file is shown to the user automatically under your answer. Do NOT paste the rows or invent a link — say what the file contains, the row count, and 2-3 things worth noticing.',
  };
}

// ---------- registry ---------------------------------------------------------

const EXECUTORS: Record<string, (c: ToolContext, p: Row) => Promise<Row>> = {
  run_sql: toolRunSql,
  export_excel: exportExcel,
  search_leads: searchLeads,
  count_leads: countLeads,
  get_lead: getLead,
  search_notes: searchNotes,
  search_whatsapp: searchWhatsapp,
  period_metrics: periodMetrics,
  payments_report: paymentsReport,
  list_meetings: listMeetings,
  search_activity: searchActivity,
};

export async function runTool(ctx: ToolContext, name: string, input: unknown): Promise<{ content: string; isError: boolean }> {
  const fn = EXECUTORS[name];
  if (!fn) return { content: JSON.stringify({ error: `Unknown tool ${name}` }), isError: true };
  try {
    const result = await fn(ctx, (input && typeof input === 'object' ? input : {}) as Row);
    let s = JSON.stringify(result);
    if (s.length > 40000) s = s.slice(0, 40000) + '… [result cut at 40,000 characters — ask for less, or aggregate]';
    return { content: s, isError: typeof result.error === 'string' };
  } catch (e) {
    if (e instanceof SqlNotInstalled) {
      return { content: JSON.stringify({ error: `${e.message} Use the other tools (search_leads, count_leads, search_notes, search_whatsapp, period_metrics…) and, if they cannot answer, tell the user the SQL engine still needs installing.` }), isError: true };
    }
    return { content: JSON.stringify({ error: (e as Error).message?.slice(0, 600) || 'query failed' }), isError: true };
  }
}

/** A short line the screen shows while a tool runs. */
export function toolStatusLabel(name: string, input: unknown): string {
  const p = (input || {}) as Row;
  const list = (v: unknown) => (Array.isArray(v) ? v : [v]).filter(Boolean).slice(0, 4).map((t) => `"${t}"`).join(', ');
  switch (name) {
    case 'run_sql': return String(p.purpose || '').trim() ? `${clip(String(p.purpose).trim().replace(/[.…]+$/, ''), 70)}…` : 'Querying the database…';
    case 'export_excel': return `Building the Excel file "${clip(p.title || 'export', 50)}"…`;
    case 'search_notes': return `Searching all notes for ${list(p.terms)}…`;
    case 'search_leads': return 'Filtering leads…';
    case 'count_leads': return `Counting leads by ${String(p.group_by || 'stage').replace(/_/g, ' ')}…`;
    case 'period_metrics': return `Crunching numbers for ${String(p.date_from || '').slice(0, 10)} → ${String(p.date_to || '').slice(0, 10)}…`;
    case 'get_lead': return `Pulling the full file on "${clip(p.query, 40)}"…`;
    case 'search_activity': return 'Scanning the activity log…';
    case 'payments_report': return 'Totalling payments…';
    case 'search_whatsapp': return `Searching WhatsApp chats for ${list(p.terms)}…`;
    case 'list_meetings': return 'Checking meetings…';
    default: return 'Looking that up…';
  }
}

// ---------- tool definitions (JSON Schema) -----------------------------------------------

const DATE = { type: 'string', description: 'ISO timestamp with IST offset, e.g. 2026-10-01T00:00:00+05:30' };
const LEAD_FILTERS = {
  stage: { type: 'array', items: { type: 'string', enum: ['hot', 'cold', 'not_responding', 'invoice_sent', 'won', 'junk', 'lost'] }, description: 'The Status dropdown. won = Converted (paying client).' },
  visa: { type: 'string', enum: ['gtv', 'ifv'], description: 'Global Talent or Innovator Founder (matches every spelling in the data).' },
  industry: { type: 'array', items: { type: 'string', enum: ['tech', 'research', 'art', 'business', 'engineering', 'finance', 'healthcare', 'education', 'other'] }, description: 'The lead\'s category/profession.' },
  eligibility: { type: 'array', items: { type: 'string', enum: ['highly_eligible', 'eligible', 'not_eligible', 'others'] }, description: 'Exact match. "eligible" does NOT include highly_eligible — pass both for "all eligible".' },
  eligibility_source: { type: 'array', items: { type: 'string', enum: ['manual', 'whatsapp', 'rule', 'ai', 'derived'] }, description: 'Who set the eligibility. manual = a team member picked it.' },
  investment_readiness: { type: 'array', items: { type: 'string', enum: ['yes', 'maybe', 'no'] }, description: 'Willingness to pay (WTP) from the form.' },
  payment_status: { type: 'array', items: { type: 'string', enum: ['none', 'partial', 'paid'] } },
  tags: { type: 'array', items: { type: 'string' }, description: 'Has any of these tags, e.g. meta-lead, cold-p1, gtv-qualified.' },
  source: { type: 'string', description: 'Substring, e.g. "Meta", "Google", "Website".' },
  text: { type: 'string', description: 'Substring of name / email / phone.' },
  created_from: DATE, created_to: DATE, updated_from: DATE, updated_to: DATE,
  follow_up_from: DATE, follow_up_to: DATE, eligibility_from: DATE, eligibility_to: DATE,
  has_email: { type: 'boolean' }, has_cv: { type: 'boolean', description: 'CV or LinkedIn profile received.' },
  replied: { type: 'boolean', description: 'Has ever written to us on WhatsApp (from the real chat history).' },
  spotlight: { type: 'boolean' }, min_score: { type: 'number' },
};

export const TOOL_DEFS = [
  {
    name: 'run_sql',
    description: 'Run ONE read-only PostgreSQL SELECT (or WITH … SELECT) over the whole database — CRM tables and WhatsApp (relay_*) tables — exactly as described in the data dictionary. Use it for anything the purpose-built tools cannot express: joins (e.g. meetings → leads → payments), custom aggregates, funnels, cohort and conversion questions, WhatsApp analytics, "who has X but not Y". Row-level security already limits rows to this workspace. Rules: single statement, no comments, no semicolons, plain \'..\' strings. Returns at most max_rows rows; aggregate (count/sum/GROUP BY) instead of listing when the user wants numbers. Timestamps are timestamptz in UTC — convert with (col at time zone \'Asia/Kolkata\') when grouping or showing days.',
    input_schema: {
      type: 'object',
      properties: {
        purpose: { type: 'string', description: 'A few plain words shown to the user while it runs, e.g. "Counting completed calls that turned hot".' },
        sql: { type: 'string', description: 'The SELECT statement.' },
        max_rows: { type: 'number', description: 'Rows to return, default 200, max 1000.' },
      },
      required: ['purpose', 'sql'],
    },
  },
  {
    name: 'export_excel',
    description: 'Create a downloadable Excel (.xlsx) file for the user. Call this whenever the user asks for an Excel / sheet / file / download / export / "list of all…", or when a list is longer than ~25 rows. source "leads": pass the same filters as search_leads (+ optional columns). source "sql": pass any SELECT — name the output columns with readable aliases (e.g. full_name as "Name") since they become the sheet headers; no row limit needed (cap 20,000). The download button appears automatically under your answer.',
    input_schema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'File title without extension, e.g. "Highly eligible tech leads — Jul to Nov 2026".' },
        source: { type: 'string', enum: ['leads', 'sql'] },
        filters: { type: 'object', properties: LEAD_FILTERS, description: 'For source "leads".' },
        columns: { type: 'array', items: { type: 'string', enum: Object.keys(LEAD_EXPORT_COLUMNS) }, description: `For source "leads". Default: ${DEFAULT_LEAD_EXPORT.join(', ')}.` },
        sql: { type: 'string', description: 'For source "sql".' },
      },
      required: ['title', 'source'],
    },
  },
  {
    name: 'search_leads',
    description: 'List leads matching any combination of filters. Returns the true total plus up to 150 rows (name, phone, stage, category, eligibility, last note…). For the full list as a file, use export_excel with the same filters.',
    input_schema: { type: 'object', properties: { ...LEAD_FILTERS, limit: { type: 'number', description: 'Rows to return, default 40, max 150.' } } },
  },
  {
    name: 'count_leads',
    description: 'Count leads matching the filters, grouped by one dimension. group_by month_created gives a month-by-month trend; "none" gives just the total.',
    input_schema: {
      type: 'object',
      properties: { ...LEAD_FILTERS, group_by: { type: 'string', enum: ['none', 'stage', 'visa', 'industry', 'source', 'eligibility', 'eligibility_source', 'investment_readiness', 'payment_status', 'cv', 'month_created', 'week_created', 'day_created'] } },
      required: ['group_by'],
    },
  },
  {
    name: 'get_lead',
    description: 'The complete file on one person: every field, notes, payments, meetings, case, follow-ups, emails/documents sent, form submissions, the AI verdict on their CV, their latest WhatsApp messages, recent activity. query = part of a name, phone or email. Returns up to 3 matches.',
    input_schema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
  },
  {
    name: 'search_notes',
    description: 'Full-text search across EVERY note on EVERY lead (plus meeting notes). Use for what the team wrote: callbacks ("oct", "next month", "after diwali"), objections, promises. Terms are OR-ed, case-insensitive substrings — cast a wide net with several short variants, then keep only the real matches. date_from/date_to filter when the note was written.',
    input_schema: {
      type: 'object',
      properties: { terms: { type: 'array', items: { type: 'string' } }, date_from: DATE, date_to: DATE, limit: { type: 'number', description: 'default 80, max 200' } },
      required: ['terms'],
    },
  },
  {
    name: 'search_whatsapp',
    description: 'Search the text of WhatsApp messages in the Chat CRM (Relay), both directions, with the lead each chat belongs to. direction "in" = what clients wrote; "out" = what we sent. exclude_templates drops automated template sends. For counts/analytics over WhatsApp use run_sql or period_metrics instead.',
    input_schema: {
      type: 'object',
      properties: {
        terms: { type: 'array', items: { type: 'string' } },
        direction: { type: 'string', enum: ['in', 'out'] },
        exclude_templates: { type: 'boolean' },
        date_from: DATE, date_to: DATE, limit: { type: 'number', description: 'default 60, max 150' },
      },
      required: ['terms'],
    },
  },
  {
    name: 'period_metrics',
    description: 'Everything that happened in a date range in one call: leads created (by source/stage/visa/category/eligibility/WTP), form submissions, payments collected, meetings by status, new clients, notes written, WhatsApp received (and how many different people wrote) / sent / failed, CVs received. To COMPARE two periods call it once per period (in the same turn).',
    input_schema: { type: 'object', properties: { date_from: DATE, date_to: DATE }, required: ['date_from', 'date_to'] },
  },
  {
    name: 'payments_report',
    description: 'Payments in a date range (by paid date, else created date): paid vs pending/overdue totals by currency, by milestone, plus rows with client names.',
    input_schema: { type: 'object', properties: { date_from: DATE, date_to: DATE } },
  },
  {
    name: 'list_meetings',
    description: 'Booked calls/meetings in a date range, optionally by status (upcoming, completed, no_show, cancelled), with client, who it was with, and meeting notes.',
    input_schema: {
      type: 'object',
      properties: { date_from: DATE, date_to: DATE, status: { type: 'array', items: { type: 'string', enum: ['upcoming', 'completed', 'no_show', 'cancelled'] } }, limit: { type: 'number' } },
    },
  },
  {
    name: 'search_activity',
    description: 'The system activity log. Filter by action names and date range. Actions: email_sent, added_note, moved_stage (meta.from / meta.to), created_lead, eligibility_set, cv_profile_saved, whatsapp_sent, whatsapp_failed, whatsapp_campaign_sent, recorded_payment, form_resubmitted, profile_received.',
    input_schema: {
      type: 'object',
      properties: { actions: { type: 'array', items: { type: 'string' } }, date_from: DATE, date_to: DATE, limit: { type: 'number' } },
    },
  },
];
