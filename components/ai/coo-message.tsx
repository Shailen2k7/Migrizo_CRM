'use client';

// =============================================================================
// AI COO — how one message is drawn.
// An answer is markdown that may carry two special fenced blocks:
//   ```coo-viz```  → a mini dashboard (KPI cards, comparison bars, table)
//   ```coo-file``` → an Excel file card with a Download button
// The chat page owns the conversation; this file only renders a message.
// =============================================================================
import { useState, useMemo } from 'react';
import {
  Sparkles, Loader2, Search, TrendingUp, TrendingDown, FileSpreadsheet, Download, RotateCcw, AlertTriangle, Copy, Check,
} from 'lucide-react';
import { cn } from '@/lib/utils';

export interface Msg { role: 'user' | 'assistant'; content: string; error?: string }
interface CooFile { name: string; rows: number; columns: string[]; about?: string; token: string }

// ---------- message rendering -------------------------------------------------

export function ChatMessage({ msg, streaming, status, elapsed, onRetry }: { msg: Msg; streaming: boolean; status: string; elapsed: number; onRetry?: () => void }) {
  if (msg.role === 'user') {
    return (
      <div className="flex justify-end">
        <div className="bg-indigo text-white rounded-2xl rounded-br-md px-4 py-2.5 max-w-[85%] text-[13.5px] leading-relaxed whitespace-pre-wrap">{msg.content}</div>
      </div>
    );
  }
  const working = streaming && (status || !msg.content);
  return (
    <div className="flex gap-3 group/msg">
      <div className="w-7 h-7 rounded-lg bg-gradient-to-br from-indigo to-[#16294E] flex items-center justify-center flex-shrink-0 mt-0.5"><Sparkles className="w-3.5 h-3.5 text-white" /></div>
      <div className="min-w-0 flex-1 text-[13.5px] leading-relaxed text-ink">
        {msg.content && <RichText text={msg.content} streaming={streaming} />}
        {working && (
          <div className={cn('inline-flex items-center gap-2 px-3 py-1.5 rounded-full bg-indigo-soft text-indigo text-[12px] font-semibold', msg.content && 'mt-2')}>
            {status ? <Search className="w-3.5 h-3.5 animate-pulse flex-shrink-0" /> : <Loader2 className="w-3.5 h-3.5 animate-spin flex-shrink-0" />}
            <span>{status || 'Thinking…'}</span>
            {elapsed >= 6 && <span className="font-normal opacity-70 tabular-nums">{elapsed}s</span>}
          </div>
        )}
        {streaming && msg.content && !status && <span className="inline-block w-1.5 h-4 bg-indigo ml-0.5 animate-pulse align-text-bottom" />}
        {!streaming && msg.error && (
          <div className={cn('flex flex-wrap items-center gap-2.5 rounded-xl border border-amber-500/30 bg-amber-500/10 px-3.5 py-2.5 text-[12.5px] text-amber-800 dark:text-amber-200', msg.content && 'mt-3')}>
            <AlertTriangle className="w-4 h-4 flex-shrink-0" />
            <span className="flex-1 min-w-[180px]">{msg.error}</span>
            {onRetry && (
              <button onClick={onRetry} className="inline-flex items-center gap-1.5 rounded-lg bg-surface border border-amber-500/40 px-2.5 py-1 font-semibold hover:bg-amber-500/15 transition">
                <RotateCcw className="w-3.5 h-3.5" /> Try again
              </button>
            )}
          </div>
        )}
        {!streaming && msg.content && !msg.error && <CopyButton text={msg.content} />}
      </div>
    </div>
  );
}

function CopyButton({ text }: { text: string }) {
  const [done, setDone] = useState(false);
  const plain = useMemo(() => text.replace(/```coo-(viz|file)[\s\S]*?```/g, '').replace(/\n{3,}/g, '\n\n').trim(), [text]);
  if (!plain) return null;
  return (
    <button
      onClick={() => { void navigator.clipboard?.writeText(plain).then(() => { setDone(true); setTimeout(() => setDone(false), 1500); }); }}
      className="mt-1.5 inline-flex items-center gap-1 text-[11px] text-faint hover:text-indigo opacity-0 group-hover/msg:opacity-100 focus:opacity-100 transition">
      {done ? <><Check className="w-3 h-3" /> Copied</> : <><Copy className="w-3 h-3" /> Copy</>}
    </button>
  );
}

// Split the answer into markdown, ```coo-viz``` dashboards and ```coo-file``` cards.
function RichText({ text, streaming }: { text: string; streaming: boolean }) {
  const re = /```coo-(viz|file)\s*\n?([\s\S]*?)```/g;
  const parts: Array<{ kind: 'md' | 'viz' | 'file'; body: string }> = [];
  let last = 0; let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    if (m.index > last) parts.push({ kind: 'md', body: text.slice(last, m.index) });
    parts.push({ kind: m[1] as 'viz' | 'file', body: m[2] });
    last = m.index + m[0].length;
  }
  let rest = text.slice(last);
  let pending = false;
  const open = rest.search(/```coo-(viz|file)/);
  if (open >= 0) { pending = true; rest = rest.slice(0, open); } // hide a half-streamed block
  if (rest.trim()) parts.push({ kind: 'md', body: rest });

  return (
    <div className="space-y-3">
      {parts.map((p, i) => p.kind === 'viz' ? <VizBlock key={i} json={p.body} />
        : p.kind === 'file' ? <FileCard key={i} json={p.body} />
        : <MarkdownText key={i} text={p.body} />)}
      {pending && streaming && (
        <div className="panel px-4 py-3 text-[12.5px] text-muted inline-flex items-center gap-2"><Loader2 className="w-3.5 h-3.5 animate-spin" /> Building the dashboard…</div>
      )}
    </div>
  );
}

// ---------- Excel file card -----------------------------------------------------

function FileCard({ json }: { json: string }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [got, setGot] = useState(false);
  let file: CooFile | null = null;
  try { file = JSON.parse(json) as CooFile; } catch { return null; }
  if (!file || !file.token) return null;
  const f = file;

  async function download() {
    setBusy(true); setErr('');
    try {
      const res = await fetch('/api/ai/export', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: f.token }) });
      if (!res.ok) {
        const d = await res.json().catch(() => ({ error: `Download failed (${res.status})` }));
        throw new Error(d.error || 'Download failed');
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url; a.download = f.name;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 4000);
      setGot(true);
    } catch (e) { setErr((e as Error).message || 'Download failed'); }
    setBusy(false);
  }

  return (
    <div className="panel px-4 py-3.5 my-1 flex flex-wrap items-center gap-3.5">
      <div className="w-11 h-11 rounded-xl bg-emerald-50 text-emerald-700 flex items-center justify-center flex-shrink-0"><FileSpreadsheet className="w-5 h-5" /></div>
      <div className="min-w-0 flex-1">
        <div className="text-[13.5px] font-bold text-ink truncate">{f.name}</div>
        <div className="text-[11.5px] text-muted truncate">
          {Number(f.rows || 0).toLocaleString('en-IN')} row{f.rows === 1 ? '' : 's'}
          {Array.isArray(f.columns) && f.columns.length > 0 && <> · {f.columns.slice(0, 6).join(', ')}{f.columns.length > 6 ? ` +${f.columns.length - 6} more` : ''}</>}
        </div>
        {err && <div className="text-[11.5px] text-red-600 mt-0.5">{err}</div>}
      </div>
      <button onClick={() => void download()} disabled={busy} className="btn btn-primary flex-shrink-0 disabled:opacity-60">
        {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : got ? <Check className="w-4 h-4" /> : <Download className="w-4 h-4" />}
        {busy ? 'Preparing…' : got ? 'Download again' : 'Download Excel'}
      </button>
    </div>
  );
}

// ---------- the mini dashboard ------------------------------------------------

interface Kpi { label: string; value: string; delta?: string; good?: boolean }
interface Viz {
  title?: string;
  kpis?: Kpi[];
  compare?: { a: string; b: string; rows: { label: string; a: number; b: number }[] };
  table?: { columns: string[]; rows: (string | number)[][] };
}

function VizBlock({ json }: { json: string }) {
  let viz: Viz | null = null;
  try { viz = JSON.parse(json) as Viz; } catch { return null; }
  if (!viz || typeof viz !== 'object') return null;
  const fmt = (n: number) => Math.abs(n) >= 1000 ? n.toLocaleString('en-IN') : String(Math.round(n * 100) / 100);

  return (
    <div className="panel overflow-hidden my-1">
      {viz.title && <div className="px-4 pt-3.5 pb-1 text-[13.5px] font-bold text-ink">{viz.title}</div>}

      {Array.isArray(viz.kpis) && viz.kpis.length > 0 && (
        <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 px-4 py-3">
          {viz.kpis.slice(0, 6).map((k, i) => (
            <div key={i} className="rounded-xl border border-border bg-surface-2/60 px-3.5 py-3">
              <div className="text-[10.5px] font-bold uppercase tracking-wide text-faint truncate">{String(k.label ?? '')}</div>
              <div className="text-[19px] font-bold text-ink leading-tight mt-0.5">{String(k.value ?? '—')}</div>
              {k.delta && (
                <div className={cn('inline-flex items-center gap-1 text-[11px] font-bold mt-1 px-1.5 py-0.5 rounded-full',
                  k.good === false ? 'bg-red-50 text-red-600' : k.good === true ? 'bg-emerald-50 text-emerald-700' : 'bg-surface-2 text-muted')}>
                  {k.good === false ? <TrendingDown className="w-3 h-3" /> : k.good === true ? <TrendingUp className="w-3 h-3" /> : null}
                  {String(k.delta)}
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      {viz.compare && Array.isArray(viz.compare.rows) && viz.compare.rows.length > 0 && (
        <div className="px-4 pb-3.5 pt-1">
          <div className="flex items-center gap-4 text-[11px] font-semibold text-muted mb-2">
            <span className="inline-flex items-center gap-1.5"><span className="w-2.5 h-2.5 rounded-sm bg-indigo" /> {String(viz.compare.a)}</span>
            <span className="inline-flex items-center gap-1.5"><span className="w-2.5 h-2.5 rounded-sm bg-slate-300" /> {String(viz.compare.b)}</span>
          </div>
          <div className="space-y-2.5">
            {viz.compare.rows.slice(0, 10).map((r, i) => {
              const a = Number(r.a) || 0; const b = Number(r.b) || 0;
              const max = Math.max(a, b, 1);
              return (
                <div key={i}>
                  <div className="flex justify-between text-[12px] mb-1">
                    <span className="font-medium text-ink">{String(r.label ?? '')}</span>
                    <span className="text-muted font-semibold">{fmt(a)} <span className="text-faint font-normal">vs</span> {fmt(b)}</span>
                  </div>
                  <div className="space-y-[3px]">
                    <div className="h-[9px] rounded-full bg-indigo transition-all" style={{ width: `${Math.max((a / max) * 100, 2)}%` }} />
                    <div className="h-[9px] rounded-full bg-slate-300 transition-all" style={{ width: `${Math.max((b / max) * 100, 2)}%` }} />
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {viz.table && Array.isArray(viz.table.columns) && Array.isArray(viz.table.rows) && (
        <div className="px-4 pb-4 overflow-x-auto">
          <table className="w-full text-[12.5px]">
            <thead>
              <tr className="text-left text-[10.5px] font-bold uppercase tracking-wide text-faint border-b border-border">
                {viz.table.columns.slice(0, 8).map((c, i) => <th key={i} className={cn('py-1.5 pr-3 whitespace-nowrap', i > 0 && 'text-right')}>{String(c)}</th>)}
              </tr>
            </thead>
            <tbody>
              {viz.table.rows.slice(0, 15).map((row, ri) => (
                <tr key={ri} className="border-b border-border/50 last:border-0">
                  {(Array.isArray(row) ? row : [row]).slice(0, 8).map((cell, ci) => (
                    <td key={ci} className={cn('py-1.5 pr-3', ci > 0 ? 'text-right font-semibold text-ink tabular-nums' : 'text-ink font-medium')}>{typeof cell === 'number' ? fmt(cell) : String(cell ?? '')}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

// ---------- lightweight markdown -------------------------------------------------
// Line-based: a table, a list, a heading and a paragraph can sit next to each
// other without blank lines between them and each still renders as itself.

type MdBlock =
  | { kind: 'p'; lines: string[] }
  | { kind: 'h'; level: number; text: string }
  | { kind: 'table'; lines: string[] }
  | { kind: 'list'; ordered: boolean; items: string[] }
  | { kind: 'hr' }
  | { kind: 'gap' }; // a blank line: ends the block before it, renders nothing

const BULLET = /^\s*[-*•]\s+/;
const NUMBERED = /^\s*\d+[.)]\s+/;

function parseMd(text: string): MdBlock[] {
  const out: MdBlock[] = [];
  for (const raw of text.replace(/\r/g, '').split('\n')) {
    const line = raw.trimEnd();
    const prev = out[out.length - 1];
    if (!line.trim()) { if (prev && prev.kind !== 'gap') out.push({ kind: 'gap' }); continue; }
    const h = /^(#{1,4})\s+(.*)$/.exec(line);
    if (h) { out.push({ kind: 'h', level: h[1].length, text: h[2] }); continue; }
    if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) { out.push({ kind: 'hr' }); continue; }
    if (line.trim().startsWith('|')) { if (prev?.kind === 'table') prev.lines.push(line); else out.push({ kind: 'table', lines: [line] }); continue; }
    const ordered = NUMBERED.test(line);
    if (ordered || BULLET.test(line)) {
      const item = line.replace(ordered ? NUMBERED : BULLET, '');
      if (prev?.kind === 'list' && prev.ordered === ordered) prev.items.push(item); else out.push({ kind: 'list', ordered, items: [item] });
      continue;
    }
    if (prev?.kind === 'p') prev.lines.push(line); else out.push({ kind: 'p', lines: [line] });
  }
  return out.filter((b) => b.kind !== 'gap');
}

function MarkdownText({ text }: { text: string }) {
  const blocks = useMemo(() => parseMd(text), [text]);
  return (
    <div className="space-y-2.5">
      {blocks.map((b, i) => {
        switch (b.kind) {
          case 'h': return <div key={i} className={cn('font-bold text-ink pt-1', b.level <= 2 ? 'text-[15px]' : 'text-[14px]')}>{inline(b.text)}</div>;
          case 'hr': return <hr key={i} className="border-border" />;
          case 'gap': return null;
          case 'table': return b.lines.length >= 2 ? <MdTable key={i} lines={b.lines} /> : <p key={i}>{inline(b.lines[0])}</p>;
          case 'list': return (
            <ul key={i} className="space-y-1 pl-1">
              {b.items.map((it, li) => (
                <li key={li} className="flex gap-2">
                  <span className="text-indigo font-semibold flex-shrink-0 tabular-nums">{b.ordered ? `${li + 1}.` : '•'}</span>
                  <span className="min-w-0">{inline(it)}</span>
                </li>
              ))}
            </ul>
          );
          default: return <p key={i} className="whitespace-pre-wrap">{inline(b.lines.join('\n'))}</p>;
        }
      })}
    </div>
  );
}

function MdTable({ lines }: { lines: string[] }) {
  const parse = (l: string) => l.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
  const rows = lines.map(parse).filter((cells) => !cells.every((c) => /^:?-{2,}:?$/.test(c)));
  if (!rows.length) return null;
  const [head, ...body] = rows;
  return (
    <div className="overflow-x-auto panel px-3 py-2">
      <table className="w-full text-[12.5px]">
        <thead>
          <tr className="text-left text-[10.5px] font-bold uppercase tracking-wide text-faint border-b border-border">
            {head.map((c, i) => <th key={i} className="py-1.5 pr-3 whitespace-nowrap">{inline(c)}</th>)}
          </tr>
        </thead>
        <tbody>
          {body.map((r, ri) => (
            <tr key={ri} className="border-b border-border/50 last:border-0">
              {r.map((c, ci) => <td key={ci} className="py-1.5 pr-3 align-top">{inline(c)}</td>)}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function inline(text: string): React.ReactNode {
  const parts = text.split(/(\*\*[^*\n]+\*\*|`[^`\n]+`|\[[^\]\n]+\]\(https?:\/\/[^\s)]+\)|_\([^_\n]+\)_)/g);
  return parts.map((p, i) => {
    if (!p) return null;
    if (p.startsWith('**') && p.endsWith('**') && p.length > 4) return <b key={i} className="font-bold text-ink">{p.slice(2, -2)}</b>;
    if (p.startsWith('`') && p.endsWith('`') && p.length > 2) return <code key={i} className="bg-surface-2 rounded px-1 py-0.5 text-[12px] font-mono">{p.slice(1, -1)}</code>;
    const link = /^\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)$/.exec(p);
    if (link) return <a key={i} href={link[2]} target="_blank" rel="noopener noreferrer" className="text-indigo underline underline-offset-2">{link[1]}</a>;
    if (p.startsWith('_(') && p.endsWith(')_')) return <em key={i} className="text-muted">{p.slice(1, -1)}</em>;
    return p;
  });
}
