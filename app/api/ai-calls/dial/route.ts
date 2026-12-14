// =============================================================================
// AI CALLER · DIALER — POST /api/ai-calls/dial   (pg_cron, every 2 minutes)
// -----------------------------------------------------------------------------
// Places the calls that are due, only when ALL of these hold:
//   • the AI Calls switch is ON, and an agent + caller number are set
//   • it is calling hours on a calling day (default Mon–Sat 11 AM–7 PM IST)
//   • under today's cap and the at-once limit
// and, for each person, right before dialling:
//   • not junk / lost / won, no upcoming call booked, not declined before
//     (on a call or on WhatsApp), and not on a call right now.
// Anyone who fails a check is taken off the list with the reason.
// Secured by CRON_SECRET, same header as the other CRM clocks.
// =============================================================================
import { NextResponse } from 'next/server';
import { adminDb, loadSettings } from '@/lib/ai-calls/server';
import { runWorkspace, releaseStuck } from '@/lib/ai-calls/dialer';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 26;


export async function POST(req: Request) {
  const secret = req.headers.get('x-cron-secret');
  if (!secret || secret !== process.env.CRON_SECRET) return NextResponse.json({ ok: false }, { status: 401 });
  const db = adminDb();
  if (!db) return NextResponse.json({ ok: false, error: 'no db' }, { status: 500 });

  const { data: all } = await db.from('ai_call_settings').select('workspace_id').eq('enabled', true);
  const report: Record<string, unknown>[] = [];
  for (const s of all || []) {
    report.push(await runWorkspace(db, await loadSettings(db, s.workspace_id as string)));
  }
  await releaseStuck(db);
  return NextResponse.json({ ok: true, report });
}
