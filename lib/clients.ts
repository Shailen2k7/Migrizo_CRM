// =============================================================================
// PAYING CLIENTS NEVER GET AN AUTOMATIC EMAIL OR AI CALL (Shailen, 22 Dec 2026).
// The same rule as the WhatsApp app's lib/clients.ts. A client: stage Won or
// Invoice sent, or a paid payment. Matched by lead, phone AND email, so a second
// record of the same person counts too. Throws when it cannot be read: then
// nothing goes out. Emails the team sends by hand are not affected.
// =============================================================================
import type { SupabaseClient } from '@supabase/supabase-js';

type Row = { id: string; phone: string | null; email: string | null };
const last10 = (p: string | null | undefined) => (p || '').replace(/\D/g, '').slice(-10);
const mail = (e: string | null | undefined) => (e || '').trim().toLowerCase();

export async function loadClientCheck(db: SupabaseClient, ws: string): Promise<(who: { leadId?: string | null; phone?: string | null; email?: string | null }) => boolean> {
  const [staged, paid] = await Promise.all([
    db.from('leads').select('id, phone, email').eq('workspace_id', ws).in('stage', ['won', 'invoice_sent']).limit(1000),
    db.from('payments').select('lead_id, leads(id, phone, email)').eq('workspace_id', ws).eq('status', 'paid').limit(1000),
  ]);
  if (staged.error || paid.error) throw new Error(`clients: ${(staged.error || paid.error)!.message}`);
  const rows = [...((staged.data || []) as Row[])];
  for (const p of (paid.data || []) as unknown as { leads: Row | Row[] | null }[]) { const l = Array.isArray(p.leads) ? p.leads[0] : p.leads; if (l) rows.push(l); }
  const ids = new Set(rows.map((r) => r.id));
  const phones = new Set(rows.map((r) => last10(r.phone)).filter((p) => p.length === 10));
  const emails = new Set(rows.map((r) => mail(r.email)).filter(Boolean));
  return (w) => (!!w.leadId && ids.has(w.leadId)) || phones.has(last10(w.phone)) || (!!mail(w.email) && emails.has(mail(w.email)));
}
