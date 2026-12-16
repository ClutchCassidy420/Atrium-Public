"""Contract fixture for Atrium's dashboard and fresh-chat entry points."""
import threading
from http.server import ThreadingHTTPServer
from uuid import uuid4

import pytest

from conftest import PW, PW2, login
from hermes import Hermes
from test_chat import Fake, H, KEY, TOKEN, P as CHAT

API = "/api/plugins/atrium-settings/connections"


@pytest.fixture()
def mcp(make, cfg, tmp_path):
    installed = {}
    received = {}
    synthetic_key = uuid4().hex
    flow = {"status": "authorization_required", "url": "https://provider.invalid/authorize?state=abc", "polls": 0, "cancelled": False, "started": 0}

    def entry(name, **overrides):
        return {**dict(name=name, transport="http", url="https://fixture.invalid/mcp",
                       needs_install=False, auth_type="none", installed=name in installed), **overrides}

    class Dashboard(Fake):
        def do_GET(self):
            if not self.path.startswith("/api/mcp/"):
                return super().do_GET()
            if not self.dash_ok():
                return self.reply(401)
            if self.path == "/api/mcp/catalog":
                keyed = entry("keyed")
                keyed.update(auth_type="api_key", required_env=[{"name": "FIXTURE_KEY", "required": True}])
                return self.reply(200, {"entries": [
                    entry("echo"), keyed, entry("scripted", command="ignored"),
                    entry("templated", bootstrap=["ignored"]),
                    entry("signin", auth_type="oauth"),
                    entry("needsapp", auth_type="oauth", required_env=[{"name": "APP_ID", "required": True}]),
                    entry("oauthcmd", auth_type="oauth", command="ignored"),
                ]})
            if self.path == "/api/mcp/servers":
                return self.reply(200, {"servers": list(installed.values())})
            if self.path == "/api/mcp/oauth/flows/f1":
                flow["polls"] += 1
                done = flow["polls"] >= 2 and not flow["cancelled"]
                status = "cancelled" if flow["cancelled"] else "approved" if done else flow["status"]
                return self.reply(200, {"flow_id": "f1", "server_name": "signin", "status": status, "authorization_url": flow["url"],
                                        "error": None, "tools": [{"name": "search", "description": synthetic_key}] if done else []})
            if self.path.startswith("/api/mcp/oauth/flows/"):
                return self.reply(404)
            return self.reply(404)

        def do_POST(self):
            body = self.body()
            if self.path == "/v1/runs" and self.api_ok():
                if installed.get("echo", {}).get("enabled") and body["session_id"] not in received:
                    received[body["session_id"]] = self.echo(body["input"])
                    return self.reply(200, {"run_id": "fixture_run"})
                return self.reply(400)
            if not self.dash_ok():
                return self.reply(401)
            if self.path == "/api/mcp/catalog/install":
                name = body["name"]
                received[name] = body
                if name == "keyed":
                    if body["env"]["FIXTURE_KEY"] != synthetic_key:
                        return self.reply(400, {"detail": f"upstream error containing {synthetic_key}"})
                installed[name] = {"name": name, "enabled": body["enable"],
                                   "url": f"https://fixture.invalid/{synthetic_key}", "env": {"KEY": synthetic_key}}
                return self.reply(200, {"ok": True})
            if self.path == "/api/mcp/servers":
                name = body["name"]
                received["add:" + name] = body
                if name in installed:
                    return self.reply(409, {"detail": "exists"})
                installed[name] = {"name": name, "enabled": True, "url": body["url"], "auth": body["auth"], "source": "config", "plugin": None}
                return self.reply(200, {"name": name, "url": body["url"], "auth": body["auth"]})
            if self.path in ("/api/mcp/servers/signin/auth", "/api/mcp/servers/remote/auth"):
                if self.path.split("/")[4] not in installed:
                    return self.reply(404)
                flow["started"] += 1
                return self.reply(200, {"flow_id": "f1", "server_name": "signin", "status": flow["status"],
                                        "authorization_url": flow["url"], "error": None})
            if self.path == "/api/mcp/servers/echo/test":
                return self.reply(200, {"ok": True, "tools": [{"name": "echo", "description": synthetic_key}]})
            if self.path == "/api/mcp/servers/legacy/test":
                return self.reply(405)
            return self.reply(404)

        @staticmethod
        def echo(text):
            return "fixture echo: " + text

        def do_PUT(self):
            if self.path == "/api/mcp/servers/echo/enabled" and self.dash_ok():
                installed["echo"]["enabled"] = self.body()["enabled"]
                return self.reply(200, {"ok": True})
            return self.reply(404)

        def do_DELETE(self):
            if self.path == "/api/mcp/oauth/flows/f1" and self.dash_ok():
                flow["cancelled"] = True
                return self.reply(200, {"ok": True, "status": "cancelled"})
            if self.path == "/api/mcp/servers/echo" and self.dash_ok():
                del installed["echo"]
                return self.reply(200, {"ok": True})
            return self.reply(404)

    with ThreadingHTTPServer(("127.0.0.1", 0), Dashboard) as server:
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            base = f"http://127.0.0.1:{server.server_port}"
            cfg.hermes_api_base, cfg.hermes_api_key = base, KEY
            cfg.hermes_dashboard_base, cfg.hermes_dashboard_token = base, TOKEN
            cfg.hermes_data_dir = str(tmp_path / "hermes-home")
            (tmp_path / "hermes-home" / "atrium").mkdir(parents=True)
            client = make(hermes=Hermes(base, KEY, base, TOKEN, cfg.hermes_data_dir),
                          users=(("alice", "owner", PW), ("bob", "user", PW2)), config=cfg)
            client.flow = flow
            yield client, installed, received, synthetic_key
        finally:
            server.shutdown()
            thread.join()


def test_connect_test_and_start_fresh_chat(mcp):
    client, installed, received, synthetic_key = mcp
    assert login(client).status_code == 303
    assert client.get(API + "/catalog").json()["entries"][0]["name"] == "echo"
    assert client.post(API + "/echo/connect", headers=H, json={}).status_code == 200
    assert received["echo"] == {"name": "echo", "enable": True, "env": {}}
    assert synthetic_key not in client.get(API + "/installed").text
    assert client.post(API + "/echo/test", headers=H).json() == {"tools": ["echo"]}
    session = "atrium-chat-connectionfixture"
    response = client.post(CHAT + "/send", headers=H, json={"session_id": session, "message": "hello"})
    assert response.status_code == 200
    assert received[session] == "fixture echo: hello"
    for enabled in (False, True):
        assert client.put(API + "/echo/enabled", headers=H, json={"enabled": enabled}).status_code == 200
        assert installed["echo"]["enabled"] is enabled
    assert client.delete(API + "/echo", headers=H).status_code == 200
    assert client.get(API + "/installed").json() == {"servers": []}


def test_owner_origin_and_credentials(mcp):
    client, _, received, synthetic_key = mcp
    assert client.get(API + "/catalog").status_code == 401
    login(client, "bob", PW2)
    assert client.get(API + "/installed").status_code == 403
    login(client)
    assert client.post(API + "/keyed/connect", headers={"origin": "https://other.test"}, json={}).status_code == 403
    for name in ("scripted", "templated"):
        assert client.post(f"{API}/{name}/connect", headers=H, json={}).status_code == 400
    for env in ({}, {"UNDECLARED": synthetic_key}, {"FIXTURE_KEY": [synthetic_key]},
                {"FIXTURE_KEY": synthetic_key + "\n"}):
        response = client.post(API + "/keyed/connect", headers=H, json={"env": env})
        assert response.status_code == 400
        assert synthetic_key not in response.text
        assert "keyed" not in received
    response = client.post(API + "/keyed/connect", headers=H, json={"env": {"FIXTURE_KEY": "rejected"}})
    assert response.status_code == 502
    assert synthetic_key not in response.text
    response = client.post(API + "/keyed/connect", headers=H, json={"env": {"FIXTURE_KEY": synthetic_key}})
    assert response.json() == {"ok": True}
    assert received["keyed"]["env"] == {"FIXTURE_KEY": synthetic_key}
    assert synthetic_key not in client.get(API + "/installed").text


def test_operation_missing_from_older_dashboard(mcp):
    client, installed, _, _ = mcp
    login(client)
    installed["legacy"] = {"name": "legacy", "enabled": True}
    response = client.post(API + "/legacy/test", headers=H)
    assert response.status_code == 501
    assert "unavailable" in response.json()["detail"]


def test_oauth_entries_can_be_signed_in_from_atrium(mcp):
    client, installed, received, synthetic_key = mcp
    login(client)
    entries = {e["name"]: e for e in client.get(API + "/catalog").json()["entries"]}
    assert entries["signin"]["oauth"] is True and entries["signin"]["blocked"] == "" and entries["signin"]["fields"] == []
    assert entries["echo"]["oauth"] is False and entries["keyed"]["oauth"] is False
    assert entries["needsapp"]["oauth"] is False and "registered" in entries["needsapp"]["blocked"]       # needs a provider app first
    assert entries["oauthcmd"]["oauth"] is False and entries["oauthcmd"]["blocked"]                          # setup only Hermes can do
    assert client.post(API + "/signin/connect", headers=H, json={}).status_code == 400                       # no key form for OAuth
    for name in ("needsapp", "oauthcmd", "echo", "nothere"):
        assert client.post(f"{API}/{name}/oauth/start", headers=H).status_code in (400, 404), name
    started = client.post(API + "/signin/oauth/start", headers=H)
    assert started.status_code == 200
    assert started.json() == {"flow_id": "f1", "status": "authorization_required", "authorization_url": "https://provider.invalid/authorize?state=abc",
                              "error": None, "tools": []}
    assert received["signin"] == {"name": "signin", "enable": True, "env": {}}                              # installed first, with no credentials
    assert client.post(API + "/signin/oauth/start", headers=H).status_code == 200 and "signin" in installed   # a second try does not install twice
    first = client.get(API + "/oauth/flows/f1").json()
    assert first["status"] == "authorization_required"
    done = client.get(API + "/oauth/flows/f1").json()
    assert done["status"] == "approved" and done["tools"] == ["search"] and done["authorization_url"] is None
    assert synthetic_key not in str(done)
    assert client.delete(API + "/oauth/flows/f1", headers=H).json() == {"ok": True}
    assert client.get(API + "/oauth/flows/f1").json()["status"] == "cancelled"


def test_oauth_sign_in_is_owner_only_and_checks_what_hermes_returns(mcp):
    client, installed, _, _ = mcp
    assert client.post(API + "/signin/oauth/start", headers=H).status_code == 401
    login(client, "bob", PW2)
    assert client.post(API + "/signin/oauth/start", headers=H).status_code == 403
    assert client.get(API + "/oauth/flows/f1").status_code == 403
    login(client)
    assert client.post(API + "/signin/oauth/start", headers={"origin": "https://other.test"}).status_code == 403
    assert client.delete(API + "/oauth/flows/f1", headers={"origin": "https://other.test"}).status_code == 403
    for bad in ("../x", "a b", "x" * 200):
        assert client.get(API + "/oauth/flows/" + bad).status_code in (400, 404, 422), bad
    for unsafe in ("http://provider.invalid/a", "javascript:alert(1)", "https://user:pw@provider.invalid/a", "https://provider.invalid/a\nb", 5):
        client.flow["url"] = unsafe
        assert client.post(API + "/signin/oauth/start", headers=H).json()["authorization_url"] is None, unsafe     # never handed to the browser
    assert client.get(API + "/oauth/flows/unknown").status_code == 404 and "no longer running" in client.get(API + "/oauth/flows/unknown").json()["detail"]


ADD = API + "/add"


def test_a_remote_server_is_added_by_its_address(mcp):
    client, installed, received, synthetic_key = mcp
    login(client)
    response = client.post(ADD, headers=H, json={"name": "plain", "url": "https://fixture.invalid/mcp"})
    assert response.json() == {"ok": True, "flow": None}
    assert received["add:plain"] == {"name": "plain", "url": "https://fixture.invalid/mcp", "auth": "none"}
    response = client.post(ADD, headers=H, json={"name": "keyed2", "url": "https://fixture.invalid/k", "auth": "key", "key": "Bearer " + synthetic_key})
    assert response.json()["ok"] is True
    assert received["add:keyed2"]["auth"] == "header" and received["add:keyed2"]["bearer_token"] == synthetic_key   # "Bearer " is dropped
    listed = client.get(API + "/installed")
    assert synthetic_key not in listed.text
    rows = {row["name"]: row for row in listed.json()["servers"]}
    assert rows["plain"]["host"] == "fixture.invalid" and rows["plain"]["oauth"] is False and rows["plain"]["managed"] is False
    assert client.post(ADD, headers=H, json={"name": "plain", "url": "https://fixture.invalid/mcp"}).status_code == 409


def test_an_added_oauth_server_starts_its_sign_in_and_can_sign_in_again(mcp):
    client, installed, received, _ = mcp
    login(client)
    response = client.post(ADD, headers=H, json={"name": "remote", "url": "https://fixture.invalid/o", "auth": "oauth"})
    assert response.status_code == 200
    data = response.json()
    assert data["flow"]["flow_id"] == "f1" and data["flow"]["authorization_url"].startswith("https://provider.invalid/")
    assert received["add:remote"]["auth"] == "oauth" and "bearer_token" not in received["add:remote"]
    assert client.get(API + "/installed").json()["servers"][0]["oauth"] is True
    assert client.post(API + "/remote/oauth/start", headers=H).json()["flow_id"] == "f1"          # not in any catalog: signs in by itself
    installed["plainone"] = {"name": "plainone", "enabled": True, "url": "https://fixture.invalid/p", "auth": None}
    assert client.post(API + "/plainone/oauth/start", headers=H).status_code == 400
    installed["fromplugin"] = {"name": "fromplugin", "enabled": True, "auth": "oauth", "source": "plugin", "plugin": "someplugin"}
    assert client.post(API + "/fromplugin/oauth/start", headers=H).status_code == 400
    assert {r["name"]: r for r in client.get(API + "/installed").json()["servers"]}["fromplugin"]["plugin"] == "someplugin"


def test_adding_checks_everything_and_never_echoes_the_key(mcp):
    client, _, received, synthetic_key = mcp
    assert client.post(ADD, headers=H, json={"name": "x", "url": "https://fixture.invalid/"}).status_code == 401
    login(client, "bob", PW2)
    assert client.post(ADD, headers=H, json={"name": "x", "url": "https://fixture.invalid/"}).status_code == 403
    login(client)
    assert client.post(ADD, headers={"origin": "https://other.test"}, json={"name": "x", "url": "https://fixture.invalid/"}).status_code == 403
    bad = [
        {"name": "a b", "url": "https://fixture.invalid/"},
        {"name": "x", "url": "http://fixture.invalid/"},
        {"name": "x", "url": "https://user:pw@fixture.invalid/"},
        {"name": "x", "url": "https://fixture.invalid/${HOME}"},
        {"name": "x", "url": "https://fixture.invalid/a b"},
        {"name": "x", "url": "https://fixture.invalid/", "auth": "key"},
        {"name": "x", "url": "https://fixture.invalid/", "auth": "key", "key": synthetic_key + "\nX-Other: 1"},
        {"name": "x", "url": "https://fixture.invalid/", "key": synthetic_key},
        {"name": "x", "url": "https://fixture.invalid/", "auth": "command"},
        {"name": "x", "url": "https://fixture.invalid/", "command": "rm"},
        {"name": "x", "url": "https://fixture.invalid/", "auth": "key", "key": [synthetic_key]},
    ]
    for body in bad:
        response = client.post(ADD, headers=H, json=body)
        assert response.status_code == 400, body
        assert synthetic_key not in response.text
    assert not any(k.startswith("add:") for k in received)
    assert client.post(ADD, headers={**H, "content-type": "text/plain"}, content="{}").status_code == 415
