// =============================================================================
// AI CALLER · CALL RESULTS — POST /api/ai-calls/webhook   (called by Retell)
// -----------------------------------------------------------------------------
// Retell reports each call three times: started, ended (transcript, duration,
// cost) and analysed (summary, outcome). On the analysed event, once per call:
//   • a note on the lead with the outcome and summary
//   • nobody reached → the next attempt goes on the list for tomorrow
//   • they asked not to be called → WhatsApp call chase stops too
//   • anything the team must do → a follow-up for whoever queued the call
// Signed by Retell with RETELL_API_KEY; anything unsigned is refused.
// =============================================================================
import { NextResponse } from 'next/server';
import { verifyRetell, NOT_REACHED, type RetellCall } from '@/lib/ai-calls/retell';
import { adminDb, addNote, loadSettings, stopWhatsAppChase } from '@/lib/ai-calls/server';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 10;

const OUTCOME_LABEL: Record<string, string> = {
  booked: 'Booked a call', callback_requested: 'Asked for a call back', not_interested: 'Not interested',
  wrong_number: 'Wrong number', needs_human: 'Needs the team', no_conversation: 'No conversation',
  no_answer: 'No answer', other: 'Spoke, no booking',
};

function mmss(s: number | null | undefined): string {
  const n = Math.max(0, Math.round(s || 0));
  return `${Math.floor(n / 60)}m ${String(n % 60).padStart(2, '0')}s`;
}

export async function POST(req: Request) {
  const raw = await req.text();
  if (!verifyRetell(raw, req.headers.get('x-retell-signature'))) {
    return NextResponse.json({ ok: false }, { status: 401 });
  }
  let body: { event?: string; call?: RetellCall };
  try { body = JSON.parse(raw); } catch { return new NextResponse(null, { status: 204 }); }
  const call = body.call;
  const db = adminDb();
  if (!call?.call_id || !db) return new NextResponse(null, { status: 204 });

  const { data: row } = await db.from('ai_calls').select('*').eq('retell_call_id', call.call_id).maybeSingle();
  if (!row) return new NextResponse(null, { status: 204 }); // a dashboard test call: nothing to record
  const now = new Date().toISOString();
  const reason = call.disconnection_reason || null;
  const reached = !(reason && NOT_REACHED.has(reason)) && call.call_status !== 'not_connected';

  if (body.event === 'call_started') {
    await db.from('ai_calls').update({
      status: 'ongoing', started_at: call.start_timestamp ? new Date(call.start_timestamp).toISOString() : now, updated_at: now,
    }).eq('id', row.id).in('status', ['dialing', 'queued']);
    return new NextResponse(null, { status: 204 });
  }

  // ended and analysed both carry the final call facts
  const facts = {
    status: reached ? 'ended' : 'not_connected',
    ended_at: call.end_timestamp ? new Date(call.end_timestamp).toISOString() : now,
    duration_s: call.duration_ms != null ? Math.round(call.duration_ms / 1000) : (call.call_cost?.total_duration_seconds ?? null),
    disconnection_reason: reason,
    transcript: call.transcript ? call.transcript.slice(0, 60000) : row.transcript,
    cost_cents: call.call_cost?.combined_cost ?? row.cost_cents,
    updated_at: now,
  };

  if (body.event !== 'call_analyzed') {
    await db.from('ai_calls').update(facts).eq('id', row.id);
    return new NextResponse(null, { status: 204 });
  }

  // ── analysed: final outcome, then the one-time follow-through ──────────────
  const a = call.call_analysis || {};
  const custom = (a.custom_analysis_data || {}) as Record<string, unknown>;
  const dnc = reason === 'user_requested_dnc';
  let outcome: string = row.outcome || '';
  if (!['booked', 'not_interested', 'wrong_number'].includes(outcome)) {
    if (dnc) outcome = 'not_interested';
    else if (!reached || a.in_voicemail) outcome = 'no_answer';
    else if (outcome !== 'callback_requested') outcome = String(custom.outcome || 'other');
  }
  const summary = (a.call_summary || '').trim() || null;
  await db.from('ai_calls').update({ ...facts, outcome, summary, analysis: { ...a } }).eq('id', row.id);

  // claim the follow-through so a retried webhook never doubles it
  const { data: claimed } = await db.from('ai_calls').update({ processed_at: now })
    .eq('id', row.id).is('processed_at', null).select('id');
  if (!claimed?.length || row.is_test) return new NextResponse(null, { status: 204 });

  const settings = await loadSettings(db, row.workspace_id);
  const who = row.created_by as string | null;
  const label = OUTCOME_LABEL[outcome] || outcome;

  // nobody reached: try again tomorrow, up to max_attempts
  if (outcome === 'no_answer') {
    const more = row.attempt < settings.max_attempts && row.lead_id;
    let queuedNext = false;
    if (more) {
      const { error } = await db.from('ai_calls').insert({
        workspace_id: row.workspace_id, lead_id: row.lead_id, name: row.name, phone_e164: row.phone_e164,
        attempt: row.attempt + 1, status: 'queued', due_at: new Date(Date.now() + 22 * 3600000).toISOString(),
        created_by: row.created_by,
      });
      queuedNext = !error;
    }
    await addNote(db, row.workspace_id, row.lead_id,
      `AI call: no answer (attempt ${row.attempt} of ${settings.max_attempts}${reason ? `, ${reason.replace(/_/g, ' ')}` : ''}).${queuedNext ? ' Trying again tomorrow.' : ''}`, who);
    return new NextResponse(null, { status: 204 });
  }

  const extra: string[] = [];
  if (row.callback_note) extra.push(`Note: ${row.callback_note}`);
  if (custom.objection) extra.push(`Concern: ${String(custom.objection)}`);
  const teamTodo = String(custom.follow_up_for_team || '').trim();
  if (teamTodo) extra.push(`For the team: ${teamTodo}`);
  await addNote(db, row.workspace_id, row.lead_id,
    `AI call (${mmss(facts.duration_s)}): ${label}.${summary ? ` ${summary}` : ''}${extra.length ? `\n${extra.join('\n')}` : ''}`, who);

  if (dnc) {
    await db.from('ai_calls').update({ status: 'cancelled', error: 'asked not to be called', updated_at: now })
      .eq('lead_id', row.lead_id).eq('status', 'queued');
    await stopWhatsAppChase(db, row.workspace_id, row.lead_id, row.phone_e164, 'asked not to be called');
  }

  // something for a person to do → a follow-up for whoever queued the call
  const scheduledCallBack = outcome === 'callback_requested' && /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun)/.test(String(row.callback_note || ''));
  const needsTeam = outcome === 'needs_human' || (outcome === 'callback_requested' && !scheduledCallBack) || !!teamTodo;
  if (needsTeam && row.lead_id && outcome !== 'not_interested' && outcome !== 'wrong_number') {
    const title = `AI call: ${row.name || 'lead'}: ${(teamTodo || row.callback_note || label).slice(0, 120)}`;
    await db.from('follow_ups').insert({
      workspace_id: row.workspace_id, lead_id: row.lead_id, title,
      scheduled_at: new Date(Date.now() + 30 * 60000).toISOString(), channel: 'call', status: 'pending',
      notes: summary, assigned_to: who, created_by: who,
    });
  }
  return new NextResponse(null, { status: 204 });
}
