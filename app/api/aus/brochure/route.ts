// =============================================================================
// AUSTRALIA · brochure emails — POST /api/aus/brochure  (every 15 min, Netlify)
// -----------------------------------------------------------------------------
// Shailen, 21 Dec 2026: every Australia lead James assessed as at least 50%
// eligible (tag aus_189190, aus_190 or aus_858) gets the brochure for their visa
// by email, with the fee (AUD 4,000 in three phases), costs and timeline, and
// the free call with Shailen. Two days later, if no call is booked, one short
// reminder. Never twice, never to a closed lead, never without the switch
// ("aus_email" in relay_automations, set from the WhatsApp app's Agents page).
// The brochures are Shailen's 2-page PDFs in relay-media/aus-brochures/
// (189, 190, 858); a 189/190 fit gets both 189 and 190.
// Secured by CRON_SECRET, same header as the other CRM clocks.
// =============================================================================
import { NextResponse } from 'next/server';
import { loadClientCheck } from '@/lib/clients';
import { createClient } from '@supabase/supabase-js';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 26;

const FIT = ['aus_189190', 'aus_190', 'aus_858'];
const CLOSED = new Set(['won', 'invoice_sent', 'junk', 'lost']);
const STORE_KEY = 'aus_email_log';
const REMIND_AFTER = 2 * 86_400_000;
const PER_RUN = 8;
const BOOK = 'https://crm.migrizo.com/book/shailen';
// Shailen's own 2-page brochures (21 Dec 2026), in relay-media/aus-brochures/.
// A 189/190 fit gets both the 189 and the 190 brochure.
const B189 = 'aus-brochures/Migrizo-Australia-Subclass-189-2-Page-Brochure.pdf';
const B190 = 'aus-brochures/Migrizo-Australia-Subclass-190-2-Page-Brochure.pdf';
const B858 = 'aus-brochures/Migrizo-Australia-NIV-858-2-Page-Brochure.pdf';
const DOC: Record<string, { files: string[]; visa: string }> = {
  aus_189190: { files: [B189, B190], visa: 'Skilled Migration visas (subclass 189 and 190)' },
  aus_190: { files: [B190], visa: 'Skilled Nominated visa (subclass 190)' },
  aus_858: { files: [B858], visa: 'National Innovation Visa (subclass 858)' },
};

type Log = Record<string, { m1?: string; m2?: string; err?: string; tries?: number }>;
type Lead = { id: string; full_name: string | null; email: string | null; phone: string | null; stage: string | null; tags: string[] | null };

export async function POST(req: Request) {
  const secret = req.headers.get('x-cron-secret');
  if (!secret || secret !== process.env.CRON_SECRET) return NextResponse.json({ ok: false }, { status: 401 });
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL, key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const apiKey = process.env.RESEND_API_KEY, from = process.env.NOTIFY_FROM;
  if (!url || !key || !apiKey || !from) return NextResponse.json({ ok: false, reason: 'not_configured' }, { status: 500 });
  const db = createClient(url, key, { auth: { persistSession: false } });

  const { data: rules } = await db.from('relay_automations').select('workspace_id, enabled, daily_cap').eq('key', 'aus_email').eq('enabled', true);
  if (!rules?.length) return NextResponse.json({ ok: true, skipped: 'switch off' });
  const hour = Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', hour: 'numeric', hour12: false }).format(new Date())) % 24;
  if (hour < 9 || hour >= 21) return NextResponse.json({ ok: true, skipped: 'outside 9am–9pm IST' });

  const out: Record<string, unknown> = {};
  for (const rule of rules as { workspace_id: string; daily_cap: number | null }[]) {
    const ws = rule.workspace_id;
    const now = Date.now();
    const { data: row } = await db.from('relay_settings').select('value').eq('workspace_id', ws).eq('key', STORE_KEY).maybeSingle();
    let log: Log = {};
    try { log = JSON.parse(String((row as { value: string } | null)?.value || '{}')) as Log; } catch { log = {}; }
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
    const sentToday = Object.values(log).reduce((n, e) => n + [e.m1, e.m2].filter((x) => x && !Number.isNaN(Date.parse(x)) && new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date(x)) === today).length, 0);
    let left = Math.min(PER_RUN, (Number(rule.daily_cap) || 40) - sentToday);
    if (left <= 0) { out[ws] = { skipped: 'daily limit reached' }; continue; }

    const { data: leadRows } = await db.from('leads').select('id, full_name, email, phone, stage, tags')
      .eq('workspace_id', ws).is('retired_at', null).not('email', 'is', null).overlaps('tags', FIT).limit(1000);
    const { data: suppRows } = await db.from('email_suppressions').select('email').eq('workspace_id', ws);
    const unsub = new Set(((suppRows || []) as { email: string }[]).map((x) => (x.email || '').trim().toLowerCase()));
    const isClient = await loadClientCheck(db, ws);
    const leads = ((leadRows || []) as Lead[]).filter((l) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test((l.email || '').trim()) && !CLOSED.has(l.stage || '') && !unsub.has((l.email || '').trim().toLowerCase()) && !isClient({ leadId: l.id, phone: l.phone, email: l.email }));
    const pending = leads.filter((l) => !log[l.id]?.m1 || (!log[l.id]?.m2 && now - Date.parse(log[l.id]!.m1!) >= REMIND_AFTER)).slice(0, 60);
    const ids = pending.map((l) => l.id);
    const { data: mt } = ids.length ? await db.from('meetings').select('lead_id').in('lead_id', ids).in('status', ['upcoming', 'completed']) : { data: [] };
    const booked = new Set(((mt || []) as { lead_id: string }[]).map((m) => m.lead_id));

    const pdfCache = new Map<string, { name: string; b64: string } | null>();
    const pdf = async (path: string) => {
      if (pdfCache.has(path)) return pdfCache.get(path)!;
      const { data: blob } = await db.storage.from('relay-media').download(path);
      const got = blob ? { name: path.split('/').pop()!, b64: Buffer.from(await blob.arrayBuffer()).toString('base64') } : null;
      pdfCache.set(path, got);
      return got;
    };

    const done: string[] = []; const failed: string[] = [];
    for (const l of pending) {
      if (left <= 0) break;
      const e = (log[l.id] ??= {});
      if ((e.tries || 0) >= 2) continue;                                 // failed twice: left alone
      const remind = !!e.m1;
      if (remind && booked.has(l.id)) { e.m2 = 'booked'; continue; }   // nothing to remind
      const tag = (l.tags || []).find((t) => FIT.includes(t))!;
      const doc = DOC[tag];
      const first = firstName(l.full_name);
      const mail = remind ? reminderEmail(first, doc.visa) : brochureEmail(first, doc.visa, doc.files.length > 1);
      const atts = remind ? [] : await Promise.all(doc.files.map(pdf));
      if (!remind && atts.some((x) => !x)) { failed.push(`${first}: brochure PDF missing`); continue; }
      const stamp = new Date().toISOString();
      if (remind) e.m2 = stamp; else e.m1 = stamp;                       // claimed before sending: never twice
      try {
        const res = await fetch('https://api.resend.com/emails', {
          method: 'POST',
          headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            from, reply_to: process.env.REPLY_TO || 'info@migrizo.com', to: [(l.email || '').trim()],
            subject: mail.subject, html: mail.html, text: mail.text,
            ...(atts.length ? { attachments: atts.map((x) => ({ filename: x!.name, content: x!.b64 })) } : {}),
          }),
          signal: AbortSignal.timeout(12_000),
        });
        if (!res.ok) throw new Error(`Resend ${res.status} ${(await res.text().catch(() => '')).slice(0, 120)}`);
        left--; done.push(`${first} (${remind ? 'reminder' : 'brochure'})`);
        await db.from('notes').insert({ workspace_id: ws, lead_id: l.id, author_id: null, body: remind ? 'Australia: reminder email sent to book the call with Shailen.' : `Australia: brochure email sent (${doc.visa}).` });
      } catch (err) {
        e.err = (err instanceof Error ? err.message : 'send failed').slice(0, 200);
        e.tries = (e.tries || 0) + 1;
        if (remind) delete e.m2; else delete e.m1;                       // try again on a later run
        failed.push(`${first}: ${e.err}`);
      }
    }
    await db.from('relay_settings').upsert({ workspace_id: ws, key: STORE_KEY, value: JSON.stringify(log), updated_at: new Date().toISOString() }, { onConflict: 'workspace_id,key' });
    out[ws] = { sent: done, failed: failed.slice(0, 5) };
  }
  return NextResponse.json({ ok: true, ...out });
}

function firstName(full: string | null): string {
  const w = (full || '').trim().split(/\s+/)[0] || '';
  return /^[A-Za-z][A-Za-z'.-]{1,}$/.test(w) ? w.charAt(0).toUpperCase() + w.slice(1).toLowerCase() : 'there';
}

const wrap = (inner: string) => `<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.55;color:#10233a;max-width:560px">${inner}<p style="margin-top:22px">Warm regards,<br><b>Team Migrizo</b><br><span style="color:#5d6d7e;font-size:13px">migrizo.com · Ealing, London</span></p></div>`;
const button = `<p style="margin:20px 0"><a href="${BOOK}" style="background:#0b3b36;color:#fff;text-decoration:none;padding:12px 20px;border-radius:8px;font-weight:bold;display:inline-block">Book your free call with Shailen</a></p>`;

function brochureEmail(first: string, visa: string, many = false) {
  const subject = 'Your Australia PR guide from Migrizo';
  const html = wrap(`<p>Hi ${first},</p>
<p>Thank you for sharing your profile. It looks like a good fit for Australia's ${visa}, so we have attached the ${many ? 'brochures' : 'brochure'} for your route.</p>
<p>It explains the steps, Migrizo's fee of <b>AUD 4,000 in three phases</b> (AUD 1,500 to start, AUD 2,000, then AUD 500), the government costs and a realistic timeline.</p>
<p>The next step is a free 30-minute call with Shailen, our founder, to go through your points and the best route for you.</p>${button}
<p style="color:#5d6d7e;font-size:13px">Invitations and visas are decided by the Australian Government; no outcome can be guaranteed. Prefer not to hear from us? Just reply and let us know.</p>`);
  const text = `Hi ${first},\n\nThank you for sharing your profile. It looks like a good fit for Australia's ${visa}, so we have attached the ${many ? 'brochures' : 'brochure'} for your route.\n\nIt explains the steps, Migrizo's fee of AUD 4,000 in three phases (AUD 1,500 to start, AUD 2,000, then AUD 500), the government costs and a realistic timeline.\n\nThe next step is a free 30-minute call with Shailen, our founder: ${BOOK}\n\nWarm regards,\nTeam Migrizo`;
  return { subject, html, text };
}

function reminderEmail(first: string, visa: string) {
  const subject = 'Shall we go through your Australia PR route?';
  const html = wrap(`<p>Hi ${first},</p>
<p>Just checking you received the guide for Australia's ${visa}. If you have any questions about the steps, the fee or your points, Shailen can go through them with you on a free 30-minute call.</p>${button}
<p style="color:#5d6d7e;font-size:13px">Prefer not to hear from us? Just reply and let us know.</p>`);
  const text = `Hi ${first},\n\nJust checking you received the guide for Australia's ${visa}. If you have any questions about the steps, the fee or your points, Shailen can go through them with you on a free 30-minute call: ${BOOK}\n\nWarm regards,\nTeam Migrizo`;
  return { subject, html, text };
}
