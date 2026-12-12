"""Parallel Chat: Grok-style background work for a bot, with every result back in the same chat.

When the switch is on for a profile (state file written by dashboard/plugin_api.py):

* A system-prompt rule makes the main chat a dispatcher: anything that needs tools goes to a background
  worker (Hermes' own ``delegate_task``), the bot answers in one line, and the chat is free again.
  Hermes posts each worker's result back into the same chat as it finishes
  (``delegation.independent_completions``), and the bot shows it there, images included.
* A ``pre_tool_call`` hook attaches the recent chat transcript to every worker it starts, so a worker
  knows the whole conversation, not only the one-line goal.
* The same hook keeps the main chat from running heavy tools itself (it is told to hand the work to a
  worker instead), so it never sits busy while new messages wait. Workers are not affected.
* A ``pre_llm_call`` hook adds a short list of this chat's running workers to each turn, so the bot can
  tell a follow-up ("not just X") from a new job and steer, replace or stop the right worker. New
  messages reach a busy chat at once (busy mode ``steer``), never waiting for the bot's turn to end.
"""
import json
import logging
import os
import sqlite3
import time
from pathlib import Path

log = logging.getLogger("parallel_chat")

SECTION_ID = "parallel-chat.rules"
STATE = "parallel_chat.json"

RULE = (
    "## Parallel Chat (background mode is on)\n"
    "You dispatch; background workers (delegate_task) do anything that needs tools. The user may write at any "
    "time, even mid-turn. When tasks are running, a note under the user's message lists them. For each user "
    "message pick one move:\n"
    "1. Chat, opinions, things you know: answer directly.\n"
    "2. A new, separate job: delegate_task with a precise, self-contained goal (the chat transcript is attached "
    "automatically; user images go in images). Reply in one short line (\"On it: the logo.\").\n"
    "3. Adds to, narrows, widens or corrects a running task (\"also…\", \"not just X\", \"use Y instead of Z "
    "for this part\", or makes no sense on its own): delegate_task action=steer, subagent_id of that task, "
    "message = the change as a clear instruction. Reply \"Added to <task>: …\". Never start a second task "
    "for it.\n"
    "4. Changes direction so the running task's work is wasted: action=stop on it, then one new task with the "
    "old goal plus the change. Reply \"Switched: …\".\n"
    "5. Stop or cancel: action=stop on the task(s) meant, all if unclear. Reply \"Stopped.\" A stop ends only "
    "the tasks running then; a later request is new work, so dispatch it as usual.\n"
    "Never refuse, offer options, or ask the user to turn Parallel Chat off: anything needing tools goes to a "
    "worker.\n"
    "Here a message wrapped in [OUT-OF-BAND USER MESSAGE] is a new message from the user, not a correction of "
    "what you were doing: pick its own move like any other (it is often a new task) and reply to it too.\n"
    "Unsure between 2 and 3: choose 3 and name the task. Never wait for, poll or re-check a worker; end your "
    "turn after the one-line reply.\n"
    "When a worker's result arrives, give it to the user in full, saying which request it answers. Do not open "
    "or re-check its files. Copy every MEDIA:/path line and link exactly, each on its own line.\n"
    "A worker reported as interrupted was stopped, by the user or by you when switching: never restart it. "
    "Say so in one line with any useful partial result."
)

WORKER_NOTE = (
    "You are a background worker for the user's main chat. Do only the goal above; the chat may have moved "
    "on to other things. Your final answer goes to the user as written, so make it the deliverable itself. "
    "For every file the user should see (image, document, audio, video), end with a line "
    "MEDIA:/absolute/path/to/file. "
    "For browser work, use the browser tools you were given (MCP browser tools such as mcp__chrome_devtools__* "
    "or mcp__playwright__* when present): they drive the browser the user is already logged in to. Never "
    "launch a new browser or a fresh profile, and never write your own browser script while such tools exist."
)

# Tools the main chat may still run itself while the switch is on: cheap, instant, or needed to dispatch.
MAIN_ALLOWED = {
    "delegate_task", "clarify", "memory", "todo", "skills_list", "skill_view", "session_search",
    "vision_analyze",
}
MAIN_ALLOWED_PREFIXES = ("honcho", "memory_")
# Sessions that are not a person chatting: never rewritten.
NON_CHAT_SOURCES = {"cron", "webhook", "kanban", "batch", "api_server"}

TRANSCRIPT_MAX = 12000
MESSAGE_MAX = 2500


def _root():
    try:
        from hermes_constants import get_hermes_home
        home = Path(get_hermes_home())
    except ImportError:
        home = Path(os.environ.get("HERMES_HOME") or Path.home() / ".hermes")
    return home.parent.parent if home.parent.name == "profiles" else home


def _profile_home(name):
    root = _root()
    if not name or name == "default":
        return root
    if "/" in name or ".." in name:
        return None
    return root / "profiles" / name


def _state(profile_name):
    home = _profile_home(profile_name)
    if home is None:
        return {}
    try:
        return json.loads((home / "cache" / STATE).read_text()) or {}
    except Exception:
        return {}


def is_on(profile_name):
    return bool(_state(profile_name).get("on"))


def _strict(profile_name):
    return _state(profile_name).get("strict", True) is not False


def _source_of(info):
    for k in ("platform", "source", "session_source"):
        v = info.get(k)
        if isinstance(v, str) and v:
            return v.lower()
    return ""


def section(session_info):
    info = session_info or {}
    if _source_of(info) in NON_CHAT_SOURCES:
        return ""
    return RULE if is_on(info.get("profile_name")) else ""


# ---------------- session lookup (read-only) ----------------

_owner_cache = {}   # sid -> (profile, source, is_child, at)


def _db_paths():
    root = _root()
    yield "default", root / "state.db"
    prof = root / "profiles"
    if prof.is_dir():
        for p in sorted(prof.iterdir()):
            yield p.name, p / "state.db"


def _ro(db):
    return sqlite3.connect(f"file:{db}?mode=ro", uri=True, timeout=2)


def _find_session(sid):
    hit = _owner_cache.get(sid)
    if hit and (hit[0] or time.time() - hit[3] < 3):
        return hit[:3]
    found = (None, "", False)
    for name, db in _db_paths():
        if not db.exists():
            continue
        try:
            with _ro(db) as c:
                cols = {r[1] for r in c.execute("PRAGMA table_info(sessions)")}
                src = "source" if "source" in cols else "''"
                mc = "model_config" if "model_config" in cols else "''"
                row = c.execute(f"SELECT {src}, {mc} FROM sessions WHERE id = ?", (sid,)).fetchone()
            if row is not None:
                # delegate_task children carry model_config._delegate_from (Hermes state schema v16+)
                found = (name, (row[0] or "").lower(), "_delegate_from" in str(row[1] or ""))
                break
        except Exception as exc:  # a locked or older store: skip it
            log.debug("parallel-chat: cannot read %s: %s", db, exc)
    _owner_cache[sid] = (*found, time.time())
    return found


def _text_of(content):
    if content is None:
        return ""
    if isinstance(content, str):
        s = content.strip()
        if s[:1] in "[{":
            try:
                content = json.loads(s)
            except Exception:
                return s
        else:
            return s
    if isinstance(content, dict):
        content = [content]
    if isinstance(content, list):
        out = []
        for part in content:
            if isinstance(part, str):
                out.append(part)
            elif isinstance(part, dict):
                if isinstance(part.get("text"), str):
                    out.append(part["text"])
                elif part.get("type") in ("image", "image_url", "input_image"):
                    src = part.get("path") or part.get("url") or (part.get("image_url") or {}).get("url") or ""
                    out.append(f"[image: {src}]" if src and not str(src).startswith("data:") else "[image]")
        return "\n".join(x for x in out if x).strip()
    return str(content)


def _is_stop_call(tool_calls):
    """True when an assistant message's tool calls include delegate_task action=stop."""
    try:
        calls = json.loads(tool_calls) if isinstance(tool_calls, str) else tool_calls
    except Exception:
        return False
    for call in calls or []:
        fn = (call or {}).get("function") or {}
        if fn.get("name") != "delegate_task":
            continue
        try:
            args = fn.get("arguments")
            args = json.loads(args) if isinstance(args, str) else (args or {})
        except Exception:
            continue
        if args.get("action") == "stop":
            return True
    return False


def _last_user_is_interrupt_notice(profile, sid):
    """True when this turn was started by Hermes' "worker interrupted" notice and the user has not asked for
    anything since the stop: the user stopped that work, so it must not be dispatched again.
    A message the user wrote after the bot's stop call (including one sent mid-turn) is a new request."""
    home = _profile_home(profile)
    if home is None:
        return False
    try:
        with _ro(home / "state.db") as c:
            cols = {r[1] for r in c.execute("PRAGMA table_info(messages)")}
            meta = "display_metadata" if "display_metadata" in cols else "''"
            calls = "tool_calls" if "tool_calls" in cols else "''"
            active = " AND active = 1" if "active" in cols else ""
            rows = c.execute(f"SELECT role, content, {meta}, {calls} FROM messages WHERE session_id = ?{active} "
                             "AND role IN ('user', 'assistant') ORDER BY id DESC LIMIT 60", (sid,)).fetchall()
    except Exception:
        return False

    def notice(row):
        head = (_text_of(row[1])[:400] + " " + str(row[2] or "")[:600]).lower()
        return "async delegation" in head

    users = [i for i, r in enumerate(rows) if r[0] == "user"]   # newest first
    if not users:
        return False
    last = rows[users[0]]
    if not (notice(last) and "interrupt" in (_text_of(last[1])[:400] + str(last[2] or "")[:600]).lower()):
        return False
    stop = next((i for i, r in enumerate(rows) if r[0] == "assistant" and _is_stop_call(r[3])), None)
    if stop is None:          # stopped from the UI: the user's last message came before the stop
        return True
    asked = next((i for i in users if not notice(rows[i])), None)
    return asked is None or asked > stop   # newest-first index: larger means older than the stop


def transcript(profile, sid, limit=TRANSCRIPT_MAX):
    home = _profile_home(profile)
    if home is None:
        return ""
    db = home / "state.db"
    try:
        with _ro(db) as c:
            cols = {r[1] for r in c.execute("PRAGMA table_info(messages)")}
            active = " AND active = 1" if "active" in cols else ""
            rows = c.execute(
                f"SELECT role, content FROM messages WHERE session_id = ?{active} "
                "AND role IN ('user', 'assistant') ORDER BY id DESC LIMIT 120", (sid,)).fetchall()
    except Exception as exc:
        log.debug("parallel-chat: no transcript for %s: %s", sid, exc)
        return ""
    lines, used = [], 0
    for role, content in rows:   # newest first
        text = _text_of(content)
        if not text:
            continue
        if len(text) > MESSAGE_MAX:
            text = text[:MESSAGE_MAX] + " …"
        line = f"{'User' if role == 'user' else 'Assistant'}: {text}"
        if used + len(line) > limit:
            break
        lines.append(line)
        used += len(line) + 2
    lines.reverse()
    return "\n\n".join(lines)


# ---------------- pre_tool_call hook ----------------

def _is_child():
    try:
        from tools.delegation_context import is_delegated_child_context
        return is_delegated_child_context()
    except Exception:
        return False


def _with_context(task, chat):
    task = dict(task)
    ctx = task.get("context")
    ctx = ctx.strip() if isinstance(ctx, str) else ""
    parts = [ctx] if ctx else []
    parts.append(WORKER_NOTE)
    if chat:
        parts.append("Main chat so far (oldest first, latest message last):\n" + chat)
    task["context"] = "\n\n".join(parts)
    return task


def _main_chat(session_id, platform=""):
    """The profile of a person's main chat with the switch on, else None (workers, cron, other bots...)."""
    if not session_id or _is_child():
        return None
    if str(platform or "").lower() in NON_CHAT_SOURCES:
        return None
    profile, source, child = _find_session(session_id)
    if not profile or child or source in NON_CHAT_SOURCES or not is_on(profile):
        return None
    return profile


def running_tasks(session_id):
    """Top-level workers this chat started that are still running (Hermes' in-process subagent registry)."""
    try:
        from tools import delegate_tool_registry as reg
    except Exception:
        return []
    try:
        with reg._active_subagents_lock:
            records = list(reg._active_subagents.values())
    except Exception:
        return []
    out = []
    for r in records:
        if str(r.get("owner_agent_session_id") or "") != str(session_id):
            continue
        if r.get("parent_id") or (r.get("depth") or 0) > 0:
            continue
        if r.get("status") not in (None, "running", "queued"):
            continue
        out.append(r)
    out.sort(key=lambda r: r.get("started_at") or 0)
    return out


def _age(started):
    if not isinstance(started, (int, float)):
        return "?"
    sec = max(0, int(time.time() - started))
    return f"{sec // 60}m {sec % 60:02d}s" if sec >= 60 else f"{sec}s"


def running_note(session_id):
    tasks = running_tasks(session_id)
    if not tasks:
        return ""
    lines = ["[Parallel Chat: tasks running in this chat right now]"]
    for i, r in enumerate(tasks, 1):
        goal = " ".join(str(r.get("goal") or "").split())
        if len(goal) > 220:
            goal = goal[:220] + " …"
        steps = r.get("tool_count") or 0
        last = f", last: {r['last_tool']}" if r.get("last_tool") else ""
        lines.append(f"{i}. subagent_id={r.get('subagent_id')} ({_age(r.get('started_at'))}, {steps} steps{last}): {goal}")
    lines.append("Pick the move for the message above: answer, new task, steer one of these, stop and replace, "
                 "or stop.")
    return "\n".join(lines)


# ---------------- pre_llm_call hook: what is running, attached to each turn ----------------

def pre_llm_call(session_id="", platform="", **_):
    try:
        if not _main_chat(session_id, platform):
            return None
        note = running_note(session_id)
        return {"context": note} if note else None
    except Exception as exc:
        log.warning("parallel-chat: pre_llm_call skipped: %s", exc)
        return None


# ---------------- post_llm_call hook: no message sent mid-turn gets lost ----------------
# A message sent while the bot is busy reaches the running turn as an out-of-band row (busy mode "steer").
# Models often fold it into what they were doing instead of giving it its own move. When such a row got no
# tool call after it, it is handed back to Hermes, which runs it as its own turn right after this one.

STEER_OPEN = "[OUT-OF-BAND USER MESSAGE"
STEER_CLOSE = "[/OUT-OF-BAND USER MESSAGE]"
_redelivered = {}   # session_id -> {text: at}


def _steer_text(msg):
    if not isinstance(msg, dict) or msg.get("role") != "user":
        return None
    text = _text_of(msg.get("content"))
    if msg.get("display_kind") != "steer" and STEER_OPEN not in text[:200]:
        return None
    if STEER_OPEN in text:
        text = text.split("]", 1)[1] if "]" in text.split(STEER_OPEN, 1)[1] else text
    return text.replace(STEER_CLOSE, "").strip() or None


def unhandled_steers(messages):
    """Out-of-band user messages of the current turn that no tool call followed."""
    msgs = list(messages or [])
    start = 0
    for i in range(len(msgs) - 1, -1, -1):   # the turn starts at its last ordinary user message
        m = msgs[i]
        if isinstance(m, dict) and m.get("role") == "user" and _steer_text(m) is None:
            start = i
            break
    out = []
    for i in range(start + 1, len(msgs)):
        text = _steer_text(msgs[i])
        if not text:
            continue
        acted = any(isinstance(m, dict) and m.get("role") == "assistant" and m.get("tool_calls")
                    for m in msgs[i + 1:])
        if not acted:
            out.append(text)
    return out


def _live_agent(session_id):
    try:
        from tui_gateway import server as tui
        for sess in list(getattr(tui, "_sessions", {}).values()):
            agent = sess.get("agent") if isinstance(sess, dict) else None
            if agent is not None and str(getattr(agent, "session_id", "")) == str(session_id):
                return agent
    except Exception:
        pass
    return None


def post_llm_call(session_id="", conversation_history=None, platform="", **_):
    try:
        if not _main_chat(session_id, platform):
            return None
        texts = unhandled_steers(conversation_history)
        if not texts:
            return None
        agent = _live_agent(session_id)
        if agent is None or not hasattr(agent, "steer"):
            return None
        seen = _redelivered.setdefault(session_id, {})
        now = time.time()
        for k in [k for k, at in seen.items() if now - at > 900]:
            seen.pop(k, None)
        for text in texts:
            if text in seen:
                continue
            if agent.steer(text):   # left pending at turn end, so Hermes runs it as the next turn
                seen[text] = now
                log.info("parallel-chat: re-sent a mid-turn message as its own turn in %s", session_id)
    except Exception as exc:
        log.warning("parallel-chat: post_llm_call skipped: %s", exc)
    return None


def pre_tool_call(tool_name=None, args=None, session_id="", **_):
    try:
        profile = _main_chat(session_id)
        if not profile:
            return None
        args = args if isinstance(args, dict) else {}
        if tool_name == "delegate_task":
            if (args.get("action") or "spawn") != "spawn":
                return None
            if _last_user_is_interrupt_notice(profile, session_id):
                return {"action": "block", "message": (
                    "The user stopped this work. Do not start it again. Tell the user in one line that it was "
                    "stopped, with any partial result from the notice, and end your turn.")}
            chat = transcript(profile, session_id)
            if isinstance(args.get("tasks"), list) and args["tasks"]:
                tasks = [_with_context(t, chat) if isinstance(t, dict) else t for t in args["tasks"]]
                return {"action": "modify", "args": {"tasks": tasks}}
            if args.get("goal"):   # legacy single-task shape
                return {"action": "modify", "args": {"context": _with_context(args, chat)["context"]}}
            return None
        if tool_name in MAIN_ALLOWED or str(tool_name).startswith(MAIN_ALLOWED_PREFIXES):
            return None
        if not _strict(profile):
            return None
        return {"action": "block", "message": (
            f"Parallel Chat is on, so this chat must stay free for new messages: do not run {tool_name} here. "
            "Call delegate_task now with tasks=[{goal: <the user's request, complete and specific>}] (the chat "
            "transcript is attached to the worker automatically), then tell the user in one short line that "
            "it is running and end your turn. The result will arrive in this chat by itself. The worker has "
            f"every tool this chat has, {tool_name} and MCP tools included, so this is never a blocker: do not "
            "tell the user you are stuck, and never ask them to turn Parallel Chat off.")}
    except Exception as exc:  # never break a tool call because of this plugin
        log.warning("parallel-chat: pre_tool_call skipped: %s", exc)
        return None


def register(ctx):
    try:
        from hermes_cli.plugins import MAX_SYSTEM_PROMPT_SECTION_CHARS as cap
    except Exception:
        cap = 2000
    ctx.register_system_prompt_section(SECTION_ID, section, position="after_memory", max_chars=min(2000, cap))
    ctx.register_hook("pre_tool_call", pre_tool_call)
    ctx.register_hook("pre_llm_call", pre_llm_call)
    ctx.register_hook("post_llm_call", post_llm_call)
