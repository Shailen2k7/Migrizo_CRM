// =============================================================================
// AI CALLER · LIVE TOOLS — POST /api/ai-calls/tool?name=<tool>   (called by Bolna mid-call)
// -----------------------------------------------------------------------------
// While on the phone the AI can: check Shailen's free times, book a call, ask
// for a call back, or record that the person is not interested.
//
// Every request must carry our Bearer token (derived from BOLNA_API_KEY, set on
// the tools by "Update agent"); anything else is refused. The body is the
// tool's parameters, including ai_call_id (filled from the call's variables).
// Replies are short plain text the AI reads and turns into speech.
//
// TEST MODE: a call that isn't one of our queued calls (a test from Bolna's
// dashboard, or a "Test call" from the AI Calls page) can check the calendar
// but never books, never writes notes, never stops anyone's chase. Its replies
// read exactly like the real ones, so a test sounds like a real call.
// =============================================================================
import { NextResponse } from 'next/server';
import { verifyToolAuth } from '@/lib/ai-calls/bolna';
import { adminDb, addNote, loadSettings, stopWhatsAppChase, firstName, DEFAULT_SETTINGS } from '@/lib/ai-calls/server';
import {
  loadMember, freeStarts, describeFree, parseLocal, dayRange, bookSigned, sayWhen, rangesForDay,
} from '@/lib/ai-calls/calendar';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 20;

const say = (text: string) => new NextResponse(text, { status: 200, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });

interface CallRow {
  id: string; workspace_id: string; lead_id: string | null; name: string | null; phone_e164: string;
  is_test: boolean; status: string; created_by: string | null; meeting_id: string | null; callback_note: string | null;
}

// A person takes a moment to look at a calendar. The calendar answers in a
// fraction of a second, so these replies are held back a little (after the
// "let me check" line) instead of arriving instantly.
/** Keeps any "For Shailen: …" notes from earlier in the call when the main note changes. */
function keepNotes(main: string, prev: unknown): string {
  const notes = String(prev || '').split(' | ').filter((x) => x.startsWith('For Shailen:'));
  return [main, ...notes].join(' | ').slice(0, 900);
}

const THINK_MS: Record<string, number> = { check_availability: 1800, book_call: 1500 };

export async function POST(req: Request) {
  const t0 = Date.now();
  const raw = await req.text();
  const toolName = new URL(req.url).searchParams.get('name') || '';
  const res = await handle(req, raw, toolName);
  const left = (THINK_MS[toolName] || 0) - (Date.now() - t0);
  if (res.status === 200 && left > 0) await new Promise((r) => setTimeout(r, left));
  return res;
}

async function handle(req: Request, raw: string, name: string): Promise<Response> {
  if (!verifyToolAuth(req.headers.get('authorization'))) {
    return NextResponse.json({ ok: false }, { status: 401 });
  }
  let body: Record<string, unknown> = {};
  try { body = raw ? JSON.parse(raw) : {}; } catch { return say('Sorry, something went wrong on our side.'); }
  // parameters arrive as strings; an unset one may come through as "None", "null" or an unfilled {{…}}
  const args: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(body)) {
    const t = v == null ? '' : String(v).trim();
    args[k] = /^(none|null|undefined)$/i.test(t) || /^\{\{.*\}\}$/.test(t) ? '' : t;
  }

  const db = adminDb();
  if (!db) return say('The calendar is not reachable right now. Tell them the team will WhatsApp them to fix a time.');

  // Which of our calls is this? None → test mode.
  let row: CallRow | null = null;
  const aiCallId = /^[0-9a-f-]{36}$/i.test(args.ai_call_id || '') ? args.ai_call_id! : null;
  if (aiCallId) {
    const { data } = await db.from('ai_calls').select('id, workspace_id, lead_id, name, phone_e164, is_test, status, created_by, meeting_id, callback_note')
      .eq('id', aiCallId).maybeSingle();
    row = (data as CallRow) || null;
  }
  const test = !row || row.is_test;

  // Workspace: the call's own; for a test from Bolna's dashboard, the one with
  // settings, or failing that the default booking calendar's.
  let ws = row?.workspace_id || null;
  if (!ws) {
    const { data } = await db.from('ai_call_settings').select('workspace_id').limit(1).maybeSingle();
    ws = (data?.workspace_id as string) || (await loadMember(db, DEFAULT_SETTINGS.booking_slug))?.workspace_id || null;
  }
  if (!ws) return say('The calendar is not set up yet. Tell them the team will WhatsApp them to fix a time.');
  const settings = await loadSettings(db, ws);
  const member = await loadMember(db, settings.booking_slug);
  if (!member) return say("Shailen's calendar is not available right now. Tell them the team will WhatsApp them to fix a time.");
  const tz = member.timezone;

  try {
    switch (name) {
      case 'check_availability': {
        const date = (args.date || '').trim();
        if (date) {
          const r = dayRange(tz, date);
          if (!r) return say('Please give the date as YYYY-MM-DD.');
          const starts = await freeStarts(db, member, r.from, r.to);
          if (starts.length) return say(`Free times on ${describeFree(tz, starts, 1)[0]}. Calls last 30 minutes. Times are India time.`);
          const next = await freeStarts(db, member, r.to, new Date(r.to.getTime() + 7 * 86400000));
          const alt = describeFree(tz, next, 2);
          return say(`No free time that day.${alt.length ? ` Next free: ${alt.join('; ')}.` : ''} Times are India time.`);
        }
        const now = new Date();
        const starts = await freeStarts(db, member, now, new Date(now.getTime() + 7 * 86400000));
        const lines = describeFree(tz, starts, 3);
        return say(lines.length ? `Free times (India time, calls last 30 minutes): ${lines.join('; ')}.` : 'No free times in the next week. Offer to have the team WhatsApp them.');
      }

      case 'book_call': {
        const when = parseLocal(tz, args.start_time || '');
        if (!when) return say('I need the time as YYYY-MM-DD HH:MM in India time.');
        // Is it free under the assistant rules?
        const dayStart = new Date(when.getTime() - 12 * 3600000), dayEnd = new Date(when.getTime() + 12 * 3600000);
        const free = await freeStarts(db, member, dayStart, dayEnd);
        if (!free.some((s) => s.getTime() === when.getTime())) {
          const near = free.filter((s) => Math.abs(s.getTime() - when.getTime()) <= 6 * 3600000)
            .sort((a, b) => Math.abs(a.getTime() - when.getTime()) - Math.abs(b.getTime() - when.getTime()))
            .slice(0, 2).sort((a, b) => a.getTime() - b.getTime());
          return say(`That time is not free. ${near.length ? `Nearest free times: ${near.map((d) => sayWhen(tz, d)).join(' or ')}.` : 'Ask for another day.'}`);
        }
        // test: answer exactly like a real booking, so the test call sounds like the real thing
        if (test) return say(`Booked: ${sayWhen(tz, when)}, India time, with Shailen. A confirmation email with the meeting link is on its way to them.`);
        if (row!.meeting_id) return say('A call is already booked on this phone call. Do not book another.');

        const { data: lead } = row!.lead_id
          ? await db.from('leads').select('id, full_name, email, phone').eq('id', row!.lead_id).maybeSingle()
          : { data: null };
        const email = String(lead?.email || '').trim();
        if (!email.includes('@')) {
          await db.from('ai_calls').update({ outcome: 'callback_requested', callback_note: `Wanted ${sayWhen(tz, when)} but no email on file`, updated_at: new Date().toISOString() }).eq('id', row!.id);
          return say(`I can't book it automatically because there is no email on file. Tell them the team will confirm ${sayWhen(tz, when)} on WhatsApp shortly.`);
        }
        const fullName = String(lead?.full_name || row!.name || firstName(row!.name));
        const res = await bookSigned({
          slug: member.slug, startsAt: when, name: fullName, email, phone: row!.phone_e164, tz, note: 'Booked by the AI caller',
        });
        if (!res.ok) {
          if (res.reason === 'slot_taken') {
            const again = await freeStarts(db, member, dayStart, dayEnd);
            return say(`That time was just taken. Free that day: ${rangesForDay(tz, again) || 'nothing else'}.`);
          }
          return say('The booking did not go through. Tell them the team will WhatsApp them to confirm the time.');
        }
        const { data: mtg } = await db.from('meetings').select('id').eq('manage_token', res.token).maybeSingle();
        await db.from('ai_calls').update({ meeting_id: mtg?.id || null, outcome: 'booked', updated_at: new Date().toISOString() }).eq('id', row!.id);
        return say(`Booked: ${sayWhen(tz, when)}, India time, with Shailen. A confirmation email with the meeting link is going to ${email.replace(/(^.).*(@.*$)/, '$1…$2')}.`);
      }

      case 'request_callback': {
        const note = String(args.note || '').slice(0, 300);
        const when = args.callback_time ? parseLocal(tz, args.callback_time) : null;
        if (test) return say(when ? `Noted. We will call back on ${sayWhen(tz, when)}.` : 'Noted. The team will follow up with them.');
        await db.from('ai_calls').update({
          outcome: 'callback_requested', callback_note: keepNotes(when ? `${sayWhen(tz, when)}: ${note}` : note, row!.callback_note), updated_at: new Date().toISOString(),
        }).eq('id', row!.id);
        // A real time within the next week → put a call back on the list for then.
        if (when && when.getTime() > Date.now() + 10 * 60000 && when.getTime() < Date.now() + 7 * 86400000 && row!.lead_id) {
          await db.from('ai_calls').insert({
            workspace_id: row!.workspace_id, lead_id: row!.lead_id, name: row!.name, phone_e164: row!.phone_e164,
            attempt: 1, status: 'queued', due_at: when.toISOString(), created_by: row!.created_by,
            callback_note: `They asked for this call back: ${note}`,
          });
          return say(`Noted. We will call back on ${sayWhen(tz, when)}.`);
        }
        return say('Noted. The team will follow up with them.');
      }

      case 'save_profile': {
        // A profile call (no CV yet): what they said about their work goes into the call's notes
        // (and so the CRM note after the call), where Oliver and Shailen read it.
        const part = (k: string, label: string) => { const v = String(args[k] || '').replace(/\s+/g, ' ').trim().slice(0, 120); return v ? `${label} ${v}` : ''; };
        const profile = [part('field_and_role', ''), part('years', 'years:'), part('qualification', 'qualification:'), part('highlights', 'highlights:')].filter(Boolean).join('; ').trim();
        if (!profile) return say('Noted.');
        if (test) return say('Profile noted.');
        const prev = String(row!.callback_note || '').split(' | ').filter((x) => !x.startsWith('For Shailen: Profile -'));
        const merged = [`For Shailen: Profile - ${profile}`, ...prev.filter(Boolean)].join(' | ');
        await db.from('ai_calls').update({ callback_note: merged.slice(0, 900), updated_at: new Date().toISOString() }).eq('id', row!.id);
        return say('Profile noted.');
      }

      case 'note_for_shailen': {
        const note = String(args.note || '').replace(/\s+/g, ' ').trim().slice(0, 300);
        if (!note) return say('Noted.');
        if (test) return say('Noted for Shailen.');
        const prev = String(row!.callback_note || '');
        const merged = prev ? `${prev} | For Shailen: ${note}` : `For Shailen: ${note}`;
        await db.from('ai_calls').update({ callback_note: merged.slice(0, 900), updated_at: new Date().toISOString() }).eq('id', row!.id);
        return say('Noted for Shailen.');
      }

      case 'mark_not_interested': {
        const reason = String(args.reason || 'not interested').slice(0, 200);
        if (test) return say('Noted. No more follow-ups.');
        await db.from('ai_calls').update({
          outcome: /wrong/i.test(reason) ? 'wrong_number' : 'not_interested', callback_note: keepNotes(reason, row!.callback_note), updated_at: new Date().toISOString(),
        }).eq('id', row!.id);
        // Cancel anything else queued for them, and stop the WhatsApp call chase.
        if (row!.lead_id) {
          await db.from('ai_calls').update({ status: 'cancelled', error: 'declined on an earlier call', updated_at: new Date().toISOString() })
            .eq('lead_id', row!.lead_id).eq('status', 'queued');
        }
        if (!/wrong/i.test(reason)) await stopWhatsAppChase(db, row!.workspace_id, row!.lead_id, row!.phone_e164, reason);
        else await addNote(db, row!.workspace_id, row!.lead_id, `AI call: wrong number (${row!.phone_e164}).`, row!.created_by);
        return say('Noted. No more follow-ups.');
      }

      default:
        return say('Unknown action.');
    }
  } catch (e) {
    console.error('[ai-calls/tool]', name, e);
    return say('Something went wrong on our side. Tell them the team will WhatsApp them to fix a time.');
  }
}
