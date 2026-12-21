// =============================================================================
// AI CALLER · CALL RESULTS — POST /api/ai-calls/webhook   (called by Bolna)
// -----------------------------------------------------------------------------
// Bolna posts the call (an "execution") several times as it progresses. Bolna
// does not sign these, so the body is only used for its id: the CRM re-reads
// the call from Bolna's API with our key and records only what Bolna says.
//
// While the call is live → marked ongoing. Once it is final, once per call:
//   • a note on the lead with the outcome and summary
//   • nobody reached → the next attempt goes on the list for tomorrow
//   • they asked not to be called → WhatsApp call chase stops too
//   • anything the team must do → a follow-up for whoever queued the call
// =============================================================================
import { NextResponse } from 'next/server';
import { bolna, bolnaKey, TERMINAL, NOT_REACHED, SETUP_PROBLEM, userSpoke, type BolnaExecution } from '@/lib/ai-calls/bolna';
import { adminDb, addNote, loadSettings, stopWhatsAppChase } from '@/lib/ai-calls/server';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 15;

const OUTCOME_LABEL: Record<string, string> = {
  booked: 'Booked a call', callback_requested: 'Asked for a call back', not_interested: 'Not interested',
  wrong_number: 'Wrong number', needs_human: 'Needs the team', no_conversation: 'No conversation',
  no_answer: 'No answer', other: 'Spoke, no booking',
};

const done = () => new NextResponse(null, { status: 204 });

function mmss(s: number | null | undefined): string {
  const n = Math.max(0, Math.round(s || 0));
  return `${Math.floor(n / 60)}m ${String(n % 60).padStart(2, '0')}s`;
}

export async function POST(req: Request) {
  let id = '';
  try {
    const b = await req.json();
    id = String(b?.id || b?.execution_id || '');
  } catch { return done(); }
  if (!/^[0-9a-f-]{20,40}$/i.test(id) || !bolnaKey()) return done();
  const db = adminDb();
  if (!db) return done();

  const { data: row } = await db.from('ai_calls').select('*').eq('retell_call_id', id).maybeSingle();
  if (!row) return done(); // not one of ours (a dashboard test): nothing to record

  // the truth comes from Bolna's API, never from the posted body
  let ex: BolnaExecution;
  try { ex = await bolna<BolnaExecution>(`/executions/${encodeURIComponent(id)}`, { timeoutMs: 8000 }); }
  catch { return NextResponse.json({ ok: false }, { status: 502 }); } // Bolna retries
  const now = new Date().toISOString();
  const status = String(ex.status || '');

  if (!TERMINAL.has(status)) {
    if (['in-progress', 'call-disconnected'].includes(status)) {
      await db.from('ai_calls').update({ status: 'ongoing', started_at: row.started_at || ex.initiated_at || now, updated_at: now })
        .eq('id', row.id).in('status', ['dialing', 'queued']);
    }
    return done();
  }

  // ── final: facts, outcome, then the one-time follow-through ─────────────────
  const reason = ex.termination_reason || ex.telephony_data?.hangup_reason || status;
  const spoke = userSpoke(ex.transcript);
  const talked = (ex.conversation_duration || 0) > 0;
  const reached = talked && !NOT_REACHED.has(reason) && !ex.answered_by_voice_mail;
  const facts = {
    status: reached ? 'ended' : 'not_connected',
    ended_at: ex.updated_at || now,
    duration_s: Math.round(ex.conversation_duration ?? ex.telephony_data?.duration ?? 0) || null,
    disconnection_reason: reason,
    transcript: ex.transcript ? ex.transcript.slice(0, 60000) : row.transcript,
    cost_cents: ex.total_cost ?? row.cost_cents,
    error: SETUP_PROBLEM.has(reason) ? (ex.error_message || reason).slice(0, 300) : row.error,
    updated_at: now,
  };

  let outcome: string = row.outcome || '';
  if (!['booked', 'not_interested', 'wrong_number', 'callback_requested'].includes(outcome)) {
    if (!reached) outcome = SETUP_PROBLEM.has(reason) ? 'other' : 'no_answer';
    else if (!spoke) outcome = 'no_conversation';
    else outcome = 'other';
  }
  const summary = (ex.summary || '').trim() || null;
  await db.from('ai_calls').update({
    ...facts, outcome, summary,
    analysis: { status, termination_reason: reason, hangup_by: ex.telephony_data?.hangup_by || null },
  }).eq('id', row.id);

  // claim the follow-through so a repeated webhook never doubles it
  const { data: claimed } = await db.from('ai_calls').update({ processed_at: now })
    .eq('id', row.id).is('processed_at', null).select('id');
  if (!claimed?.length || row.is_test) return done();

  const settings = await loadSettings(db, row.workspace_id);
  const who = row.created_by as string | null;
  const label = OUTCOME_LABEL[outcome] || outcome;

  // an account problem (no credit, caller ID refused…): note it, don't burn an attempt
  if (SETUP_PROBLEM.has(reason)) {
    await addNote(db, row.workspace_id, row.lead_id, `AI call could not be made: ${reason.replace(/_/g, ' ')}. It will not be retried automatically.`, who);
    return done();
  }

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
      `AI call: no answer (attempt ${row.attempt} of ${settings.max_attempts}, ${reason.replace(/_/g, ' ')}).${queuedNext ? ' Trying again tomorrow.' : ''}`, who);
    return done();
  }

  const extra: string[] = [];
  if (row.callback_note) extra.push(`Note: ${row.callback_note}`);
  await addNote(db, row.workspace_id, row.lead_id,
    `AI call (${mmss(facts.duration_s)}): ${label}.${summary ? ` ${summary}` : ''}${extra.length ? `\n${extra.join('\n')}` : ''}`, who);

  // asked not to be called → nothing else queued, and no WhatsApp chase either
  if (outcome === 'not_interested' && /do not call|don't call|dnc/i.test(String(row.callback_note || ''))) {
    await db.from('ai_calls').update({ status: 'cancelled', error: 'asked not to be called', updated_at: now })
      .eq('lead_id', row.lead_id).eq('status', 'queued');
    await stopWhatsAppChase(db, row.workspace_id, row.lead_id, row.phone_e164, 'asked not to be called');
  }

  // something for a person to do → a follow-up for whoever queued the call
  const scheduledCallBack = outcome === 'callback_requested' && /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun)/.test(String(row.callback_note || ''));
  // A profile call queued by Oliver (no CV yet, 21 Dec 2026): Oliver reads the call and decides the next step himself.
  const oliverProfileCall = !row.created_by && /For Shailen: Profile -/.test(String(row.callback_note || ''));
  const needsTeam = !oliverProfileCall && ((outcome === 'callback_requested' && !scheduledCallBack) || (outcome === 'other' && spoke));
  if (needsTeam && row.lead_id) {
    const title = `AI call: ${row.name || 'lead'}: ${(row.callback_note || 'spoke but did not book, review the call').slice(0, 120)}`;
    await db.from('follow_ups').insert({
      workspace_id: row.workspace_id, lead_id: row.lead_id, title,
      scheduled_at: new Date(Date.now() + 30 * 60000).toISOString(), channel: 'call', status: 'pending',
      notes: summary, assigned_to: who, created_by: who,
    });
  }
  return done();
}
