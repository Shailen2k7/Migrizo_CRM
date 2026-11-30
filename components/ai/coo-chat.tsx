'use client';

// =============================================================================
// AI COO v4 — chat over the live CRM + WhatsApp database.
//
// An answer is worked on in short server requests that hand over to each other
// (see app/api/ai/chat/route.ts). This screen drives that: it keeps the latest
// signed checkpoint, calls back when the server hands off, and resumes from the
// checkpoint if a request is cut — so a long answer finishes instead of leaving
// "Thinking…" on screen forever. Failed answers say so and offer Retry.
//
// How a message is drawn (markdown, dashboards, Excel cards) lives in
// components/ai/coo-message.tsx.
// =============================================================================
import { useState, useRef, useEffect, useCallback } from 'react';
import { Sparkles, Plus, Send, Square, Trash2, MessageSquare, PanelLeftClose, PanelLeft, Loader2 } from 'lucide-react';
import { cn } from '@/lib/utils';
import { ChatMessage, type Msg } from './coo-message';

interface Conv { id: string; title: string; updated_at: string }

const SUGGESTIONS = [
  'Give me an Excel of all eligible tech leads from the last 5 months',
  'How many calls were booked this month, how many were completed, and how many of those turned Hot or Converted?',
  'Compare this month vs last month — leads, replies, calls, payments',
  'Who replied on WhatsApp in the last 7 days but has no note from the team?',
  'Search every note and WhatsApp chat: who asked us to call back next month?',
  'Which Hot leads have not been touched in 5 days? Give me the list in Excel',
  'How many WhatsApp messages did we send and receive today, and how many failed?',
  'Which paying clients have a payment pending or overdue?',
];

type Outcome = 'done' | 'handoff' | 'slow' | 'dropped' | 'stopped' | { error: string; setup?: boolean };

export function CooChat({ liveBadge }: { liveBadge: string }) {
  const [convs, setConvs] = useState<Conv[]>([]);
  const [activeConv, setActiveConv] = useState<string | null>(null);
  const [messages, setMessages] = useState<Msg[]>([]);
  const [input, setInput] = useState('');
  const [streaming, setStreaming] = useState(false);
  const [liveStatus, setLiveStatus] = useState('');
  const [elapsed, setElapsed] = useState(0);
  const [loadingConv, setLoadingConv] = useState(false);
  const [railOpen, setRailOpen] = useState(true);
  const [setupError, setSetupError] = useState('');
  const abortRef = useRef<AbortController | null>(null);
  const convRef = useRef<string | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const taRef = useRef<HTMLTextAreaElement>(null);
  const stickRef = useRef(true);

  const setConv = (id: string | null) => { convRef.current = id; setActiveConv(id); };

  const loadConvs = useCallback(async () => {
    try {
      const r = await fetch('/api/ai/conversations');
      const d = await r.json();
      if (d.ok) setConvs(d.conversations);
    } catch { /* ignore */ }
  }, []);
  useEffect(() => { void loadConvs(); }, [loadConvs]);

  // Follow the answer as it grows — unless the reader has scrolled up to read.
  useEffect(() => {
    const el = scrollRef.current;
    if (el && stickRef.current) el.scrollTo({ top: el.scrollHeight });
  }, [messages, streaming, liveStatus]);

  // Seconds since the question was asked, shown while working.
  useEffect(() => {
    if (!streaming) return;
    const t0 = Date.now();
    setElapsed(0);
    const id = setInterval(() => setElapsed(Math.floor((Date.now() - t0) / 1000)), 1000);
    return () => clearInterval(id);
  }, [streaming]);

  async function openConv(id: string) {
    if (streaming) stop();
    setConv(id); setLoadingConv(true); setMessages([]); setSetupError('');
    try {
      const r = await fetch(`/api/ai/conversations?id=${id}`);
      const d = await r.json();
      if (d.ok) {
        const list: Msg[] = d.messages.map((m: Msg) => ({ role: m.role, content: m.content }));
        // A question that never got an answer (an old failure) should say so, not sit silent.
        if (list.length && list[list.length - 1].role === 'user') list.push({ role: 'assistant', content: '', error: 'This question never got an answer.' });
        setMessages(list);
        stickRef.current = true;
      }
    } catch { /* ignore */ }
    setLoadingConv(false);
  }

  async function deleteConv(id: string, e: React.MouseEvent) {
    e.stopPropagation();
    if (!confirm('Delete this conversation?')) return;
    await fetch(`/api/ai/conversations?id=${id}`, { method: 'DELETE' });
    setConvs((prev) => prev.filter((c) => c.id !== id));
    if (activeConv === id) { setConv(null); setMessages([]); }
  }

  function newChat() {
    if (streaming) stop();
    setConv(null); setMessages([]); setInput(''); setSetupError('');
    taRef.current?.focus();
  }

  function stop() {
    abortRef.current?.abort();
    abortRef.current = null;
  }

  const setAnswer = (patch: Partial<Msg>) =>
    setMessages((prev) => (prev.length ? prev.slice(0, -1).concat({ ...prev[prev.length - 1], role: 'assistant', ...patch }) : prev));

  /** One server request. Resolves with how it ended. */
  async function streamOnce(payload: Record<string, unknown>, signal: AbortSignal, live: { acc: string; checkpoint: string | null }): Promise<Outcome> {
    let res: Response;
    try {
      res = await fetch('/api/ai/chat', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload), signal });
    } catch (e) {
      return (e as Error).name === 'AbortError' ? 'stopped' : 'dropped';
    }
    if (!res.ok) {
      if (res.status >= 502 && res.status <= 504) return 'dropped'; // gateway hiccup or platform timeout — resume
      const d = await res.json().catch(() => ({ error: `Request failed (${res.status})` }));
      return { error: d.error || 'Something went wrong.', setup: res.status === 501 };
    }
    const hdr = res.headers.get('x-conversation-id');
    if (hdr && !convRef.current) setConv(hdr);

    let outcome: Outcome = 'dropped';
    try {
      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';
        for (const line of lines) {
          if (!line.startsWith('data:')) continue;
          let evt: { type?: string; text?: string; state?: string; conversationId?: string; slow?: boolean; setup?: boolean };
          try { evt = JSON.parse(line.slice(5).trim()); } catch { continue; }
          switch (evt.type) {
            case 'text': live.acc += evt.text || ''; setLiveStatus(''); setAnswer({ content: live.acc }); break;
            case 'sync': live.acc = evt.text || ''; setAnswer({ content: live.acc }); break;
            case 'status': setLiveStatus(evt.text || ''); break;
            case 'checkpoint': if (evt.state) live.checkpoint = evt.state; break;
            case 'meta': if (evt.conversationId && !convRef.current) setConv(evt.conversationId); break;
            case 'handoff': outcome = evt.slow ? 'slow' : 'handoff'; break;
            case 'done': outcome = 'done'; break;
            case 'error': outcome = { error: evt.text || 'Something went wrong.', setup: evt.setup }; break;
          }
        }
      }
    } catch (e) {
      return (e as Error).name === 'AbortError' ? 'stopped' : 'dropped';
    }
    return outcome;
  }

  /** Ask a question and see it through: hand-offs, resumes, retries. */
  async function ask(text?: string, retry = false) {
    const q = (text ?? input).trim();
    if (!q || streaming) return;
    if (!retry) { setInput(''); if (taRef.current) taRef.current.style.height = 'auto'; }
    setSetupError('');
    stickRef.current = true;
    setMessages((prev) => {
      const base = retry && prev.length && prev[prev.length - 1].role === 'assistant' ? prev.slice(0, -1) : prev;
      const withQ = retry && base.length && base[base.length - 1].role === 'user' && base[base.length - 1].content === q ? base : [...base, { role: 'user' as const, content: q }];
      return [...withQ, { role: 'assistant' as const, content: '' }];
    });
    setStreaming(true);
    setLiveStatus('Reading the question…');
    const ctrl = new AbortController();
    abortRef.current = ctrl;

    const live = { acc: '', checkpoint: null as string | null };
    let handoffs = 0; let drops = 0; let slow = 0;
    let payload: Record<string, unknown> = { conversationId: convRef.current, message: q, retry };
    let failure: { error: string; setup?: boolean } | null = null;

    for (;;) {
      const outcome = await streamOnce(payload, ctrl.signal, live);
      if (outcome === 'done' || outcome === 'stopped') break;
      if (typeof outcome === 'object') { failure = outcome; break; }

      if (outcome === 'handoff') handoffs += 1;
      if (outcome === 'slow') slow += 1;
      if (outcome === 'dropped') { drops += 1; await new Promise((r) => setTimeout(r, 700 * drops)); }
      if (ctrl.signal.aborted) break;
      if (handoffs > 30 || drops > 3) { failure = { error: drops > 3 ? 'The connection kept dropping, so the answer could not finish.' : 'This question needed more work than one answer allows. Try a narrower version.' }; break; }

      setLiveStatus(outcome === 'dropped' ? 'Connection hiccup — picking up where I left off…' : 'Still working…');
      if (live.checkpoint) payload = { conversationId: convRef.current, resume: live.checkpoint, attempt: slow };
      else { live.acc = ''; setAnswer({ content: '' }); payload = { conversationId: convRef.current, message: q, retry: true, attempt: slow }; }
    }

    if (failure) {
      if (failure.setup) setSetupError(failure.error);
      setAnswer({ content: live.acc, error: failure.error });
    } else if (!live.acc.trim()) {
      setAnswer({ content: '', error: ctrl.signal.aborted ? 'Stopped before an answer was written.' : 'No answer came back.' });
    }
    setStreaming(false);
    setLiveStatus('');
    abortRef.current = null;
    void loadConvs();
  }

  function retryLast() {
    const lastUser = [...messages].reverse().find((m) => m.role === 'user');
    if (lastUser) void ask(lastUser.content, true);
  }

  const empty = messages.length === 0 && !loadingConv;

  return (
    <div className="flex h-[calc(100dvh-56px)] md:h-screen overflow-hidden animate-pageIn">
      {/* Conversation rail */}
      <div className={cn('flex-shrink-0 border-r border-border bg-surface-2/50 transition-all overflow-hidden flex flex-col', railOpen ? 'w-[240px]' : 'w-0')}>
        <div className="p-3 flex-shrink-0">
          <button onClick={newChat} className="btn btn-primary w-full justify-center"><Plus className="w-4 h-4" /> New chat</button>
        </div>
        <div className="flex-1 overflow-y-auto px-2 pb-4">
          <div className="text-[10.5px] font-bold uppercase tracking-wide text-faint px-2 mb-1.5">History</div>
          {convs.length === 0 && <div className="text-[12px] text-faint px-2 py-3">Your conversations will appear here.</div>}
          {convs.map((c) => (
            <div key={c.id} onClick={() => void openConv(c.id)}
              className={cn('group flex items-center gap-2 px-2.5 py-2 rounded-lg cursor-pointer mb-0.5 transition', activeConv === c.id ? 'bg-indigo-soft text-indigo' : 'hover:bg-surface-2 text-ink')}>
              <MessageSquare className="w-3.5 h-3.5 flex-shrink-0 opacity-60" />
              <span className="text-[12.5px] font-medium truncate flex-1">{c.title}</span>
              <button onClick={(e) => void deleteConv(c.id, e)} className="opacity-0 group-hover:opacity-100 p-1 rounded hover:bg-red-50 text-muted hover:text-red-600 transition" title="Delete"><Trash2 className="w-3 h-3" /></button>
            </div>
          ))}
        </div>
      </div>

      {/* Chat area */}
      <div className="flex-1 flex flex-col min-w-0">
        <div className="flex items-center gap-3 px-4 sm:px-6 py-3 border-b border-border flex-shrink-0">
          <button onClick={() => setRailOpen((v) => !v)} className="p-1.5 rounded-md hover:bg-surface-2 text-muted" title="Toggle history">
            {railOpen ? <PanelLeftClose className="w-4 h-4" /> : <PanelLeft className="w-4 h-4" />}
          </button>
          <div className="w-8 h-8 rounded-[9px] bg-gradient-to-br from-indigo to-[#16294E] flex items-center justify-center flex-shrink-0"><Sparkles className="w-4 h-4 text-white" /></div>
          <div className="min-w-0">
            <div className="text-[15px] font-bold text-ink leading-tight">AI COO</div>
            <div className="text-[11px] text-muted leading-tight truncate">Knows the whole CRM and every WhatsApp chat · {liveBadge}</div>
          </div>
          <span className="ml-auto hidden sm:inline-flex items-center gap-1.5 text-[10.5px] font-bold text-emerald-700 bg-emerald-50 rounded-full px-2.5 py-1">
            <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse" /> LIVE DATA
          </span>
        </div>

        <div ref={scrollRef} className="flex-1 overflow-y-auto px-4 sm:px-6 py-5"
          onScroll={(e) => { const el = e.currentTarget; stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 120; }}>
          {setupError && (
            <div className="max-w-[820px] mx-auto mb-4 bg-amber-50 border border-amber-200 rounded-xl px-4 py-3 text-[13px] text-amber-900">
              <b>Setup needed:</b> {setupError}
            </div>
          )}
          {loadingConv && <div className="max-w-[820px] mx-auto text-center text-muted text-[13px] py-10"><Loader2 className="w-4 h-4 animate-spin inline mr-2" />Loading conversation…</div>}
          {empty ? (
            <div className="max-w-[820px] mx-auto pt-8 sm:pt-12">
              <div className="text-center mb-8">
                <div className="w-14 h-14 rounded-2xl bg-gradient-to-br from-indigo to-[#16294E] flex items-center justify-center mx-auto mb-4"><Sparkles className="w-7 h-7 text-white" /></div>
                <h1 className="text-[22px] font-bold text-ink mb-1.5">Ask your COO anything</h1>
                <p className="text-[13.5px] text-muted max-w-[520px] mx-auto">Leads, notes, calls, payments, cases and every WhatsApp chat — it looks it up live, shows its work, and hands you an Excel file when you ask for a list.</p>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                {SUGGESTIONS.map((s) => (
                  <button key={s} onClick={() => void ask(s)} className="text-left panel px-4 py-3 text-[13px] text-ink hover:border-indigo hover:text-indigo transition">{s}</button>
                ))}
              </div>
            </div>
          ) : (
            <div className="max-w-[820px] mx-auto space-y-5">
              {messages.map((m, i) => {
                const last = i === messages.length - 1;
                return (
                  <ChatMessage key={i} msg={m}
                    streaming={streaming && last && m.role === 'assistant'}
                    status={streaming && last ? liveStatus : ''}
                    elapsed={elapsed}
                    onRetry={last && !streaming && m.role === 'assistant' && m.error ? retryLast : undefined} />
                );
              })}
            </div>
          )}
        </div>

        <div className="border-t border-border px-4 sm:px-6 py-3.5 flex-shrink-0">
          <div className="max-w-[820px] mx-auto flex items-end gap-2.5">
            <textarea
              ref={taRef} value={input} rows={1} placeholder="Ask anything about leads, calls, payments or WhatsApp — or ask for an Excel…"
              onChange={(e) => { setInput(e.target.value); e.target.style.height = 'auto'; e.target.style.height = Math.min(e.target.scrollHeight, 140) + 'px'; }}
              onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void ask(); } }}
              className="flex-1 px-4 py-3 border border-border rounded-2xl text-[13.5px] bg-surface text-ink placeholder:text-faint focus:border-indigo outline-none resize-none leading-relaxed"
            />
            {streaming ? (
              <button onClick={stop} className="w-11 h-11 rounded-full bg-ink text-white flex items-center justify-center flex-shrink-0" title="Stop"><Square className="w-4 h-4" /></button>
            ) : (
              <button onClick={() => void ask()} disabled={!input.trim()} className="w-11 h-11 rounded-full bg-indigo text-white flex items-center justify-center flex-shrink-0 disabled:opacity-35" title="Send"><Send className="w-[18px] h-[18px]" /></button>
            )}
          </div>
          <div className="max-w-[820px] mx-auto text-[10.5px] text-faint mt-1.5 px-1">Enter to send · Shift+Enter for a new line · every answer is looked up in the live CRM</div>
        </div>
      </div>
    </div>
  );
}
