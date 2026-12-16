"""The model picker on Home: local and paid models in one list, choosing each kind, and what reaches a run. Synthetic only (stubs, no network)."""
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "app"))

import pytest

import chat_model
from conftest import PW, PW2, login

H = {"origin": "https://app.test"}
P = "/api/plugins/atrium-mission/models"
OPTIONS = {"providers": [
    {"slug": "anthropic", "name": "Anthropic", "authenticated": True, "models": ["claude-sonnet-5-5", "claude-haiku-5-5"], "featured_models": ["claude-sonnet-5-5", "gone"]},
    {"slug": "openrouter", "name": "OpenRouter", "authenticated": True, "models": ["vendor/model-1"], "api_url": "https://openrouter.example/api/v1"},
    {"slug": "openai-api", "name": "OpenAI-compatible", "authenticated": True, "models": ["box-main"], "api_url": "http://llama:8080/v1"},
    {"slug": "unconnected", "name": "Not connected", "authenticated": False, "models": ["nope-1"]},
    {"slug": "ollama", "name": "Ollama", "authenticated": True, "models": ["llama-local", "qwen-local"]},
]}


class Stub:
    def __init__(self):
        self.busy, self.agents = False, 0

    async def dash_call(self, method, path, body=None, timeout=15, **k):
        if path.startswith("/api/model/options"):
            return 200, OPTIONS
        if path == "/api/status":
            return 200, {"gateway_busy": self.busy, "active_agents": self.agents}
        return 404, {}

    async def dash_json(self, path):
        return 200, {}


class Host:
    """Stands in for a host helper that manages local models."""

    def __init__(self):
        self.current, self.job, self.calls = "model-a", {}, []

    def __call__(self, method, path, payload=None):
        self.calls.append((method, path, payload))
        if path != "/models":
            return 404, {}
        if method == "GET":
            return 200, {"current": self.current, "job": self.job, "choices": [
                {"id": "model-a", "label": "Model A", "group": "profile"}, {"id": "model-b", "label": "Model B", "group": "profile"},
                {"id": "gguf-abc", "label": "Some file", "group": "local"}, {"id": "bad id!", "label": "x"}]}
        if payload.get("id") == "model-b":
            self.job = {"state": "starting", "id": "model-b"}
            return 200, {"ok": True}
        return 400, {"error": "Choose an installed model."}


@pytest.fixture(autouse=True)
def fresh(tmp_path, monkeypatch):
    chat_model.configure(tmp_path / "state")
    monkeypatch.setattr(chat_model, "LOCAL_ROUTE", None)
    yield


@pytest.fixture()
def app(make, cfg, tmp_path, monkeypatch):
    cfg.data_dir = tmp_path / "data"
    monkeypatch.setenv("HERMES_HOME", str(tmp_path / "hermes"))
    stub = Stub()
    c = make(users=(("alice", "owner", PW), ("bob", "user", PW2)), hermes=stub, config=cfg)
    import hostctl_backend
    monkeypatch.setattr(hostctl_backend, "_enabled", lambda: False)
    c.stub = stub

    def with_host():
        host = Host()
        monkeypatch.setattr(hostctl_backend, "_enabled", lambda: True)
        monkeypatch.setattr(hostctl_backend, "_call", host)
        monkeypatch.setattr(hostctl_backend, "HERMES", stub)
        return host
    c.with_host = with_host
    assert login(c, "alice", PW).status_code == 303
    return c


def test_one_list_with_the_machines_models_and_the_connected_paid_ones(app):
    r = app.get(P).json()
    assert r["local"]["source"] == "agent"
    assert [(m["provider"], m["id"]) for m in r["local"]["models"]] == [("openai-api", "box-main"), ("ollama", "llama-local"), ("ollama", "qwen-local")]
    assert [p["id"] for p in r["cloud"]] == ["anthropic", "openrouter"]           # not the unconnected one, not the local ones (by kind or by address)
    assert r["cloud"][0]["featured"] == ["claude-sonnet-5-5"]                      # the provider's short list, only models it really offers
    assert r["cloud"][0]["models"][0] == {"id": "claude-sonnet-5-5", "label": "Claude Sonnet 5.5 (balanced)"}
    assert r["current"] == {"kind": "local", "provider": "", "id": "", "label": "Server default"}


def test_a_paid_model_needs_a_yes_must_be_listed_and_can_expire(app):
    pick = {"kind": "cloud", "provider": "openrouter", "id": "vendor/model-1", "minutes": 30}
    assert app.post(P, json=pick, headers=H).status_code == 400
    assert app.post(P, json=dict(pick, id="nope-1", provider="unconnected", confirm=True), headers=H).status_code == 409
    r = app.post(P, json=dict(pick, confirm=True), headers=H).json()
    assert r["current"]["kind"] == "cloud" and r["current"]["id"] == "vendor/model-1" and 1700 < r["current"]["seconds_left"] <= 1800
    assert chat_model.override("alice") == {"model": "vendor/model-1", "provider": "openrouter", "require_model_lock": True}
    chat_model.save("alice", dict(chat_model.selection("alice"), until=time.time() - 1))
    assert chat_model.selection("alice") == {} and chat_model.override("alice") == {}          # time is up: back to the default


def test_a_local_model_from_the_agents_catalogue_is_locked_for_the_persons_chats(app):
    assert app.post(P, json={"kind": "local", "provider": "ollama", "id": "not-there"}, headers=H).status_code == 409
    r = app.post(P, json={"kind": "local", "provider": "ollama", "id": "qwen-local"}, headers=H).json()
    assert r["current"] == {"kind": "local", "provider": "ollama", "id": "qwen-local", "label": "qwen-local"}
    assert chat_model.override("alice") == {"model": "qwen-local", "provider": "ollama", "require_model_lock": True}
    r = app.post(P, json={"kind": "local", "id": ""}, headers=H).json()
    assert r["current"]["label"] == "Server default" and chat_model.override("alice") == {}


def test_choosing_local_also_ends_an_install_wide_cloud_switch(app):
    import mission_backend
    mission_backend._write_engine({"engine": "claude", "model": "claude-opus-5-5", "until": time.time() + 600})
    assert app.get(P).json()["current"]["kind"] == "cloud"
    app.post(P, json={"kind": "local", "id": ""}, headers=H)
    assert mission_backend.engine_state()["engine"] == "local"


def test_a_host_helper_that_manages_models_supplies_the_list_and_loads_one(app):
    host = app.with_host()
    r = app.get(P).json()
    assert r["local"]["source"] == "host" and [m["id"] for m in r["local"]["models"]] == ["model-a", "model-b", "gguf-abc"]    # a bad id is dropped
    assert r["current"] == {"kind": "local", "provider": "", "id": "model-a", "label": "Model A"}
    assert app.post(P, json={"kind": "local", "id": "missing"}, headers=H).status_code == 409
    app.stub.agents = 1
    r = app.post(P, json={"kind": "local", "id": "model-b"}, headers=H)                                     # never while the agent works
    assert r.status_code == 409 and "Hermes reports 1 active agent, 0 running chats and 0 running board cards" in r.json()["detail"]
    app.stub.agents, app.stub.busy = 0, True
    assert "(gateway busy)" in app.post(P, json={"kind": "local", "id": "model-b"}, headers=H).json()["detail"]
    app.stub.busy = False
    r = app.post(P, json={"kind": "local", "id": "model-b"}, headers=H).json()
    sent = [c for c in host.calls if c[0] == "POST"]
    assert sent and sent[-1][2]["id"] == "model-b" and "cookie" in sent[-1][2]
    assert r["local"]["job"] == {"state": "starting", "id": "model-b"}
    assert app.post(P, json={"kind": "local", "id": "gguf-abc"}, headers=H).status_code == 409          # one load at a time
    assert chat_model.selection("alice") == {"engine": "local"}


def test_only_owners_can_use_the_picker(app):
    app.post("/logout", headers=H)
    assert login(app, "bob", PW2, ip="10.5.0.2").status_code == 303
    assert app.get(P).status_code in (403, 404)
    assert app.post(P, json={"kind": "local", "id": ""}, headers=H).status_code in (403, 404)
    assert app.get(P + "/hidden").status_code in (403, 404)
    assert app.post(P + "/hidden", json={"hidden": ["llama-local"]}, headers=H).status_code in (403, 404)
    assert app.post(P + "/backups", json={"backups": []}, headers=H).status_code in (403, 404)


def test_hidden_models_leave_the_lists_but_can_come_back(app):
    r = app.post(P + "/hidden", json={"hidden": ["llama-local", "vendor/model-1", "llama-local"]}, headers=H).json()
    assert r == {"hidden": ["llama-local", "vendor/model-1"]}                            # duplicates collapse
    state = app.get(P).json()
    assert "llama-local" not in [m["id"] for m in state["local"]["models"]]
    assert all(p["id"] != "openrouter" for p in state["cloud"])                          # its only model is hidden: the provider drops out
    assert state["hidden"] == ["llama-local", "vendor/model-1"]
    app.post(P, json={"kind": "local", "provider": "ollama", "id": "llama-local"}, headers=H)
    assert app.get(P).json()["current"]["id"] == "llama-local"                           # hiding does not touch a choice already made
    assert app.post(P + "/hidden", json={"hidden": ["a b"]}, headers=H).status_code == 400
    app.post(P + "/hidden", json={"hidden": []}, headers=H)
    assert "llama-local" in [m["id"] for m in app.get(P).json()["local"]["models"]]


def test_backup_models_are_an_ordered_list_of_listed_models(app):
    app.post(P, json={"kind": "local", "provider": "ollama", "id": "qwen-local"}, headers=H)
    r = app.post(P + "/backups", json={"backups": [{"provider": "ollama", "model": "llama-local"},
                                                   {"provider": "openrouter", "model": "vendor/model-1"}]}, headers=H)
    assert r.status_code == 200
    assert r.json()["backups"] == [{"provider": "ollama", "model": "llama-local"}, {"provider": "openrouter", "model": "vendor/model-1"}]
    assert chat_model.selection("alice")["backups"][0]["model"] == "llama-local"
    assert app.post(P + "/backups", json={"backups": [{"provider": "ollama", "model": "qwen-local"}]}, headers=H).status_code == 409      # the chosen model
    assert app.post(P + "/backups", json={"backups": [{"provider": "ollama", "model": "not-there"}]}, headers=H).status_code == 409       # not listed
    assert app.post(P + "/backups", json={"backups": [{"provider": "ollama", "model": "a b"}]}, headers=H).status_code == 400             # not a name
    r = app.post(P + "/backups", json={"backups": [{"provider": "ollama", "model": "llama-local"},
                                                   {"provider": "ollama", "model": "llama-local"}]}, headers=H).json()
    assert r["backups"] == [{"provider": "ollama", "model": "llama-local"}]                                                     # duplicates collapse
    r = app.post(P + "/backups", json={"backups": []}, headers=H).json()
    assert r["backups"] == [] and chat_model.selection("alice")["model"] == "qwen-local"                                      # clearing keeps the pick


@pytest.mark.parametrize("bad", [{"engine": "local", "provider": "ollama"}, {"engine": "local", "provider": "a b", "model": "m"},
                                 {"engine": "cloud", "provider": "x", "model": "m", "until": "soon"}, {"engine": "cloud", "provider": "x", "model": "m", "until": True}])
def test_damaged_new_style_selections_are_ignored(bad):
    with pytest.raises(ValueError):
        chat_model.save("alice", bad)


def test_the_helpers_note_about_a_switch_is_passed_on(app):
    host = app.with_host()
    host.job = {"state": "starting", "id": "model-b", "note": "Voice is off for about 2 minutes while it moves.", "extra": "dropped"}
    assert app.get(P).json()["local"]["job"] == {"state": "starting", "id": "model-b", "note": "Voice is off for about 2 minutes while it moves."}


@pytest.mark.parametrize("url,local", [("http://llama:8080/v1", True), ("http://127.0.0.1:8080/v1", True), ("http://10.0.0.5/v1", True),
                                       ("http://[::1]:8080", True), ("http://box.lan/v1", True), ("https://api.example.com/v1", False),
                                       ("https://8.8.8.8/v1", False), ("", False), (None, False), ("not a url", False)])
def test_a_provider_on_this_machine_is_told_apart_by_its_address(url, local):
    import model_picker
    assert model_picker.on_this_machine({"slug": "openai-api", "api_url": url}) is local


LIVE_LIKE = {"model": "box-main", "provider": "custom", "providers": [
    {"slug": "nous", "name": "Nous", "authenticated": True, "models": ["vendor/locked", "vendor/a", "vendor/b"], "unavailable_models": ["vendor/locked"], "featured_models": []},
    {"slug": "openai-api", "name": "OpenAI", "authenticated": True, "source": "built-in", "api_url": None, "models": ["box-main"]},
    {"slug": "solo", "name": "Solo cloud", "authenticated": True, "api_url": "https://solo.example/v1", "models": ["box-main"]},
    {"slug": "custom", "name": "Custom endpoint", "authenticated": True, "is_user_defined": True, "api_url": "http://box:8080/v1", "models": ["box-main"]}]}


def test_a_provider_that_only_repeats_the_local_default_is_not_paid_and_unusable_models_are_hidden():
    import model_picker
    providers = model_picker.providers_of(LIVE_LIKE)
    cloud = model_picker._cloud_models(providers)
    assert [p["id"] for p in cloud] == ["nous", "solo"]                       # openai-api is the local model under another name; solo has its own address
    assert [m["id"] for m in cloud[0]["models"]] == ["vendor/a", "vendor/b"]  # the account cannot use vendor/locked
    assert [(m["provider"], m["id"]) for m in model_picker._agent_models(providers)] == [("custom", "box-main")]     # listed once, not twice


def test_the_alias_rule_needs_the_default_to_be_local():
    import model_picker
    cloudy = dict(LIVE_LIKE, provider="nous", model="vendor/a")                # the default is a cloud model: nothing is an alias of it
    assert not any(p.get("_local_alias") for p in model_picker.providers_of(cloudy))
    assert model_picker.providers_of(None) == [] and model_picker.providers_of({"providers": "x"}) == []
