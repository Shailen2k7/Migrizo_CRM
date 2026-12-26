// PUBLIC (token-secured): fetch, reschedule, or cancel a meeting.
// The token comes from the confirmation/reminder emails — one click.
import { NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { computeSlots, type WorkingHours } from '@/lib/scheduler/slots';
import { loadExternalBusy } from '@/lib/scheduler/external-busy';
import { isAssistantRequest, ASSISTANT_STEP_MINUTES, ASSISTANT_OVERLAP_MINUTES } from '@/lib/scheduler/assistant-pass';
import { renderMeetingEmail, renderNoProfileCancel, renderStaffCancel } from '@/lib/email/meeting-emails';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function admin() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL, key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) return null;
  return createClient(url, key, { auth: { persistSession: false } });
}

const SITE = 'https://crm.migrizo.com';

/** One email to the customer. True when Resend took it; a failed email never undoes the change. */
async function sendMail(to: string | null, mail: { subject: string; html: string; text: string }): Promise<boolean> {
  const apiKey = process.env.RESEND_API_KEY, from = process.env.NOTIFY_FROM;
  if (!to || !apiKey || !from) return false;
  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST', headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from, reply_to: process.env.REPLY_TO || 'info@migrizo.com', to: [to], subject: mail.subject, html: mail.html, text: mail.text }),
      signal: AbortSignal.timeout(6000),
    });
    return res.ok;
  } catch { return false; }
}

async function loadByToken(db: NonNullable<ReturnType<typeof admin>>, token: string) {
  const { data: m } = await db.from('meetings').select('*').eq('manage_token', token).maybeSingle();
  if (!m) return null;
  const { data: member } = await db.from('scheduler_members').select('*').eq('id', m.member_id).single();
  return { m, member };
}

export async function GET(req: Request) {
  const db = admin(); if (!db) return NextResponse.json({ ok: false }, { status: 500 });
  const token = new URL(req.url).searchParams.get('token') || '';
  const loaded = await loadByToken(db, token);
  if (!loaded) return NextResponse.json({ ok: false, reason: 'not_found' }, { status: 404 });
  const { m, member } = loaded;
  return NextResponse.json({
    ok: true,
    meeting: {
      title: member.title, memberName: member.display_name, slug: member.slug,
      startsAt: m.starts_at, endsAt: m.ends_at, status: m.status,
      clientName: m.client_name, clientTz: m.client_tz, meetLink: m.meet_link,
    },
  });
}

export async function POST(req: Request) {
  const db = admin(); if (!db) return NextResponse.json({ ok: false }, { status: 500 });
  // by: 'staff' = Shailen's team did it, from Taskorra, this CRM or the WhatsApp chat (26 Dec 2026). The
  // customer is then told by email here, and on WhatsApp by the chat app when their chat is open.
  let body: { token?: string; action?: 'cancel' | 'reschedule' | 'moved_notice'; newStartsAt?: string; reason?: string; by?: 'staff'; offer?: boolean };
  try { body = await req.json(); } catch { return NextResponse.json({ ok: false, reason: 'bad_json' }, { status: 400 }); }
  const loaded = await loadByToken(db, body.token || '');
  if (!loaded) return NextResponse.json({ ok: false, reason: 'not_found' }, { status: 404 });
  const { m, member } = loaded;
  if (m.status !== 'upcoming') return NextResponse.json({ ok: false, reason: 'not_upcoming' }, { status: 400 });

  const staff = body.by === 'staff';

  if (staff && body.action === 'cancel') {
    const offer = body.offer === true;
    // Only one of two quick clicks may cancel, so the customer never gets two emails.
    const { data: hit, error } = await db.from('meetings').update({ status: 'cancelled', updated_at: new Date().toISOString() }).eq('id', m.id).eq('status', 'upcoming').select('id');
    if (error) return NextResponse.json({ ok: false, reason: 'not_saved' }, { status: 500 });
    if (!hit?.length) return NextResponse.json({ ok: false, reason: 'not_upcoming' }, { status: 400 });
    await db.from('meeting_reminders').update({ status: 'skipped' }).eq('meeting_id', m.id).eq('status', 'queued');
    const emailed = await sendMail(m.client_email, renderStaffCancel({
      clientName: m.client_name || 'there', memberName: member?.display_name || 'Migrizo', startsAt: new Date(m.starts_at),
      clientTz: m.client_tz || member?.timezone, bookUrl: offer && member?.slug ? `${SITE}/book/${member.slug}` : null,
    }));
    await db.from('meeting_activity').insert({ meeting_id: m.id, workspace_id: m.workspace_id, event: 'cancelled', meta: { by: 'staff', offer, at: m.starts_at, emailed } });
    return NextResponse.json({ ok: true, emailed });
  }

  // The CRM's own edit form saved a new time: only the email is still to go.
  if (staff && body.action === 'moved_notice') {
    if (new Date(m.starts_at).getTime() < Date.now()) return NextResponse.json({ ok: true, emailed: false });
    const emailed = await sendMail(m.client_email, renderMeetingEmail({
      kind: 'confirm', moved: true, clientName: m.client_name, memberName: member.display_name, title: member.title || 'Consultation',
      startsAt: new Date(m.starts_at), endsAt: new Date(m.ends_at), clientTz: m.client_tz || member.timezone, meetLink: m.meet_link, manageToken: m.manage_token,
    }));
    return NextResponse.json({ ok: true, emailed });
  }

  if (body.action === 'cancel') {
    // Charlotte (the call screener) signs her cancels: the customer is told by email as well as on WhatsApp.
    const screener = isAssistantRequest(req, ['cancel', body.token || '']);
    await db.from('meetings').update({ status: 'cancelled', updated_at: new Date().toISOString() }).eq('id', m.id);
    await db.from('meeting_reminders').update({ status: 'skipped' }).eq('meeting_id', m.id).eq('status', 'queued');
    await db.from('meeting_activity').insert({ meeting_id: m.id, workspace_id: m.workspace_id, event: 'cancelled', meta: screener ? { by: 'screener', reason: (body.reason || '').slice(0, 300) } : { by: 'client' } });
    if (screener && m.client_email) {
      let emailed = false;
      try {
        const apiKey = process.env.RESEND_API_KEY, from = process.env.NOTIFY_FROM;
        if (apiKey && from) {
          const mail = renderNoProfileCancel({ clientName: m.client_name || 'there', startsAt: new Date(m.starts_at), clientTz: m.client_tz || member.timezone });
          const res = await fetch('https://api.resend.com/emails', {
            method: 'POST', headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ from, reply_to: process.env.REPLY_TO || 'info@migrizo.com', to: [m.client_email], subject: mail.subject, html: mail.html, text: mail.text }),
            signal: AbortSignal.timeout(6000),
          });
          emailed = res.ok;
        }
      } catch { /* the call is cancelled either way */ }
      return NextResponse.json({ ok: true, emailed });
    }
    return NextResponse.json({ ok: true });
  }

  if (body.action === 'reschedule' && body.newStartsAt) {
    const starts = new Date(body.newStartsAt);
    if (Number.isNaN(starts.getTime())) return NextResponse.json({ ok: false, reason: 'bad_time' }, { status: 400 });
    // The WhatsApp assistant moves calls to the customer's own time on a 15-minute grid.
    const assistant = isAssistantRequest(req, ['reschedule', body.token || '', starts.toISOString()]);
    const ends = new Date(starts.getTime() + member.slot_minutes * 60000);
    // validate new slot (excluding this meeting itself from busy)
    const { data: busyRows } = await db.from('meetings')
      .select('id, starts_at, ends_at').eq('member_id', member.id).eq('status', 'upcoming').neq('id', m.id)
      .gte('starts_at', new Date(starts.getTime() - 24 * 3600 * 1000).toISOString())
      .lte('starts_at', new Date(starts.getTime() + 24 * 3600 * 1000).toISOString());
    // meetings held in Taskorra (migration 134): a client can't move onto them
    const blocked = await loadExternalBusy(db, member.id,
      new Date(starts.getTime() - 24 * 3600 * 1000), new Date(starts.getTime() + 24 * 3600 * 1000));
    const valid = computeSlots({
      tz: member.timezone, workingHours: member.working_hours as WorkingHours,
      slotMinutes: member.slot_minutes, stepMinutes: assistant ? ASSISTANT_STEP_MINUTES : member.slot_step_minutes ?? 30,
      bufferMinutes: assistant ? 0 : member.buffer_minutes,
      fromUtc: new Date(starts.getTime() - 1), toUtc: new Date(starts.getTime() + 1 + member.slot_minutes * 60000),
      busy: (busyRows || []).map((b) => ({ start: new Date(b.starts_at), end: new Date(b.ends_at) })),
      blocked,
      overlapMinutes: assistant ? ASSISTANT_OVERLAP_MINUTES : undefined,
    }).some((s) => s.getTime() === starts.getTime());
    if (!valid) return NextResponse.json({ ok: false, reason: 'slot_taken' }, { status: 409 });

    await db.from('meetings').update({ starts_at: starts.toISOString(), ends_at: ends.toISOString(), updated_at: new Date().toISOString() }).eq('id', m.id);
    // re-queue reminders for the new time
    await db.from('meeting_reminders').update({ status: 'skipped' }).eq('meeting_id', m.id).eq('status', 'queued');
    const OFF: { kind: 'h24' | 'h3' | 'h1' | 'm15' | 'start'; minutes: number }[] = [
      { kind: 'h24', minutes: -1440 }, { kind: 'h3', minutes: -180 }, { kind: 'h1', minutes: -60 },
      { kind: 'm15', minutes: -15 }, { kind: 'start', minutes: 0 },
      // no post-call 'followup' email — see booking/create route.
    ];
    const now = Date.now();
    const rows = OFF.map((o) => ({ meeting_id: m.id, workspace_id: m.workspace_id, kind: o.kind, send_at: new Date(starts.getTime() + o.minutes * 60000).toISOString() }))
      .filter((r) => new Date(r.send_at).getTime() > now - 60000);
    if (rows.length) await db.from('meeting_reminders').insert(rows);
    await db.from('meeting_activity').insert({ meeting_id: m.id, workspace_id: m.workspace_id, event: 'rescheduled', meta: { by: staff ? 'staff' : 'client', to: starts.toISOString() } });

    // send a fresh confirmation for the new time
    try {
      const apiKey = process.env.RESEND_API_KEY, from = process.env.NOTIFY_FROM;
      if (apiKey && from) {
        const mail = renderMeetingEmail({
          kind: 'confirm', moved: staff, clientName: m.client_name, memberName: member.display_name, title: member.title || 'Consultation',
          startsAt: starts, endsAt: ends, clientTz: m.client_tz || member.timezone,
          meetLink: m.meet_link, manageToken: m.manage_token,
        });
        await fetch('https://api.resend.com/emails', {
          method: 'POST', headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ from, reply_to: process.env.REPLY_TO || 'info@migrizo.com', to: [m.client_email], subject: mail.subject, html: mail.html, text: mail.text }),
        });
      }
    } catch { /* non-blocking */ }
    return NextResponse.json({ ok: true });
  }

  return NextResponse.json({ ok: false, reason: 'bad_action' }, { status: 400 });
}
