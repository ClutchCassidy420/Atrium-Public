"""The Market, part two (app/market_manage.py): installing and managing plugins through Hermes, owner-only. Synthetic only."""
import json

import httpx
import pytest

import market_backend
import market_manage
from conftest import PW, PW2, login
from hermes import Hermes
from test_market import Upstream, TOKEN

P = "/api/plugins/atrium-market"
SHA = "c" * 40
H = {"origin": "https://app.test"}


class FakeHermes(Hermes):
    """The dashboard's HTTP routes for plugin changes and keys; records what Atrium sent."""
    def __init__(self):
        super().__init__(dash_base="http://dash.test", dash_token=TOKEN)
        self.sent = []
        self.answers = {}

    async def dash_call(self, method, path, payload=None, timeout=None, allow_redirects=True):
        assert allow_redirects is False
        self.sent.append((method, path, payload))
        return self.answers.get((method, path), (200, {"ok": True}))


@pytest.fixture
def setup(make, monkeypatch):
    up = Upstream()
    monkeypatch.setattr(market_backend.httpkit, "shared", lambda **kw: httpx.AsyncClient(transport=httpx.MockTransport(up), **kw))
    hermes = FakeHermes()
    calls = []

    async def ws_call(h, method, params, timeout=120):
        if params["action"] == "list":
            return {"plugins": [{"key": "beta", "name": "beta"}]}
        calls.append((method, params))
        return {"ok": True, "agent": True, "desktop": False, "sha": SHA, "warnings": ["Pinned to a reviewed commit."], "insecure": False}
    monkeypatch.setattr(market_manage, "ws_call", ws_call)
    c = make(users=(("alice", "owner", PW), ("bob", "user", PW2)), hermes=hermes)
    return c, hermes, calls, up


def test_only_owners_change_what_is_installed(setup):
    c, hermes, calls, _ = setup
    login(c, "bob", PW2)
    assert c.get(P + "/plugins/discover").status_code == 200             # browsing is for everyone
    for method, path, body in (("POST", "/plugins/item/alpha/check", None), ("POST", "/plugins/item/alpha/install", {"inspected_sha": SHA}),
                               ("POST", "/plugins/item/beta/enabled", {"enabled": False}), ("POST", "/plugins/item/beta/update", {}),
                               ("DELETE", "/plugins/item/beta", None), ("POST", "/plugins/update-all", None),
                               ("PUT", "/plugins/auto-update", {"enabled": True}), ("POST", "/plugins/item/alpha/key", {"key": "EXAMPLE_KEY", "value": "x"})):
        assert c.request(method, P + path, json=body, headers=H).status_code == 403, path
    login(c)
    assert c.post(P + "/plugins/item/alpha/check", headers={"origin": "https://other.invalid"}).status_code == 403
    assert hermes.sent == [] and calls == []


def test_install_checks_the_pin_first_and_sends_only_the_catalog_name(setup):
    c, hermes, calls, _ = setup
    login(c)
    check = c.post(P + "/plugins/item/alpha/check", headers=H).json()
    assert check == {"ok": True, "agent": True, "desktop": False, "sha": SHA, "warnings": ["Pinned to a reviewed commit."], "insecure": False, "error": ""}
    assert calls == [("plugins.manage", {"action": "inspect", "catalog_name": "alpha"})]
    assert c.post(P + "/plugins/item/alpha/install", json={}, headers=H).status_code == 400              # no check, no install
    assert c.post(P + "/plugins/item/alpha/install", json={"inspected_sha": "abc"}, headers=H).status_code == 400
    hermes.answers[("POST", "/api/dashboard/agent-plugins/install")] = (200, {
        "ok": True, "plugin_name": "alpha", "enabled": True, "missing_env": ["EXAMPLE_KEY", "bad key"], "warnings": [], "restart_required": False,
        "after_install_path": "/opt/data/plugins/alpha/AFTER_INSTALL.md"})
    r = c.post(P + "/plugins/item/alpha/install", json={"inspected_sha": SHA}, headers=H)
    assert r.status_code == 200 and r.json() == {"ok": True, "plugin": "alpha", "enabled": True, "missing_env": ["EXAMPLE_KEY"], "warnings": [],
                                                  "restart_required": False}
    assert hermes.sent[-1] == ("POST", "/api/dashboard/agent-plugins/install",
                               {"identifier": "", "catalog_name": "alpha", "enable": True, "inspected_sha": SHA})
    assert c.post(P + "/plugins/item/beta/install", json={"inspected_sha": SHA}, headers=H).status_code == 409     # already installed
    assert c.post(P + "/plugins/item/nope/check", headers=H).status_code == 404


def test_a_refused_install_says_why(setup):
    c, hermes, _, _ = setup
    login(c)
    hermes.answers[("POST", "/api/dashboard/agent-plugins/install")] = (400, {"detail": "Blocked by the security scan: dangerous."})
    r = c.post(P + "/plugins/item/alpha/install", json={"inspected_sha": SHA}, headers=H)
    assert r.status_code == 400 and "security scan" in r.json()["detail"]


def test_on_off_update_and_remove_go_to_hermes_for_installed_plugins_only(setup):
    c, hermes, _, _ = setup
    login(c)
    assert c.post(P + "/plugins/item/beta/enabled", json={"enabled": False}, headers=H).json() == {"ok": True, "enabled": False}
    assert hermes.sent[-1][:2] == ("POST", "/api/dashboard/agent-plugins/beta/disable")
    assert c.post(P + "/plugins/item/beta/enabled", json={"enabled": "yes"}, headers=H).status_code == 400
    assert c.post(P + "/plugins/item/alpha/enabled", json={"enabled": True}, headers=H).status_code == 409    # not installed
    assert c.delete(P + "/plugins/item/beta", headers=H).json() == {"ok": True}
    assert hermes.sent[-1][:2] == ("DELETE", "/api/dashboard/agent-plugins/beta")
    hermes.answers[("POST", "/api/dashboard/agent-plugins/beta/update")] = (200, {"ok": True, "unchanged": False, "restart_required": True})
    assert c.post(P + "/plugins/item/beta/update", json={}, headers=H).json()["restart_required"] is True
    assert hermes.sent[-1] == ("POST", "/api/dashboard/agent-plugins/beta/update", {"accept_capabilities": False, "force": False})


def test_an_update_that_needs_a_decision_changes_nothing_and_says_what(setup):
    c, hermes, _, _ = setup
    login(c)
    path = ("POST", "/api/dashboard/agent-plugins/beta/update")
    hermes.answers[path] = (200, {"ok": False, "consent_required": True, "delta": {}, "delta_lines": ["+ tool: shell_exec"], "sha": SHA})
    assert c.post(P + "/plugins/item/beta/update", json={}, headers=H).json() == {"ok": False, "consent_required": True, "changes": ["+ tool: shell_exec"]}
    hermes.answers[path] = (200, {"ok": False, "scan_blocked": True, "scan_verdict": "caution", "scan_findings": [
        {"pattern_id": "x", "severity": "medium", "category": "network", "file": "a.py", "line": 3, "description": "Opens a socket"}]})
    r = c.post(P + "/plugins/item/beta/update", json={"force": True, "accept_capabilities": True}, headers=H).json()
    assert r == {"ok": False, "scan_blocked": True, "verdict": "caution",
                 "findings": [{"severity": "medium", "category": "network", "file": "a.py", "line": 3, "description": "Opens a socket"}]}
    assert hermes.sent[-1][2] == {"accept_capabilities": True, "force": True}


def test_keys_go_to_hermes_only_for_keys_the_plugin_names_and_are_never_echoed(setup):
    c, hermes, _, _ = setup
    login(c)
    r = c.post(P + "/plugins/item/alpha/key", json={"key": "EXAMPLE_KEY", "value": " synthetic-secret "}, headers=H)
    assert r.status_code == 200 and "synthetic-secret" not in r.text
    assert hermes.sent[-1] == ("PUT", "/api/env", {"key": "EXAMPLE_KEY", "value": "synthetic-secret"})
    for body in ({"key": "OTHER_KEY", "value": "x"}, {"key": "EXAMPLE_KEY", "value": ""}, {"key": "EXAMPLE_KEY", "value": "a\nb"},
                 {"key": "EXAMPLE_KEY", "value": "x" * 9000}, {"key": "EXAMPLE_KEY"}):
        bad = c.post(P + "/plugins/item/alpha/key", json=body, headers=H)
        assert bad.status_code in (400, 413) and "synthetic" not in bad.text
    assert len([s for s in hermes.sent if s[1] == "/api/env"]) == 1


def test_update_all_and_automatic_updates(setup):
    c, hermes, _, _ = setup
    login(c)
    hermes.answers[("POST", "/api/dashboard/agent-plugins/update-all")] = (200, {
        "results": [{"name": "beta", "status": "updated", "detail": ""}, {"name": "gamma", "status": "needs_review", "detail": "wider"}],
        "skipped": [{"name": "local", "reason": "not from the catalog"}], "current": 3})
    r = c.post(P + "/plugins/update-all", headers=H).json()
    assert [x["status"] for x in r["results"]] == ["updated", "needs_review"] and r["skipped"][0]["name"] == "local"
    hermes.answers[("GET", "/api/dashboard/plugins/auto-update")] = (200, {"auto_apply": False, "check_hours": 24})
    assert c.get(P + "/plugins/auto-update").json() == {"enabled": False, "check_hours": 24}
    hermes.answers[("PUT", "/api/dashboard/plugins/auto-update")] = (200, {"auto_apply": True, "check_hours": 24})
    assert c.put(P + "/plugins/auto-update", json={"enabled": True}, headers=H).json() == {"enabled": True}
    assert hermes.sent[-1] == ("PUT", "/api/dashboard/plugins/auto-update", {"enabled": True})
    hermes.answers[("PUT", "/api/dashboard/plugins/auto-update")] = (400, {"detail": "This Hermes install's configuration is managed by a package manager."})
    assert c.put(P + "/plugins/auto-update", json={"enabled": True}, headers=H).status_code == 400


def test_a_change_makes_the_market_read_the_catalog_again(setup):
    c, hermes, _, up = setup
    login(c)
    c.get(P + "/plugins/discover")
    reads = sum(1 for u in up.calls if u.endswith("/plugins/catalog"))
    c.get(P + "/plugins/discover")
    assert sum(1 for u in up.calls if u.endswith("/plugins/catalog")) == reads         # kept
    c.post(P + "/plugins/item/beta/enabled", json={"enabled": True}, headers=H)
    c.get(P + "/plugins/discover")
    assert sum(1 for u in up.calls if u.endswith("/plugins/catalog")) == reads + 1     # read again after the change


def test_the_websocket_call_uses_the_dashboard_token_and_reports_errors_plainly(monkeypatch):
    import asyncio
    import types
    sent = {}

    fake = types.ModuleType("websockets.asyncio.client")

    class Lazy:
        def __init__(self, url, **kw): sent["url"] = url
        async def __aenter__(self): return self
        async def __aexit__(self, *a): return False
        async def send(self, text):
            sent["text"] = json.loads(text)
            self.queue = [json.dumps({"method": "event"}), json.dumps({"id": sent["text"]["id"], "result": {"ok": True}})]
        async def recv(self): return self.queue.pop(0)
    fake.connect = Lazy
    monkeypatch.setitem(__import__("sys").modules, "websockets.asyncio.client", fake)
    hermes = Hermes(dash_base="http://dash.test", dash_token="a b/c")
    assert asyncio.run(market_manage.ws_call(hermes, "plugins.manage", {"action": "inspect", "catalog_name": "alpha"})) == {"ok": True}
    assert sent["url"] == "ws://dash.test/api/ws?token=a%20b%2Fc"
    assert sent["text"]["method"] == "plugins.manage" and sent["text"]["params"]["catalog_name"] == "alpha"

    class Refusing(Lazy):
        async def send(self, text):
            sent["text"] = json.loads(text)
            self.queue = [json.dumps({"id": sent["text"]["id"], "error": {"code": 5026, "message": "'alpha' is not in the Hermes plugin catalog."}})]
    fake.connect = Refusing
    with pytest.raises(market_manage.HTTPException) as err:
        asyncio.run(market_manage.ws_call(hermes, "plugins.manage", {}))
    assert err.value.status_code == 400 and "not in the Hermes plugin catalog" in err.value.detail

    class Down(Lazy):
        async def __aenter__(self): raise OSError("refused")
    fake.connect = Down
    with pytest.raises(market_manage.HTTPException) as err:
        asyncio.run(market_manage.ws_call(hermes, "plugins.manage", {}))
    assert err.value.status_code == 502
