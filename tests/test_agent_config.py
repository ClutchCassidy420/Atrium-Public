"""Settings > Agent and Safety: the agent's own Hermes settings, read and changed through one owner route. Synthetic only."""
import copy

import pytest

from conftest import PW, PW2, login
from hermes import Hermes

PATH = "/api/plugins/atrium-settings/agent-config"
CONFIG = {
    "agent": {"reasoning_effort": "high", "max_turns": None, "personalities": {"Gardener": "Talks like a gardener."}},
    "display": {"personality": "", "show_reasoning": True},
    "timezone": "",
    "approvals": {"mode": "smart", "timeout": 300},
    "command_allowlist": ["ls"],
    "security": {"redact_secrets": True},
    "checkpoints": {"enabled": False, "max_snapshots": 20},
    "model": {"api_key": "synthetic-secret-key"},
}


def merge(into, patch):
    for key, value in patch.items():
        if isinstance(value, dict) and isinstance(into.get(key), dict):
            merge(into[key], value)
        else:
            into[key] = value


@pytest.fixture
def hermes():
    runtime = Hermes(dash_base="http://dash.test", dash_token="dash-token")
    runtime.config = copy.deepcopy(CONFIG)
    runtime.sent = []

    async def dash_call(method, path, payload=None, timeout=None, allow_redirects=True):
        assert allow_redirects is False and path == "/api/config"
        if method == "GET":
            return 200, copy.deepcopy(runtime.config)
        runtime.sent.append(payload)
        merge(runtime.config, payload["config"])
        return 200, {"ok": True}

    runtime.dash_call = dash_call
    return runtime


def test_checks(make, hermes):
    async def call(method, path, **kw):
        assert kw["allow_redirects"] is False
        if method == "POST":
            assert path == "/api/ops/doctor"
            return 200, {"name": "doctor"}
        assert path in ("/api/logs?lines=60", "/api/actions/security-audit/status?lines=100")
        return 200, {"running": False, "exit_code": 1, "lines": ["ok", "Token: private", "dash-token"]}

    hermes.dash_call = call
    client = make(hermes=hermes)
    login(client)
    url = PATH.replace("agent-config", "diagnostics/")
    assert client.post(url + "logs").status_code == client.post(url + "other").status_code == 404
    assert client.post(url + "doctor").json()["started"]
    for key in ("logs", "security-audit"):
        assert client.get(url + key).json()["lines"] == ["ok", "[redacted]", "[redacted]"]


def test_only_owners_read_or_change_it_and_writes_need_the_same_origin(make, hermes):
    client = make(users=(("alice", "owner", PW), ("bob", "user", PW2)), hermes=hermes)
    assert client.get(PATH).status_code == 401
    login(client, "bob", PW2)
    assert client.get(PATH).status_code == 403
    assert client.post(PATH, json={"approval_mode": "off"}).status_code == 403
    login(client)
    assert client.post(PATH, json={"approval_mode": "off"}, headers={"origin": "https://other.invalid"}).status_code == 403
    assert hermes.sent == []


def test_it_shows_only_its_own_fields_with_hermes_defaults(make, hermes):
    del hermes.config["checkpoints"]
    hermes.config["approvals"]["mode"] = False          # YAML reads a bare `off` as false
    client = make(hermes=hermes)
    login(client)
    data = client.get(PATH).json()
    assert "synthetic-secret-key" not in str(data)
    assert data["values"] == {
        "reasoning_effort": "high", "max_turns": None, "personality": "", "show_reasoning": True, "timezone": "",
        "approval_mode": "off", "approval_timeout": 300, "command_allowlist": ["ls"], "redact_secrets": True,
        "checkpoints": False, "checkpoint_limit": 20,
        "auto_archive": False, "auto_archive_days": 3,
        "memory_enabled": True, "user_profile_enabled": True, "auto_compression": True,
        "memory_char_limit": 2200, "user_char_limit": 1375,
    }
    assert data["options"]["approval_mode"] == ["manual", "smart", "off"]
    assert "gardener" in data["options"]["personality"] and "pirate" in data["options"]["personality"]
    assert "UTC" in data["options"]["timezone"]


def test_a_change_sends_only_the_fields_given(make, hermes):
    client = make(hermes=hermes)
    login(client)
    response = client.post(PATH, json={"approval_mode": "manual", "checkpoints": True, "timezone": "Europe/Paris",
                                       "command_allowlist": [" git status ", "git status", "", "npm test"]})
    assert response.status_code == 200
    assert hermes.sent == [{"config": {"approvals": {"mode": "manual"}, "checkpoints": {"enabled": True},
                                       "timezone": "Europe/Paris", "command_allowlist": ["git status", "npm test"]}}]
    values = response.json()["values"]
    assert values["approval_mode"] == "manual" and values["checkpoints"] is True and values["timezone"] == "Europe/Paris"
    assert client.post(PATH, json={"max_turns": None, "personality": "gardener", "reasoning_effort": ""}).status_code == 200
    assert hermes.sent[-1] == {"config": {"agent": {"max_turns": None, "reasoning_effort": ""}, "display": {"personality": "gardener"}}}


@pytest.mark.parametrize("body", [
    {}, [], {"model": "other"}, {"approval_mode": "always"}, {"approval_mode": True}, {"reasoning_effort": "ultra"},
    {"max_turns": 0}, {"max_turns": True}, {"max_turns": "5"}, {"approval_timeout": 5}, {"checkpoint_limit": 9999},
    {"timezone": "Mars/Olympus"}, {"timezone": "../etc"}, {"personality": "unknown"}, {"show_reasoning": "yes"},
    {"command_allowlist": "ls"}, {"command_allowlist": [1]}, {"command_allowlist": ["rm -rf /\nshutdown"]},
    {"command_allowlist": ["x" * 501]}, {"command_allowlist": ["x%d" % i for i in range(201)]},
])
def test_every_value_is_checked_before_hermes_is_asked(make, hermes, body):
    client = make(hermes=hermes)
    login(client)
    assert client.post(PATH, json=body).status_code == 400
    assert hermes.sent == []


def test_hermes_errors_are_reported_plainly(make, hermes):
    client = make(hermes=hermes)
    login(client)

    async def managed(method, path, payload=None, timeout=None, allow_redirects=True):
        return (200, copy.deepcopy(CONFIG)) if method == "GET" else (409, {"detail": "managed"})
    hermes.dash_call = managed
    response = client.post(PATH, json={"approval_mode": "off"})
    assert response.status_code == 409 and "managed elsewhere" in response.json()["detail"]

    async def refused(method, path, payload=None, timeout=None, allow_redirects=True):
        return 401, {}
    hermes.dash_call = refused
    assert client.get(PATH).status_code == 502
    hermes.dash_base = ""
    assert client.get(PATH).status_code == 503


def test_archive_preserves_retention(make, hermes):
    client = make(hermes=hermes)
    login(client)
    assert client.post(PATH, json={"auto_archive_days": 0}).status_code == 400
    assert client.post(PATH, json={"auto_archive": "yes"}).status_code == 400
    patch = {"auto_archive": True, "auto_archive_days": 14}
    assert client.post(PATH, json=patch).json()["values"]["auto_archive_days"] == 14
    assert hermes.sent == [{"config": {"sessions": patch}}]


def test_memory_controls(make, hermes):
    client = make(hermes=hermes)
    login(client)
    for patch in ({"memory_char_limit": True}, {"user_char_limit": 0}, {"auto_compression": 1}):
        assert client.post(PATH, json=patch).status_code == 400
    data = client.post(PATH, json={"auto_compression": False, "user_char_limit": 500}).json()
    assert data["values"]["auto_compression"] is False
    assert hermes.sent == [{"config": {"compression": {"enabled": False}, "memory": {"user_char_limit": 500}}}]


def test_usage(make, hermes):
    async def call(method, path, **kw):
        assert (method, path, kw["allow_redirects"]) == ("GET", "/api/analytics/usage?days=7", False)
        return 200, {"by_model": [{"model": "small", "api_calls": 3, "estimated_cost": 10}],
                     "daily": [{"day": "2026-01-02", "output_tokens": 500}], "tools": ["private"]}

    hermes.dash_call = call
    client = make(hermes=hermes)
    login(client)
    url = PATH.replace("agent-config", "usage")
    assert client.get(url + "?days=0").status_code == 400
    result = client.get(url + "?days=7").json()
    assert result["daily"][0]["output_tokens"] == 500
    assert result["by_model"][0]["label"] == "small"
    assert "cost" not in str(result) and "private" not in str(result)


def test_toolsets(make, hermes):
    url = PATH.replace("agent-config", "toolsets")
    row = {"name": "files", "enabled": False, "secret": "hidden"}

    async def call(method, path, payload=None, **kw):
        assert kw["allow_redirects"] is False
        if method == "GET":
            assert path == "/api/tools/toolsets"
            return 200, [row]
        assert (method, path, payload) == ("PUT", "/api/tools/toolsets/files", {"enabled": True})
        row.update(payload)
        return 200, {"ok": True}

    hermes.dash_call = call
    client = make(users=(("alice", "owner", PW), ("bob", "user", PW2)), hermes=hermes)
    body = {"name": "files", "enabled": True}
    login(client, "bob", PW2)
    assert client.get(url).status_code == client.post(url, json=body).status_code == 403
    login(client)
    assert "hidden" not in client.get(url).text
    assert client.post(url, json=body, headers={"origin": "https://other.invalid"}).status_code == 403
    for patch in ({"name": "../other"}, {"enabled": 1}, {"profile": "other"}):
        assert client.post(url, json=body | patch).status_code == 400
    assert client.post(url, json=body).json()["groups"][0]["enabled"] is True
