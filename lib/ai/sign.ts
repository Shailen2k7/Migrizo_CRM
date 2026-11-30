// =============================================================================
// AI COO — signed tokens.
// Two things travel through the browser and come back to the server:
//   • the "resume" state of an answer that is still being worked on, and
//   • the recipe of an Excel file (so the download can be rebuilt on demand).
// Both are signed here so the browser can hold them but never alter them.
// =============================================================================
import { createHmac, timingSafeEqual } from 'node:crypto';
import { gzipSync, gunzipSync } from 'node:zlib';

function secret(): string {
  const s = process.env.AI_STATE_SECRET || process.env.CRON_SECRET || process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!s) throw new Error('No signing secret configured (AI_STATE_SECRET / CRON_SECRET).');
  return s;
}

const mac = (purpose: string, body: string) =>
  createHmac('sha256', secret()).update(`${purpose}\n${body}`).digest('base64url');

/** JSON → gzip → base64url, with an HMAC bound to `purpose`. */
export function seal(purpose: string, value: unknown): string {
  const body = gzipSync(Buffer.from(JSON.stringify(value), 'utf8')).toString('base64url');
  return `${body}.${mac(purpose, body)}`;
}

/** Returns the value, or null if the token is missing, altered or for another purpose. */
export function unseal<T>(purpose: string, token: unknown): T | null {
  if (typeof token !== 'string') return null;
  const dot = token.lastIndexOf('.');
  if (dot <= 0) return null;
  const body = token.slice(0, dot);
  const given = Buffer.from(token.slice(dot + 1));
  const want = Buffer.from(mac(purpose, body));
  if (given.length !== want.length || !timingSafeEqual(given, want)) return null;
  try { return JSON.parse(gunzipSync(Buffer.from(body, 'base64url')).toString('utf8')) as T; } catch { return null; }
}
