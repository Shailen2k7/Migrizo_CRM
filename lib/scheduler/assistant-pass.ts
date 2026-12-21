// =============================================================================
// ASSISTANT PASS — lets the WhatsApp assistant book at the customer's own time.
// -----------------------------------------------------------------------------
// Shailen's rule (21 Dec 2026, replaces the 4 Dec 15-minute rule): the assistant
// and Riya book only on the 30-minute grid (:00 and :30) and never into another
// call, the same as the public booking page. The signature still lets them book
// at the customer's own time.
//
// The WhatsApp app signs its booking with an HMAC of the request, keyed with the
// Supabase service-role key both apps already hold. The key itself is never
// sent, and a signature only fits the exact time and person it was made for.
// =============================================================================
import { createHmac, timingSafeEqual } from 'crypto';

/** The assistant's grid and the most a call may run into one other call. */
export const ASSISTANT_STEP_MINUTES = 30;
export const ASSISTANT_OVERLAP_MINUTES = 0;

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
