// CRON: Australia brochure emails (Shailen, 21 Dec 2026). Calls /api/aus/brochure
// every 15 minutes; the route does nothing unless the "aus_email" switch is on.
export default async (): Promise<Response> => {
  const secret = process.env.CRON_SECRET;
  const base = process.env.URL || 'https://crm.migrizo.com';
  if (!secret) return new Response('CRON_SECRET is not set', { status: 500 });
  try {
    const res = await fetch(`${base}/api/aus/brochure`, { method: 'POST', headers: { 'x-cron-secret': secret }, signal: AbortSignal.timeout(25_000) });
    console.log(`[aus-brochure] HTTP ${res.status} ${(await res.text()).slice(0, 300)}`);
    return new Response(null, { status: res.ok ? 200 : 502 });
  } catch (e) {
    console.error('[aus-brochure] failed', e);
    return new Response(null, { status: 500 });
  }
};

export const config = { schedule: '7-59/15 * * * *' };
