# Parallel Chat for Hermes Agent

Message a bot while it is busy and get an answer right away, in parallel, with the full chat history and the bot's tools. Type **stop** to stop the main turn and every side thread at once.

Without this plugin, a message sent to a busy bot waits for the current turn, interrupts it, or is pushed into it. With Parallel Chat on, the message runs at once in a hidden side thread. The answer appears in a strip just above the input. While the main turn is still working, a short summary is also passed into it, so the bot knows what you asked.

![A side question answered while the main chat is still searching](docs/images/side-thread.png)

## What you get

- **Automatic.** Just type and press Enter while the bot is working. No `/btw`, no mode to pick.
- **Full context.** The side thread is a copy of the chat made after the last turn, with every message and tool result.
- **Tools.** Side threads use the same tools, MCP servers and skills as the bot.
- **Stop.** Typing `stop` (also `stop all`, `halt`, `cancel all`) interrupts the main turn and all its side threads, usually within about a second.
- **One switch per bot.** Turning the plugin on for a bot sets the few Hermes settings that parallel work needs. Turning it off puts the old values back exactly.
- **Background workers.** Bots with the switch on are told to hand long jobs to a background worker (`delegate_task`) and reply right away, so they stay free for your next message.

## Install

Requires Hermes Agent 0.23.4 or newer, and the canonical gateway (the default in 0.23).

```bash
hermes plugins install sh0umik/hermes-parallel-chat --enable
```

Hermes loads plugins per profile. Install and enable it in every profile you want to use it with:

```bash
hermes -p my-bot plugins install sh0umik/hermes-parallel-chat --enable
```

Restart the gateway so the API route and the system prompt rule load. In Hermes Desktop or the web panel, turn on the plugin's desktop half under **Capabilities → Plugins**, then run **⌘K → Reload desktop plugins**.

## Turn it on for a bot

Open a chat with the bot and click **∥ Parallel** in the composer bar (next to the model picker). A settings row opens above the input. Flip the switch. You can also:

- turn **summary to main chat** off, so side answers stay above the input only
- set **max at once** (default 3); extra messages over the cap wait in the normal queue

The switch changes these settings in that bot's `config.yaml` and remembers the old values:

| Setting | Set to | Why |
|---|---|---|
| `display.busy_input_mode` | `queue` | The only mode whose busy sends reach the plugin; `steer` and `interrupt` hand them to the running turn first |
| `delegation.gateway_mode` | `background` | Background workers report back on their own |
| `delegation.independent_completions` | `true` | Each worker's result arrives as it finishes |
| `agent.disabled_toolsets` | removes `delegation` | So the bot can start background workers |

![Settings row above the input](docs/images/settings.png)

The settings row and side-thread answers take space only while they are open or have something to show, so the chat thread keeps its height.

If [Capability Monitor](https://github.com/sh0umik/hermes-capability-monitor) 0.2.1 or newer is installed, its bot page shows the same switch and the recent side threads.

![Capability Monitor's Parallel Chat section](docs/images/capability-monitor.png)

## How it works

1. **Shadow fork.** After each turn, once Hermes allows it, the plugin forks the chat with `session.branch_whole` and hides the fork from the sidebar. Hermes refuses to fork a chat mid-turn, so the fork is made in advance.
2. **Busy send.** In `queue` mode, a message sent while the chat is busy passes through the composer middleware. The plugin cancels the normal send and submits your message to the ready fork with a short note: answer only this message, don't redo the main task, ask before any external action.
3. **No fork ready yet** (for example, within ~25 seconds of the previous turn ending): the plugin starts a new hidden chat with the bot and includes a text copy of the recent conversation.
4. **Summary back.** When a side thread finishes and the main chat is inside a tool call, the plugin steers a short summary (your question and up to 500 characters of the answer) into it. A steer that arrives while the bot writes its final text would become an extra turn, so in that case the answer stays above the input only.
5. **Stop.** `session.interrupt` on the main chat and every side thread.

| Part | File | Job |
|---|---|---|
| Rule | `__init__.py` | Adds the "hand long work to a background worker" rule to new sessions of bots with the switch on |
| API | `dashboard/plugin_api.py` | `GET /state`, `POST /mode` under `/api/plugins/parallel-chat/` |
| UI | `desktop/plugin.js` | Composer middleware, shadow forks, composer-bar button, strip above the input and status chip, using the Desktop plugin SDK only |

## Limits

- **Desktop and web panel only.** Telegram, Discord and other messaging gateways don't run desktop plugins, so they keep Hermes' normal busy behaviour.
- **Chats started before the switch was on** keep their old busy mode. The plugin moves them to `queue` when you open them; reopen such a chat once (open another chat, then come back) for it to apply. The notice disappears when you come back.
- **Messages with attachments and slash commands** keep Hermes' normal behaviour.
- **Cost.** Each side question is a full model call over the chat history. Prompt caching covers much of it (about 57% cache reads in our test), but long chats cost more per question.
- **Side threads are hidden, not deleted.** They stay resumable by the bot's owner, like any hidden session.

## For other plugins

The desktop half publishes a small read-only bridge:

```js
const pc = globalThis.hermesParallelChat   // undefined when Parallel Chat is not installed
await pc.state('my-bot')                   // { on, settings, … }
await pc.setOn('my-bot', true)             // same as the switch
pc.forks('my-bot')                         // [{ id, question, status, started, ended, merged, keptHere }]
```

## What it reads and writes

- **Reads:** the bot's `config.yaml`; chat history through the gateway (`session.history`) only to build the fallback context.
- **Writes:** the four settings above, through Hermes' own config writers, and `cache/parallel_chat.json` (on/off, when, and the previous values). Side threads are normal Hermes sessions, marked hidden.
- **No network calls of its own, no credentials, no shell commands, no telemetry.**

## Develop

```bash
python -m venv .venv && .venv/bin/pip install fastapi httpx pyyaml pytest
.venv/bin/pytest tests
```

`research/` has the step 1 report: what the plugin SDK and gateway allow, measured on a live Hermes 0.23.4.

## License

MIT
