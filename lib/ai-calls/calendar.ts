// =============================================================================
// AI CALLER · CALENDAR — free times and booking, with the assistant's rules.
// -----------------------------------------------------------------------------
// Same rules as the WhatsApp assistant (Shailen, 4 Dec 2026): a 15-minute grid,
// and a call may run up to 15 minutes into ONE other call. Bookings go through
// the normal booking endpoint, signed, so a call booked by phone is an ordinary
// CRM meeting: same confirmation email, same reminders, same calendar.
// =============================================================================
import type { SupabaseClient } from '@supabase/supabase-js';
import { computeSlots, zonedToUtc, localDateKey, type WorkingHours } from '@/lib/scheduler/slots';
import { loadExternalBusy } from '@/lib/scheduler/external-busy';
import { assistantSignature, ASSISTANT_STEP_MINUTES, ASSISTANT_OVERLAP_MINUTES } from '@/lib/scheduler/assistant-pass';

export const CRM_BASE = 'https://crm.migrizo.com';

export interface Member {
  id: string; workspace_id: string; slug: string; display_name: string; timezone: string;
  slot_minutes: number; working_hours: WorkingHours; min_notice_minutes: number | null;
  max_days_ahead: number | null; daily_meeting_cap: number | null; active: boolean;
}

export async function loadMember(db: SupabaseClient, slug: string): Promise<Member | null> {
  const { data } = await db.from('scheduler_members').select('*').eq('slug', slug).maybeSingle();
  return data && data.active ? (data as Member) : null;
}

/** Every bookable start between now and `days` days ahead, assistant rules. */
export async function freeStarts(db: SupabaseClient, member: Member, fromUtc: Date, toUtc: Date): Promise<Date[]> {
  const pad = 24 * 3600 * 1000;
  const [{ data: busyRows }, { data: ovRows }, blocked] = await Promise.all([
    db.from('meetings').select('starts_at, ends_at').eq('member_id', member.id).eq('status', 'upcoming')
      .gte('starts_at', new Date(fromUtc.getTime() - pad).toISOString())
      .lte('starts_at', new Date(toUtc.getTime() + pad).toISOString()),
    db.from('scheduler_date_overrides').select('on_date, windows').eq('member_id', member.id)
      .gte('on_date', new Date(fromUtc.getTime() - 2 * pad).toISOString().slice(0, 10))
      .lte('on_date', new Date(toUtc.getTime() + 2 * pad).toISOString().slice(0, 10)),
    loadExternalBusy(db, member.id, new Date(fromUtc.getTime() - pad), new Date(toUtc.getTime() + pad)),
  ]);
  const dateOverrides: Record<string, [string, string][]> = {};
  for (const r of ovRows || []) dateOverrides[String(r.on_date).slice(0, 10)] = (r.windows || []) as [string, string][];
  const horizon = Date.now() + (member.max_days_ahead ?? 30) * pad;
  return computeSlots({
    tz: member.timezone, workingHours: member.working_hours,
    slotMinutes: member.slot_minutes, stepMinutes: ASSISTANT_STEP_MINUTES, bufferMinutes: 0,
    fromUtc, toUtc: new Date(Math.min(toUtc.getTime(), horizon)),
    busy: (busyRows || []).map((b) => ({ start: new Date(b.starts_at), end: new Date(b.ends_at) })),
    blocked,
    minNoticeMinutes: member.min_notice_minutes ?? 60,
    dateOverrides,
    dailyCap: member.daily_meeting_cap ?? undefined,
    overlapMinutes: ASSISTANT_OVERLAP_MINUTES,
  });
}

const timeFmt = (tz: string) => new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', minute: '2-digit', hour12: true });
const dayFmt = (tz: string) => new Intl.DateTimeFormat('en-GB', { timeZone: tz, weekday: 'long', day: 'numeric', month: 'long' });

export function sayTime(tz: string, d: Date): string { return timeFmt(tz).format(d); }
export function sayDay(tz: string, d: Date): string { return dayFmt(tz).format(d); }
export function sayWhen(tz: string, d: Date): string { return `${sayDay(tz, d)} at ${sayTime(tz, d)}`; }

/** "11:00 AM to 1:15 PM, 3:30 PM to 5:00 PM" — runs of back-to-back starts. */
export function rangesForDay(tz: string, starts: Date[]): string {
  const parts: string[] = [];
  let runStart: Date | null = null, prev: Date | null = null;
  for (const d of starts) {
    if (prev && d.getTime() - prev.getTime() === ASSISTANT_STEP_MINUTES * 60000) { prev = d; continue; }
    if (runStart && prev) parts.push(runStart.getTime() === prev.getTime() ? sayTime(tz, runStart) : `${sayTime(tz, runStart)} to ${sayTime(tz, prev)}`);
    runStart = d; prev = d;
  }
  if (runStart && prev) parts.push(runStart.getTime() === prev.getTime() ? sayTime(tz, runStart) : `${sayTime(tz, runStart)} to ${sayTime(tz, prev)}`);
  return parts.join(', ');
}

/** Free times grouped by local day, as short lines the caller can read out. */
export function describeFree(tz: string, starts: Date[], maxDays: number): string[] {
  const byDay = new Map<string, Date[]>();
  for (const s of starts) {
    const k = localDateKey(tz, s);
    if (!byDay.has(k)) { if (byDay.size >= maxDays) break; byDay.set(k, []); }
    byDay.get(k)!.push(s);
  }
  return [...byDay.entries()].map(([k, list]) => `${sayDay(tz, list[0])} (${k}): ${rangesForDay(tz, list)}`);
}

/** 'YYYY-MM-DD HH:MM' (or with a T) in `tz` → UTC instant; null if malformed. */
export function parseLocal(tz: string, text: string): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{1,2}):(\d{2})/.exec(String(text || '').trim());
  if (!m) return null;
  const [y, mo, d, h, mi] = m.slice(1).map(Number);
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59) return null;
  return zonedToUtc(tz, y, mo, d, h, mi);
}

/** 'YYYY-MM-DD' → that whole local day as a UTC range; null if malformed. */
export function dayRange(tz: string, text: string): { from: Date; to: Date } | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(text || '').trim());
  if (!m) return null;
  const [y, mo, d] = m.slice(1).map(Number);
  const from = zonedToUtc(tz, y, mo, d, 0, 0);
  return { from, to: new Date(from.getTime() + 24 * 3600 * 1000) };
}

/** Book through the normal endpoint with the assistant signature. */
export async function bookSigned(args: {
  slug: string; startsAt: Date; name: string; email: string; phone: string; tz: string; note: string;
}): Promise<{ ok: true; token: string } | { ok: false; reason: string }> {
  const startsAt = args.startsAt.toISOString();
  const email = args.email.trim().toLowerCase();
  const sig = assistantSignature([args.slug, startsAt, email]);
  if (!sig) return { ok: false, reason: 'no_service_key' };
  try {
    const res = await fetch(`${CRM_BASE}/api/booking/${encodeURIComponent(args.slug)}/create`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-migrizo-assistant': sig },
      body: JSON.stringify({ startsAt, name: args.name, email, phone: args.phone, tz: args.tz, note: args.note }),
      signal: AbortSignal.timeout(12000),
    });
    const j = await res.json().catch(() => ({}));
    if (res.ok && j.ok && j.token) return { ok: true, token: j.token };
    return { ok: false, reason: j.reason || `http_${res.status}` };
  } catch (e) {
    return { ok: false, reason: e instanceof Error ? e.message : 'network' };
  }
}
