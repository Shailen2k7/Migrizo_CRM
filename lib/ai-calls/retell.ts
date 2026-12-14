// =============================================================================
// RETELL — the voice platform behind the AI caller.
// -----------------------------------------------------------------------------
// Retell runs the call itself (phone line, speech-to-text, the voice, the
// conversation model). This file is the only place the CRM talks to it.
//
// The key lives in Netlify as RETELL_API_KEY and is never sent anywhere but
// api.retellai.com. The same key signs everything Retell sends back (tool
// calls and call webhooks); verifyRetell() rejects anything it did not sign.
// =============================================================================
import { createHmac, timingSafeEqual } from 'crypto';

const BASE = 'https://api.retellai.com';

export function retellKey(): string | null {
  return process.env.RETELL_API_KEY?.trim() || null;
}

export class RetellError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

/** One Retell API request. Throws RetellError with Retell's own message on failure. */
export async function retell<T = Record<string, unknown>>(
  path: string,
  init: { method?: 'GET' | 'POST' | 'PATCH' | 'DELETE'; body?: unknown; timeoutMs?: number } = {},
): Promise<T> {
  const key = retellKey();
  if (!key) throw new RetellError(500, 'RETELL_API_KEY is not set in Netlify.');
  const res = await fetch(`${BASE}${path}`, {
    method: init.method || 'GET',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
    signal: AbortSignal.timeout(init.timeoutMs ?? 15000),
    cache: 'no-store',
  });
  const text = await res.text();
  if (!res.ok) {
    let msg = text.slice(0, 300);
    try { const j = JSON.parse(text); msg = j.error_message || j.message || msg; } catch { /* keep raw */ }
    throw new RetellError(res.status, `Retell ${res.status}: ${msg}`);
  }
  return (text ? JSON.parse(text) : {}) as T;
}

/**
 * True when `raw` (the exact request body) was signed by Retell with our key.
 * Header format: `v=<unix ms>,d=<hex HMAC-SHA256(raw + v, key)>`, at most
 * 5 minutes old.
 */
export function verifyRetell(raw: string, header: string | null): boolean {
  const key = retellKey();
  if (!key || !header) return false;
  const m = /^v=(\d+),d=([0-9a-f]+)$/i.exec(header.trim());
  if (!m) return false;
  const ts = Number(m[1]);
  if (!Number.isFinite(ts) || Math.abs(Date.now() - ts) > 5 * 60 * 1000) return false;
  const want = createHmac('sha256', key).update(raw + m[1]).digest('hex');
  const got = m[2].toLowerCase();
  if (got.length !== want.length) return false;
  try { return timingSafeEqual(Buffer.from(got), Buffer.from(want)); } catch { return false; }
}

/** Retell's call object, only the fields the CRM reads. */
export interface RetellCall {
  call_id: string;
  call_status?: 'registered' | 'not_connected' | 'ongoing' | 'ended' | 'error';
  metadata?: Record<string, unknown>;
  retell_llm_dynamic_variables?: Record<string, string>;
  start_timestamp?: number;
  end_timestamp?: number;
  duration_ms?: number;
  transcript?: string;
  recording_url?: string;
  disconnection_reason?: string;
  to_number?: string;
  from_number?: string;
  call_analysis?: {
    call_summary?: string;
    in_voicemail?: boolean;
    user_sentiment?: string;
    call_successful?: boolean;
    custom_analysis_data?: Record<string, unknown>;
  };
  call_cost?: { combined_cost?: number; total_duration_seconds?: number };
}

/** Disconnection reasons that mean nobody was reached, so another attempt is fair. */
export const NOT_REACHED = new Set([
  'dial_busy', 'dial_failed', 'dial_no_answer', 'voicemail_reached', 'ivr_reached',
  'user_declined', 'telephony_provider_unavailable', 'concurrency_limit_reached',
  'no_concurrency_fallback', 'error_user_not_joined', 'registered_call_timeout',
]);
