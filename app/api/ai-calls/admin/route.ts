// =============================================================================
// AI CALLER · ADMIN — the AI Calls page talks to this. Admins only.
//   GET                      status, settings, Indian-English voices
//   GET ?recording=<id>      opens that call's recording (fresh signed link)
//   POST {action:'settings'} save switch, caps, hours, caller number, voice
//   POST {action:'sync'}     create or update the Retell agent from lib/ai-calls/script.ts
//   POST {action:'queue'}    put leads on the call list
//   POST {action:'cancel'}   take a waiting call (or all waiting calls) off the list
//   POST {action:'test'}     call a number now with the agent, in test mode
// =============================================================================
import { NextResponse } from 'next/server';
import { retell, retellKey, RetellError, type RetellCall } from '@/lib/ai-calls/retell';
import { adminDb, requireAdmin, loadSettings, saveSettings, toE164, type CallSettings } from '@/lib/ai-calls/server';
import { buildAgent, buildLlm } from '@/lib/ai-calls/script';
import { runWorkspace } from '@/lib/ai-calls/dialer';
import { CRM_BASE } from '@/lib/ai-calls/calendar';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 26;

const TOOL_URL = `${CRM_BASE}/api/ai-calls/tool`;
const WEBHOOK_URL = `${CRM_BASE}/api/ai-calls/webhook`;

interface Voice { voice_id: string; voice_name: string; provider: string; accent?: string; gender?: string; age?: string; preview_audio_url?: string }

async function indianVoices(): Promise<Voice[]> {
  try {
    const all = await retell<Voice[]>('/list-voices', { timeoutMs: 10000 });
    const indian = all.filter((v) => /indian|india|hindi/i.test(`${v.accent || ''} ${v.voice_name}`));
    const list = indian.length ? indian : all.filter((v) => /english|american|british/i.test(v.accent || '')).slice(0, 20);
    return list.slice(0, 40);
  } catch { return []; }
}

export async function GET(req: Request) {
  const me = await requireAdmin();
  if (!me) return NextResponse.json({ ok: false, reason: 'admins only' }, { status: 403 });
  const db = adminDb();
  if (!db) return NextResponse.json({ ok: false, reason: 'server not configured' }, { status: 500 });

  const rec = new URL(req.url).searchParams.get('recording');
  if (rec) {
    const { data: row } = await db.from('ai_calls').select('retell_call_id, workspace_id').eq('id', rec).maybeSingle();
    if (!row?.retell_call_id || row.workspace_id !== me.ws) return NextResponse.json({ ok: false }, { status: 404 });
    try {
      const call = await retell<RetellCall>(`/v2/get-call/${encodeURIComponent(row.retell_call_id)}`);
      if (!call.recording_url) return NextResponse.json({ ok: false, reason: 'no recording' }, { status: 404 });
      return NextResponse.redirect(call.recording_url);
    } catch (e) {
      return NextResponse.json({ ok: false, reason: e instanceof Error ? e.message : 'retell' }, { status: 502 });
    }
  }

  const settings = await loadSettings(db, me.ws);
  const hasKey = !!retellKey();
  const voices = hasKey ? await indianVoices() : [];
  return NextResponse.json({ ok: true, hasKey, settings, voices });
}

export async function POST(req: Request) {
  const me = await requireAdmin();
  if (!me) return NextResponse.json({ ok: false, reason: 'admins only' }, { status: 403 });
  const db = adminDb();
  if (!db) return NextResponse.json({ ok: false, reason: 'server not configured' }, { status: 500 });
  let body: Record<string, unknown>;
  try { body = await req.json(); } catch { return NextResponse.json({ ok: false, reason: 'bad json' }, { status: 400 }); }
  const action = String(body.action || '');
  const cur = await loadSettings(db, me.ws);

  try {
    switch (action) {
      case 'settings': {
        const p: Partial<CallSettings> = {};
        const int = (v: unknown, lo: number, hi: number) => Math.max(lo, Math.min(hi, Math.round(Number(v))));
        if (body.daily_cap != null) p.daily_cap = int(body.daily_cap, 0, 500);
        if (body.max_concurrent != null) p.max_concurrent = int(body.max_concurrent, 1, 10);
        if (body.max_attempts != null) p.max_attempts = int(body.max_attempts, 1, 4);
        for (const k of ['window_start', 'window_end'] as const) {
          if (body[k] != null) {
            const v = String(body[k]);
            if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(v)) return NextResponse.json({ ok: false, reason: `${k} must be HH:MM` }, { status: 400 });
            p[k] = v;
          }
        }
        if (Array.isArray(body.call_days)) p.call_days = (body.call_days as unknown[]).map(Number).filter((n) => n >= 1 && n <= 7);
        if (body.from_number !== undefined) {
          const raw = String(body.from_number || '').trim();
          const e = raw ? toE164(raw) : null;
          if (raw && !e) return NextResponse.json({ ok: false, reason: 'caller number is not a valid phone number' }, { status: 400 });
          p.from_number = e;
        }
        if (body.booking_slug != null) p.booking_slug = String(body.booking_slug).trim() || 'shailen';
        if (body.voice_id != null) p.voice_id = String(body.voice_id) || null;
        if (body.enabled != null) {
          const on = !!body.enabled;
          const next = { ...cur, ...p };
          if (on && (!next.agent_id || !next.from_number || !retellKey())) {
            return NextResponse.json({ ok: false, reason: 'Set up the agent and the caller number first.' }, { status: 400 });
          }
          p.enabled = on;
        }
        const saved = await saveSettings(db, me.ws, p, me.userId);
        return NextResponse.json({ ok: true, settings: saved });
      }

      case 'sync': {
        if (!retellKey()) return NextResponse.json({ ok: false, reason: 'RETELL_API_KEY is not set in Netlify.' }, { status: 400 });
        let voiceId = String(body.voice_id || cur.voice_id || '');
        if (!voiceId) voiceId = (await indianVoices())[0]?.voice_id || '';
        if (!voiceId) return NextResponse.json({ ok: false, reason: 'Pick a voice first.' }, { status: 400 });

        const llmBody = buildLlm(TOOL_URL);
        let llmId = cur.llm_id;
        if (llmId) {
          try { await retell(`/update-retell-llm/${encodeURIComponent(llmId)}`, { method: 'PATCH', body: llmBody }); }
          catch (e) { if (e instanceof RetellError && e.status >= 500) throw e; llmId = null; }
        }
        if (!llmId) llmId = (await retell<{ llm_id: string }>('/create-retell-llm', { method: 'POST', body: llmBody })).llm_id;

        const agentBody = buildAgent({ llmId, voiceId, webhookUrl: WEBHOOK_URL });
        let agentId = cur.agent_id;
        if (agentId) {
          try { await retell(`/update-agent/${encodeURIComponent(agentId)}`, { method: 'PATCH', body: agentBody }); }
          catch (e) { if (e instanceof RetellError && e.status >= 500) throw e; agentId = null; }
        }
        if (!agentId) agentId = (await retell<{ agent_id: string }>('/create-agent', { method: 'POST', body: agentBody })).agent_id;

        const saved = await saveSettings(db, me.ws, { llm_id: llmId, agent_id: agentId, voice_id: voiceId, agent_synced_at: new Date().toISOString() }, me.userId);
        return NextResponse.json({ ok: true, settings: saved });
      }

      case 'queue': {
        const ids = (Array.isArray(body.lead_ids) ? body.lead_ids : []).map(String).slice(0, 500);
        if (!ids.length) return NextResponse.json({ ok: false, reason: 'no leads' }, { status: 400 });
        const { data: leads } = await db.from('leads').select('id, full_name, phone, workspace_id').in('id', ids).eq('workspace_id', me.ws);
        const rows = [], bad: string[] = [];
        for (const l of leads || []) {
          const e = toE164(l.phone);
          if (!e) { bad.push(l.full_name); continue; }
          rows.push({ workspace_id: me.ws, lead_id: l.id, name: l.full_name, phone_e164: e, attempt: 1, status: 'queued', due_at: new Date().toISOString(), created_by: me.userId });
        }
        let added = 0;
        for (const r of rows) {
          const { error } = await db.from('ai_calls').insert(r);
          if (!error) added += 1;
        }
        return NextResponse.json({ ok: true, added, alreadyWaiting: rows.length - added, badPhone: bad });
      }

      case 'cancel': {
        let q = db.from('ai_calls').update({ status: 'cancelled', error: 'taken off the list', updated_at: new Date().toISOString() })
          .eq('workspace_id', me.ws).eq('status', 'queued');
        if (!body.all) q = q.eq('id', String(body.id || ''));
        const { data } = await q.select('id');
        return NextResponse.json({ ok: true, cancelled: data?.length || 0 });
      }

      case 'test': {
        const phone = toE164(String(body.phone || ''));
        if (!phone) return NextResponse.json({ ok: false, reason: 'Enter a valid phone number.' }, { status: 400 });
        if (!cur.agent_id || !cur.from_number) return NextResponse.json({ ok: false, reason: 'Set up the agent and the caller number first.' }, { status: 400 });
        const { data: row, error } = await db.from('ai_calls').insert({
          workspace_id: me.ws, lead_id: null, name: String(body.name || 'Test call'), phone_e164: phone,
          is_test: true, status: 'queued', created_by: me.userId,
        }).select('id').single();
        if (error || !row) return NextResponse.json({ ok: false, reason: error?.message || 'insert failed' }, { status: 500 });
        const r = await runWorkspace(db, cur, { onlyId: row.id });
        const { data: after } = await db.from('ai_calls').select('status, error').eq('id', row.id).single();
        return NextResponse.json({ ok: after?.status === 'dialing', status: after?.status, reason: after?.error, report: r });
      }

      default:
        return NextResponse.json({ ok: false, reason: 'unknown action' }, { status: 400 });
    }
  } catch (e) {
    return NextResponse.json({ ok: false, reason: e instanceof Error ? e.message : String(e) }, { status: 502 });
  }
}
