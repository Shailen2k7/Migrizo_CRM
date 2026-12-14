// =============================================================================
// AI CALLER · SERVER HELPERS — access checks, settings, and the small writes
// every route shares (notes on the lead, stopping the WhatsApp chase).
// =============================================================================
import { createClient as createAdmin, type SupabaseClient } from '@supabase/supabase-js';
import { createClient as createServer } from '@/lib/supabase/server';

export function adminDb(): SupabaseClient | null {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL, key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) return null;
  return createAdmin(url, key, { auth: { persistSession: false } });
}

/** The signed-in user, if they are an admin of a workspace. */
export async function requireAdmin(): Promise<{ userId: string; ws: string } | null> {
  const supabase = await createServer();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return null;
  const { data } = await supabase.from('workspace_members')
    .select('workspace_id, role, status').eq('user_id', user.id);
  const row = (data || []).find((m) => m.role === 'admin' && m.status !== 'paused');
  return row ? { userId: user.id, ws: row.workspace_id as string } : null;
}

export interface CallSettings {
  workspace_id: string; enabled: boolean; daily_cap: number; max_concurrent: number; max_attempts: number;
  window_start: string; window_end: string; call_days: number[]; timezone: string;
  from_number: string | null; booking_slug: string; agent_id: string | null; llm_id: string | null;
  voice_id: string | null; agent_synced_at: string | null; updated_at: string;
}

export const DEFAULT_SETTINGS: Omit<CallSettings, 'workspace_id' | 'updated_at'> = {
  enabled: false, daily_cap: 30, max_concurrent: 2, max_attempts: 2,
  window_start: '11:00', window_end: '19:00', call_days: [1, 2, 3, 4, 5, 6], timezone: 'Asia/Kolkata',
  from_number: null, booking_slug: 'shailen', agent_id: null, llm_id: null, voice_id: null, agent_synced_at: null,
};

export async function loadSettings(db: SupabaseClient, ws: string): Promise<CallSettings> {
  const { data } = await db.from('ai_call_settings').select('*').eq('workspace_id', ws).maybeSingle();
  return { ...DEFAULT_SETTINGS, workspace_id: ws, updated_at: new Date(0).toISOString(), ...(data || {}) } as CallSettings;
}

export async function saveSettings(db: SupabaseClient, ws: string, patch: Partial<CallSettings>, by: string | null): Promise<CallSettings> {
  const cur = await loadSettings(db, ws);
  const next = { ...cur, ...patch, workspace_id: ws, updated_at: new Date().toISOString(), updated_by: by };
  const { error } = await db.from('ai_call_settings').upsert(next, { onConflict: 'workspace_id' });
  if (error) throw new Error(error.message);
  return next;
}

/** '+91 98765 43210' / '9876543210' / '0091…' → '+919876543210'. Null when it can't be a phone. */
export function toE164(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let d = String(raw).replace(/[^\d+]/g, '');
  if (d.startsWith('00')) d = '+' + d.slice(2);
  if (!d.startsWith('+')) {
    const digits = d.replace(/\D/g, '');
    if (digits.length === 10 && /^[6-9]/.test(digits)) d = '+91' + digits;
    else if (digits.length === 11 && digits.startsWith('0')) d = '+91' + digits.slice(1);
    else if (digits.length === 12 && digits.startsWith('91')) d = '+' + digits;
    else d = '+' + digits;
  }
  const digits = d.slice(1).replace(/\D/g, '');
  if (digits.length < 8 || digits.length > 15) return null;
  if (digits.startsWith('91') && !/^91[6-9]\d{9}$/.test(digits)) return null;
  return '+' + digits;
}

/** "Dr. Priya Sharma" → "Priya"; falls back to "there". */
export function firstName(full: string | null | undefined): string {
  const words = String(full || '').replace(/[^\p{L}\s.'-]/gu, ' ').split(/\s+/).filter(Boolean);
  const skip = new Set(['dr', 'dr.', 'mr', 'mr.', 'mrs', 'mrs.', 'ms', 'ms.', 'prof', 'prof.', 'er', 'er.']);
  const w = words.find((x) => !skip.has(x.toLowerCase()) && x.replace(/\./g, '').length > 1);
  if (!w) return 'there';
  return w.charAt(0).toUpperCase() + w.slice(1).toLowerCase();
}

export async function addNote(db: SupabaseClient, ws: string, leadId: string | null, body: string, authorId: string | null): Promise<void> {
  if (!leadId) return;
  await db.from('notes').insert({ lead_id: leadId, workspace_id: ws, body, author_id: authorId });
  await db.from('leads').update({ last_note: body.slice(0, 500), last_note_at: new Date().toISOString(), last_note_author_id: authorId })
    .eq('id', leadId);
}

/**
 * They declined on the phone: the WhatsApp assistant must not chase them for a
 * call either. Same flag the assistant sets itself when someone says no.
 */
export async function stopWhatsAppChase(db: SupabaseClient, ws: string, leadId: string | null, phoneE164: string, why: string): Promise<void> {
  try {
    const convs = new Map<string, true>();
    if (leadId) {
      const { data } = await db.from('relay_conversations').select('id').eq('workspace_id', ws).eq('lead_id', leadId).limit(5);
      for (const c of data || []) convs.set(c.id, true);
    }
    const { data: byPhone } = await db.from('relay_conversations').select('id').eq('workspace_id', ws).eq('phone_e164', phoneE164).limit(5);
    for (const c of byPhone || []) convs.set(c.id, true);
    const at = new Date().toISOString();
    for (const id of convs.keys()) {
      const key = `ai:${id}`;
      const { data: row } = await db.from('relay_settings').select('value').eq('workspace_id', ws).eq('key', key).maybeSingle();
      let state: Record<string, unknown> = { status: 'active', log: [] };
      try { if (row?.value) state = { ...state, ...JSON.parse(row.value as string) }; } catch { /* keep fresh */ }
      if (state.noChase) continue;
      state.noChase = { at, why: `AI call: ${why}`.slice(0, 200) };
      const log = Array.isArray(state.log) ? (state.log as unknown[]) : [];
      state.log = [...log, { at, kind: 'chase stopped', note: `Declined on an AI call: ${why}`.slice(0, 200) }].slice(-40);
      await db.from('relay_settings').upsert(
        { workspace_id: ws, key, value: JSON.stringify(state), updated_at: at },
        { onConflict: 'workspace_id,key' },
      );
    }
  } catch { /* never blocks the call */ }
}

/** True when `now` is inside calling hours on a calling day, in the settings' timezone. */
export function inCallingWindow(s: Pick<CallSettings, 'window_start' | 'window_end' | 'call_days' | 'timezone'>, now = new Date()): boolean {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
    timeZone: s.timezone, weekday: 'short', hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(now).map((x) => [x.type, x.value]));
  const iso = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].indexOf(p.weekday) + 1;
  if (!s.call_days.includes(iso)) return false;
  const hm = `${String(p.hour === '24' ? '00' : p.hour).padStart(2, '0')}:${p.minute}`;
  return hm >= s.window_start && hm < s.window_end;
}

/** 'YYYY-MM-DD' today in tz. */
export function todayKey(tz: string, now = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}
