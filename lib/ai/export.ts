// =============================================================================
// AI COO — datasets and Excel files.
// An export is a small recipe ("these lead filters" or "this SELECT"), not a
// stored file. The recipe is signed and handed to the browser; pressing
// Download re-runs it as the signed-in user and builds the .xlsx on the spot,
// so the file is always current and never shows a row that person cannot see.
// =============================================================================
import * as XLSX from 'xlsx';
import {
  type DB, type Row, type LeadFilters,
  fetchLeads, LEAD_EXPORT_COLUMNS, DEFAULT_LEAD_EXPORT, describeFilters, istStamp,
} from './leads';

export const EXPORT_PURPOSE = 'ai-coo-export-v1';
export const MAX_EXPORT_ROWS = 20000;

export type ExportSpec =
  | { v: 1; ws: string; title: string; source: 'leads'; filters: LeadFilters; columns?: string[] }
  | { v: 1; ws: string; title: string; source: 'sql'; sql: string };

export interface Dataset { columns: string[]; widths: number[]; rows: (string | number)[][]; truncated: boolean; about: string }

// ---------- the SQL engine (migration 133) ----------------------------------------

export class SqlNotInstalled extends Error {
  constructor() { super('The SQL engine is not installed in this database yet (migration 133_ai_coo_sql.sql has not been run).'); }
}

/** Run one read-only SELECT through public.ai_sql. Rows come back in query order. */
export async function runSql(db: DB, sql: string, maxRows: number): Promise<{ rows: Row[]; truncated: boolean }> {
  const { data, error } = await db.rpc('ai_sql', { q: sql, max_rows: maxRows });
  if (error) {
    const msg = error.message || '';
    if (error.code === 'PGRST202' || /could not find the function|ai_sql.*does not exist/i.test(msg)) throw new SqlNotInstalled();
    if (error.code === '57014' || /statement timeout|canceling statement/i.test(msg)) {
      throw new Error('The query took longer than 8 seconds and was stopped. Narrow it: add a date range, fewer joins, or aggregate instead of listing rows.');
    }
    throw new Error(msg.replace(/^ai_sql:\s*/, '').slice(0, 600));
  }
  const all = ((data as { rows?: Row[] } | null)?.rows || []) as Row[];
  return { rows: all.slice(0, maxRows), truncated: all.length > maxRows };
}

// ---------- recipe → rows -----------------------------------------------------------

const ISO_TS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:?\d{2})$/;

/** Any JSON value → something a spreadsheet cell can hold. Timestamps become IST. */
function cell(v: unknown): string | number {
  if (v == null) return '';
  if (typeof v === 'number') return Number.isFinite(v) ? v : '';
  if (typeof v === 'boolean') return v ? 'Yes' : 'No';
  if (typeof v === 'string') return ISO_TS.test(v) ? istStamp(v) : v.length > 30000 ? v.slice(0, 30000) + '…' : v;
  if (Array.isArray(v) && v.every((x) => x == null || typeof x !== 'object')) return v.join(', ');
  const s = JSON.stringify(v);
  return s.length > 30000 ? s.slice(0, 30000) + '…' : s;
}

const headerFor = (key: string) => key.replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase());

export async function runDataset(db: DB, spec: ExportSpec, cap = MAX_EXPORT_ROWS): Promise<Dataset> {
  if (spec.source === 'leads') {
    const keys = (spec.columns?.length ? spec.columns : DEFAULT_LEAD_EXPORT).filter((k) => k in LEAD_EXPORT_COLUMNS);
    const cols = keys.length ? keys : DEFAULT_LEAD_EXPORT;
    const leads = await fetchLeads(db, spec.ws, spec.filters, undefined, cap + 1);
    return {
      columns: cols.map((k) => LEAD_EXPORT_COLUMNS[k].header),
      widths: cols.map((k) => LEAD_EXPORT_COLUMNS[k].width),
      rows: leads.slice(0, cap).map((l) => cols.map((k) => LEAD_EXPORT_COLUMNS[k].value(l))),
      truncated: leads.length > cap,
      about: `Leads — ${describeFilters(spec.filters)}`,
    };
  }
  const { rows, truncated } = await runSql(db, spec.sql, cap);
  const keys: string[] = [];
  for (const r of rows.slice(0, 200)) for (const k of Object.keys(r)) if (!keys.includes(k)) keys.push(k);
  const body = rows.map((r) => keys.map((k) => cell(r[k])));
  const widths = keys.map((k, i) => {
    let w = headerFor(k).length + 2;
    for (const r of body.slice(0, 300)) w = Math.max(w, Math.min(String(r[i] ?? '').length + 2, 60));
    return Math.max(8, w);
  });
  return { columns: keys.map(headerFor), widths, rows: body, truncated, about: `Query — ${spec.sql}` };
}

// ---------- rows → .xlsx -------------------------------------------------------------

export const safeFileName = (t: string) =>
  (t || 'Migrizo export').replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80) || 'Migrizo export';

export function toXlsx(title: string, ds: Dataset): Buffer {
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.aoa_to_sheet([ds.columns, ...ds.rows]);
  ws['!cols'] = ds.widths.map((wch) => ({ wch }));
  if (ds.columns.length && ds.rows.length) {
    ws['!autofilter'] = { ref: XLSX.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: ds.rows.length, c: ds.columns.length - 1 } }) };
  }
  XLSX.utils.book_append_sheet(wb, ws, 'Data');

  const about = XLSX.utils.aoa_to_sheet([
    ['Report', title],
    ['Rows', ds.rows.length],
    ['Generated (IST)', istStamp(new Date())],
    ['Source', 'Migrizo CRM — AI COO, live data at the moment of download'],
    ['What is in it', ds.about.slice(0, 30000)],
    ...(ds.truncated ? [['Note', `Only the first ${ds.rows.length.toLocaleString('en-IN')} rows are included — narrow the request for the rest.`]] : []),
  ]);
  about['!cols'] = [{ wch: 18 }, { wch: 110 }];
  XLSX.utils.book_append_sheet(wb, about, 'About');

  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx', compression: true }) as Buffer;
}
