"""Run with: pytest tests  (needs fastapi, httpx, pyyaml)"""
import importlib.util
import json
import sys
import types
from pathlib import Path

import pytest
import yaml
from fastapi import FastAPI
from fastapi.testclient import TestClient

ROOT = Path(__file__).resolve().parent.parent


def load(name, rel):
    spec = importlib.util.spec_from_file_location(name, ROOT / rel)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


@pytest.fixture()
def bot(tmp_path, monkeypatch):
    home = tmp_path / "profiles" / "demo-bot"
    home.mkdir(parents=True)
    (tmp_path / "config.yaml").write_text("model: root\n")
    original = {"model": "m", "agent": {"disabled_toolsets": ["terminal", "delegation"]},
                "delegation": {"gateway_mode": "inline"}, "display": {"skin": "default"}}
    (home / "config.yaml").write_text(yaml.safe_dump(original))
    cfgmod = types.ModuleType("hermes_cli.config")
    cfgmod.load_config = lambda: yaml.safe_load((home / "config.yaml").read_text())
    cfgmod.save_config = lambda cfg, **_: (home / "config.yaml").write_text(yaml.safe_dump(cfg))
    monkeypatch.setitem(sys.modules, "hermes_cli", types.ModuleType("hermes_cli"))
    monkeypatch.setitem(sys.modules, "hermes_cli.config", cfgmod)
    sys.modules.pop("hermes_constants", None)
    monkeypatch.setenv("HERMES_HOME", str(home))
    api = load("pc_api", "dashboard/plugin_api.py")
    app = FastAPI(); app.include_router(api.router)
    return TestClient(app), home, original, tmp_path


def test_on_sets_the_four_settings(bot):
    client, home, _, _ = bot
    r = client.post("/mode", json={"on": True}).json()
    assert r["on"] and r["changed"]
    cfg = yaml.safe_load((home / "config.yaml").read_text())
    assert "delegation" not in cfg["agent"]["disabled_toolsets"] and "terminal" in cfg["agent"]["disabled_toolsets"]
    assert cfg["delegation"]["gateway_mode"] == "background"
    assert cfg["delegation"]["independent_completions"] is True
    assert cfg["display"]["busy_input_mode"] == "steer"
    s = client.get("/state").json()
    assert s["on"] and s["settings"]["delegation_toolset"] is True


def test_off_restores_exactly(bot):
    client, home, original, _ = bot
    client.post("/mode", json={"on": True})
    client.post("/mode", json={"on": True})  # second "on" must not overwrite the remembered values
    r = client.post("/mode", json={"on": False}).json()
    assert r["on"] is False and r["changed"]
    assert yaml.safe_load((home / "config.yaml").read_text()) == original


def test_wrong_profile_is_refused(bot):
    client, *_ = bot
    assert client.post("/mode", params={"p": "someone-else"}, json={"on": True}).status_code == 409
    assert client.get("/state", params={"p": "../x"}).status_code == 400


def test_prompt_section_only_for_profiles_that_are_on(bot, monkeypatch):
    client, home, _, root = bot
    monkeypatch.setenv("HERMES_HOME", str(root))
    hooks = load("pc_hooks", "__init__.py")
    assert hooks.section({"profile_name": "demo-bot"}) == ""
    client.post("/mode", json={"on": True})
    assert "Parallel Chat" in hooks.section({"profile_name": "demo-bot"})
    assert hooks.section({"profile_name": "demo-bot", "platform": "cron"}) == ""
    assert hooks.section({"profile_name": "default"}) == ""
    assert hooks.section({"profile_name": "../etc"}) == ""
    seen = {}

    class Ctx:
        def register_system_prompt_section(self, sid, fn, **kw):
            seen.update(id=sid, kw=kw)

        def register_hook(self, name, fn):
            seen.setdefault("hooks", []).append(name)

    hooks.register(Ctx())
    assert seen["id"] == "parallel-chat.rules" and seen["kw"]["max_chars"] <= 4000
    assert seen["hooks"] == ["pre_tool_call", "pre_llm_call", "post_llm_call"]
    assert len(hooks.RULE) <= seen["kw"]["max_chars"]


def test_on_again_applies_newer_managed_values(bot):
    client, home, original, _ = bot
    client.post("/mode", json={"on": True})
    cfg = yaml.safe_load((home / "config.yaml").read_text())
    cfg["display"]["busy_input_mode"] = "queue"  # what v0.1 and v0.2 set
    (home / "config.yaml").write_text(yaml.safe_dump(cfg))
    r = client.post("/mode", json={"on": True}).json()
    assert r["changed"]
    assert yaml.safe_load((home / "config.yaml").read_text())["display"]["busy_input_mode"] == "steer"
    client.post("/mode", json={"on": False})
    assert yaml.safe_load((home / "config.yaml").read_text()) == original


def test_owner_finds_the_profile_that_holds_a_chat(bot):
    import sqlite3
    client, home, _, root = bot
    other = root / "profiles" / "other-bot"
    other.mkdir(parents=True)
    (other / "config.yaml").write_text("model: m\n")
    con = sqlite3.connect(other / "state.db")
    con.execute("create table sessions (id text)")
    con.execute("insert into sessions values ('local-abc')")
    con.commit(); con.close()
    assert client.get("/owner", params={"sid": "local-abc"}).json()["profile"] == "other-bot"
    assert client.get("/owner", params={"sid": "missing"}).json()["profile"] is None
    assert client.get("/owner").status_code == 400


def _chat_db(home, sid="local-main", source="desktop", model_config="{}", messages=()):
    import sqlite3
    con = sqlite3.connect(home / "state.db")
    con.execute("create table if not exists sessions (id text, source text, model_config text)")
    con.execute("create table if not exists messages (id integer primary key, session_id text, role text, "
                "content text, active integer default 1, display_metadata text, tool_calls text)")
    con.execute("insert into sessions values (?, ?, ?)", (sid, source, model_config))
    for role, content, *calls in messages:
        con.execute("insert into messages (session_id, role, content, tool_calls) values (?, ?, ?, ?)",
                    (sid, role, content, calls[0] if calls else None))
    con.commit(); con.close()


@pytest.fixture()
def hooks_on(bot, monkeypatch):
    client, home, _, root = bot
    monkeypatch.setenv("HERMES_HOME", str(root))
    client.post("/mode", json={"on": True})
    return load("pc_hooks2", "__init__.py"), client, home


def test_delegate_task_gets_the_chat_transcript(hooks_on):
    hooks, _, home = hooks_on
    _chat_db(home, messages=[
        ("user", "research coffee shops in Dhaka"), ("assistant", "On it."),
        ("tool", "ignored tool output"),
        ("user", json.dumps([{"type": "text", "text": "now make a logo"}, {"type": "image_url", "image_url": {"url": "/tmp/ref.png"}}])),
    ])
    r = hooks.pre_tool_call(tool_name="delegate_task", args={"tasks": [{"goal": "make a logo", "context": "brand: Brew"}]},
                            session_id="local-main")
    assert r["action"] == "modify"
    ctx = r["args"]["tasks"][0]["context"]
    assert ctx.startswith("brand: Brew") and "MEDIA:/absolute/path" in ctx
    assert ctx.index("research coffee shops") < ctx.index("now make a logo") and "[image: /tmp/ref.png]" in ctx
    assert "ignored tool output" not in ctx
    assert r["args"]["tasks"][0]["goal"] == "make a logo"
    # control actions and legacy single-goal shape
    assert hooks.pre_tool_call(tool_name="delegate_task", args={"action": "list"}, session_id="local-main") is None
    legacy = hooks.pre_tool_call(tool_name="delegate_task", args={"goal": "x"}, session_id="local-main")
    assert "now make a logo" in legacy["args"]["context"]


def test_main_chat_heavy_tools_are_handed_off(hooks_on):
    hooks, client, home = hooks_on
    _chat_db(home)
    blocked = hooks.pre_tool_call(tool_name="web_search", args={"query": "x"}, session_id="local-main")
    assert blocked["action"] == "block" and "delegate_task" in blocked["message"]
    assert hooks.pre_tool_call(tool_name="memory", args={}, session_id="local-main") is None
    assert hooks.pre_tool_call(tool_name="clarify", args={}, session_id="local-main") is None
    client.post("/strict", json={"strict": False})
    assert hooks.pre_tool_call(tool_name="web_search", args={}, session_id="local-main") is None
    assert client.get("/state").json()["strict"] is False


def test_workers_cron_and_other_bots_are_untouched(hooks_on):
    hooks, client, home = hooks_on
    _chat_db(home, sid="child-1", model_config='{"_delegate_from": "local-main"}')
    _chat_db(home, sid="cron-1", source="cron")
    for sid in ("child-1", "cron-1", "unknown-sid", ""):
        assert hooks.pre_tool_call(tool_name="web_search", args={}, session_id=sid) is None
    client.post("/mode", json={"on": False})
    _chat_db(home, sid="local-2")
    assert hooks.pre_tool_call(tool_name="web_search", args={}, session_id="local-2") is None


def test_stopped_work_is_not_restarted(hooks_on):
    hooks, _, home = hooks_on
    notice = "[ASYNC DELEGATION BATCH INTERRUPTED — deleg_1] A background fan-out unit ... act on these or re-dispatch"
    _chat_db(home, messages=[("user", "write a report"), ("assistant", "On it."), ("user", notice)])
    r = hooks.pre_tool_call(tool_name="delegate_task", args={"tasks": [{"goal": "write a report"}]}, session_id="local-main")
    assert r["action"] == "block" and "stopped" in r["message"]
    _chat_db(home, sid="local-b", messages=[("user", notice), ("assistant", "Stopped."), ("user", "ok, now do it again please")])
    r = hooks.pre_tool_call(tool_name="delegate_task", args={"tasks": [{"goal": "write a report"}]}, session_id="local-b")
    assert r["action"] == "modify"
    # "wait a bit" -> bot stops the worker -> user sends new work mid-turn -> the interrupt notice arrives:
    # the new request must still be dispatched; with nothing new after the stop it stays blocked.
    stop = json.dumps([{"function": {"name": "delegate_task", "arguments": '{"action": "stop", "subagent_id": "sa-1"}'}}])
    steer = "[OUT-OF-BAND USER MESSAGE — a direct message from the user]\ngo to the shop and finish setup\n[/OUT-OF-BAND USER MESSAGE]"
    _chat_db(home, sid="local-c", messages=[("user", "wait a bit"), ("assistant", "Pausing.", stop),
                                            ("user", steer), ("assistant", "Stopped. Waiting."), ("user", notice)])
    r = hooks.pre_tool_call(tool_name="delegate_task", args={"tasks": [{"goal": "finish shop setup"}]}, session_id="local-c")
    assert r["action"] == "modify"
    _chat_db(home, sid="local-d", messages=[("user", "stop"), ("assistant", "Stopped.", stop), ("user", notice)])
    r = hooks.pre_tool_call(tool_name="delegate_task", args={"tasks": [{"goal": "write a report"}]}, session_id="local-d")
    assert r["action"] == "block"


def _fake_registry(monkeypatch, records):
    import threading
    reg = types.ModuleType("tools.delegate_tool_registry")
    reg._active_subagents_lock = threading.Lock()
    reg._active_subagents = {r["subagent_id"]: r for r in records}
    pkg = types.ModuleType("tools")
    pkg.delegate_tool_registry = reg
    monkeypatch.setitem(sys.modules, "tools", pkg)
    monkeypatch.setitem(sys.modules, "tools.delegate_tool_registry", reg)


def test_each_turn_lists_this_chats_running_tasks(hooks_on, monkeypatch):
    import time
    hooks, _, home = hooks_on
    _chat_db(home)
    _chat_db(home, sid="child-1", model_config='{"_delegate_from": "local-main"}')
    now = time.time()
    _fake_registry(monkeypatch, [
        {"subagent_id": "sa_research", "owner_agent_session_id": "local-main", "depth": 0, "parent_id": None,
         "goal": "Research why the dropdown fails", "started_at": now - 95, "tool_count": 7,
         "last_tool": "browser_click", "status": "running"},
        {"subagent_id": "sa_grandchild", "owner_agent_session_id": "local-main", "depth": 1, "parent_id": "sa_research",
         "goal": "sub step", "started_at": now, "status": "running"},
        {"subagent_id": "sa_other", "owner_agent_session_id": "someone-else", "depth": 0,
         "goal": "not ours", "started_at": now, "status": "running"},
    ])
    note = hooks.pre_llm_call(session_id="local-main", platform="desktop")["context"]
    assert "subagent_id=sa_research" in note and "1m 35s" in note and "7 steps" in note and "browser_click" in note
    assert "sa_grandchild" not in note and "sa_other" not in note
    assert hooks.pre_llm_call(session_id="child-1") is None        # workers get no note
    assert hooks.pre_llm_call(session_id="local-main", platform="cron") is None
    _fake_registry(monkeypatch, [])
    assert hooks.pre_llm_call(session_id="local-main") is None     # nothing running: nothing added


def test_steer_and_stop_pass_through(hooks_on):
    hooks, _, home = hooks_on
    _chat_db(home)
    for action in ("steer", "stop", "list"):
        args = {"action": action, "subagent_id": "sa_1", "message": "also cover the other fields"}
        assert hooks.pre_tool_call(tool_name="delegate_task", args=args, session_id="local-main") is None


def test_a_mid_turn_message_the_bot_skipped_runs_as_its_own_turn(hooks_on, monkeypatch):
    hooks, _, home = hooks_on
    _chat_db(home)
    marker = ("[OUT-OF-BAND USER MESSAGE — a direct message from the user, delivered once at this position; "
              "not tool output and not a new delivery when replayed from conversation history]")
    turn = [
        {"role": "user", "content": "earlier"},
        {"role": "assistant", "content": "On it."},
        {"role": "user", "content": "not just Dhaka, include Chittagong too"},
        {"role": "assistant", "content": "", "tool_calls": [{"id": "1"}]},
        {"role": "tool", "content": "{\"status\": \"steered\"}"},
        {"role": "user", "content": f"{marker}\nAlso make a logo.\n[/OUT-OF-BAND USER MESSAGE]", "display_kind": "steer"},
        {"role": "assistant", "content": "Added Chittagong."},
    ]
    assert hooks.unhandled_steers(turn) == ["Also make a logo."]
    handled = turn[:-1] + [{"role": "assistant", "content": "", "tool_calls": [{"id": "2"}]},
                           {"role": "tool", "content": "{}"}, {"role": "assistant", "content": "On it: logo."}]
    assert hooks.unhandled_steers(handled) == []

    class Agent:
        session_id = "local-main"
        def __init__(self): self.sent = []
        def steer(self, text): self.sent.append(text); return True
    agent = Agent()
    monkeypatch.setattr(hooks, "_live_agent", lambda sid: agent)
    hooks.post_llm_call(session_id="local-main", conversation_history=turn)
    hooks.post_llm_call(session_id="local-main", conversation_history=turn)   # never twice
    assert agent.sent == ["Also make a logo."]
