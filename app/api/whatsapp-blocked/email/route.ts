// =============================================================================
// EMILY · "WhatsApp is blocking us" email — POST /api/whatsapp-blocked/email
// (every 15 min, Netlify)
// -----------------------------------------------------------------------------
// Shailen, 21 Dec 2026: when Meta refuses our WhatsApp messages to someone
// ("This message was not delivered to maintain healthy ecosystem engagement",
// code 131049) and nothing of ours has reached them since, email them once:
// Meta is not letting us message you, please send us "Hi" on WhatsApp so we can
// chat. A picture of the refusal is attached (attachment only, not in the text). Once
// they message us first, the 24-hour window opens and James replies as usual.
//
// Who gets it (all must hold):
//   · a 131049 refusal in the last 30 days;
//   · no message from them since their first refusal, and none of ours
//     delivered or read since their last refusal;
//   · a lead in the CRM, not retired, not won/invoiced/junk/lost;
//   · a valid email that has not unsubscribed, and no WhatsApp STOP;
//   · never emailed this before (once per lead, ever).
// Switch: "meta_block_email" in relay_automations (WhatsApp app → Agents →
// Emily). Off = nothing happens. 9am–9pm IST, daily limit = the switch's cap.
// Secured by CRON_SECRET, same header as the other CRM clocks.
// =============================================================================
import { NextResponse } from 'next/server';
import { loadClientCheck } from '@/lib/clients';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 26;

const ECOSYSTEM_CODE = '131049';
const LOOKBACK_MS = 30 * 86_400_000;
const CLOSED = new Set(['won', 'invoice_sent', 'junk', 'lost']);
const STORE_KEY = 'meta_block_email_log';
const PER_RUN = 8;
const IMAGE = 'email-assets/whatsapp-blocked.png';
const WA_NUMBER = '+44 7384 686480';
const WA_LINK = `https://wa.me/447384686480?text=${encodeURIComponent('Hi Migrizo, I got your email about my visa enquiry.')}`;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

type Log = Record<string, { at?: string; err?: string; tries?: number }>;
type Fail = { conversation_id: string; created_at: string };
type Conv = { id: string; lead_id: string | null; phone_e164: string; last_inbound_at: string | null };
type Lead = { id: string; full_name: string | null; email: string | null; stage: string | null; retired_at: string | null; visa_type: string | null; tags: string[] | null };

const chunk = <T,>(xs: T[], n: number) => Array.from({ length: Math.ceil(xs.length / n) }, (_, i) => xs.slice(i * n, i * n + n));
const ms = (s: string | null | undefined) => (s ? Date.parse(s) : 0);

export async function POST(req: Request) {
  const secret = req.headers.get('x-cron-secret');
  if (!secret || secret !== process.env.CRON_SECRET) return NextResponse.json({ ok: false }, { status: 401 });
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL, key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const apiKey = process.env.RESEND_API_KEY, from = process.env.NOTIFY_FROM;
  if (!url || !key || !apiKey || !from) return NextResponse.json({ ok: false, reason: 'not_configured' }, { status: 500 });
  const db = createClient(url, key, { auth: { persistSession: false } });

  const { data: rules } = await db.from('relay_automations').select('workspace_id, enabled, daily_cap').eq('key', 'meta_block_email').eq('enabled', true);
  if (!rules?.length) return NextResponse.json({ ok: true, skipped: 'switch off' });
  const hour = Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', hour: 'numeric', hour12: false }).format(new Date())) % 24;
  if (hour < 9 || hour >= 21) return NextResponse.json({ ok: true, skipped: 'outside 9am–9pm IST' });

  const out: Record<string, unknown> = {};
  for (const rule of rules as { workspace_id: string; daily_cap: number | null }[]) {
    try { out[rule.workspace_id] = await runWorkspace(db, rule.workspace_id, Number(rule.daily_cap) || 40, apiKey, from); }
    catch (e) { out[rule.workspace_id] = { error: e instanceof Error ? e.message : 'failed' }; }
  }
  return NextResponse.json({ ok: true, ...out });
}

async function runWorkspace(db: SupabaseClient, ws: string, cap: number, apiKey: string, from: string) {
  const now = Date.now();
  const { data: row } = await db.from('relay_settings').select('value').eq('workspace_id', ws).eq('key', STORE_KEY).maybeSingle();
  let log: Log = {};
  try { log = JSON.parse(String((row as { value: string } | null)?.value || '{}')) as Log; } catch { log = {}; }
  const istDay = (t: number) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date(t));
  const today = istDay(now);
  const sentToday = Object.values(log).filter((e) => e.at && !Number.isNaN(Date.parse(e.at)) && istDay(Date.parse(e.at)) === today).length;
  let left = Math.min(PER_RUN, cap - sentToday);
  if (left <= 0) return { skipped: 'daily limit reached' };

  // ---- who Meta refused recently ------------------------------------------------
  const { data: failRows, error: failErr } = await db.from('relay_messages').select('conversation_id, created_at')
    .eq('workspace_id', ws).eq('direction', 'out').eq('error_code', ECOSYSTEM_CODE)
    .gte('created_at', new Date(now - LOOKBACK_MS).toISOString()).limit(5000);
  if (failErr) throw new Error(`refusals: ${failErr.message}`);
  const refused = new Map<string, { first: number; last: number }>();
  for (const f of (failRows || []) as Fail[]) {
    const t = ms(f.created_at); const r = refused.get(f.conversation_id);
    if (!r) refused.set(f.conversation_id, { first: t, last: t });
    else { r.first = Math.min(r.first, t); r.last = Math.max(r.last, t); }
  }
  if (!refused.size) return { sent: [], note: 'no refusals' };

  const convs: Conv[] = [];
  for (const ids of chunk([...refused.keys()], 100)) {
    const { data, error } = await db.from('relay_conversations').select('id, lead_id, phone_e164, last_inbound_at').in('id', ids);
    if (error) throw new Error(`conversations: ${error.message}`);
    convs.push(...((data || []) as Conv[]));
  }
  // They wrote to us after the refusal: the chat is open, James has them.
  const silent = convs.filter((c) => c.lead_id && !log[c.lead_id]?.at && (log[c.lead_id]?.tries || 0) < 2 && ms(c.last_inbound_at) < refused.get(c.id)!.first);
  if (!silent.length) return { sent: [], note: 'nobody new to email' };

  const leadIds = [...new Set(silent.map((c) => c.lead_id!))];
  const leads = new Map<string, Lead>();
  for (const ids of chunk(leadIds, 100)) {
    const { data, error } = await db.from('leads').select('id, full_name, email, stage, retired_at, visa_type, tags').eq('workspace_id', ws).in('id', ids);
    if (error) throw new Error(`leads: ${error.message}`);
    for (const l of (data || []) as Lead[]) leads.set(l.id, l);
  }
  const [{ data: emailSupp }, { data: waSupp }] = await Promise.all([
    db.from('email_suppressions').select('email').eq('workspace_id', ws),
    db.from('relay_suppressions').select('phone_e164').eq('workspace_id', ws),
  ]);
  const noEmail = new Set(((emailSupp || []) as { email: string }[]).map((s) => (s.email || '').trim().toLowerCase()));
  const saidStop = new Set(((waSupp || []) as { phone_e164: string }[]).map((s) => s.phone_e164));

  const isClient = await loadClientCheck(db, ws);
  const queue = silent.filter((c) => {
    const l = leads.get(c.lead_id!);
    const email = (l?.email || '').trim().toLowerCase();
    return !!l && !l.retired_at && !CLOSED.has(l.stage || '') && EMAIL_RE.test(email) && !noEmail.has(email) && !saidStop.has(c.phone_e164)
      && !isClient({ leadId: l.id, phone: c.phone_e164, email });
  }).sort((a, b) => refused.get(b.id)!.last - refused.get(a.id)!.last)   // freshest refusals first
    .slice(0, 40);

  let image: string | null = null;
  const done: string[] = []; const failed: string[] = []; const skipped: string[] = [];
  for (const c of queue) {
    if (left <= 0) break;
    const l = leads.get(c.lead_id!)!;
    const first = firstName(l.full_name);
    // Re-check right before sending: has anything of ours got through since the last refusal?
    const { data: got } = await db.from('relay_messages').select('id').eq('conversation_id', c.id).eq('direction', 'out')
      .in('status', ['delivered', 'read']).gt('created_at', new Date(refused.get(c.id)!.last).toISOString()).limit(1);
    if ((got || []).length) { skipped.push(`${first}: a later WhatsApp message was delivered`); continue; }
    if (image === null) {
      const { data: blob } = await db.storage.from('relay-media').download(IMAGE);
      if (!blob) return { sent: done, failed: ['picture missing in relay-media/' + IMAGE] };
      image = Buffer.from(await blob.arrayBuffer()).toString('base64');
    }
    const mail = blockedEmail(first, topic(l));
    const e = (log[l.id] ??= {});
    e.at = new Date().toISOString();                                     // claimed before sending: never twice
    try {
      const res = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          from, reply_to: process.env.REPLY_TO || 'info@migrizo.com', to: [(l.email || '').trim()],
          subject: mail.subject, html: mail.html, text: mail.text,
          attachments: [{ filename: 'whatsapp-not-delivered.png', content: image }],
        }),
        signal: AbortSignal.timeout(12_000),
      });
      if (!res.ok) throw new Error(`Resend ${res.status} ${(await res.text().catch(() => '')).slice(0, 120)}`);
      left--; done.push(first);
      await db.from('notes').insert({ workspace_id: ws, lead_id: l.id, author_id: null, body: 'Emily: WhatsApp (Meta) is blocking our messages to this person ("healthy ecosystem"). Emailed them to send us "Hi" on WhatsApp, with a picture of the block.' });
    } catch (err) {
      e.err = (err instanceof Error ? err.message : 'send failed').slice(0, 200);
      e.tries = (e.tries || 0) + 1;
      delete e.at;                                                       // try again on a later run (max 2 tries)
      failed.push(`${first}: ${e.err}`);
    }
  }
  await db.from('relay_settings').upsert({ workspace_id: ws, key: STORE_KEY, value: JSON.stringify(log), updated_at: new Date().toISOString() }, { onConflict: 'workspace_id,key' });
  return { sent: done, failed: failed.slice(0, 5), skipped: skipped.slice(0, 5), waiting: Math.max(0, queue.length - done.length - skipped.length) };
}

function firstName(full: string | null): string {
  const w = (full || '').trim().split(/\s+/)[0] || '';
  return /^[A-Za-z][A-Za-z'.-]{1,}$/.test(w) ? w.charAt(0).toUpperCase() + w.slice(1).toLowerCase() : 'there';
}

/** What they asked us about, in plain words. */
function topic(l: Lead): string {
  const tags = l.tags || [];
  const v = (l.visa_type || '').toLowerCase();
  if (tags.includes('australia') || tags.some((t) => t.startsWith('aus_')) || v.includes('austral')) return 'your Australian PR enquiry';
  if (v.includes('innovator') || v.includes('ifv')) return 'your UK Innovator Founder Visa enquiry';
  if (v.includes('global talent') || v.includes('gtv')) return 'your UK Global Talent Visa enquiry';
  return 'your visa enquiry';
}

function blockedEmail(first: string, about: string) {
  const subject = 'Please message us on WhatsApp';
  const html = `<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.55;color:#10233a;max-width:560px">
<p>Hi ${first},</p>
<p>We tried to message you on WhatsApp about ${about}, but WhatsApp is not delivering our messages to you (screenshot attached).</p>
<p>Please send us a quick "Hi" on WhatsApp at <a href="${WA_LINK}" style="color:#0b7a3e;font-weight:bold">${WA_NUMBER}</a> and we will reply straight away.</p>
<p style="margin-top:22px">Warm regards,<br><b>Team Migrizo</b></p></div>`;
  const text = `Hi ${first},\n\nWe tried to message you on WhatsApp about ${about}, but WhatsApp is not delivering our messages to you (screenshot attached).\n\nPlease send us a quick "Hi" on WhatsApp at ${WA_NUMBER} (${WA_LINK}) and we will reply straight away.\n\nWarm regards,\nTeam Migrizo`;
  return { subject, html, text };
}
