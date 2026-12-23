// PUBLIC: create a booking — validates the slot, queues the full reminder
// schedule, sends instant confirmation, notifies the team member (push),
// links to an existing lead by email/phone, and logs the activity timeline.
import { NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import webpush from 'web-push';
import { computeSlots, type WorkingHours } from '@/lib/scheduler/slots';
import { loadExternalBusy } from '@/lib/scheduler/external-busy';
import { renderMeetingEmail, type ReminderKind } from '@/lib/email/meeting-emails';
import { randomBytes } from 'crypto';
import { isAssistantRequest, ASSISTANT_STEP_MINUTES, ASSISTANT_OVERLAP_MINUTES } from '@/lib/scheduler/assistant-pass';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const REMINDER_OFFSETS: { kind: ReminderKind; minutes: number }[] = [
  { kind: 'h24', minutes: -24 * 60 },
  { kind: 'h3', minutes: -3 * 60 },
  { kind: 'h1', minutes: -60 },
  { kind: 'm15', minutes: -15 },
  { kind: 'start', minutes: 0 },
  // NOTE: no post-call 'followup' email. Calls are often taken on WhatsApp
  // rather than the Meet link, so a "we missed you" note would be wrong.
];

export async function POST(req: Request, { params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  let body: { startsAt?: string; name?: string; email?: string; phone?: string; tz?: string; note?: string };
  try { body = await req.json(); } catch { return NextResponse.json({ ok: false, reason: 'bad_json' }, { status: 400 }); }
  const name = (body.name || '').trim(), email = (body.email || '').trim().toLowerCase();
  if (!name || !email.includes('@') || !body.startsAt) return NextResponse.json({ ok: false, reason: 'missing_fields' }, { status: 400 });

  const url = process.env.NEXT_PUBLIC_SUPABASE_URL, key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) return NextResponse.json({ ok: false }, { status: 500 });
  const admin = createClient(url, key, { auth: { persistSession: false } });

  const { data: member } = await admin.from('scheduler_members')
    .select('*').eq('slug', slug).maybeSingle();
  if (!member || !member.active) return NextResponse.json({ ok: false, reason: 'not_found' }, { status: 404 });

  // Re-validate the chosen slot is genuinely free (race-safe enough for Phase 1).
  const starts = new Date(body.startsAt);
  if (Number.isNaN(starts.getTime())) return NextResponse.json({ ok: false, reason: 'bad_time' }, { status: 400 });
  // The WhatsApp assistant and the AI caller book at the customer's own time on a 15-minute grid.
  const assistant = isAssistantRequest(req, [slug, starts.toISOString(), email]);
  const ends = new Date(starts.getTime() + member.slot_minutes * 60000);

  // ONE PERSON, ONE CALL (Shailen, 23 Dec 2026: Ekta booked 12:00 and 12:30). Someone who already has
  // an upcoming call here, by email or phone, gets that call MOVED to the new time, never a second one.
  const last10 = (p: string | null | undefined) => { const d = (p || '').replace(/\D/g, ''); return d.length >= 10 ? d.slice(-10) : ''; };
  const phone10 = last10(body.phone);
  type Own = { id: string; starts_at: string; ends_at: string; client_email: string | null; client_phone: string | null; manage_token: string; meet_link: string | null; created_at: string };
  const ownCalls = async (): Promise<Own[]> => {
    const { data, error: ownErr } = await admin.from('meetings')
      .select('id, starts_at, ends_at, client_email, client_phone, manage_token, meet_link, created_at')
      .eq('member_id', member.id).eq('status', 'upcoming').gt('starts_at', new Date().toISOString())
      .order('created_at', { ascending: true }).limit(1000);
    if (ownErr) throw new Error(ownErr.message);
    return ((data || []) as Own[]).filter((m) => (m.client_email || '').trim().toLowerCase() === email || (!!phone10 && last10(m.client_phone) === phone10));
  };
  let own: Own[];
  try { own = await ownCalls(); } catch { return NextResponse.json({ ok: false, reason: 'try_again' }, { status: 500 }); }
  // The same time again (a double click, or a repeat of a booking that landed): it is already booked.
  const same = own.find((m) => new Date(m.starts_at).getTime() === starts.getTime());
  if (same) return NextResponse.json({ ok: true, token: same.manage_token, meetLink: same.meet_link || null });
  const existing = own[0] || null;

  const { data: busyAll } = await admin.from('meetings')
    .select('id, starts_at, ends_at').eq('member_id', member.id).eq('status', 'upcoming')
    .gte('starts_at', new Date(starts.getTime() - 24 * 3600 * 1000).toISOString())
    .lte('starts_at', new Date(starts.getTime() + 24 * 3600 * 1000).toISOString());
  const busyRows = (busyAll || []).filter((b) => !own.some((o) => o.id === b.id));   // their own call is about to move
  // The same settings the booking page used must be re-applied here, or a
  // stale tab could post a slot that is no longer offered — past a day the
  // founder has since blocked, inside the notice window, or over the daily cap.
  const { data: ovRows } = await admin.from('scheduler_date_overrides')
    .select('on_date, windows').eq('member_id', member.id)
    .gte('on_date', new Date(starts.getTime() - 48 * 3600 * 1000).toISOString().slice(0, 10))
    .lte('on_date', new Date(starts.getTime() + 48 * 3600 * 1000).toISOString().slice(0, 10));
  const dateOverrides: Record<string, [string, string][]> = {};
  for (const r of ovRows || []) {
    dateOverrides[String(r.on_date).slice(0, 10)] = (r.windows || []) as [string, string][];
  }

  // meetings held in Taskorra (migration 134): a stale tab can't book over them
  const blocked = await loadExternalBusy(admin, member.id,
    new Date(starts.getTime() - 24 * 3600 * 1000), new Date(starts.getTime() + 24 * 3600 * 1000));

  const horizonMs = (member.max_days_ahead ?? 30) * 24 * 3600 * 1000;
  if (starts.getTime() > Date.now() + horizonMs) {
    return NextResponse.json({ ok: false, reason: 'too_far_ahead' }, { status: 409 });
  }

  const valid = computeSlots({
    tz: member.timezone, workingHours: member.working_hours as WorkingHours,
    slotMinutes: member.slot_minutes, stepMinutes: assistant ? ASSISTANT_STEP_MINUTES : member.slot_step_minutes ?? 30,
    bufferMinutes: assistant ? 0 : member.buffer_minutes,
    fromUtc: new Date(starts.getTime() - 1), toUtc: new Date(starts.getTime() + 1 + member.slot_minutes * 60000),
    busy: (busyRows || []).map((b) => ({ start: new Date(b.starts_at), end: new Date(b.ends_at) })),
    blocked,
    minNoticeMinutes: member.min_notice_minutes ?? 60,
    dateOverrides,
    dailyCap: member.daily_meeting_cap ?? undefined,
    overlapMinutes: assistant ? ASSISTANT_OVERLAP_MINUTES : undefined,
  }).some((s) => s.getTime() === starts.getTime());
  if (!valid) return NextResponse.json({ ok: false, reason: 'slot_taken' }, { status: 409 });

  // Auto-link to an existing lead by email or phone.
  let leadId: string | null = null;
  const { data: byEmail } = await admin.from('leads').select('id').eq('workspace_id', member.workspace_id).ilike('email', email).limit(1);
  if (byEmail && byEmail.length) leadId = byEmail[0].id;
  if (!leadId && body.phone) {
    const { data: byPhone } = await admin.from('leads').select('id').eq('workspace_id', member.workspace_id).eq('phone', body.phone.trim()).limit(1);
    if (byPhone && byPhone.length) leadId = byPhone[0].id;
  }

  const token = existing?.manage_token || randomBytes(18).toString('hex');
  const fields = { starts_at: starts.toISOString(), ends_at: ends.toISOString() };
  const { data: meeting, error } = existing ? await admin.from('meetings')
    .update({ ...fields, ...(body.note ? { notes: body.note } : {}), updated_at: new Date().toISOString() })
    .eq('id', existing.id).eq('status', 'upcoming').select('id, created_at').single()
    : await admin.from('meetings').insert({
    workspace_id: member.workspace_id, member_id: member.id, lead_id: leadId,
    client_name: name, client_email: email, client_phone: body.phone || null,
    client_tz: body.tz || member.timezone,
    ...fields,
    status: 'upcoming', notes: body.note || null,
    meet_link: member.meeting_link || null, manage_token: token,
  }).select('id, created_at').single();
  if (error || !meeting) return NextResponse.json({ ok: false, reason: error?.message }, { status: 500 });

  if (existing) {
    // Old reminders stop; any further calls they hold are cancelled, so only this one is left.
    await admin.from('meeting_reminders').update({ status: 'skipped' }).in('meeting_id', own.map((o) => o.id)).eq('status', 'queued');
    for (const extra of own.slice(1)) {
      await admin.from('meetings').update({ status: 'cancelled', updated_at: new Date().toISOString() }).eq('id', extra.id).eq('status', 'upcoming');
      await admin.from('meeting_activity').insert({ meeting_id: extra.id, workspace_id: member.workspace_id, event: 'cancelled', meta: { by: 'system', reason: 'duplicate: one call per person' } });
    }
  } else {
    // Two requests in the same second both pass the checks above: the first one saved keeps the call.
    const { data: near } = await admin.from('meetings').select('id, starts_at, ends_at, client_email, client_phone, manage_token, meet_link, created_at')
      .eq('member_id', member.id).eq('status', 'upcoming').gt('starts_at', new Date().toISOString()).neq('id', meeting.id).limit(1000);
    const first = ((near || []) as Own[]).filter((m) => m.created_at < meeting.created_at || (m.created_at === meeting.created_at && m.id < meeting.id));
    const mine = first.find((m) => (m.client_email || '').trim().toLowerCase() === email || (!!phone10 && last10(m.client_phone) === phone10));
    const clash = first.find((m) => new Date(m.starts_at) < ends && new Date(m.ends_at) > starts);
    if (mine || clash) {
      await admin.from('meetings').delete().eq('id', meeting.id);
      if (mine && new Date(mine.starts_at).getTime() === starts.getTime()) return NextResponse.json({ ok: true, token: mine.manage_token, meetLink: mine.meet_link || null });
      return NextResponse.json({ ok: false, reason: 'slot_taken' }, { status: 409 });
    }
  }

  // Queue the reminder schedule (skip offsets already in the past).
  const now = Date.now();
  // Which reminders go out is a setting now. An empty list means none — some
  // people want the confirmation only.
  const wanted: string[] = Array.isArray(member.reminder_kinds)
    ? (member.reminder_kinds as string[])
    : ['h24', 'h3', 'h1', 'm15', 'start'];
  const rows = REMINDER_OFFSETS
    .filter((o) => wanted.includes(o.kind))
    .map((o) => ({ meeting_id: meeting.id, workspace_id: member.workspace_id, kind: o.kind, send_at: new Date(starts.getTime() + o.minutes * 60000).toISOString() }))
    .filter((r) => new Date(r.send_at).getTime() > now - 60000);
  if (rows.length) await admin.from('meeting_reminders').insert(rows);

  await admin.from('meeting_activity').insert({
    meeting_id: meeting.id, workspace_id: member.workspace_id,
    event: existing ? 'rescheduled' : 'booked',
    meta: existing ? { by: 'client', from: existing.starts_at, to: starts.toISOString(), reason: 'booked again: moved, one call per person' } : { name, email, starts_at: starts.toISOString(), lead_id: leadId },
  });

  // Instant confirmation email (logged as a reminder row for delivery status).
  try {
    const apiKey = process.env.RESEND_API_KEY, from = process.env.NOTIFY_FROM;
    if (apiKey && from) {
      const mail = renderMeetingEmail({
        kind: 'confirm', clientName: name, memberName: member.display_name, title: member.title || 'Consultation',
        startsAt: starts, endsAt: ends, clientTz: body.tz || member.timezone,
        meetLink: member.meeting_link || null, manageToken: token,
      });
      const res = await fetch('https://api.resend.com/emails', {
        method: 'POST', headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ from, reply_to: process.env.REPLY_TO || 'info@migrizo.com', to: [email], subject: mail.subject, html: mail.html, text: mail.text }),
      });
      await admin.from('meeting_reminders').insert({
        meeting_id: meeting.id, workspace_id: member.workspace_id, kind: 'confirm',
        send_at: new Date().toISOString(), status: res.ok ? 'sent' : 'failed', attempts: 1,
        sent_at: res.ok ? new Date().toISOString() : null, error: res.ok ? null : `resend ${res.status}`,
      });
    }
  } catch { /* confirmation failure never blocks the booking */ }

  // Push-notify the team member on their devices.
  try {
    const pub = process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY, priv = process.env.VAPID_PRIVATE_KEY;
    if (pub && priv) {
      webpush.setVapidDetails(process.env.VAPID_SUBJECT || 'mailto:info@migrizo.com', pub, priv);
      const { data: subs } = await admin.from('push_subscriptions').select('*').eq('user_id', member.user_id);
      const whenLocal = new Intl.DateTimeFormat('en-GB', { timeZone: member.timezone, weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', hour12: true }).format(starts);
      for (const s of subs || []) {
        try {
          await webpush.sendNotification(
            { endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } },
            JSON.stringify({ title: existing ? '📅 Meeting moved' : '📅 New meeting booked', body: `${name} · ${whenLocal}`, url: '/meetings' })
          );
        } catch { /* stale subscription */ }
      }
    }
  } catch { /* non-blocking */ }

  return NextResponse.json({ ok: true, token, meetLink: member.meeting_link || null });
}
