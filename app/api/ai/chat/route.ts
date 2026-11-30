// =============================================================================
// AI COO v4 — chat endpoint.
//
// The model answers in a loop: think → query the live database with tools →
// think → write. v3 ran that whole loop inside ONE request and assumed it had
// two minutes. The hosting platform stops a request at 60 seconds, so longer
// answers were killed mid-way: nothing was saved and the screen sat on
// "Thinking…" forever.
//
// v4 makes an answer RESUMABLE. Each request does a bounded slice of work.
// After every tool round it sends the browser a signed checkpoint; when the
// slice is nearly used up it hands off, and the browser immediately calls back
// with the checkpoint to carry on. An answer can take as long as it needs, no
// single request comes near the limit, and if a request does die the browser
// resumes from the last checkpoint instead of losing everything.
// =============================================================================
import Anthropic from '@anthropic-ai/sdk';
import { createClient } from '@/lib/supabase/server';
import { BRIEF, buildLiveBoard } from '@/lib/ai/context';
import { TOOL_DEFS, runTool, toolStatusLabel, type CooFile, type ToolContext } from '@/lib/ai/tools';
import { seal, unseal } from '@/lib/ai/sign';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

// The platform stops a request at 60 seconds. If that ever changes, these two can be tuned from the environment.
const ms = (name: string, dflt: number) => { const n = Number(process.env[name]); return Number.isFinite(n) && n > 0 ? n : dflt; };
const START_BY_MS = ms('AI_COO_START_BY_MS', 24_000);  // never START a model call later than this into a request
const HARD_STOP_MS = ms('AI_COO_HARD_STOP_MS', 50_000); // a call still running now is stopped and redone in a fresh request
const TOOLS_BY_MS = ms('AI_COO_TOOLS_BY_MS', 34_000);   // never START a batch of lookups later than this
const TOOL_TIMEOUT_MS = 18_000;  // one lookup may not hold a request longer than this
const MAX_ROUNDS = 10;           // tool round-trips per answer
const MAX_TOTAL_MS = 4 * 60_000; // after this the model is told to answer with what it has
const GIVE_UP_MS = 10 * 60_000;  // an answer older than this can no longer be resumed
const HISTORY_TURNS = 20;
const STATE_PURPOSE = 'ai-coo-run-v1';

type Msg = Anthropic.Beta.Messages.BetaMessageParam;
type Block = Anthropic.Beta.Messages.BetaContentBlockParam;

interface RunState {
  v: 1; uid: string; conv: string;
  asOf: string;        // created_at of the question — history is read up to here, always the same way
  board: string;       // the live board, frozen for this answer
  sqlReady: boolean;
  work: Msg[];         // this answer's tool rounds so far
  text: string;        // answer text written so far
  files: CooFile[];
  round: number;
  t0: number;
}

interface Body { conversationId?: string | null; message?: string; resume?: string; retry?: boolean; attempt?: number }

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

/** Stored answers carry signed file recipes; the model only needs to know a file was delivered. */
function forModel(content: string): string {
  const t = content.replace(/```coo-file\s*\n?([\s\S]*?)```/g, (_m, j: string) => {
    try { const f = JSON.parse(j) as CooFile; return `[Excel file delivered to the user: "${f.name}", ${f.rows} rows. ${f.about}]`; } catch { return '[Excel file delivered to the user]'; }
  }).trim();
  return t.length > 6000 ? `${t.slice(0, 6000)}\n…(earlier answer shortened)` : t;
}

const fileBlock = (f: CooFile) => `\n\n\`\`\`coo-file\n${JSON.stringify(f)}\n\`\`\``;

export async function POST(req: Request) {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) return json(501, { error: 'AI not configured. Add ANTHROPIC_API_KEY in Netlify environment variables.' });

  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return json(401, { error: 'Your session has expired — please sign in again.' });
  const { data: membership } = await supabase.from('workspace_members')
    .select('workspace_id').eq('user_id', user.id).limit(1).single();
  if (!membership) return json(403, { error: 'No workspace' });
  const workspaceId = membership.workspace_id as string;

  let body: Body;
  try { body = await req.json(); } catch { return json(400, { error: 'Bad JSON' }); }
  const tReq = Date.now();

  // ---- work out where this answer stands ---------------------------------------
  let state: RunState;
  if (body.resume) {
    const s = unseal<RunState>(STATE_PURPOSE, body.resume);
    if (!s || s.v !== 1 || s.uid !== user.id) return json(400, { error: 'This answer can no longer be resumed — please ask again.' });
    if (Date.now() - s.t0 > GIVE_UP_MS) return json(400, { error: 'This answer took too long and was stopped — please ask again, a little narrower.' });
    state = s;
  } else {
    const message = (body.message || '').trim();
    if (!message) return json(400, { error: 'Empty message' });
    if (message.length > 8000) return json(400, { error: 'That message is too long — please shorten it.' });

    let conversationId = body.conversationId || null;
    if (conversationId) {
      const { data: conv } = await supabase.from('ai_conversations').select('id').eq('id', conversationId).eq('user_id', user.id).maybeSingle();
      if (!conv) conversationId = null;
    }
    if (!conversationId) {
      const { data: conv, error } = await supabase.from('ai_conversations')
        .insert({ workspace_id: workspaceId, user_id: user.id, title: message.slice(0, 60) })
        .select('id').single();
      if (error || !conv) return json(500, { error: 'Could not start the conversation — please try again.' });
      conversationId = conv.id as string;
    }

    // A retry re-asks the question already stored; do not store it twice.
    let asOf: string | null = null;
    if (body.retry) {
      const { data: last } = await supabase.from('ai_messages').select('role, content, created_at')
        .eq('conversation_id', conversationId).order('created_at', { ascending: false }).limit(1).maybeSingle();
      if (last && last.role === 'user' && last.content === message) asOf = last.created_at as string;
    }
    if (!asOf) {
      const { data: ins, error } = await supabase.from('ai_messages')
        .insert({ conversation_id: conversationId, workspace_id: workspaceId, role: 'user', content: message })
        .select('created_at').single();
      if (error || !ins) return json(500, { error: 'Could not save your message — please try again.' });
      asOf = ins.created_at as string;
      await supabase.from('ai_conversations').update({ updated_at: new Date().toISOString() }).eq('id', conversationId);
    }

    const board = await buildLiveBoard(supabase, workspaceId, user.id);
    state = { v: 1, uid: user.id, conv: conversationId, asOf, board: board.text, sqlReady: board.sqlReady, work: [], text: '', files: [], round: 0, t0: Date.now() };
  }

  // ---- the conversation so far (read the same way on every request of an answer) --
  const { data: prior } = await supabase.from('ai_messages')
    .select('role, content, created_at').eq('conversation_id', state.conv).lte('created_at', state.asOf)
    .order('created_at', { ascending: false }).limit(HISTORY_TURNS + 1);
  const history: Msg[] = [];
  for (const m of (prior || []).reverse()) {
    if (m.role !== 'user' && m.role !== 'assistant') continue;
    const text = m.role === 'assistant' ? forModel(String(m.content || '')) : String(m.content || '').trim();
    if (!text) continue;
    const last = history[history.length - 1];
    if (last && last.role === m.role) last.content = `${last.content as string}\n\n${text}`;
    else if (!history.length && m.role === 'assistant') continue;
    else history.push({ role: m.role, content: text });
  }
  if (!history.length || history[history.length - 1].role !== 'user') return json(400, { error: 'Could not find your question — please ask again.' });

  // ---- the stream -----------------------------------------------------------------
  const model = process.env.ANTHROPIC_MODEL || 'claude-opus-5-5';
  const effort = (['low', 'medium', 'high'].includes(process.env.AI_COO_EFFORT || '') ? process.env.AI_COO_EFFORT : 'medium') as 'low' | 'medium' | 'high';
  const client = new Anthropic({ apiKey });
  const tools = (state.sqlReady ? TOOL_DEFS : TOOL_DEFS.filter((t) => t.name !== 'run_sql')) as Anthropic.Beta.Messages.BetaToolUnion[];
  const ctx: ToolContext = { db: supabase, ws: workspaceId, files: state.files };
  const attempt = Math.max(0, Number(body.attempt) || 0);

  const encoder = new TextEncoder();
  let ctrl: ReadableStreamDefaultController<Uint8Array> | null = null;
  let closed = false;
  let cancelled = false;
  let running: { abort: () => void } | null = null;
  const send = (evt: unknown) => { if (ctrl && !closed) { try { ctrl.enqueue(encoder.encode(`data: ${JSON.stringify(evt)}\n\n`)); } catch { closed = true; } } };

  let full = state.text;
  let slowWithFullWindow = false;
  let pendingBreak = false;
  const emitText = (text: string) => {
    if (!text) return;
    if (pendingBreak) { pendingBreak = false; if (full && !/\n\s*$/.test(full)) { full += '\n\n'; send({ type: 'text', text: '\n\n' }); } }
    full += text; send({ type: 'text', text });
  };
  const status = (text: string) => send({ type: 'status', text });

  /** One model call. Streams text; stops itself before the platform would. */
  async function callModel(forceFinal: boolean, brief: boolean): Promise<Anthropic.Beta.Messages.BetaMessage | 'slow'> {
    const hadFullWindow = Date.now() - tReq < 8_000;
    const messages: Msg[] = [...history, ...state.work].map((m) => ({ ...m }));
    const lastMsg = messages[messages.length - 1];
    const extra: string[] = [];
    if (forceFinal) extra.push('You have used your lookup budget for this answer. Do not call more tools: answer now from what you have gathered, and say plainly what you could not check.');
    if (brief) extra.push('Keep this reply short: the key answer, one small table at most, under 150 words. Put any long list in an Excel file instead.');
    const blocks: Block[] = typeof lastMsg.content === 'string' ? [{ type: 'text', text: lastMsg.content }] : [...(lastMsg.content as Block[])];
    for (const t of extra) blocks.push({ type: 'text', text: t });
    // Cache everything up to here, so each further round re-reads it at a fraction of the cost.
    const tail = blocks[blocks.length - 1];
    if (tail.type === 'text' || tail.type === 'tool_result') blocks[blocks.length - 1] = { ...tail, cache_control: { type: 'ephemeral' } };
    lastMsg.content = blocks;

    const stream = client.beta.messages.stream({
      model,
      max_tokens: brief ? 6000 : 12000,
      system: [
        { type: 'text', text: BRIEF, cache_control: { type: 'ephemeral' } },
        { type: 'text', text: state.board },
      ],
      messages,
      tools,
      ...(forceFinal ? { tool_choice: { type: 'none' as const } } : {}),
      output_config: { effort: brief ? 'low' : effort },
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
    });
    stream.on('text', (delta) => emitText(delta));

    let timedOut = false;
    running = stream;
    const left = HARD_STOP_MS - (Date.now() - tReq);
    const timer = setTimeout(() => { timedOut = true; stream.abort(); }, Math.max(left, 1000));
    try {
      return await stream.finalMessage();
    } catch (err) {
      if (timedOut) { slowWithFullWindow = hadFullWindow; return 'slow'; }
      throw err;
    } finally {
      clearTimeout(timer);
      running = null;
    }
  }

  const out = new ReadableStream<Uint8Array>({
    start(controller) {
      ctrl = controller;
      const heartbeat = setInterval(() => { if (!closed) { try { controller.enqueue(encoder.encode(': keep-alive\n\n')); } catch { /* closed */ } } }, 8000);
      let finished = false;   // the answer is complete (or failed for good) — save it. A hand-off saves nothing yet.

      /** A lookup that fails or stalls becomes an error the model can read — never a dead request. */
      const runBounded = (tu: Anthropic.Beta.Messages.BetaToolUseBlockParam) => Promise.race([
        runTool(ctx, tu.name, tu.input),
        new Promise<{ content: string; isError: boolean }>((resolve) => setTimeout(() => resolve({
          content: JSON.stringify({ error: `This lookup took longer than ${TOOL_TIMEOUT_MS / 1000} seconds and was stopped. Narrow it (shorter date range, fewer joins, aggregate instead of listing) and try again.` }),
          isError: true,
        }), TOOL_TIMEOUT_MS)),
      ]);
      /** Lookups the model asked for in its last turn that have not been run yet. */
      const pendingTools = (): Anthropic.Beta.Messages.BetaToolUseBlockParam[] => {
        const last = state.work[state.work.length - 1];
        if (!last || last.role !== 'assistant' || typeof last.content === 'string') return [];
        return (last.content as Block[]).filter((b): b is Anthropic.Beta.Messages.BetaToolUseBlockParam => b.type === 'tool_use');
      };
      const checkpoint = () => { state.text = full; state.files = ctx.files; send({ type: 'checkpoint', state: seal(STATE_PURPOSE, state) }); };

      (async () => {
        send({ type: 'meta', conversationId: state.conv });
        if (body.resume) send({ type: 'sync', text: state.text });
        status(state.round === 0 && !state.work.length ? 'Reading the question…' : 'Picking up where I left off…');
        let didWork = false; // every request does at least one step before it may hand off

        for (;;) {
          if (cancelled) return;
          const sinceReq = Date.now() - tReq;

          // ---- step A: run the lookups the last turn asked for, together ----
          const pend = pendingTools();
          if (pend.length) {
            if (didWork && sinceReq > TOOLS_BY_MS) { send({ type: 'handoff' }); return; }
            const labels = pend.map((tu) => toolStatusLabel(tu.name, tu.input));
            status(labels.length > 2 ? `${labels[0]} (+${labels.length - 1} more lookups)` : labels.join(' · '));
            const results = await Promise.all(pend.map(async (tu): Promise<Anthropic.Beta.Messages.BetaToolResultBlockParam> => {
              const r = await runBounded(tu);
              return { type: 'tool_result', tool_use_id: tu.id, content: r.content, ...(r.isError ? { is_error: true } : {}) };
            }));
            if (cancelled) return;
            state.work.push({ role: 'user', content: results });
            state.round += 1;
            checkpoint();
            status(ctx.files.length ? 'File ready — writing the summary…' : 'Reading the results…');
            pendingBreak = true;
            didWork = true;
            continue;
          }

          // ---- step B: one model call ----
          if (didWork && sinceReq > START_BY_MS) { send({ type: 'handoff' }); return; }
          const overBudget = state.round >= MAX_ROUNDS || Date.now() - state.t0 > MAX_TOTAL_MS;
          const res = await callModel(overBudget, attempt >= 1);
          didWork = true;
          if (cancelled) return;

          if (res === 'slow') {
            // The call outran this request. Its half-written text is dropped and the call is redone
            // in a fresh request. Only a call that had the whole window counts as genuinely slow.
            if (!slowWithFullWindow) { send({ type: 'handoff' }); return; }
            if (attempt >= 2) {
              full = state.text;
              send({ type: 'sync', text: full });
              emitText(`${full ? '\n\n' : ''}⚠️ This answer is taking too long to write. Ask for a narrower slice (a shorter period, or one question at a time), or ask for it as an Excel file.`);
              finished = true; return;
            }
            send({ type: 'handoff', slow: true }); return;
          }

          if (res.stop_reason === 'refusal') { emitText(`${full ? '\n\n' : ''}_(The AI safety check declined this question. Try rephrasing it.)_`); finished = true; return; }
          if (res.stop_reason === 'max_tokens') { emitText('\n\n_(The answer was cut short — ask me to continue.)_'); finished = true; return; }
          if (res.stop_reason === 'pause_turn') { state.work.push({ role: 'assistant', content: res.content as Block[] }); continue; }

          const wantsTools = res.stop_reason === 'tool_use' && res.content.some((b) => b.type === 'tool_use');
          if (!wantsTools) { finished = true; return; }
          state.work.push({ role: 'assistant', content: res.content as Block[] });
          checkpoint(); // the lookups can now be run by this request or, if time is short, the next
        }
      })()
        .catch((err) => {
          if (cancelled) return; // the reader went away (Stop, or a cut connection): nothing to report
          const e = explain(err, model);
          if (full.trim() || state.work.length) { emitText(`${full ? '\n\n' : ''}⚠️ ${e.text}`); finished = true; }
          else send({ type: 'error', text: e.text, setup: e.setup });
        })
        .finally(async () => {
          clearInterval(heartbeat);
          status('');
          try {
            // Only a finished answer is saved. A hand-off continues in the next request, and a cut
            // connection is resumed by the browser — saving a half answer here would duplicate it.
            if (finished) {
              // Files made along the way are attached under the answer, whatever happened after.
              const seen = new Set<string>();
              for (const f of ctx.files) { if (seen.has(f.token)) continue; seen.add(f.token); const b = fileBlock(f); full += b; send({ type: 'text', text: b }); }
              if (full.trim()) {
                await supabase.from('ai_messages').insert({ conversation_id: state.conv, workspace_id: workspaceId, role: 'assistant', content: full });
                await supabase.from('ai_conversations').update({ updated_at: new Date().toISOString() }).eq('id', state.conv);
              }
              send({ type: 'done' });
            }
          } catch (e) { console.error('[ai-coo] could not save the answer:', (e as Error).message); send({ type: 'done' }); }
          closed = true;
          try { controller.close(); } catch { /* already closed */ }
        });
    },
    cancel() {
      cancelled = true; closed = true;
      try { running?.abort(); } catch { /* nothing running */ }
    },
  });

  return new Response(out, {
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'X-Accel-Buffering': 'no',
      'x-conversation-id': state.conv,
    },
  });
}

/** A failed call, in words the team can act on. */
function explain(err: unknown, model: string): { text: string; setup?: boolean } {
  if (err instanceof Anthropic.APIError) {
    const raw = (err.message || '').toLowerCase();
    if (raw.includes('credit balance')) {
      return { setup: true, text: 'The Anthropic account is out of credit. Top up at console.anthropic.com → Billing, then try again.' };
    }
    if (err instanceof Anthropic.AuthenticationError || err instanceof Anthropic.PermissionDeniedError) {
      return { setup: true, text: 'The ANTHROPIC_API_KEY in Netlify is invalid or revoked. Create a new key at console.anthropic.com and update it in Netlify → Environment variables.' };
    }
    if (err instanceof Anthropic.NotFoundError) {
      return { setup: true, text: `The AI model "${model}" isn't available to this account. Remove or correct ANTHROPIC_MODEL in Netlify (leave it empty to use the default).` };
    }
    if (err instanceof Anthropic.RateLimitError) {
      return { text: 'Too many AI requests right now — wait a minute and try again.' };
    }
    if (err instanceof Anthropic.BadRequestError) {
      return { text: `The AI rejected the request: ${err.message.replace(/^\d+\s*/, '').slice(0, 220)}` };
    }
    if (err instanceof Anthropic.APIConnectionError) {
      return { text: 'Could not reach the AI service — please try again.' };
    }
    if ((err.status ?? 0) >= 500) {
      return { text: 'The AI service is temporarily busy — please try again in a moment.' };
    }
    return { text: `AI request failed (${err.status ?? 'error'}): ${err.message.slice(0, 200)}` };
  }
  console.error('[ai-coo] unexpected error:', err);
  return { text: 'Something went wrong while answering — please try again.' };
}
