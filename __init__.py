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
    "The user keeps sending messages while work runs, so this chat must stay free. You dispatch; workers do.\n"
    "- A request that needs tools (search, browsing, files, code, image or video generation, long writing): "
    "call delegate_task at once with a precise, self-contained goal. The chat transcript is attached to the "
    "worker automatically; put anything else it needs in context, and user images in images. Several "
    "independent requests: one task each, in one call. Then reply in one short line (\"On it: making the "
    "logo.\") and end your turn. Never wait for, poll or repeat a running worker.\n"
    "- Chat, opinions and things you already know: answer directly.\n"
    "- When a worker's result arrives in this chat, give it to the user in full as your reply, saying which "
    "request it answers. Do not open or re-check its files. Copy every MEDIA:/path line and link exactly, each "
    "on its own line, so images and files show here.\n"
    "- A worker reported as interrupted was stopped by the user: never restart it; say in one line that it "
    "stopped and show any partial result.\n"
    "- If the user says stop, stop the running workers (delegate_task action=list, then action=stop)."
)

WORKER_NOTE = (
    "You are a background worker for the user's main chat. Do only the goal above; the chat may have moved "
    "on to other things. Your final answer goes to the user as written, so make it the deliverable itself. "
    "For every file the user should see (image, document, audio, video), end with a line "
    "MEDIA:/absolute/path/to/file."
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
    if hit and (hit[0] or time.time() - hit[3] < 30):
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


def _last_user_is_interrupt_notice(profile, sid):
    """True when this turn was started by Hermes' "worker interrupted" notice and the user has not written
    since: the user stopped that work, so it must not be dispatched again."""
    home = _profile_home(profile)
    if home is None:
        return False
    try:
        with _ro(home / "state.db") as c:
            cols = {r[1] for r in c.execute("PRAGMA table_info(messages)")}
            extra = ", display_metadata" if "display_metadata" in cols else ", ''"
            active = " AND active = 1" if "active" in cols else ""
            row = c.execute(f"SELECT content{extra} FROM messages WHERE session_id = ?{active} AND role = 'user' "
                            "ORDER BY id DESC LIMIT 1", (sid,)).fetchone()
    except Exception:
        return False
    if not row:
        return False
    head = (_text_of(row[0])[:400] + " " + str(row[1] or "")[:600]).lower()
    return "async delegation" in head and "interrupt" in head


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


def pre_tool_call(tool_name=None, args=None, session_id="", **_):
    try:
        if not session_id or _is_child():
            return None
        profile, source, child = _find_session(session_id)
        if not profile or child or source in NON_CHAT_SOURCES or not is_on(profile):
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
            "it is running and end your turn. The result will arrive in this chat by itself.")}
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
