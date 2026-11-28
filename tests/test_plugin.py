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
    assert cfg["display"]["busy_input_mode"] == "queue"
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
    assert "Parallel work" in hooks.section({"profile_name": "demo-bot"})
    assert hooks.section({"profile_name": "default"}) == ""
    assert hooks.section({"profile_name": "../etc"}) == ""
    seen = {}

    class Ctx:
        def register_system_prompt_section(self, sid, fn, **kw):
            seen.update(id=sid, kw=kw)

    hooks.register(Ctx())
    assert seen["id"] == "parallel-chat.rules" and seen["kw"]["max_chars"] <= 4000


def test_on_again_applies_newer_managed_values(bot):
    client, home, original, _ = bot
    client.post("/mode", json={"on": True})
    cfg = yaml.safe_load((home / "config.yaml").read_text())
    cfg["display"]["busy_input_mode"] = "steer"  # what v0.1 pre-releases set
    (home / "config.yaml").write_text(yaml.safe_dump(cfg))
    r = client.post("/mode", json={"on": True}).json()
    assert r["changed"]
    assert yaml.safe_load((home / "config.yaml").read_text())["display"]["busy_input_mode"] == "queue"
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
