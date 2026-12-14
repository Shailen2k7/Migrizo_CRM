// =============================================================================
// BOLNA — the voice platform behind the AI caller (since 14 Dec 2026).
// -----------------------------------------------------------------------------
// Bolna runs the call itself (Plivo phone line, speech-to-text, the voice, the
// conversation model) on servers in India, which Indian calls require (TRAI
// "media anchoring": Plivo refuses Indian calls from platforms abroad, which
// is why Retell could not be used).
//
// The key lives in Netlify as BOLNA_API_KEY and is only ever sent to
// api.bolna.ai. Bolna does not sign what it sends back, so:
//   • live tool calls carry a Bearer token derived from our key (toolToken());
//   • call webhooks are never trusted as-is: the CRM re-reads the call from
//     Bolna's API with our key before recording anything.
// =============================================================================
import { createHash, timingSafeEqual } from 'crypto';

const BASE = 'https://api.bolna.ai';

export function bolnaKey(): string | null {
  return process.env.BOLNA_API_KEY?.trim() || null;
}

export class BolnaError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

/** One Bolna API request. Throws BolnaError with Bolna's own message on failure. */
export async function bolna<T = Record<string, unknown>>(
  path: string,
  init: { method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'; body?: unknown; timeoutMs?: number } = {},
): Promise<T> {
  const key = bolnaKey();
  if (!key) throw new BolnaError(500, 'BOLNA_API_KEY is not set in Netlify.');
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
    try {
      const j = JSON.parse(text);
      const d = j.detail;
      msg = j.message || (typeof d === 'string' ? d : d?.message) || (Array.isArray(d) ? d.map((x: { msg?: string }) => x.msg).join('; ') : '') || msg;
    } catch { /* keep raw */ }
    throw new BolnaError(res.status, `Bolna ${res.status}: ${msg}`);
  }
  return (text ? JSON.parse(text) : {}) as T;
}

/**
 * The Bearer token Bolna sends with every live tool call. Derived from our API
 * key, so it needs no extra setting and changes whenever the key is rotated
 * (press "Update agent" after rotating).
 */
export function toolToken(): string | null {
  const key = bolnaKey();
  return key ? createHash('sha256').update(`migrizo-ai-calls-tool:${key}`).digest('hex') : null;
}

export function verifyToolAuth(header: string | null): boolean {
  const want = toolToken();
  if (!want || !header) return false;
  const got = header.replace(/^Bearer\s+/i, '').trim();
  if (got.length !== want.length) return false;
  try { return timingSafeEqual(Buffer.from(got), Buffer.from(want)); } catch { return false; }
}

/** Bolna's execution (one call), only the fields the CRM reads. */
export interface BolnaExecution {
  id: string;
  agent_id?: string;
  status?: string;
  termination_reason?: string | null;
  error_message?: string | null;
  conversation_duration?: number | null;
  answered_by_voice_mail?: boolean | null;
  initiated_at?: string | null;
  updated_at?: string | null;
  transcript?: string | null;
  summary?: string | null;
  total_cost?: number | null;
  telephony_data?: {
    duration?: number | null;
    recording_url?: string | null;
    hangup_reason?: string | null;
    hangup_by?: string | null;
    hangup_provider_code?: number | null;
  } | null;
  context_details?: { recipient_data?: Record<string, unknown> | null } | null;
}

/** Statuses after which Bolna will not change the call any more. */
export const TERMINAL = new Set(['completed', 'no-answer', 'busy', 'failed', 'canceled', 'stopped', 'error', 'balance-low']);

/** Termination reasons that mean nobody was reached, so another attempt is fair. */
export const NOT_REACHED = new Set([
  'no_answer', 'dial_timeout', 'busy', 'declined', 'number_unreachable', 'network_error', 'voicemail_reached',
  'provider_error', 'platform_error', 'rate_limited', 'concurrency_limit_reached', 'agent_network_error', 'unknown',
]);

/** Termination reasons that are an account/setup problem, not the person: say so instead of retrying. */
export const SETUP_PROBLEM = new Set([
  'insufficient_balance', 'provider_account_balance', 'account_suspended', 'caller_id_rejected',
  'agent_llm_error', 'agent_transcription_error', 'agent_voice_error',
]);

/** True when the person said anything at all (Bolna's transcript lines are `user: …` / `assistant: …`). */
export function userSpoke(transcript: string | null | undefined): boolean {
  return /(^|\n)\s*user:\s*\S/i.test(transcript || '');
}
