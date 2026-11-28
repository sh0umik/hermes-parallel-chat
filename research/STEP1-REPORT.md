# Step 1: can a plugin give Hermes parallel, full-context chats?

Tested 2026-11-28 on Hermes Agent 0.23.4 (web panel, canonical gateway), with a throwaway profile and a temporary check plugin (`check-plugin.js`) driven from headless Chrome (`run*.mjs`). Model: Gemini 3.8 Flash Medium.

## Results

| # | Check | Result |
|---|---|---|
| 1 | Composer middleware can cancel a send (`return null`) and read the draft (`{text, attachments}`) | ✅ Send cancelled, text stays in the composer |
| 2a | `session.branch_whole` / `session.branch` / `session.branch_stored` while the chat is mid-turn | ❌ `session_busy` |
| 2b | `session.create` with a `messages` list | ❌ `Canonical gateway does not support explicit session options: messages` |
| 2c | `session.branch_whole` after the turn ends | ✅ Works once Hermes finishes after-turn work (**~20–27 s**). Retry on `stale_generation`, `session_busy`, `revision_conflict`. Copies the exact history, tool results included. The fork must be `session.resume`d before `prompt.submit` |
| 3 | Plugin may `session.create`, `prompt.submit`, `session.history`, `session.resume`, `session.steer`, `session.interrupt` via `host.request` | ✅ |
| 4 | Live events for a session via `ctx.onEvent('*')` | ✅ `message.start/delta/complete`, `thinking.delta`, `tool.generating/start/complete`, `agent.step`, `session.usage`, `session.info` |
| 5 | `session.steer` into a running turn | ✅ Arrives after the next tool call and the model acts on it. If the turn already finished, the steer starts an **extra reply turn** |
| 6 | `session.interrupt` on main and fork | ✅ Both idle **0.64 s** after the call |
| 7 | Cost of one parallel question in a fork (history: 1 earlier turn with a web search) | 2 model calls: **17.4k input + 22.7k cache-read (57% cached)**, 210 output |
| — | End to end: main busy with 4 web searches; question sent to a fork made after the previous turn | ✅ Fork answered in **16 s** while main was still working, with a code word from earlier in the chat, a tool result from an earlier turn, and a new web search |

## What this means for the design

- **Fork in advance ("shadow fork").** Native forking is refused mid-turn, so the plugin prepares a fork after each turn ends, once Hermes allows it. When you send while the bot is busy, the message goes straight into that ready fork.
- **Gap:** a message sent before the shadow fork is ready (within ~25 s of the previous turn ending) falls back to the newest older shadow fork plus a short text note of the missing exchange (read from `session.history`).
- **Merge back:** steer a 2–3 line summary into the main chat only while it is still mid-turn. Otherwise show it in the panel only, to avoid an extra turn.
- **Stop:** `session.interrupt` on main and every fork; under a second.
