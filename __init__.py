"""Parallel Chat: per-profile switch plus a system-prompt rule for profiles where it is on.

The desktop half (desktop/plugin.js) does the parallel forking. This half only adds the
"hand long work to a background worker" rule to new sessions of profiles that turned the
switch on (state file written by dashboard/plugin_api.py).
"""
import json
import os
from pathlib import Path

SECTION_ID = "parallel-chat.rules"
STATE = "parallel_chat.json"

RULE = (
    "## Parallel work\n"
    "The user may send new messages while you are working; extra messages can run in parallel side threads.\n"
    "- Work that will take more than about 30 seconds or several tool calls: hand it to a background worker "
    "(delegate_task) with a complete goal, tell the user in one line that it is running, and finish your turn.\n"
    "- Quick questions: answer directly.\n"
    "- If a message starts with [Side thread], you are a side thread: answer only that message, do not repeat "
    "or continue the main thread's task, and ask before any external action."
)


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


def is_on(profile_name):
    home = _profile_home(profile_name)
    if home is None:
        return False
    try:
        return bool(json.loads((home / "cache" / STATE).read_text()).get("on"))
    except Exception:
        return False


def section(session_info):
    return RULE if is_on((session_info or {}).get("profile_name")) else ""


def register(ctx):
    ctx.register_system_prompt_section(SECTION_ID, section, position="after_memory", max_chars=1200)
