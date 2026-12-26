// =============================================================================
// AI CALLER · DIALER LOGIC — used by the 2-minute clock and by "Test call".
// See app/api/ai-calls/dial/route.ts for the rules.
// =============================================================================
import { loadClientCheck } from '@/lib/clients';
import type { SupabaseClient } from '@supabase/supabase-js';
import { bolna, bolnaKey } from '@/lib/ai-calls/bolna';
import { inCallingWindow, todayKey, firstName, type CallSettings } from '@/lib/ai-calls/server';
import {
  CALLER_NAME, BOOK_GOAL, BOOK_REASON, PROFILE_GOAL, PROFILE_REASON,
  AUS_GOAL, AUS_REASON, AUS_KNOWLEDGE, AUS_TOPIC, GTV_KNOWLEDGE, GTV_TOPIC, DEFAULT_RATES, rupeeBlock, type RupeeRates,
} from '@/lib/ai-calls/script';

/** James's Australia tags (WhatsApp app, lib/aus/facts.ts) → how Riya names the route. */
const AUS_ROUTE_NAME: Record<string, string> = { aus_189190: 'Skilled PR, subclass 189 or 190', aus_190: 'Skilled Nominated visa, subclass 190', aus_858: 'National Innovation Visa, subclass 858' };

/** True once Bolna's agent has the prompt with the {{knowledge}} block (Update agent pressed after 21 Dec 2026). */
async function ausScriptLive(agentId: string | null): Promise<boolean> {
  if (!agentId) return false;
  try { return JSON.stringify(await bolna(`/v2/agent/${encodeURIComponent(agentId)}`, { timeoutMs: 8000 })).includes('{{knowledge}}'); }
  catch { return false; }
}
import { zonedToUtc } from '@/lib/scheduler/slots';

/** Today's rupee rates, as kept by the chat app (relay_settings "fx_inr"). A sensible default when missing: a call is never held up for it. */
async function rupeeRates(db: SupabaseClient, ws: string): Promise<RupeeRates> {
  try {
    const { data } = await db.from('relay_settings').select('value').eq('workspace_id', ws).eq('key', 'fx_inr').maybeSingle();
    const r = JSON.parse((data as { value: string } | null)?.value || 'null') as RupeeRates | null;
    if (r && r.GBP > 80 && r.GBP < 200 && r.AUD > 35 && r.AUD < 110) return r;
  } catch { /* the default below */ }
  return DEFAULT_RATES;
}

interface QueuedRow {
  id: string; workspace_id: string; lead_id: string | null; name: string | null; phone_e164: string;
  attempt: number; is_test: boolean; created_by: string | null;
}


/** Calls Bolna never reported back on: free their place after 30 minutes. */
export async function releaseStuck(db: SupabaseClient) {
  const cutoff = new Date(Date.now() - 30 * 60000).toISOString();
  await db.from('ai_calls').update({ status: 'failed', error: 'no result from Bolna after 30 minutes', updated_at: new Date().toISOString() })
    .in('status', ['dialing', 'ongoing']).lt('dialed_at', cutoff);
}

export async function runWorkspace(db: SupabaseClient, s: CallSettings, opts: { onlyId?: string } = {}) {
  const ws = s.workspace_id;
  if (!bolnaKey()) return { ws, skipped: 'BOLNA_API_KEY not set' };
  if (!s.agent_id || !s.from_number) return { ws, skipped: 'agent or caller number not set' };
  if (!opts.onlyId && !inCallingWindow(s)) return { ws, skipped: 'outside calling hours' };

  // today's count and calls in progress
  const t = todayKey(s.timezone);
  const [y, m, d] = t.split('-').map(Number);
  const dayStart = zonedToUtc(s.timezone, y, m, d, 0, 0).toISOString();
  const [{ count: today }, { count: live }] = await Promise.all([
    db.from('ai_calls').select('id', { count: 'exact', head: true }).eq('workspace_id', ws).eq('is_test', false).gte('dialed_at', dayStart),
    db.from('ai_calls').select('id', { count: 'exact', head: true }).eq('workspace_id', ws).in('status', ['dialing', 'ongoing']),
  ]);
  const room = opts.onlyId ? 1 : Math.min(s.max_concurrent - (live || 0), s.daily_cap - (today || 0));
  if (room <= 0) return { ws, skipped: 'cap or at-once limit reached', today, live };

  let q = db.from('ai_calls').select('id, workspace_id, lead_id, name, phone_e164, attempt, is_test, created_by')
    .eq('workspace_id', ws).eq('status', 'queued');
  q = opts.onlyId ? q.eq('id', opts.onlyId) : q.lte('due_at', new Date().toISOString()).eq('is_test', false);
  const { data: due } = await q.order('attempt', { ascending: true }).order('due_at', { ascending: true }).limit(room * 3);

  const offerPhones = await newYearOfferPhones(db, ws);
  let ausLive: boolean | undefined;
  const placed: string[] = [], dropped: Record<string, string> = {};
  for (const row of (due || []) as QueuedRow[]) {
    if (placed.length >= room) break;
    const why = row.is_test ? null : await reasonNotToCall(db, row);
    if (why) {
      dropped[row.id] = why;
      await db.from('ai_calls').update({ status: 'cancelled', error: why, updated_at: new Date().toISOString() }).eq('id', row.id);
      continue;
    }
    // claim it first so two clocks never dial the same person
    const { data: claimed } = await db.from('ai_calls').update({ status: 'dialing', dialed_at: new Date().toISOString(), updated_at: new Date().toISOString() })
      .eq('id', row.id).eq('status', 'queued').select('id');
    if (!claimed?.length) continue;
    try {
      const lead = row.lead_id
        ? (await db.from('leads').select('full_name, eligibility, eligibility_source, profile_received, cv_path, intake, industry, tags').eq('id', row.lead_id).maybeSingle()).data
        : null;
      const fullName = String(lead?.full_name || row.name || '');
      // BOOK call when their profile was really seen (a CV, or a verdict from the CV or the team) and they are eligible;
      // otherwise a PROFILE call (Shailen, 21 Dec 2026). A call with no lead (a test) is a BOOK call.
      const seen = !!lead?.profile_received || !!lead?.cv_path || ['ai', 'manual'].includes(String(lead?.eligibility_source || ''));
      const book = !lead || (['eligible', 'highly_eligible'].includes(String(lead.eligibility || '')) && seen);
      // AUSTRALIA (21 Dec 2026): her Australia words, only for leads James assessed as a fit, and only once
      // Bolna has the new script (Update agent pressed after this was deployed).
      const tags: string[] = Array.isArray(lead?.tags) ? (lead!.tags as string[]) : [];
      const aus = tags.includes('australia');
      if (aus) {
        const fit = tags.find((t) => AUS_ROUTE_NAME[t]);
        ausLive ??= await ausScriptLive(s.agent_id);
        const why = !fit ? 'an Australia lead not assessed as a fit' : !ausLive ? "Riya's Australia script is not on Bolna yet: press Update agent on the AI Calls page" : '';
        if (why) {
          await db.from('ai_calls').update({ status: 'cancelled', error: why, updated_at: new Date().toISOString() }).eq('id', row.id);
          dropped[row.id] = why;
          continue;
        }
      }
      const ausRoute = AUS_ROUTE_NAME[tags.find((t) => AUS_ROUTE_NAME[t]) || ''] || '';
      const first = firstName(fullName);
      const vars: Record<string, string> = {
        first_name: first === 'there' ? 'the customer' : first,
        greeting: first === 'there' ? 'Hi, is this a good moment to talk?' : `Hi, am I speaking with ${first}?`,
        caller_name: CALLER_NAME,
        eligibility_line: aus
          ? `Our team assessed their profile on WhatsApp as a fit for the ${ausRoute}.`
          : !book
          ? 'They have not shared their CV yet, so Shailen has not seen their profile.'
          : lead?.eligibility === 'highly_eligible'
            ? 'Shailen has reviewed their profile and it looks strong: highly eligible.'
            : 'Shailen has reviewed their profile and it looks eligible.',
        form_line: formLine(lead?.intake, lead?.industry),
        goal_block: aus ? AUS_GOAL : book ? BOOK_GOAL : PROFILE_GOAL,
        reason_step: aus ? AUS_REASON : book ? BOOK_REASON : PROFILE_REASON,
        ...(aus ? AUS_TOPIC : GTV_TOPIC),
        knowledge: aus ? AUS_KNOWLEDGE : GTV_KNOWLEDGE,
        aus_route: ausRoute,
        fee_line: offerPhones.has(row.phone_e164)
          ? "Migrizo's professional fee is £2,000 for them, because they received the New Year offer of £1,000 off the usual £3,000. It is paid in instalments; Shailen confirms the exact split on the call. If they ask when the offer ends, say it is for a limited period; never give a date."
          : "Migrizo's professional fee is a fixed £3,000, paid in four instalments as the work progresses: £500 at the start, £1,000, £1,000, and £500 at endorsement submission.",
        // the live tools send this back, so the CRM knows which call (and whether it is a test)
        ai_call_id: row.id,
      };
      // The goal and reason texts mention their name: filled in here, so nothing depends on Bolna filling a value inside a value.
      for (const k of ['goal_block', 'reason_step'] as const) vars[k] = vars[k].split('{{first_name}}').join(vars.first_name).split('{{aus_route}}').join(ausRoute);
      vars.knowledge = vars.knowledge.split('{{fee_line}}').join(vars.fee_line) + rupeeBlock(await rupeeRates(db, ws), aus, offerPhones.has(row.phone_e164));
      const call = await bolna<{ execution_id?: string; status?: string }>('/call', {
        method: 'POST',
        body: { agent_id: s.agent_id, recipient_phone_number: row.phone_e164, from_phone_number: s.from_number, user_data: vars },
      });
      if (!call.execution_id) throw new Error(`Bolna did not start the call (${call.status || 'no id'})`);
      // retell_call_id holds the voice platform's call id (now Bolna's execution id)
      await db.from('ai_calls').update({ retell_call_id: call.execution_id, updated_at: new Date().toISOString() }).eq('id', row.id);
      placed.push(row.id);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      await db.from('ai_calls').update({ status: 'failed', error: msg.slice(0, 300), updated_at: new Date().toISOString() }).eq('id', row.id);
      dropped[row.id] = msg;
      // an account-level problem (key, number, credit) would fail every call: stop this run
      if (/40[13]|402|credit|balance|payment|from_phone_number|phone number/i.test(msg)) break;
    }
  }
  return { ws, placed: placed.length, dropped, today, live };
}

/** What they told us on the enquiry form, for the caller to confirm rather than ask again. */
function formLine(intake: unknown, industry: unknown): string {
  const f = (intake && typeof intake === 'object' ? intake : {}) as Record<string, unknown>;
  const field = String(f.expertise || '').replace(/_+$/, '') || ({ tech: 'technology', research: 'research', art: 'arts' } as Record<string, string>)[String(industry || '')] || '';
  const parts = [field && `field: ${field}`, f.experience && `experience: ${f.experience}`, f.current_role && `role: ${f.current_role}`, f.evidence && `achievements: ${f.evidence}`]
    .filter(Boolean).map((x) => String(x).slice(0, 80));
  return parts.length ? `On the enquiry form they said: ${parts.join('; ')}.` : '';
}

/** Null when it's fine to call this person now; otherwise the reason not to. */
async function reasonNotToCall(db: SupabaseClient, row: QueuedRow): Promise<string | null> {
  if (!row.lead_id) return null;
  const { data: lead } = await db.from('leads').select('stage, retired_at, won_at').eq('id', row.lead_id).maybeSingle();
  if (!lead) return 'lead deleted';
  if (['junk', 'lost', 'won'].includes(lead.stage) || lead.won_at) return `stage is ${lead.stage}`;
  if (lead.retired_at) return 'lead retired';
  if ((await loadClientCheck(db, row.workspace_id))({ leadId: row.lead_id, phone: row.phone_e164 })) return 'a paying client';
  const [{ data: mtg }, { data: declined }, { data: onCall }] = await Promise.all([
    db.from('meetings').select('id').eq('lead_id', row.lead_id).eq('status', 'upcoming').gte('starts_at', new Date().toISOString()).limit(1),
    db.from('ai_calls').select('id').eq('lead_id', row.lead_id).in('outcome', ['not_interested', 'wrong_number']).limit(1),
    db.from('ai_calls').select('id').eq('lead_id', row.lead_id).in('status', ['dialing', 'ongoing']).limit(1),
  ]);
  if (mtg?.length) return 'already has a call booked';
  if (declined?.length) return 'declined on an earlier call';
  if (onCall?.length) return 'on another call right now';
  if (await declinedOnWhatsApp(db, row)) return 'said no on WhatsApp';
  return null;
}

async function declinedOnWhatsApp(db: SupabaseClient, row: QueuedRow): Promise<boolean> {
  const { data: convs } = await db.from('relay_conversations').select('id').eq('workspace_id', row.workspace_id)
    .or(`lead_id.eq.${row.lead_id},phone_e164.eq.${row.phone_e164}`).limit(5);
  const keys = (convs || []).map((c) => `ai:${c.id}`);
  if (!keys.length) return false;
  const { data } = await db.from('relay_settings').select('value').eq('workspace_id', row.workspace_id).in('key', keys);
  return (data || []).some((r) => { try { return !!JSON.parse(r.value as string).noChase; } catch { return false; } });
}

/** Phones that were sent the New Year £1,000-off WhatsApp offer: the caller quotes £2,000 to them. */
async function newYearOfferPhones(db: SupabaseClient, ws: string): Promise<Set<string>> {
  try {
    const { data: camps } = await db.from('relay_campaigns').select('id').eq('workspace_id', ws).like('name', 'New Year £1,000%');
    const ids = (camps || []).map((c) => c.id);
    if (!ids.length) return new Set();
    const { data } = await db.from('relay_campaign_recipients').select('phone_e164').in('campaign_id', ids).eq('status', 'sent');
    return new Set((data || []).map((r) => r.phone_e164 as string));
  } catch { return new Set(); }
}
