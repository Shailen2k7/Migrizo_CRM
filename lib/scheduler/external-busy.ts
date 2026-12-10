// =============================================================================
// Busy times from Taskorra (migration 134). The booking page treats them like
// booked meetings, so nobody can book over a meeting held in Taskorra.
// If the table isn't there yet (migration not run) this quietly returns
// nothing, so booking keeps working exactly as before.
// =============================================================================
import type { SupabaseClient } from '@supabase/supabase-js';

export async function loadExternalBusy(
  db: SupabaseClient,
  memberId: string,
  from: Date,
  to: Date,
): Promise<{ start: Date; end: Date }[]> {
  try {
    const { data, error } = await db.from('external_busy')
      .select('starts_at, ends_at')
      .eq('member_id', memberId)
      .lt('starts_at', to.toISOString())
      .gt('ends_at', from.toISOString())
      .limit(3000);
    if (error || !data) return [];
    return data.map((b) => ({ start: new Date(b.starts_at), end: new Date(b.ends_at) }));
  } catch {
    return [];
  }
}
