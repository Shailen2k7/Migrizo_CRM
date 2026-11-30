# AI COO (v4) — the brain of the CRM and the WhatsApp Chat CRM

Ask it anything about leads, notes, calls, payments, cases and WhatsApp chats.
It looks the answer up in the live database, shows what it is doing, and hands
over an Excel file when you ask for a list.

## How it works

| Piece | File | What it does |
|---|---|---|
| Chat screen | `components/ai/coo-chat.tsx`, `components/ai/coo-message.tsx` | Sends questions, follows the answer across requests, draws tables, dashboards and Excel cards |
| Chat endpoint | `app/api/ai/chat/route.ts` | Runs the model + tools loop in short, resumable slices |
| Excel endpoint | `app/api/ai/export/route.ts` | Rebuilds a file from its signed recipe and returns the `.xlsx` |
| Brief + live board | `lib/ai/context.ts` | Who the COO is, the data dictionary, house rules, today's numbers |
| Tools | `lib/ai/tools.ts`, `lib/ai/leads.ts`, `lib/ai/export.ts` | Lead filters, notes / WhatsApp search, period metrics, SQL, Excel |
| Signing | `lib/ai/sign.ts` | Signs resume checkpoints and Excel recipes so the browser cannot alter them |
| SQL engine | `supabase/migrations/133_ai_coo_sql.sql` | `ai_sql()` — one read-only SELECT, run as the signed-in user |

### Why answers no longer get stuck
The host stops any request at 60 seconds. v3 ran the whole answer in one
request, so longer answers were killed, nothing was saved, and the screen sat
on "Thinking…". v4 works in slices: after each step the server sends the
browser a signed checkpoint; near the time limit it hands off and the browser
calls straight back to continue. If a request is cut, the browser resumes from
the last checkpoint. A failed answer says so and offers **Try again**.

### The SQL engine is read-only by construction
`ai_sql()` runs as the signed-in team member (row-level security applies), in a
read-only transaction, accepts a single `SELECT`, refuses comments, system
schemas, identity-changing functions and tables that hold credentials or other
apps' data, caps rows at 20,000 and time at 8 seconds.

## Settings (Netlify → Environment variables)

| Variable | Needed? | Meaning |
|---|---|---|
| `ANTHROPIC_API_KEY` | yes (already set) | The AI key |
| `ANTHROPIC_MODEL` | no | Leave empty for the default (`claude-opus-5-5`) |
| `AI_COO_EFFORT` | no | `low`, `medium` (default) or `high` — speed vs depth |
| `AI_STATE_SECRET` | no | Signing secret; falls back to `CRON_SECRET` |

## Install
1. Run `supabase/migrations/133_ai_coo_sql.sql` in the Supabase SQL editor.
   Until it is run the COO still works with its other tools and says when a
   question needs the SQL engine.
2. Deploy the files listed above.
