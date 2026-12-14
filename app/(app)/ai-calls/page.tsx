'use client';

// =============================================================================
// AI CALLS — the AI caller (pilot). Admins only.
//   1. Setup      Bolna key status, voice, "Set up / update agent", caller number,
//                 test call, the on/off switch and limits
//   2. Who to call  filter leads (Highly eligible, Eligible, Hot, Spotlight),
//                 not booked, Indian number, email on file → add to the list
//   3. Calls      waiting, live and finished calls with outcome and summary
// Calls only go out when the switch is ON, inside calling hours, under the caps.
// =============================================================================
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useApp } from '@/components/shared/app-provider';
import { createClient } from '@/lib/supabase/client';
import { PhoneCall, Loader2, Play, X, CheckCircle2, AlertTriangle, RefreshCw } from 'lucide-react';
import { cn } from '@/lib/utils';
import { toast } from 'sonner';

interface Settings {
  enabled: boolean; daily_cap: number; max_concurrent: number; max_attempts: number;
  window_start: string; window_end: string; call_days: number[]; timezone: string;
  from_number: string | null; booking_slug: string; agent_id: string | null; llm_id: string | null;
  voice_id: string | null; agent_synced_at: string | null;
}
interface Voice { voice_id: string; voice_name: string; provider: string; accent?: string; gender?: string; preview_audio_url?: string }
interface CallRow {
  id: string; lead_id: string | null; name: string | null; phone_e164: string; attempt: number; is_test: boolean;
  status: string; due_at: string; dialed_at: string | null; duration_s: number | null; outcome: string | null;
  summary: string | null; callback_note: string | null; error: string | null; transcript: string | null;
  disconnection_reason: string | null; cost_cents: number | null; meeting_id: string | null; created_at: string;
}

const OUTCOME: Record<string, { label: string; fg: string; bg: string }> = {
  booked: { label: 'Booked', fg: '#047857', bg: '#ECFDF5' },
  callback_requested: { label: 'Call back', fg: '#B45309', bg: '#FFFBEB' },
  not_interested: { label: 'Not interested', fg: '#B91C1C', bg: '#FEF2F2' },
  wrong_number: { label: 'Wrong number', fg: '#6B7280', bg: '#F4F6FA' },
  needs_human: { label: 'Needs team', fg: '#7C3AED', bg: '#F5F3FF' },
  no_answer: { label: 'No answer', fg: '#6B7280', bg: '#F4F6FA' },
  no_conversation: { label: 'No conversation', fg: '#6B7280', bg: '#F4F6FA' },
  other: { label: 'Spoke', fg: '#3E56D4', bg: '#EEF2FF' },
};
const STATUS: Record<string, string> = {
  queued: 'Waiting', dialing: 'Dialling…', ongoing: 'On the call', ended: 'Done',
  not_connected: 'Not reached', failed: 'Failed', cancelled: 'Taken off',
};
const DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
type Group = 'highly_eligible' | 'eligible' | 'hot' | 'spotlight';

const fmt = (iso: string) => new Date(iso).toLocaleString('en-GB', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', hour12: true });
const indian = (p: string | null) => { const d = String(p || '').replace(/\D/g, ''); return /^(91)?[6-9]\d{9}$/.test(d.length === 10 ? d : d.replace(/^0+/, '')); };

export default function AiCallsPage() {
  const { leads, role } = useApp();
  const supabase = createClient();
  const [loading, setLoading] = useState(true);
  const [hasKey, setHasKey] = useState(false);
  const [s, setS] = useState<Settings | null>(null);
  const [voices, setVoices] = useState<Voice[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [calls, setCalls] = useState<CallRow[]>([]);
  const [booked, setBooked] = useState<Set<string>>(new Set());
  const [testPhone, setTestPhone] = useState('');
  const [fromNumber, setFromNumber] = useState('');
  const [groups, setGroups] = useState<Set<Group>>(new Set(['highly_eligible']));
  const [onlyIndia, setOnlyIndia] = useState(true);
  const [onlyEmail, setOnlyEmail] = useState(true);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [open, setOpen] = useState<string | null>(null);

  const api = useCallback(async (body?: Record<string, unknown>) => {
    const res = await fetch('/api/ai-calls/admin', body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {});
    const j = await res.json().catch(() => ({ ok: false, reason: `HTTP ${res.status}` }));
    return j as { ok: boolean; reason?: string; settings?: Settings; [k: string]: unknown };
  }, []);

  const loadCalls = useCallback(async () => {
    const [{ data: c }, { data: m }] = await Promise.all([
      supabase.from('ai_calls').select('*').order('created_at', { ascending: false }).limit(400),
      supabase.from('meetings').select('lead_id').eq('status', 'upcoming').gte('starts_at', new Date().toISOString()),
    ]);
    setCalls((c || []) as CallRow[]);
    setBooked(new Set((m || []).map((x) => x.lead_id).filter(Boolean) as string[]));
  }, [supabase]);

  const load = useCallback(async () => {
    const j = await api();
    if (j.ok && j.settings) {
      setS(j.settings); setHasKey(!!j.hasKey); setVoices((j.voices as Voice[]) || []);
      setFromNumber(j.settings.from_number || '');
    }
    await loadCalls();
    setLoading(false);
  }, [api, loadCalls]);

  useEffect(() => { void load(); }, [load]);
  useEffect(() => { const t = setInterval(() => void loadCalls(), 20000); return () => clearInterval(t); }, [loadCalls]);

  const save = async (patch: Record<string, unknown>, okMsg = 'Saved') => {
    setBusy('settings');
    const j = await api({ action: 'settings', ...patch });
    setBusy(null);
    if (j.ok && j.settings) { setS(j.settings); toast.success(okMsg); } else toast.error(j.reason || 'Could not save');
  };

  const sync = async (voiceId?: string) => {
    setBusy('sync');
    const j = await api({ action: 'sync', voice_id: voiceId || s?.voice_id || undefined });
    setBusy(null);
    if (j.ok && j.settings) { setS(j.settings); toast.success('Agent is set up in Bolna'); } else toast.error(j.reason || 'Could not set up the agent');
  };

  const test = async () => {
    setBusy('test');
    const j = await api({ action: 'test', phone: testPhone });
    setBusy(null);
    if (j.ok) toast.success('Calling now. Answer your phone.'); else toast.error(j.reason || `Test call ${j.status || 'failed'}`);
    void loadCalls();
  };

  // ── who to call ────────────────────────────────────────────────────────────
  const declined = useMemo(() => new Set(calls.filter((c) => c.outcome === 'not_interested' || c.outcome === 'wrong_number').map((c) => c.lead_id)), [calls]);
  const waiting = useMemo(() => new Set(calls.filter((c) => ['queued', 'dialing', 'ongoing'].includes(c.status)).map((c) => c.lead_id)), [calls]);
  const candidates = useMemo(() => leads.filter((l) => {
    if (['junk', 'lost', 'won'].includes(l.stage) || l.won_at || l.retired_at) return false;
    const inGroup = (groups.has('highly_eligible') && l.eligibility === 'highly_eligible')
      || (groups.has('eligible') && l.eligibility === 'eligible')
      || (groups.has('hot') && l.stage === 'hot')
      || (groups.has('spotlight') && l.is_spotlight);
    if (!inGroup || !l.phone) return false;
    if (booked.has(l.id) || declined.has(l.id) || waiting.has(l.id)) return false;
    if (onlyIndia && !indian(l.phone)) return false;
    if (onlyEmail && !String(l.email || '').includes('@')) return false;
    return true;
  }), [leads, groups, booked, declined, waiting, onlyIndia, onlyEmail]);

  // pick everyone shown whenever the list itself changes (not on every refresh)
  const candKey = candidates.map((l) => l.id).join(',');
  useEffect(() => { setPicked(new Set(candKey ? candKey.split(',') : [])); }, [candKey]);

  const queue = async () => {
    if (!picked.size) return;
    setBusy('queue');
    const j = await api({ action: 'queue', lead_ids: [...picked] });
    setBusy(null);
    if (j.ok) {
      const bad = (j.badPhone as string[]) || [];
      toast.success(`${j.added} added to the call list${bad.length ? ` · ${bad.length} skipped (bad number)` : ''}`);
      void loadCalls();
    } else toast.error(j.reason || 'Could not add');
  };
  const cancel = async (id?: string) => {
    const j = await api(id ? { action: 'cancel', id } : { action: 'cancel', all: true });
    if (j.ok) { toast.success(`${j.cancelled} taken off the list`); void loadCalls(); } else toast.error(j.reason || 'Could not cancel');
  };

  // ── numbers ────────────────────────────────────────────────────────────────
  const real = calls.filter((c) => !c.is_test);
  const finished = real.filter((c) => ['ended', 'not_connected'].includes(c.status));
  const reached = finished.filter((c) => c.status === 'ended' && c.outcome !== 'no_answer');
  const bookedCount = real.filter((c) => c.outcome === 'booked').length;
  const cost = real.reduce((a, c) => a + (Number(c.cost_cents) || 0), 0) / 100;
  const queued = real.filter((c) => c.status === 'queued');

  if (role !== 'admin') return <div className="max-w-[900px] mx-auto p-8 text-muted text-[13px]">AI Calls is for admins.</div>;
  if (loading || !s) return <div className="max-w-[1240px] mx-auto p-8 text-muted text-[13px] flex items-center gap-2"><Loader2 className="w-4 h-4 animate-spin" /> Loading…</div>;

  const ready = hasKey && !!s.agent_id && !!s.from_number;
  const step = (done: boolean, text: string, hint?: string) => (
    <div className="flex items-start gap-2 text-[12.5px]">
      {done ? <CheckCircle2 className="w-4 h-4 text-[#047857] shrink-0 mt-0.5" /> : <AlertTriangle className="w-4 h-4 text-[#B45309] shrink-0 mt-0.5" />}
      <div><span className={cn('font-medium', done ? 'text-ink' : 'text-[#B45309]')}>{text}</span>{hint && <div className="text-faint text-[11.5px]">{hint}</div>}</div>
    </div>
  );

  return (
    <div className="max-w-[1240px] mx-auto px-4 sm:px-6 lg:px-8 pt-5 sm:pt-7 pb-16 animate-pageIn">
      <div className="flex items-start justify-between mb-5 gap-4 flex-wrap">
        <div>
          <div className="flex items-center gap-2.5"><PhoneCall className="w-6 h-6 text-indigo" /><h1 className="text-[26px] font-bold text-ink">AI Calls</h1><span className="chip">Pilot</span></div>
          <p className="text-[13px] text-muted mt-1">The AI calls your leads, books a call with Shailen, and writes the result on the lead</p>
        </div>
        <div className="flex items-center gap-3">
          <span className={cn('text-[12.5px] font-semibold', s.enabled ? 'text-[#047857]' : 'text-muted')}>{s.enabled ? 'Calling is ON' : 'Calling is OFF'}</span>
          <button disabled={busy === 'settings' || (!s.enabled && !ready)} onClick={() => save({ enabled: !s.enabled }, s.enabled ? 'Calling stopped' : 'Calling started')}
            className={cn('btn', s.enabled ? 'btn-danger' : 'btn-primary')}>{s.enabled ? 'Turn off' : 'Turn on'}</button>
        </div>
      </div>

      {/* numbers */}
      <div className="grid grid-cols-2 sm:grid-cols-5 gap-2.5 mb-5">
        {[['Waiting', queued.length], ['Calls made', finished.length], ['Reached', reached.length], ['Booked', bookedCount], ['Cost', `$${cost.toFixed(2)}`]].map(([k, v]) => (
          <div key={k as string} className="panel panel-pad"><div className="text-[11.5px] text-muted">{k}</div><div className="text-[20px] font-bold text-ink">{v}</div></div>
        ))}
      </div>

      <div className="grid lg:grid-cols-2 gap-4 mb-6">
        {/* setup */}
        <div className="panel panel-pad space-y-3">
          <h2 className="text-[13px] font-bold text-muted uppercase tracking-wide">Setup</h2>
          {step(hasKey, 'Bolna key in Netlify', hasKey ? undefined : 'Add BOLNA_API_KEY to the CRM site in Netlify, then redeploy.')}
          {step(!!s.agent_id && /^[0-9a-f-]{36}$/i.test(s.agent_id), 'AI agent in Bolna', s.agent_synced_at ? `Last updated ${fmt(s.agent_synced_at)}` : 'Pick a voice, then press Set up agent.')}
          <div className="flex items-center gap-2 flex-wrap">
            <select className="input max-w-[300px]" value={s.voice_id || ''} onChange={(e) => setS({ ...s, voice_id: e.target.value })} disabled={!hasKey}>
              <option value="">{voices.length ? 'Choose a voice…' : 'Voices load once the key is set'}</option>
              {voices.map((v) => <option key={v.voice_id} value={v.voice_id}>{v.voice_name} · {v.gender || ''} {v.accent ? `· ${v.accent}` : ''}</option>)}
            </select>
            {(() => { const v = voices.find((x) => x.voice_id === s.voice_id); return v?.preview_audio_url
              ? <button className="btn btn-outline btn-sm" onClick={() => void new Audio(v.preview_audio_url!).play()}><Play className="w-3.5 h-3.5" /> Hear</button> : null; })()}
            <button className="btn btn-outline btn-sm" disabled={!hasKey || busy === 'sync'} onClick={() => sync()}>
              {busy === 'sync' ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RefreshCw className="w-3.5 h-3.5" />} {s.agent_id ? 'Update agent' : 'Set up agent'}
            </button>
          </div>
          {step(!!s.from_number, 'Caller number (Indian, your Plivo number connected in Bolna)', 'Your Plivo number, connected in Bolna → Settings → Integrations, e.g. +91 80 1234 5678')}
          <div className="flex items-center gap-2">
            <input className="input max-w-[220px]" placeholder="+91…" value={fromNumber} onChange={(e) => setFromNumber(e.target.value)} />
            <button className="btn btn-outline btn-sm" disabled={busy === 'settings'} onClick={() => save({ from_number: fromNumber })}>Save number</button>
          </div>
          <div className="border-t border-border pt-3">
            <div className="text-[12.5px] font-medium text-ink mb-1">Test call to your own phone</div>
            <div className="text-[11.5px] text-faint mb-2">Test mode: it checks the real calendar but books nothing and changes nothing.</div>
            <div className="flex items-center gap-2">
              <input className="input max-w-[220px]" placeholder="Your mobile, +91…" value={testPhone} onChange={(e) => setTestPhone(e.target.value)} />
              <button className="btn btn-primary btn-sm" disabled={!s.agent_id || !s.from_number || busy === 'test'} onClick={test}>
                {busy === 'test' ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <PhoneCall className="w-3.5 h-3.5" />} Call me
              </button>
            </div>
          </div>
        </div>

        {/* limits */}
        <div className="panel panel-pad space-y-3">
          <h2 className="text-[13px] font-bold text-muted uppercase tracking-wide">Limits</h2>
          <div className="grid grid-cols-3 gap-2.5">
            <label><span className="input-label">Calls a day</span><input type="number" className="input" value={s.daily_cap} onChange={(e) => setS({ ...s, daily_cap: Number(e.target.value) })} /></label>
            <label><span className="input-label">At once</span><input type="number" className="input" value={s.max_concurrent} onChange={(e) => setS({ ...s, max_concurrent: Number(e.target.value) })} /></label>
            <label><span className="input-label">Tries per person</span><input type="number" className="input" value={s.max_attempts} onChange={(e) => setS({ ...s, max_attempts: Number(e.target.value) })} /></label>
            <label><span className="input-label">From (India time)</span><input className="input" value={s.window_start} onChange={(e) => setS({ ...s, window_start: e.target.value })} /></label>
            <label><span className="input-label">Until</span><input className="input" value={s.window_end} onChange={(e) => setS({ ...s, window_end: e.target.value })} /></label>
            <label><span className="input-label">Book on calendar of</span><input className="input" value={s.booking_slug} onChange={(e) => setS({ ...s, booking_slug: e.target.value })} /></label>
          </div>
          <div className="flex gap-1.5 flex-wrap">
            {DAYS.map((d, i) => {
              const on = s.call_days.includes(i + 1);
              return <button key={d} onClick={() => setS({ ...s, call_days: on ? s.call_days.filter((x) => x !== i + 1) : [...s.call_days, i + 1].sort() })}
                className={cn('px-2.5 py-1 rounded-md text-[12px] font-medium border', on ? 'bg-[hsl(var(--indigo-soft))] text-[#3730A3] border-transparent' : 'text-muted border-border')}>{d}</button>;
            })}
          </div>
          <button className="btn btn-outline btn-sm" disabled={busy === 'settings'} onClick={() => save({
            daily_cap: s.daily_cap, max_concurrent: s.max_concurrent, max_attempts: s.max_attempts,
            window_start: s.window_start, window_end: s.window_end, call_days: s.call_days, booking_slug: s.booking_slug,
          })}>Save limits</button>
          <p className="text-[11.5px] text-faint">A person is never called if they have a call booked, said no (on a call or on WhatsApp), or are Junk, Lost or Won. No answer: tried again the next day.</p>
        </div>
      </div>

      {/* who to call */}
      <div className="panel panel-pad mb-6">
        <div className="flex items-center justify-between gap-3 flex-wrap mb-3">
          <h2 className="text-[13px] font-bold text-muted uppercase tracking-wide">Who to call ({candidates.length})</h2>
          <button className="btn btn-primary btn-sm" disabled={!picked.size || busy === 'queue'} onClick={queue}>
            {busy === 'queue' ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : null} Add {picked.size} to the call list
          </button>
        </div>
        <div className="flex items-center gap-1.5 flex-wrap mb-3">
          {([['highly_eligible', 'Highly eligible'], ['eligible', 'Eligible'], ['hot', 'Hot'], ['spotlight', 'Spotlight']] as [Group, string][]).map(([g, label]) => {
            const on = groups.has(g);
            return <button key={g} onClick={() => { const n = new Set(groups); if (on) n.delete(g); else n.add(g); setGroups(n); }}
              className={cn('px-2.5 py-1 rounded-md text-[12px] font-medium border', on ? 'bg-[hsl(var(--indigo-soft))] text-[#3730A3] border-transparent' : 'text-muted border-border')}>{label}</button>;
          })}
          <label className="ml-2 text-[12px] text-muted flex items-center gap-1.5"><input type="checkbox" checked={onlyIndia} onChange={(e) => setOnlyIndia(e.target.checked)} /> Indian numbers only</label>
          <label className="text-[12px] text-muted flex items-center gap-1.5"><input type="checkbox" checked={onlyEmail} onChange={(e) => setOnlyEmail(e.target.checked)} /> Has email (needed to book)</label>
        </div>
        <div className="text-[11.5px] text-faint mb-2">Not shown: anyone with a call booked, already on the list, or who said no.</div>
        <div className="max-h-[320px] overflow-auto divide-y divide-border border border-border rounded-lg">
          {candidates.length === 0 && <div className="p-4 text-[12.5px] text-muted">Nobody matches.</div>}
          {candidates.map((l) => (
            <label key={l.id} className="flex items-center gap-3 px-3 py-2 text-[12.5px] cursor-pointer hover:bg-surface-2">
              <input type="checkbox" checked={picked.has(l.id)} onChange={(e) => { const n = new Set(picked); if (e.target.checked) n.add(l.id); else n.delete(l.id); setPicked(n); }} />
              <span className="flex-1 min-w-0 truncate font-medium text-ink">{l.full_name}</span>
              <span className="text-muted w-[130px] shrink-0">{l.phone}</span>
              <span className="text-faint w-[120px] shrink-0 hidden sm:inline">{l.eligibility === 'highly_eligible' ? 'Highly eligible' : l.eligibility === 'eligible' ? 'Eligible' : l.stage}</span>
            </label>
          ))}
        </div>
      </div>

      {/* calls */}
      <div className="flex items-center justify-between mb-2 gap-2 flex-wrap">
        <h2 className="text-[13px] font-bold text-muted uppercase tracking-wide">Calls ({calls.length})</h2>
        {queued.length > 0 && <button className="btn btn-outline btn-sm" onClick={() => cancel()}>Take all {queued.length} waiting off the list</button>}
      </div>
      <div className="panel divide-y divide-border">
        {calls.length === 0 && <div className="p-5 text-[12.5px] text-muted">No calls yet.</div>}
        {calls.map((c) => {
          const o = c.outcome ? OUTCOME[c.outcome] : null;
          return (
            <div key={c.id} className="px-3.5 py-2.5 text-[12.5px]">
              <div className="flex items-center gap-3 flex-wrap">
                <button className="min-w-0 flex-1 text-left truncate font-medium text-ink hover:underline" onClick={() => setOpen(open === c.id ? null : c.id)}>
                  {c.name || c.phone_e164}{c.is_test && <span className="ml-2 chip">Test</span>}{c.attempt > 1 && <span className="ml-2 text-faint">try {c.attempt}</span>}
                </button>
                <span className="text-muted w-[150px] shrink-0">{fmt(c.dialed_at || c.due_at)}</span>
                <span className="text-muted w-[90px] shrink-0">{STATUS[c.status] || c.status}</span>
                {o ? <span className="px-2 py-0.5 rounded-md text-[11.5px] font-semibold w-[110px] text-center shrink-0" style={{ color: o.fg, background: o.bg }}>{o.label}</span> : <span className="w-[110px] shrink-0" />}
                <span className="text-faint w-[50px] shrink-0 text-right">{c.duration_s != null ? `${Math.floor(c.duration_s / 60)}:${String(c.duration_s % 60).padStart(2, '0')}` : ''}</span>
                {c.status === 'queued' ? <button title="Take off the list" onClick={() => cancel(c.id)} className="text-faint hover:text-ink"><X className="w-4 h-4" /></button> : <span className="w-4" />}
              </div>
              {(c.summary || c.error || c.callback_note) && open !== c.id && (
                <div className="text-[11.5px] text-muted mt-1 truncate">{c.summary || c.callback_note || c.error}</div>
              )}
              {open === c.id && (
                <div className="mt-2 space-y-2 text-[12px]">
                  {c.summary && <div><span className="font-semibold text-ink">Summary: </span>{c.summary}</div>}
                  {c.callback_note && <div><span className="font-semibold text-ink">Note: </span>{c.callback_note}</div>}
                  {c.error && <div className="text-[#B91C1C]">{c.error}</div>}
                  {c.disconnection_reason && <div className="text-faint">Ended: {c.disconnection_reason.replace(/_/g, ' ')}{c.cost_cents != null ? ` · cost $${(Number(c.cost_cents) / 100).toFixed(2)}` : ''}</div>}
                  {c.dialed_at && c.status !== 'not_connected' && <a className="text-indigo font-semibold hover:underline" href={`/api/ai-calls/admin?recording=${c.id}`} target="_blank" rel="noreferrer">▶ Recording</a>}
                  {c.transcript && <pre className="whitespace-pre-wrap bg-surface-2 rounded-lg p-3 text-[11.5px] max-h-[300px] overflow-auto">{c.transcript}</pre>}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
