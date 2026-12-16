"""Per-person chat model: storage, routing into runs, and the picker routes. Synthetic only (stub Hermes, no network)."""
import json
import stat
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "app"))

import pytest
from fastapi import HTTPException

import chat_model
from conftest import PW, PW2, login
from test_chat import P as CHAT

H = {"origin": "https://app.test"}
PICKER = "/api/plugins/atrium-mission/models"
OPTIONS = {"providers": [
    {"slug": "anthropic", "name": "Anthropic", "authenticated": True, "models": ["claude-sonnet-x", "claude-haiku-x"]},
    {"slug": "openrouter", "name": "OpenRouter", "authenticated": True, "models": ["vendor/model-1"]},
    {"slug": "unconnected", "name": "Not connected", "authenticated": False, "models": ["nope-1"]},
    {"slug": "mine", "name": "Mine", "authenticated": True, "is_user_defined": True, "models": ["m1"]},
    {"slug": "ollama", "name": "Ollama", "authenticated": True, "models": ["llama-local"]},
    {"slug": "empty", "name": "Empty", "authenticated": True, "models": []},
]}


@pytest.fixture(autouse=True)
def fresh(tmp_path, monkeypatch):
    chat_model.configure(tmp_path / "state")
    monkeypatch.setattr(chat_model, "LOCAL_ROUTE", None)
    yield


class Stub:
    """Stands in for Hermes: answers the model catalogue and starts runs (status 202, as the real server does)."""

    def __init__(self):
        self.runs = []

    async def dash_call(self, method, path, body=None, timeout=15, **k):
        if path.startswith("/api/model/options"):
            return 200, OPTIONS
        return 404, {}

    async def dash_json(self, path):
        return 200, {}

    async def api_call(self, method, path, body=None, **k):
        if method == "POST" and path == "/v1/runs":
            self.runs.append(body)
            return 202, {"run_id": "run_%d" % len(self.runs), "status": "started"}
        return 404, {}


@pytest.fixture()
def app(make, cfg, tmp_path, monkeypatch):
    cfg.data_dir = tmp_path / "data"
    monkeypatch.setenv("HERMES_HOME", str(tmp_path / "hermes"))
    import hostctl_backend
    monkeypatch.setattr(hostctl_backend, "_enabled", lambda: False)
    stub = Stub()
    c = make(users=(("alice", "owner", PW), ("dana", "owner", PW), ("bob", "user", PW2)), hermes=stub, config=cfg)
    import chat_backend
    sent = []

    async def fake_call(method, path, payload=None):
        sent.append(payload)
        return 200, {"run_id": "run_%d" % (len(sent) + 40), "status": "started"}
    monkeypatch.setattr(chat_backend, "_call", fake_call)
    c.stub, c.sent = stub, sent

    def as_(user, pw=PW, ip="10.5.0.1"):
        c.post("/logout", headers=H)
        assert login(c, user, pw, ip=ip).status_code == 303
    c.as_ = as_
    return c


# ---------------------------------------------------------------- storage

def test_a_selection_is_saved_per_person_and_never_under_their_name(tmp_path):
    chat_model.save("Alice", {"engine": "cloud", "provider": "anthropic", "model": "claude-sonnet-x"})
    assert chat_model.selection("alice")["model"] == "claude-sonnet-x" and chat_model.selection("ALICE")["provider"] == "anthropic"
    assert chat_model.selection("dana") == {} and chat_model.selection(None) == {} and chat_model.selection("") == {}
    files = list((tmp_path / "state" / "chat-models").iterdir())
    assert len(files) == 1 and "alice" not in files[0].name.lower()
    assert stat.S_IMODE(files[0].stat().st_mode) == 0o600 and stat.S_IMODE(files[0].parent.stat().st_mode) == 0o700


@pytest.mark.parametrize("bad", [
    [], "text", {"engine": "cloud"}, {"engine": "cloud", "provider": "anthropic"}, {"engine": "cloud", "provider": "anthropic", "model": 5},
    {"engine": "cloud", "provider": "a b", "model": "m"}, {"engine": "cloud", "provider": "x", "model": "m\nn"}, {"engine": "other"}, {"engine": "cloud", "provider": "x" * 300, "model": "m"}])
def test_a_damaged_or_hostile_selection_is_ignored_not_trusted(bad):
    file = chat_model.path("alice")
    file.parent.mkdir(parents=True)
    file.write_text(json.dumps(bad), encoding="utf-8")
    assert chat_model.selection("alice") == {} and chat_model.override("alice") == {}          # no crash, no override
    file.write_text("{not json", encoding="utf-8")
    assert chat_model.selection("alice") == {}


def test_only_valid_selections_can_be_saved():
    with pytest.raises(ValueError):
        chat_model.save("alice", {"engine": "cloud", "provider": "x"})
    with pytest.raises(ValueError):
        chat_model.save("alice", {"engine": "cloud", "provider": "../x", "model": "m"})


def test_backup_models_are_stored_in_order_and_the_chosen_one_is_never_a_backup():
    chat_model.save("alice", {"engine": "local", "provider": "custom", "model": "qwen4",
                              "backups": [{"provider": "ollama", "model": "ista-35b"}, {"provider": "custom", "model": "backup-2"}]})
    sel = chat_model.selection("alice")
    assert sel["backups"] == [{"provider": "ollama", "model": "ista-35b"}, {"provider": "custom", "model": "backup-2"}]
    assert chat_model.backups("alice") == sel["backups"] and chat_model.backups("dana") == []
    chat_model.save("alice", {"engine": "local", "provider": "custom", "model": "qwen4",
                              "backups": [{"provider": "custom", "model": "qwen4"}, {"provider": "ollama", "model": "x"}]})
    assert [b["model"] for b in chat_model.backups("alice")] == ["x"]                                       # the chosen model is dropped
    with pytest.raises(ValueError):
        chat_model.save("alice", {"engine": "local", "provider": "custom", "model": "qwen4",
                                  "backups": [{"provider": "ollama", "model": "x"}] * 6})               # more than five is refused
    file = chat_model.path("alice")
    file.parent.mkdir(parents=True, exist_ok=True)
    file.write_text(json.dumps({"engine": "local", "provider": "custom", "model": "qwen4",
                               "backups": [{"provider": "ollama", "model": "x"}] * 6}), encoding="utf-8")
    assert chat_model.selection("alice") == {}                                                            # a hand-edited list too long is ignored


# ---------------------------------------------------------------- what goes into a run

def test_the_run_gets_the_persons_model_locked_or_the_install_wide_engine_or_nothing():
    assert chat_model.override("alice") == {}                                                              # the install's default
    claude = {"engine": "claude", "model": "claude-x"}
    assert chat_model.override("alice", claude) == {"model": "claude-x", "provider": "anthropic"}           # install-wide cloud: not locked
    chat_model.save("alice", {"engine": "cloud", "provider": "openrouter", "model": "vendor/model-1"})
    assert chat_model.override("alice", claude) == {"model": "vendor/model-1", "provider": "openrouter", "require_model_lock": True}     # the person's own wins, locked
    chat_model.save("alice", {"engine": "local"})
    assert chat_model.override("alice", claude) == {}                                                       # "the default" beats an install-wide cloud switch
    assert chat_model.override("dana", claude) == {"model": "claude-x", "provider": "anthropic"}           # somebody else is unaffected


def test_an_install_that_manages_local_models_can_supply_the_default_route():
    seen = []
    chat_model.LOCAL_ROUTE = lambda personal: seen.append(personal) or {"model": "local-1", "provider": "custom"}
    assert chat_model.override("alice") == {"model": "local-1", "provider": "custom"} and seen == [False]
    chat_model.save("alice", {"engine": "local"})
    chat_model.override("alice")
    assert seen == [False, True]

    def switching(personal):
        raise HTTPException(503, "The server is switching local models.")
    chat_model.LOCAL_ROUTE = switching
    with pytest.raises(HTTPException) as e:
        chat_model.override("alice")
    assert e.value.status_code == 503
    chat_model.save("alice", {"engine": "cloud", "provider": "anthropic", "model": "claude-sonnet-x"})
    assert chat_model.override("alice")["model"] == "claude-sonnet-x"                                       # a cloud choice does not wait for a local switch


# ---------------------------------------------------------------- the picker routes (settings_backend has no copy of its own)

def test_the_default_can_be_restored_and_one_owners_choice_is_not_another_owners(app):
    app.as_("alice")
    r = app.post(PICKER, json={"kind": "cloud", "provider": "openrouter", "id": "vendor/model-1", "minutes": 0, "confirm": True}, headers=H)
    assert r.status_code == 200 and chat_model.selection("alice")["model"] == "vendor/model-1"
    app.as_("dana", PW, "10.5.0.3")
    assert app.get(PICKER).json()["current"]["kind"] == "local" and chat_model.override("dana") == {}      # dana sees the default, not alice's pick
    app.as_("alice")
    assert app.post(PICKER, json={"kind": "local", "id": ""}, headers=H).status_code == 200
    assert chat_model.selection("alice") == {"engine": "local"}


# ---------------------------------------------------------------- it reaches the person's chats

def test_chats_use_the_persons_model_and_other_people_are_untouched(app):
    app.as_("alice")
    app.post(PICKER, json={"kind": "cloud", "provider": "anthropic", "id": "claude-haiku-x", "minutes": 0, "confirm": True}, headers=H)
    assert app.post(CHAT + "/send", json={"session_id": "atrium-chat-alicechat1", "message": "hello"}, headers=H).status_code == 200
    assert {k: app.sent[-1][k] for k in ("model", "provider", "require_model_lock")} == {"model": "claude-haiku-x", "provider": "anthropic", "require_model_lock": True}
    assert app.get(CHAT + "/engine").json() == {"engine": "claude", "label": "claude-haiku-x", "seconds_left": None}
    app.as_("bob", PW2, "10.5.0.4")
    assert app.post(CHAT + "/send", json={"session_id": "atrium-chat-bobchat1", "message": "hello"}, headers=H).status_code == 200
    assert not {"model", "provider", "require_model_lock"} & set(app.sent[-1])
    assert app.get(CHAT + "/engine").json()["engine"] == "local"


def test_the_home_ask_box_uses_the_persons_model_and_accepts_runs_hermes_accepted(app):
    app.as_("alice")
    app.post(PICKER, json={"kind": "cloud", "provider": "anthropic", "id": "claude-sonnet-x", "minutes": 0, "confirm": True}, headers=H)
    r = app.post("/api/ask", json={"message": "hello"}, headers=H)
    assert r.status_code == 200 and r.json()["run_id"] == "run_1"                                           # Hermes answers 202 for a started run
    assert app.stub.runs[-1]["model"] == "claude-sonnet-x" and app.stub.runs[-1]["require_model_lock"] is True and app.stub.runs[-1]["session_id"] == "ask-alice"


def test_a_damaged_selection_file_never_breaks_a_chat(app):
    app.as_("alice")
    f = chat_model.path("alice")
    f.parent.mkdir(parents=True, exist_ok=True)
    f.write_text(json.dumps({"engine": "cloud"}), encoding="utf-8")
    assert app.post(CHAT + "/send", json={"session_id": "atrium-chat-alicechat2", "message": "hello"}, headers=H).status_code == 200
    assert "model" not in app.sent[-1]


def test_backup_models_answer_when_the_chosen_model_refuses_the_run(app, monkeypatch):
    import chat_backend
    chat_model.save("alice", {"engine": "local", "provider": "custom", "model": "qwen4",
                              "backups": [{"provider": "ollama", "model": "ista-35b"}, {"provider": "custom", "model": "backup-2"}]})
    attempts = []

    async def flaky_call(method, path, payload=None):
        attempts.append(payload)
        if len(attempts) == 1:
            raise HTTPException(503, "The model is not answering.")
        return 200, {"run_id": "run_99", "status": "started"}

    monkeypatch.setattr(chat_backend, "_call", flaky_call)
    app.as_("alice")
    r = app.post(CHAT + "/send", json={"session_id": "atrium-chat-alicebak1", "message": "hello"}, headers=H)
    assert r.status_code == 200
    assert [p.get("model") for p in attempts] == ["qwen4", "ista-35b"]                                   # the backup takes over, in order
    assert attempts[1]["require_model_lock"] is True and attempts[1]["provider"] == "ollama"


def test_when_every_backup_model_also_refuses_the_original_error_stands(app, monkeypatch):
    import chat_backend
    chat_model.save("alice", {"engine": "local", "provider": "custom", "model": "qwen4",
                              "backups": [{"provider": "ollama", "model": "ista-35b"}]})
    attempts = []

    async def always_fails(method, path, payload=None):
        attempts.append(payload)
        raise HTTPException(503, "The model is not answering.")

    monkeypatch.setattr(chat_backend, "_call", always_fails)
    app.as_("alice")
    r = app.post(CHAT + "/send", json={"session_id": "atrium-chat-alicebak2", "message": "hello"}, headers=H)
    assert r.status_code == 503
    assert [p.get("model") for p in attempts] == ["qwen4", "ista-35b"]                                   # tried once each, then the error stands
