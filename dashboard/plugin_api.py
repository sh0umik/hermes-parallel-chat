"""HTTP API for Parallel Chat: /api/plugins/parallel-chat/...

GET  /state?p=<profile>     whether the switch is on, the settings it manages, and "strict"
POST /mode?profile=<name>   {"on": true|false}
     on:  remembers the current values, then sets them for background work
     off: restores exactly what was there before
POST /strict?profile=<name> {"strict": true|false}
     strict (default): the main chat may not run heavy tools itself; it hands them to a worker
Writes act only on the profile whose plugin host serves the request (Hermes routes
``?profile=<name>`` there) and go through Hermes' own config writers.
"""
import json
import os
import time
from pathlib import Path

from fastapi import APIRouter, Body, HTTPException

router = APIRouter()


def _hermes_home():
    try:
        from hermes_constants import get_hermes_home
        return Path(get_hermes_home())
    except ImportError:
        return Path(os.environ.get("HERMES_HOME") or Path.home() / ".hermes")


HOME_ENV = _hermes_home()
ROOT = HOME_ENV.parent.parent if HOME_ENV.parent.name == "profiles" else HOME_ENV
HOST_PROFILE = HOME_ENV.name if HOME_ENV.parent.name == "profiles" else "default"
STATE = "parallel_chat.json"

# (path, value when on). A missing path is remembered as absent and removed again on off.
MANAGED = [
    (("delegation", "gateway_mode"), "background"),
    (("delegation", "independent_completions"), True),
    # A message sent while the bot is busy reaches it at once, as an extra user message inside the running
    # turn (steer). Never "interrupt": a hard interrupt also stops this chat's background workers.
    (("display", "busy_input_mode"), "steer"),
]
_MISSING = {"__missing__": True}


def _home(profile):
    if not profile or profile == "default":
        return ROOT
    if "/" in profile or ".." in profile:
        raise HTTPException(400, "bad profile")
    p = ROOT / "profiles" / profile
    if not (p / "config.yaml").exists():
        raise HTTPException(404, "unknown profile")
    return p


def _load_yaml(text):
    try:
        import yaml
    except ImportError:
        from ruamel.yaml import YAML
        return YAML(typ="safe").load(text)
    return yaml.safe_load(text)


def _read_state(home):
    try:
        return json.loads((home / "cache" / STATE).read_text())
    except Exception:
        return {}


def _get(cfg, path):
    d = cfg
    for k in path:
        if not isinstance(d, dict) or k not in d:
            return _MISSING
        d = d[k]
    return d


def _set(cfg, path, value):
    d = cfg
    for k in path[:-1]:
        d = d.setdefault(k, {})
    if value == _MISSING:
        d.pop(path[-1], None)
    else:
        d[path[-1]] = value


def _view(cfg, st, profile):
    blocked = set((cfg.get("agent") or {}).get("disabled_toolsets") or [])
    return {
        "profile": profile, "on": bool(st.get("on")), "since": st.get("since"),
        "strict": st.get("strict", True) is not False,
        "editable": profile == HOST_PROFILE,
        "settings": {
            "delegation_toolset": "delegation" not in blocked,
            "delegation.gateway_mode": _get(cfg, ("delegation", "gateway_mode")),
            "delegation.independent_completions": _get(cfg, ("delegation", "independent_completions")),
            "display.busy_input_mode": _get(cfg, ("display", "busy_input_mode")),
        },
    }


@router.get("/state")
def state(p: str = ""):
    profile = p or HOST_PROFILE
    home = _home(profile)
    try:
        cfg = _load_yaml((home / "config.yaml").read_text()) or {}
    except Exception:
        cfg = {}
    v = _view(cfg, _read_state(home), profile)
    v["settings"] = {k: (None if val == _MISSING else val) for k, val in v["settings"].items()}
    return v


@router.get("/owner")
def owner(sid: str = ""):
    """Which profile a chat belongs to, from each profile's session store (read-only). The desktop's own
    focused-profile value falls back to the active profile while a chat loads, so the panel asks here."""
    sid = sid.strip()
    if not sid or len(sid) > 200:
        raise HTTPException(400, "sid required")
    import sqlite3
    homes = [("default", ROOT)] + [(p.name, p) for p in sorted((ROOT / "profiles").glob("*")) if (p / "config.yaml").exists()]
    for name, home in homes:
        db = home / "state.db"
        if not db.exists():
            continue
        try:
            con = sqlite3.connect(f"file:{db}?mode=ro", uri=True, timeout=2)
            try:
                if con.execute("SELECT 1 FROM sessions WHERE id = ? LIMIT 1", (sid,)).fetchone():
                    return {"sid": sid, "profile": name}
            finally:
                con.close()
        except sqlite3.Error:
            continue
    return {"sid": sid, "profile": None}


@router.post("/mode")
def mode(body: dict = Body(...), p: str = ""):
    if (p or HOST_PROFILE) != HOST_PROFILE:
        raise HTTPException(409, f"Send this request with ?profile={p} so Hermes routes it to that profile")
    want = bool(body.get("on"))
    from hermes_cli.config import load_config, save_config
    cfg = load_config()
    st = _read_state(HOME_ENV)
    agent = cfg.setdefault("agent", {})
    blocked = list(agent.get("disabled_toolsets") or [])
    if want and not st.get("on"):
        st = {"on": True, "since": time.time(), "strict": st.get("strict", True) is not False,
              "previous": {".".join(path): _get(cfg, path) for path, _ in MANAGED},
              "previous_delegation_blocked": "delegation" in blocked}
        for path, value in MANAGED:
            _set(cfg, path, value)
        agent["disabled_toolsets"] = [t for t in blocked if t != "delegation"]
    elif not want and st.get("on"):
        prev = st.get("previous") or {}
        for path, _ in MANAGED:
            _set(cfg, path, prev.get(".".join(path), _MISSING))
        if st.get("previous_delegation_blocked") and "delegation" not in blocked:
            agent["disabled_toolsets"] = blocked + ["delegation"]
        st = {"on": False, "since": time.time(), "strict": st.get("strict", True) is not False}
    elif want and any(_get(cfg, path) != value for path, value in MANAGED):
        # Already on, but a newer plugin version manages a different value: apply it, keep "previous".
        for path, value in MANAGED:
            _set(cfg, path, value)
    else:
        return {"ok": True, "changed": False, **state(HOST_PROFILE)}
    save_config(cfg)
    (HOME_ENV / "cache").mkdir(parents=True, exist_ok=True)
    (HOME_ENV / "cache" / STATE).write_text(json.dumps(st))
    return {"ok": True, "changed": True, **state(HOST_PROFILE)}


@router.post("/strict")
def strict(body: dict = Body(...), p: str = ""):
    if (p or HOST_PROFILE) != HOST_PROFILE:
        raise HTTPException(409, f"Send this request with ?profile={p} so Hermes routes it to that profile")
    st = _read_state(HOME_ENV)
    st["strict"] = bool(body.get("strict", True))
    (HOME_ENV / "cache").mkdir(parents=True, exist_ok=True)
    (HOME_ENV / "cache" / STATE).write_text(json.dumps(st))
    return {"ok": True, **state(HOST_PROFILE)}
