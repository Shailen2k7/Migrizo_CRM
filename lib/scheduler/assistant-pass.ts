// =============================================================================
// ASSISTANT PASS — lets the WhatsApp assistant book at the customer's own time.
// -----------------------------------------------------------------------------
// Shailen's rule (4 Dec 2026): when a customer asks for a time, the assistant may
// book it on a 15-minute grid, even 15 minutes into another call (a call at
// 1:00 PM still allows 12:45 PM or 1:15 PM). The public booking page keeps its
// normal 30-minute grid with no overlap.
//
// The WhatsApp app signs its booking with an HMAC of the request, keyed with the
// Supabase service-role key both apps already hold. The key itself is never
// sent, and a signature only fits the exact time and person it was made for.
// =============================================================================
import { createHmac, timingSafeEqual } from 'crypto';

/** The assistant's grid and the most a call may run into one other call. */
export const ASSISTANT_STEP_MINUTES = 15;
export const ASSISTANT_OVERLAP_MINUTES = 15;

export function assistantSignature(parts: string[]): string | null {
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!key) return null;
  return createHmac('sha256', key).update(['migrizo-assistant-booking', ...parts].join('|')).digest('hex');
}

/** True only when the request carries a valid assistant signature for these exact values. */
export function isAssistantRequest(req: Request, parts: string[]): boolean {
  const got = req.headers.get('x-migrizo-assistant') || '';
  const want = assistantSignature(parts);
  if (!want || got.length !== want.length) return false;
  try { return timingSafeEqual(Buffer.from(got), Buffer.from(want)); } catch { return false; }
}
