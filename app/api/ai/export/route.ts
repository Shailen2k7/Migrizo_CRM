// =============================================================================
// AI COO — Excel download.
// The chat hands the browser a signed recipe for each file. This endpoint
// checks the signature, re-runs the recipe as the signed-in user (so row-level
// security applies and the data is current), and returns the .xlsx.
// =============================================================================
import { createClient } from '@/lib/supabase/server';
import { unseal } from '@/lib/ai/sign';
import { type ExportSpec, EXPORT_PURPOSE, SqlNotInstalled, runDataset, toXlsx, safeFileName } from '@/lib/ai/export';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const fail = (status: number, error: string) => new Response(JSON.stringify({ error }), { status, headers: { 'Content-Type': 'application/json' } });

export async function POST(req: Request) {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return fail(401, 'Your session has expired — please sign in again.');
  const { data: membership } = await supabase.from('workspace_members')
    .select('workspace_id').eq('user_id', user.id).limit(1).single();
  if (!membership) return fail(403, 'No workspace');

  let token: unknown;
  try { token = (await req.json())?.token; } catch { return fail(400, 'Bad request'); }
  const spec = unseal<ExportSpec>(EXPORT_PURPOSE, token);
  if (!spec || spec.v !== 1) return fail(400, 'This download link is no longer valid — ask the AI COO for the file again.');
  if (spec.ws !== membership.workspace_id) return fail(403, 'This file belongs to another workspace.');

  try {
    const ds = await runDataset(supabase, spec);
    const buf = toXlsx(spec.title, ds);
    const name = `${safeFileName(spec.title)}.xlsx`;
    return new Response(new Uint8Array(buf), {
      headers: {
        'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'Content-Disposition': `attachment; filename="${name.replace(/[^\x20-\x7e]/g, '-')}"; filename*=UTF-8''${encodeURIComponent(name)}`,
        'Cache-Control': 'no-store',
        'x-rows': String(ds.rows.length),
      },
    });
  } catch (e) {
    if (e instanceof SqlNotInstalled) return fail(503, e.message);
    return fail(500, `Could not build the file: ${(e as Error).message?.slice(0, 200) || 'unknown error'}`);
  }
}
