'use client';

import { useState, useMemo, useEffect, useRef } from 'react';
import {
  useReactTable, getCoreRowModel, getSortedRowModel, getFilteredRowModel, getPaginationRowModel,
  flexRender, type ColumnDef, type SortingState, type PaginationState
} from '@tanstack/react-table';
import { ChevronDown, Phone, Mail, ArrowUp, ArrowDown, Filter, Star, Copy, Check, Tag } from 'lucide-react';
import { DealTag } from '@/components/shared/deal-tag';
import { useApp } from '@/components/shared/app-provider';
import type { Lead, LeadStage, OfferType } from '@/lib/types';
import { STAGE_META, STAGE_ORDER, PAYMENT_META, OFFER_META, getStageMeta, getVisaMeta, hasOffer, offerBadge, offerLabel } from '@/lib/types';
import { initials, avatarColor, formatMoney, scoreColor, timeAgo, cn } from '@/lib/utils';
import { IndustryChip } from '@/components/shared/industry-chip';

// Small copy-to-clipboard button with tick feedback
function CopyBtn({ value, label }: { value: string; label: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      onClick={async (e) => { e.stopPropagation(); try { await navigator.clipboard.writeText(value); setDone(true); setTimeout(() => setDone(false), 1400); } catch { /* noop */ } }}
      title={`Copy ${label}`}
      className="flex-shrink-0 p-1 rounded hover:bg-white/15 transition-colors"
    >
      {done ? <Check className="w-3 h-3 text-emerald-300" /> : <Copy className="w-3 h-3 opacity-70 hover:opacity-100" />}
    </button>
  );
}

// Beautiful visa-type tag (GTV / IFV)
function VisaTag({ visa }: { visa: string | null }) {
  const m = getVisaMeta(visa);
  if (!m) return null;
  return (
    <span className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10px] font-bold tracking-wide" style={{ background: m.bg, color: m.fg }} title={m.full}>
      <span className="w-1.5 h-1.5 rounded-full" style={{ background: m.dot }} />{m.short}
    </span>
  );
}

type Segment = 'all' | 'spotlight' | 'offer' | 'not_responding' | 'australia' | LeadStage;

// Leads from the Australia Meta campaigns (AUS_…). The tag is set by the
// database (migration 135) from the campaign / ad / form name; these leads are
// kept out of the GTV emails until an Australia track exists.
const isAustralia = (l: Lead) => (l.tags || []).includes('australia');

function AusTag() {
  return (
    <span className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10px] font-bold tracking-wide"
      style={{ background: '#E3F4EA', color: '#00632E' }} title="Australia campaign lead — not sent GTV emails">
      <span className="w-1.5 h-1.5 rounded-full" style={{ background: '#00843D' }} />AUS
    </span>
  );
}

// "Not responding" comes from TWO places, and the filter shows both.
//
//   1. MARKED BY HAND — the Not Responding stage in the dropdown. You already
//      know they have gone quiet; you should not have to wait two weeks for the
//      system to agree with you.
//   2. COMPUTED — still in play, untouched for 14+ days. Catches the ones
//      nobody remembered to mark, with no data entry at all, and clears itself
//      the moment the lead is updated again.
const NOT_RESPONDING_DAYS = 14;
function isNotResponding(l: Lead): boolean {
  if (l.stage === 'not_responding') return true;      // a human said so
  if (l.stage === 'won' || l.stage === 'junk') return false;
  const touched = l.updated_at || l.created_at;
  if (!touched) return false;
  const days = (Date.now() - new Date(touched).getTime()) / 86400000;
  return days >= NOT_RESPONDING_DAYS;
}

interface Props {
  initialSegment?: Segment;
  /** 1-based page from the URL (?page=), so Back returns to the same page. */
  initialPage?: number;
  onRowClick: (id: string) => void;
  /**
   * Restriction set by a dashboard card: only these lead ids are shown, on top
   * of whatever segment chip is active. Ids, not a predicate, so the table
   * needs no knowledge of periods or funnel definitions — the dashboard owns
   * those. Cleared by its own banner or by the card that set it.
   */
  dashFilter?: { label: string; ids: Set<string> } | null;
  onClearDashFilter?: () => void;
}

export function LeadsTable({ initialSegment = 'all', initialPage = 1, onRowClick, dashFilter = null, onClearDashFilter }: Props) {
  const { leads, updateLead, toggleSpotlight } = useApp();
  const [segment, setSegment] = useState<Segment>(initialSegment);
  const [sorting, setSorting] = useState<SortingState>([{ id: 'updated_at', desc: true }]);
  const [pagination, setPagination] = useState<PaginationState>({ pageIndex: Math.max(0, initialPage - 1), pageSize: 25 });
  const [stageMenu, setStageMenu] = useState<{ leadId: string; x: number; y: number } | null>(null);

  useEffect(() => setSegment(initialSegment), [initialSegment]);

  // Picking a chip starts that list from page 1. Only a deliberate pick does —
  // background refreshes and lead edits leave the page where it is.
  const pickSegment = (s: Segment) => { setSegment(s); setPagination((p) => ({ ...p, pageIndex: 0 })); };

  // A new dashboard drill-in is a new list, so it starts on page 1 too.
  // Compared with the last value (not a "first run" flag) so a remount, e.g.
  // coming Back to this page, never counts as a change.
  const lastDash = useRef(dashFilter);
  useEffect(() => {
    if (lastDash.current === dashFilter) return;
    lastDash.current = dashFilter;
    setPagination((p) => ({ ...p, pageIndex: 0 }));
  }, [dashFilter]);

  // Keep the chip and page in the address bar (?segment=spotlight&page=3).
  // Without this they lived only in memory: open a lead's link, press Back,
  // and the list came back on All, page 1.
  useEffect(() => {
    const url = new URL(window.location.href);
    if (segment === 'all') url.searchParams.delete('segment'); else url.searchParams.set('segment', segment);
    if (pagination.pageIndex === 0) url.searchParams.delete('page'); else url.searchParams.set('page', String(pagination.pageIndex + 1));
    if (url.href !== window.location.href) window.history.replaceState(null, '', url.pathname + url.search + url.hash);
  }, [segment, pagination.pageIndex]);

  const segmented = useMemo(() => {
    let base = leads;
    if (dashFilter) base = base.filter((l) => dashFilter.ids.has(l.id));
    if (segment === 'all') return base;
    if (segment === 'spotlight') return base.filter((l) => l.is_spotlight);
    if (segment === 'offer') return base.filter(hasOffer);
    if (segment === 'not_responding') return base.filter(isNotResponding);
    if (segment === 'australia') return base.filter(isAustralia);
    return base.filter((l) => l.stage === segment);
  }, [leads, segment, dashFilter]);

  const counts = useMemo(() => {
    const c: Record<Segment, number> = {
      all: leads.length, spotlight: 0, offer: 0, not_responding: 0, australia: 0,
      hot: 0, highly_eligible: 0, eligible: 0, cold: 0,
      mr_coming_soon: 0, invoice_sent: 0, won: 0, junk: 0,
    };
    leads.forEach((l) => {
      // The stage tally already covers anyone MARKED not-responding; the second
      // line adds only the ones the 14-day rule found, so nobody is counted twice.
      c[l.stage] = (c[l.stage] || 0) + 1;
      if (l.is_spotlight) c.spotlight += 1;
      if (hasOffer(l)) c.offer += 1;
      if (isAustralia(l)) c.australia += 1;
      if (l.stage !== 'not_responding' && isNotResponding(l)) c.not_responding += 1;
    });
    return c;
  }, [leads]);

  const columns = useMemo<ColumnDef<Lead>[]>(() => [
    {
      id: 'name', accessorKey: 'full_name', header: 'Client',
      cell: ({ row }) => {
        const l = row.original;
        return (
          <div className="flex items-center gap-2.5 group relative">
            <button
              onClick={(e) => { e.stopPropagation(); toggleSpotlight(l.id); }}
              title={l.is_spotlight ? 'Remove from Spotlight' : 'Add to Spotlight'}
              className={cn('flex-shrink-0 p-0.5 rounded transition-colors', l.is_spotlight ? '' : 'opacity-0 group-hover:opacity-100')}
            >
              <Star className="w-3.5 h-3.5 transition-colors" style={l.is_spotlight ? { fill: '#F59E0B', color: '#F59E0B' } : { color: '#9CA3AF' }} />
            </button>
            <div className="av" style={{ background: avatarColor(l.id) }}>{initials(l.full_name)}</div>
            <div className="min-w-0">
              <div className="font-semibold text-ink leading-tight text-[13.5px]">{l.full_name}</div>
              <div className="flex items-center gap-1.5 mt-0.5 flex-wrap">
                <VisaTag visa={l.visa_type} />
                {isAustralia(l) && <AusTag />}
                {hasOffer(l) && (
                  <span
                    title={offerLabel(l)}
                    className="inline-flex items-center rounded-full px-1.5 py-0.5 text-[10px] font-bold leading-none whitespace-nowrap"
                    style={{ background: OFFER_META[l.offer_type as OfferType].bg, color: OFFER_META[l.offer_type as OfferType].fg }}
                  >
                    <Tag className="w-2.5 h-2.5" style={{ marginRight: 3 }} />{offerBadge(l)}
                  </span>
                )}
                {l.industry && <IndustryChip industry={l.industry} size="xs" />}
                <DealTag lead={l} />
              </div>
            </div>
            {(l.phone || l.email) && (
              <div className="absolute left-0 -top-2 -translate-y-full opacity-0 group-hover:opacity-100 transition-opacity bg-ink text-surface px-3 py-2 rounded-md text-[11.5px] whitespace-nowrap z-30 shadow-lg">
                {l.phone && <div className="flex items-center gap-1.5"><Phone className="w-3 h-3" />{l.phone}<CopyBtn value={l.phone} label="phone" /></div>}
                {l.email && <div className="flex items-center gap-1.5 mt-0.5"><Mail className="w-3 h-3" />{l.email}<CopyBtn value={l.email} label="email" /></div>}
              </div>
            )}
          </div>
        );
      },
    },
    {
      id: 'contact', header: 'Contact',
      cell: ({ row }) => {
        const l = row.original;
        const stop = (e: React.MouseEvent) => e.stopPropagation();
        return (
          <div className="flex items-center gap-3">
            {l.phone ? (
              <a href={`tel:${l.phone}`} onClick={stop} className="inline-flex items-center gap-1 text-[12.5px] text-ink-2 hover:text-indigo-600 font-medium transition-colors" title={`Call ${l.phone}`}>
                <Phone className="w-3.5 h-3.5" /> Call
              </a>
            ) : <span className="text-faint text-[12.5px]">—</span>}
            {l.email && (
              <a href={`mailto:${l.email}`} onClick={stop} className="inline-flex items-center gap-1 text-[12.5px] text-ink-2 hover:text-indigo-600 transition-colors" title={`Email ${l.email}`}>
                <Mail className="w-3.5 h-3.5" />
              </a>
            )}
          </div>
        );
      },
    },
    {
      id: 'stage', accessorKey: 'stage', header: 'Tag',
      cell: ({ row }) => {
        const l = row.original; const s = getStageMeta(l.stage);
        return (
          <button onClick={(e) => { e.stopPropagation(); const r = (e.currentTarget as HTMLElement).getBoundingClientRect(); setStageMenu({ leadId: l.id, x: r.left, y: r.bottom + 4 }); }}
            className="stage-pill" style={{ background: s.bg, color: s.fg }}>
            <span className="chip-dot" style={{ background: s.dot }} />{s.label}<ChevronDown className="w-3 h-3 opacity-50" />
          </button>
        );
      },
      sortingFn: (a, b) => STAGE_ORDER.indexOf(a.original.stage) - STAGE_ORDER.indexOf(b.original.stage),
    },
    {
      id: 'score', accessorKey: 'score', header: 'Score',
      cell: ({ row }) => {
        const s = row.original.score;
        return (
          <div className="flex items-center gap-2">
            <div className="score-track"><div className="h-full rounded-full transition-all" style={{ width: `${s}%`, background: scoreColor(s) }} /></div>
            <span className="num text-[12.5px] font-semibold" style={{ color: scoreColor(s) }}>{s}</span>
          </div>
        );
      },
    },
    {
      id: 'pay', accessorKey: 'payment_status', header: 'Payment',
      cell: ({ row }) => { const p = PAYMENT_META[row.original.payment_status]; return <span className="chip" style={{ background: p.bg, color: p.fg }}>{p.label}</span>; },
    },
    {
      id: 'amount', accessorKey: 'amount_paid', header: 'Amount paid',
      cell: ({ row }) => { const a = row.original.amount_paid; return <span className={cn('num text-[13px] font-semibold', a ? 'text-ink' : 'text-faint')}>{a ? formatMoney(a, row.original.currency) : '—'}</span>; },
    },
    {
      id: 'note', header: 'Last note',
      cell: ({ row }) => {
        const l = row.original;
        if (!l.last_note) return <span className="text-faint">—</span>;
        return (
          <div className="max-w-[260px]">
            <div className="text-[12.5px] text-ink-2 truncate" title={l.last_note}>{l.last_note}</div>
            <div className="text-[11px] text-muted mt-0.5">{timeAgo(l.last_note_at)}</div>
          </div>
        );
      },
    },
    { id: 'updated_at', accessorKey: 'updated_at', header: '', cell: () => null },
  ], [toggleSpotlight, updateLead]);

  const table = useReactTable({
    data: segmented,
    columns,
    // Search lives in the page Topbar, which already covers name, phone, email
    // and notes — a second box on the same screen was two places to type the
    // same thing. Rows are narrowed by the chips above and nothing else.
    state: { sorting, pagination },
    onSortingChange: (u) => { setSorting(u); setPagination((p) => ({ ...p, pageIndex: 0 })); },
    onPaginationChange: setPagination,
    // TanStack jumps back to page 1 whenever the rows change. Leads refresh in
    // the background (cache, then live sync) and on every edit, which threw you
    // off your page. Page resets are handled above, only when you change view.
    autoResetPageIndex: false,
    getCoreRowModel: getCoreRowModel(),
    getSortedRowModel: getSortedRowModel(),
    getFilteredRowModel: getFilteredRowModel(),
    getPaginationRowModel: getPaginationRowModel(),
    initialState: { columnVisibility: { updated_at: false } },
  });

  // If the list shrank (or the URL asked for a page that no longer exists),
  // land on the last real page instead of an empty one.
  const pageCount = table.getPageCount();
  useEffect(() => {
    if (pageCount > 0 && pagination.pageIndex > pageCount - 1) setPagination((p) => ({ ...p, pageIndex: pageCount - 1 }));
  }, [pageCount, pagination.pageIndex]);

  useEffect(() => {
    if (!stageMenu) return;
    const onClick = () => setStageMenu(null);
    setTimeout(() => window.addEventListener('click', onClick, { once: true }), 0);
    return () => window.removeEventListener('click', onClick);
  }, [stageMenu]);

  // Invoice Sent is dropped from the chips — that state is obvious inside the
// lead drawer, and the row is worth more to "Not responding".
// not_responding is excluded too: it already has its own orange chip above,
// which counts the marked AND the computed ones together.
const segments: ('all' | LeadStage)[] = ['all', ...STAGE_ORDER.filter(
  (s) => s !== 'mr_coming_soon' && s !== 'invoice_sent' && s !== 'not_responding')];

  return (
    <>
      {/* Dashboard drill-in banner: says exactly what restricted the list and
          how to get out of it. A filter you cannot see is a bug report. */}
      {dashFilter && (
        <div className="mb-3 flex items-center gap-2.5 rounded-xl border border-[hsl(var(--indigo-soft-2))] bg-[hsl(var(--indigo-soft))] px-3.5 py-2">
          <span className="text-[12.5px] font-semibold text-[#3730A3]">
            Showing <b>{dashFilter.label}</b> from the dashboard · {dashFilter.ids.size} lead{dashFilter.ids.size === 1 ? '' : 's'}
          </span>
          <button
            onClick={onClearDashFilter}
            className="ml-auto rounded-lg border border-[hsl(var(--indigo-soft-2))] bg-surface px-2.5 py-1 text-[11.5px] font-semibold text-ink-2 transition hover:text-ink"
          >
            Show all leads
          </button>
        </div>
      )}
      <div className="mb-4 flex flex-col-reverse gap-2 sm:flex-row sm:items-center sm:flex-wrap">
        {/* chips — horizontal scroll on mobile, wrap on desktop */}
        <div className="flex items-center gap-2 overflow-x-auto no-scrollbar pb-0.5 sm:pb-0 sm:flex-wrap sm:contents">
        <button
          onClick={() => pickSegment('spotlight')}
          className={cn('filter-chip', segment === 'spotlight' && 'active')}
          style={segment === 'spotlight'
            ? { background: '#F59E0B', color: '#fff', borderColor: '#F59E0B' }
            : { background: '#FEF6E7', color: '#854F0B', borderColor: '#F3D9A4' }}
        >
          <Star className="w-3 h-3" style={{ fill: 'currentColor', marginRight: 4 }} />Spotlight
          <span className="count" style={segment === 'spotlight' ? { background: 'rgba(255,255,255,0.25)', color: '#fff' } : undefined}>{counts.spotlight}</span>
        </button>
        {/* Special offer. Violet keeps it clearly apart from the stage colours,
            because it is not a stage — these leads still live in Hot or Cold. */}
        <button
          onClick={() => pickSegment('offer')}
          className={cn('filter-chip', segment === 'offer' && 'active')}
          title="Leads given a discounted (£500) or free quote"
          style={segment === 'offer'
            ? { background: '#7C3AED', color: '#fff', borderColor: '#7C3AED' }
            : { background: '#F1ECFE', color: '#5B21B6', borderColor: '#DDD2FB' }}
        >
          <Tag className="w-3 h-3" style={{ marginRight: 4 }} />Special offer
          <span className="count" style={segment === 'offer' ? { background: 'rgba(255,255,255,0.25)', color: '#fff' } : undefined}>{counts.offer}</span>
        </button>
        {/* Australia campaign leads. Shown only once there are some. */}
        {counts.australia > 0 && (
          <button
            onClick={() => pickSegment('australia')}
            className={cn('filter-chip', segment === 'australia' && 'active')}
            title="Leads from the Australia Meta campaigns — not sent GTV emails"
            style={segment === 'australia'
              ? { background: '#00843D', color: '#fff', borderColor: '#00843D' }
              : { background: '#E3F4EA', color: '#00632E', borderColor: '#BFE3CD' }}
          >
            <span className="chip-dot" style={{ background: segment === 'australia' ? '#fff' : '#00843D', marginRight: 4 }} />Australia
            <span className="count" style={segment === 'australia' ? { background: 'rgba(255,255,255,0.25)', color: '#fff' } : undefined}>{counts.australia}</span>
          </button>
        )}
        <button
          onClick={() => pickSegment('not_responding')}
          className={cn('filter-chip', segment === 'not_responding' && 'active')}
          title={`Marked Not Responding, or still open and untouched for ${NOT_RESPONDING_DAYS}+ days`}
          style={segment === 'not_responding'
            ? { background: '#EA580C', color: '#fff', borderColor: '#EA580C' }
            : { background: '#FFF3EA', color: '#9A3412', borderColor: '#FBD7BC' }}
        >
          <span className="chip-dot" style={{ background: '#EA580C', marginRight: 4 }} />Not Responding
          <span className="count" style={segment === 'not_responding' ? { background: 'rgba(255,255,255,0.25)', color: '#fff' } : undefined}>{counts.not_responding}</span>
        </button>
        {segments.map((s) => {
          const meta = s === 'all' ? null : STAGE_META[s];
          const label = s === 'all' ? 'All' : meta!.label;
          return (
            <button key={s} onClick={() => pickSegment(s)} className={cn('filter-chip', segment === s && 'active')}>
              {meta && <span className="chip-dot" style={{ background: meta.dot, marginRight: 4 }} />}{label}
              <span className="count">{counts[s]}</span>
            </button>
          );
        })}
        </div>
      </div>

      {segmented.length === 0 ? (
        <div className="panel py-16 text-center">
          <div className="w-16 h-16 rounded-full mx-auto mb-4 flex items-center justify-center bg-surface-2"><Filter className="w-7 h-7 text-faint" /></div>
          <h3 className="text-[15px] font-semibold mb-1">No leads match this view</h3>
          <p className="text-[12.5px] text-muted mb-5">Try a different tag or import leads</p>
          <button onClick={() => pickSegment('all')} className="btn btn-outline">Show all leads</button>
        </div>
      ) : (
        <div className="panel overflow-hidden">
          <div className="overflow-x-auto" style={{ maxHeight: '65vh' }}>
            <table className="w-full" style={{ minWidth: 1100 }}>
              <thead>
                {table.getHeaderGroups().map((hg) => (
                  <tr key={hg.id}>
                    {hg.headers.map((h) => {
                      const can = h.column.getCanSort();
                      const sort = h.column.getIsSorted();
                      return (
                        <th key={h.id} onClick={can ? h.column.getToggleSortingHandler() : undefined}
                          className={cn('text-[11px] font-semibold uppercase tracking-wider px-3.5 py-2.5 text-left text-muted bg-surface border-b border-border sticky top-0 z-[2] select-none', can && 'cursor-pointer hover:text-ink')}>
                          <span className="inline-flex items-center gap-1">{flexRender(h.column.columnDef.header, h.getContext())}
                            {sort === 'asc' && <ArrowUp className="w-3 h-3" />}{sort === 'desc' && <ArrowDown className="w-3 h-3" />}
                          </span>
                        </th>
                      );
                    })}
                  </tr>
                ))}
              </thead>
              <tbody>
                {table.getRowModel().rows.map((row) => (
                  <tr key={row.id} onClick={() => onRowClick(row.original.id)} className="border-b border-border hover:bg-surface-2 cursor-pointer transition-colors last:border-0">
                    {row.getVisibleCells().map((cell) => (
                      <td key={cell.id} className="px-3.5 py-3.5 text-[13.5px] align-middle">{flexRender(cell.column.columnDef.cell, cell.getContext())}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="px-5 py-3.5 border-t border-border flex items-center justify-between text-[12px] text-muted flex-wrap gap-2">
            <div>Showing <span className="num font-semibold text-ink-2">{table.getRowModel().rows.length}</span> of <span className="num font-semibold text-ink-2">{segmented.length}</span></div>
            {table.getPageCount() > 1 && (
              <div className="flex items-center gap-1.5">
                <button disabled={!table.getCanPreviousPage()} onClick={() => table.previousPage()} className="btn btn-ghost p-1.5 disabled:opacity-30">‹</button>
                <span className="num font-medium text-ink-2">{table.getState().pagination.pageIndex + 1} / {table.getPageCount()}</span>
                <button disabled={!table.getCanNextPage()} onClick={() => table.nextPage()} className="btn btn-ghost p-1.5 disabled:opacity-30">›</button>
              </div>
            )}
          </div>
        </div>
      )}

      {stageMenu && (
        <div className="fixed z-[90] bg-surface border border-border rounded-md shadow-lg p-1 min-w-[180px] animate-fadeIn"
          style={{ left: stageMenu.x, top: stageMenu.y }} onClick={(e) => e.stopPropagation()}>
          {STAGE_ORDER.map((k) => {
            const s = STAGE_META[k];
            return (
              <button key={k} onClick={() => { updateLead(stageMenu.leadId, { stage: k }); setStageMenu(null); }}
                className="flex items-center gap-2 w-full px-2.5 py-2 rounded-md text-[13px] text-ink-2 hover:bg-surface-2 hover:text-ink text-left">
                <span className="chip-dot" style={{ background: s.dot }} />{s.label}
              </button>
            );
          })}
        </div>
      )}
    </>
  );
}
