// =============================================================================
// AI COO — lead filters and the lead export columns.
// One definition of "which leads match" shared by the list tool, the count
// tool and the Excel export, so a number the AI quotes and the file it hands
// over can never disagree.
// =============================================================================
import type { SupabaseClient } from '@supabase/supabase-js';

export type DB = SupabaseClient;
export type Row = Record<string, unknown>;

/** PostgREST .or() strings split on commas/parens — strip them from user terms. */
export const safeTerm = (t: string) => String(t).replace(/[,()%_\\*"]/g, ' ').replace(/\s+/g, ' ').trim();

export const istDay = (d: string | Date) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date(d));
export const istMonth = (d: string | Date) => istDay(d).slice(0, 7);
/** "2026-11-28 16:45" in IST — the form every export and tool result uses. */
export function istStamp(d: unknown): string {
  if (!d) return '';
  const t = new Date(String(d));
  if (Number.isNaN(t.getTime())) return String(d);
  const p = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).formatToParts(t);
  const g = (k: string) => p.find((x) => x.type === k)?.value || '';
  return `${g('year')}-${g('month')}-${g('day')} ${g('hour') === '24' ? '00' : g('hour')}:${g('minute')}`;
}

/** Fetch every row of a built query, 1000 at a time. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function allPages<T extends Row>(build: (from: number, to: number) => PromiseLike<any>, cap = 20000): Promise<T[]> {
  const out: T[] = [];
  for (let from = 0; from < cap; from += 1000) {
    const { data, error } = (await build(from, from + 999)) as { data: T[] | null; error: { message: string } | null };
    if (error) throw new Error(error.message);
    out.push(...(data || []));
    if (!data || data.length < 1000) break;
  }
  return out;
}

// ---------- filters ------------------------------------------------------------

export interface LeadFilters {
  stage?: string[]; visa?: 'gtv' | 'ifv'; industry?: string[]; eligibility?: string[];
  eligibility_source?: string[]; investment_readiness?: string[]; payment_status?: string[];
  tags?: string[]; source?: string; text?: string;
  created_from?: string; created_to?: string; updated_from?: string; updated_to?: string;
  follow_up_from?: string; follow_up_to?: string; eligibility_from?: string; eligibility_to?: string;
  has_email?: boolean; has_cv?: boolean; replied?: boolean; spotlight?: boolean; min_score?: number;
}

const STR_ARRAYS = ['stage', 'industry', 'eligibility', 'eligibility_source', 'investment_readiness', 'payment_status', 'tags'] as const;
const DATES = ['created_from', 'created_to', 'updated_from', 'updated_to', 'follow_up_from', 'follow_up_to', 'eligibility_from', 'eligibility_to'] as const;
const BOOLS = ['has_email', 'has_cv', 'replied', 'spotlight'] as const;

/** Model input → a clean filter object. Throws a message the model can act on. */
export function cleanLeadFilters(input: unknown): LeadFilters {
  const p = (input && typeof input === 'object' ? input : {}) as Row;
  const f: LeadFilters = {};
  for (const k of STR_ARRAYS) {
    const v = p[k];
    if (v == null) continue;
    const arr = (Array.isArray(v) ? v : [v]).map((x) => String(x).trim().toLowerCase()).filter(Boolean).slice(0, 20);
    if (arr.length) f[k] = k === 'tags' ? arr : arr.map((x) => x.replace(/\s+/g, '_'));
  }
  if (p.visa != null && p.visa !== '') {
    const v = String(p.visa).toLowerCase();
    if (/ifv|innovator/.test(v)) f.visa = 'ifv';
    else if (/gtv|talent/.test(v)) f.visa = 'gtv';
    else throw new Error(`visa must be "gtv" or "ifv" (got "${p.visa}")`);
  }
  for (const k of DATES) {
    const v = p[k];
    if (v == null || v === '') continue;
    const t = new Date(String(v));
    if (Number.isNaN(t.getTime())) throw new Error(`${k} is not a valid date: "${v}". Use ISO, e.g. 2026-10-01T00:00:00+05:30`);
    f[k] = t.toISOString();
  }
  for (const k of BOOLS) if (typeof p[k] === 'boolean') f[k] = p[k] as boolean;
  if (p.source) f.source = String(p.source).slice(0, 60);
  if (p.text) f.text = String(p.text).slice(0, 80);
  if (p.min_score != null && Number.isFinite(Number(p.min_score))) f.min_score = Number(p.min_score);
  return f;
}

export const LEAD_COLS =
  'id, full_name, phone, email, stage, visa_type, industry, eligibility, eligibility_source, eligibility_at, investment_readiness, source, score, tags, is_spotlight, created_at, updated_at, last_touched_at, next_follow_up, last_note, last_note_at, profile_received, cv_name, payment_status, amount_total, amount_paid, currency, last_form_submitted_at, form_submission_count';

/** Lead ids that have ever written to us on WhatsApp. (leads.first_response_at only covers a fraction.) */
async function repliedLeadIds(db: DB, ws: string): Promise<Set<string>> {
  const rows = await allPages<Row>((from, to) =>
    db.from('relay_conversations').select('lead_id').eq('workspace_id', ws)
      .not('last_inbound_at', 'is', null).not('lead_id', 'is', null).order('id').range(from, to));
  return new Set(rows.map((r) => String(r.lead_id)));
}

export async function fetchLeads(db: DB, ws: string, f: LeadFilters, cols = LEAD_COLS, cap = 20000): Promise<Row[]> {
  const needId = f.replied !== undefined && !/(^|,\s*)id(\s*,|$)/.test(cols);
  const [rows, replied] = await Promise.all([
    queryLeads(db, ws, f, needId ? `id, ${cols}` : cols, f.replied !== undefined ? 20000 : cap),
    f.replied !== undefined ? repliedLeadIds(db, ws) : Promise.resolve(null),
  ]);
  if (!replied) return rows;
  return rows.filter((l) => replied.has(String(l.id)) === f.replied).slice(0, cap);
}

function queryLeads(db: DB, ws: string, f: LeadFilters, cols: string, cap: number): Promise<Row[]> {
  return allPages((from, to) => {
    let q = db.from('leads').select(cols).eq('workspace_id', ws).neq('is_sample', true);
    if (f.stage?.length) q = q.in('stage', f.stage);
    if (f.industry?.length) q = q.in('industry', f.industry);
    if (f.eligibility?.length) q = q.in('eligibility', f.eligibility);
    if (f.eligibility_source?.length) q = q.in('eligibility_source', f.eligibility_source);
    if (f.investment_readiness?.length) q = q.in('investment_readiness', f.investment_readiness);
    if (f.payment_status?.length) q = q.in('payment_status', f.payment_status);
    if (f.tags?.length) q = q.overlaps('tags', f.tags);
    // visa_type was typed by hand for months ("UK GTV", "gtv", "UK Global Talent Visa"…).
    if (f.visa === 'gtv') q = q.or('visa_type.ilike.*gtv*,visa_type.ilike.*global talent*');
    if (f.visa === 'ifv') q = q.or('visa_type.ilike.*ifv*,visa_type.ilike.*innovator*');
    if (f.source) q = q.ilike('source', `%${safeTerm(f.source)}%`);
    if (f.created_from) q = q.gte('created_at', f.created_from);
    if (f.created_to) q = q.lt('created_at', f.created_to);
    if (f.updated_from) q = q.gte('updated_at', f.updated_from);
    if (f.updated_to) q = q.lt('updated_at', f.updated_to);
    if (f.follow_up_from) q = q.gte('next_follow_up', f.follow_up_from);
    if (f.follow_up_to) q = q.lt('next_follow_up', f.follow_up_to);
    if (f.eligibility_from) q = q.gte('eligibility_at', f.eligibility_from);
    if (f.eligibility_to) q = q.lt('eligibility_at', f.eligibility_to);
    if (f.spotlight !== undefined) q = q.eq('is_spotlight', f.spotlight);
    if (f.min_score !== undefined) q = q.gte('score', f.min_score);
    if (f.has_email === true) q = q.like('email', '%@%');
    if (f.has_email === false) q = q.or('email.is.null,email.not.like.*@*');
    if (f.has_cv === true) q = q.not('profile_received', 'is', null);
    if (f.has_cv === false) q = q.is('profile_received', null);
    if (f.text) {
      const t = safeTerm(f.text);
      if (t) q = q.or(`full_name.ilike.*${t}*,email.ilike.*${t}*,phone.ilike.*${t}*`);
    }
    return q.order('created_at', { ascending: false }).order('id').range(from, to);
  }, cap);
}

// ---------- how a lead reads in words --------------------------------------------

const STAGE_LABEL: Record<string, string> = {
  hot: 'Hot', cold: 'Cold', warm: 'Warm', junk: 'Junk', won: 'Converted', lost: 'Lost',
  invoice_sent: 'Invoice Sent', not_responding: 'Not Responding', mr_coming_soon: 'Mr. Coming Soon',
  eligible: 'Eligible', highly_eligible: 'Highly Eligible',
};
const ELIG_LABEL: Record<string, string> = { highly_eligible: 'Highly Eligible', eligible: 'Eligible', not_eligible: 'Not Eligible', others: 'Others' };
const ELIG_BY: Record<string, string> = { manual: 'Team (manual)', whatsapp: 'WhatsApp verdict', rule: 'Rule (category + willingness)', ai: 'AI (from CV)', derived: 'Derived from history' };
const title = (s: unknown) => String(s ?? '').replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());

export const stageLabel = (s: unknown) => STAGE_LABEL[String(s ?? '')] || title(s);
export const eligibilityLabel = (s: unknown) => (s ? ELIG_LABEL[String(s)] || title(s) : 'Not reviewed');
export function visaLabel(v: unknown): string {
  const s = String(v ?? '').toLowerCase();
  if (/ifv|innovator/.test(s)) return 'IFV';
  if (/gtv|talent/.test(s)) return 'GTV';
  return v ? String(v) : '';
}

export interface ExportColumn { header: string; width: number; value: (l: Row) => string | number }

/** Every column a lead export can carry. Keys are what the model asks for. */
export const LEAD_EXPORT_COLUMNS: Record<string, ExportColumn> = {
  name: { header: 'Name', width: 26, value: (l) => String(l.full_name ?? '') },
  phone: { header: 'Phone', width: 17, value: (l) => String(l.phone ?? '') },
  email: { header: 'Email', width: 30, value: (l) => String(l.email ?? '') },
  stage: { header: 'Status', width: 16, value: (l) => stageLabel(l.stage) },
  visa: { header: 'Visa', width: 8, value: (l) => visaLabel(l.visa_type) },
  category: { header: 'Category', width: 13, value: (l) => title(l.industry) },
  eligibility: { header: 'Eligibility', width: 16, value: (l) => eligibilityLabel(l.eligibility) },
  eligibility_by: { header: 'Eligibility set by', width: 24, value: (l) => (l.eligibility ? ELIG_BY[String(l.eligibility_source ?? '')] || title(l.eligibility_source) : '') },
  eligibility_date: { header: 'Eligibility date', width: 17, value: (l) => istStamp(l.eligibility_at) },
  willing_to_pay: { header: 'Willing to pay', width: 14, value: (l) => title(l.investment_readiness) },
  source: { header: 'Source', width: 15, value: (l) => String(l.source ?? '') },
  score: { header: 'Score', width: 8, value: (l) => (l.score == null ? '' : Number(l.score)) },
  created: { header: 'Lead created', width: 17, value: (l) => istStamp(l.created_at) },
  last_touched: { header: 'Last touched', width: 17, value: (l) => istStamp(l.last_touched_at || l.updated_at) },
  next_follow_up: { header: 'Next follow-up', width: 17, value: (l) => istStamp(l.next_follow_up) },
  last_note: { header: 'Last note', width: 60, value: (l) => String(l.last_note ?? '').slice(0, 2000) },
  last_note_date: { header: 'Last note date', width: 17, value: (l) => istStamp(l.last_note_at) },
  cv_received: { header: 'CV / profile received', width: 20, value: (l) => ({ cv: 'CV', linkedin: 'LinkedIn', both: 'CV + LinkedIn' } as Record<string, string>)[String(l.profile_received ?? '')] || 'No' },
    payment_status: { header: 'Payment status', width: 15, value: (l) => title(l.payment_status) },
  fee_total: { header: 'Fee total', width: 11, value: (l) => (l.amount_total ? Number(l.amount_total) : '') },
  fee_paid: { header: 'Fee paid', width: 11, value: (l) => (l.amount_paid ? Number(l.amount_paid) : '') },
  currency: { header: 'Currency', width: 9, value: (l) => (l.amount_total ? String(l.currency ?? '') : '') },
  tags: { header: 'Tags', width: 24, value: (l) => (Array.isArray(l.tags) ? l.tags.join(', ') : '') },
  form_fills: { header: 'Form fills', width: 10, value: (l) => (l.form_submission_count == null ? '' : Number(l.form_submission_count)) },
  spotlight: { header: 'Spotlight', width: 10, value: (l) => (l.is_spotlight ? 'Yes' : '') },
};

export const DEFAULT_LEAD_EXPORT = ['name', 'phone', 'email', 'stage', 'visa', 'category', 'eligibility', 'eligibility_by', 'willing_to_pay', 'source', 'created', 'cv_received', 'next_follow_up', 'last_note', 'last_note_date'];

/** A one-line description of a filter set, for the file's "About" sheet and status lines. */
export function describeFilters(f: LeadFilters): string {
  const bits: string[] = [];
  if (f.eligibility?.length) bits.push(`eligibility: ${f.eligibility.map(eligibilityLabel).join(' / ')}`);
  if (f.eligibility_source?.length) bits.push(`eligibility set by: ${f.eligibility_source.join(' / ')}`);
  if (f.industry?.length) bits.push(`category: ${f.industry.map(title).join(' / ')}`);
  if (f.stage?.length) bits.push(`status: ${f.stage.map(stageLabel).join(' / ')}`);
  if (f.visa) bits.push(`visa: ${f.visa.toUpperCase()}`);
  if (f.investment_readiness?.length) bits.push(`willing to pay: ${f.investment_readiness.join(' / ')}`);
  if (f.payment_status?.length) bits.push(`payment: ${f.payment_status.join(' / ')}`);
  if (f.tags?.length) bits.push(`tags: ${f.tags.join(' / ')}`);
  if (f.source) bits.push(`source contains "${f.source}"`);
  if (f.text) bits.push(`name/phone/email contains "${f.text}"`);
  const range = (label: string, a?: string, b?: string) => { if (a || b) bits.push(`${label} ${a ? `from ${istDay(a)}` : ''}${b ? ` before ${istDay(b)}` : ''}`.trim()); };
  range('created', f.created_from, f.created_to);
  range('updated', f.updated_from, f.updated_to);
  range('follow-up', f.follow_up_from, f.follow_up_to);
  range('eligibility marked', f.eligibility_from, f.eligibility_to);
  if (f.has_email !== undefined) bits.push(f.has_email ? 'has email' : 'no email');
  if (f.has_cv !== undefined) bits.push(f.has_cv ? 'CV/profile received' : 'no CV yet');
  if (f.replied !== undefined) bits.push(f.replied ? 'has replied on WhatsApp' : 'never replied on WhatsApp');
  if (f.spotlight !== undefined) bits.push(f.spotlight ? 'spotlight' : 'not spotlight');
  if (f.min_score !== undefined) bits.push(`score ≥ ${f.min_score}`);
  return bits.join(' · ') || 'all leads';
}
