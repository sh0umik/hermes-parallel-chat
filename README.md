# Parallel Chat for Hermes

Chat with a Hermes bot the way you chat with Grok: keep sending messages, every task runs in the background, and each result comes back into **the same chat** when it is ready, images and files included.

Example: ask for market research, then ask for a logo right away. The bot says "On it" to each. The logo shows up in the chat as soon as it is made while the research is still running, and the research table follows when it is done. No side panels, no extra threads.

![A logo and a research table arriving in the same chat](docs/images/same-chat.png)

- **Same chat.** Results are posted into the chat you are in, as the bot's reply. Images and files show inline (`MEDIA:` lines).
- **Full context.** Every background worker gets the chat transcript (the last ~12,000 characters of user and bot messages), not only a one-line task.
- **Never blocked.** The bot hands any work that needs tools to a worker and answers in one line, so it is free for your next message within seconds.
- **Stop.** Type `stop` (also `stop all`, `halt`, `cancel all`) to end the current turn and every background task of the chat. A stopped task is not restarted.
- **One switch per bot.** Turning it on sets the few Hermes settings it needs; turning it off puts the old values back exactly.

## Install

Requires Hermes Agent 0.23.4 or newer, and the canonical gateway (the default in 0.23).

```bash
hermes plugins install sh0umik/hermes-parallel-chat --enable
```

Hermes loads plugins per profile. Install and enable it in every profile you want to use it with:

```bash
hermes -p my-bot plugins install sh0umik/hermes-parallel-chat --enable
```

Restart the gateway so the API route, the system prompt rule and the tool hook load. In Hermes Desktop or the web panel, turn on the plugin's desktop half under **Capabilities → Plugins**, then run **⌘K → Reload desktop plugins**.

## Turn it on for a bot

Open a chat with the bot and click **∥ Parallel** in the composer bar (next to the model picker). A settings row opens above the input. Flip the switch, then **start a new chat**: the rule is part of the system prompt, which Hermes fixes when a chat starts.

![Settings row above the input](docs/images/settings.png)

**Always hand off** (on by default): the main chat may not run heavy tools itself (search, browser, terminal, files, image generation…); if it tries, it is told to give the work to a worker. Turn it off to let the bot do quick tool calls itself, at the cost of being busy during them.

The switch changes these settings in that bot's `config.yaml` and remembers the old values:

| Setting | Set to | Why |
|---|---|---|
| `delegation.gateway_mode` | `background` | Workers run in the background and report back on their own |
| `delegation.independent_completions` | `true` | Each worker's result arrives as soon as it finishes, not when all are done |
| `display.busy_input_mode` | `queue` | A message sent while the bot is posting a result waits a few seconds instead of interrupting it |
| `agent.disabled_toolsets` | removes `delegation` | So the bot can start workers |

While tasks run, the status bar shows **∥ N working**. Hermes' own subagent bar above the input lists them too, with their live progress.

If [Capability Monitor](https://github.com/sh0umik/hermes-capability-monitor) 0.2.1 or newer is installed, its bot page shows the same switch.

## How it works

1. **Dispatch.** Bots with the switch on get a short rule in their system prompt: anything that needs tools goes to a background worker (`delegate_task`), the reply is one line, and the turn ends.
2. **Context.** A `pre_tool_call` hook adds the chat transcript and a short worker note ("your answer goes to the user as written; end with `MEDIA:/path` for files") to the `context` of every worker the main chat starts.
3. **Hand-off.** The same hook refuses heavy tools in the main chat (when "always hand off" is on) with a message telling the bot to delegate instead. Workers, cron jobs and other bots are not affected.
4. **Delivery.** Hermes posts each finished worker into the chat (`independent_completions`). The bot's next turn shows the result in full, copying image and file lines so they render.
5. **Stop.** The desktop half interrupts the turn (`session.interrupt`) and each worker of the chat (`subagent.list` / `subagent.interrupt`). If the turn that follows was started by an "interrupted" notice, the hook refuses to dispatch that work again.

| Part | File | Job |
|---|---|---|
| Rule and hook | `__init__.py` | System prompt rule; `pre_tool_call` hook (transcript into workers, hand-off, no restart after stop) |
| API | `dashboard/plugin_api.py` | `GET /state`, `POST /mode`, `POST /strict`, `GET /owner` under `/api/plugins/parallel-chat/` |
| UI | `desktop/plugin.js` | Composer-bar button, settings row, `stop` word, "N working" chip, using the Desktop plugin SDK only |

## Limits

- **Results that arrive back to back fold together.** Hermes Desktop treats background results as part of the reply to your last message. Each result shows as the newest reply when it arrives; if a second one lands before you write again, the first moves into the "Worked for …" fold above it (one click to open). This is Hermes' own layout and a plugin can't change it.
- **The model has to follow the rule.** With "always hand off" on, the bot can't do heavy work itself, but it still decides how to word the task. Faster models dispatch faster: in our test (Gemini 3.8 Flash, medium reasoning) the bot took 15–30 seconds to dispatch, and a message sent meanwhile waited in the queue.
- **Image generation needs an image backend.** The plugin passes images through; it doesn't generate them. Set up an `image_gen` provider in Hermes (FAL, OpenAI, Nous subscription, …) for "make a logo" to produce a picture. Without one, workers can still make SVG files.
- **Desktop and web panel for `stop` and the indicator.** On Telegram, Discord and other gateways the rule and hook also apply, and Hermes posts background results back into that chat (tested on the desktop only), but `stop` is just a message to the bot.
- **New chats only.** Chats started before the switch was on keep their old system prompt. Start a new chat after turning it on.
- **Cost.** Each worker is a separate model run and gets up to ~12,000 characters of transcript.

## For other plugins

The desktop half publishes a small read-only bridge:

```js
const pc = globalThis.hermesParallelChat   // undefined when Parallel Chat is not installed
await pc.state('my-bot')                   // { on, strict, settings, … }
await pc.setOn('my-bot', true)             // same as the switch
pc.workers()                               // [{ id, sid, goal, at }] background tasks seen by this window
pc.forks()                                 // always [] since 0.2 (side threads were removed)
```

## What it reads and writes

- **Reads:** the bot's `config.yaml`; each profile's `state.db`, read-only, to find which bot a chat belongs to and to copy the chat's user and assistant messages into workers it starts.
- **Writes:** the four settings above, through Hermes' own config writers, and `cache/parallel_chat.json` (on/off, strict, when, and the previous values).
- **No network calls of its own, no credentials, no shell commands, no telemetry.**

## Upgrading from 0.1

0.1 answered busy messages in hidden side threads shown above the input. 0.2 removes them: everything runs as Hermes background workers and lands in the chat itself. Hidden side threads made by 0.1 stay as hidden sessions; delete them from the sessions list if you don't need them.

## Develop

```bash
python -m venv .venv && .venv/bin/pip install fastapi httpx pyyaml pytest
.venv/bin/pytest tests
```

`research/` has the 0.1 step 1 report: what the plugin SDK and gateway allow, measured on a live Hermes 0.23.4.

## License

MIT
