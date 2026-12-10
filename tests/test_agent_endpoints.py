import threading
from http.server import HTTPServer

import pytest
from fastapi.testclient import TestClient

from conftest import PW, PW2, login
from hermes import Hermes
from test_chat import Fake, H, P

OWNER_KEY = "test-owner-agent-key"
GUEST_KEY = "test-guest-agent-key"
OWNER_MARKER = "owner-only test memory"
GUEST_MARKER = "guest-only test memory"
AGENT = "/api/people/test-guest/agent"


@pytest.fixture()
def servers():
    class Agent(Fake):
        def dispatch(self):
            server = self.server
            path = self.path.split("?")[0]
            body = self.body()
            server.calls.append((self.command, path, body))
            if self.headers.get("Authorization") != "Bearer " + server.key:
                return self.reply(401)
            if path == "/v1/models":
                return self.reply(200, {"data": []})
            if path == "/v1/runs" and self.command == "POST":
                rid = "run_" + str(len(server.runs) + 1)
                server.runs[rid] = {"run_id": rid, "status": "completed", "session_id": body["session_id"], "output": server.marker}
                server.sessions[body["session_id"]] = {"id": body["session_id"]}
                return self.reply(200, server.runs[rid])
            if path == "/api/sessions":
                return self.reply(200, {"sessions": list(server.sessions.values())})
            if path.startswith("/api/sessions/"):
                session = server.sessions.get(path.split("/")[3])
                return self.reply(200, {**session, "messages": [{"content": server.marker}]}) if session else self.reply(404)
            if path.startswith("/v1/runs/"):
                run = server.runs.get(path.split("/")[3])
                if not run:
                    return self.reply(404)
                if path.endswith("/events"):
                    self.send_response(200)
                    self.send_header("Content-Type", "text/event-stream")
                    self.end_headers()
                    self.wfile.write(("data: " + server.marker + "\n\n").encode())
                    return
                if path.endswith("/stop"):
                    run["status"] = "cancelled"
                return self.reply(200, run)
            return self.reply(404)

        do_GET = do_POST = dispatch

    endpoints = []
    for key, marker in ((OWNER_KEY, OWNER_MARKER), (GUEST_KEY, GUEST_MARKER)):
        server = HTTPServer(("127.0.0.1", 0), Agent)
        server.key, server.marker = key, marker
        server.calls, server.runs, server.sessions = [], {}, {}
        server.url = "http://127.0.0.1:%d" % server.server_port
        threading.Thread(target=server.serve_forever, daemon=True).start()
        endpoints.append(server)
    yield endpoints
    for server in endpoints:
        server.shutdown()
        server.server_close()


def test_separate_agent_setting_permissions_and_storage(make, cfg, servers):
    default, separate = servers
    cfg.mail_accounts_key = "test-encryption-key-for-agent-endpoints"
    owner = make(users=(("test-owner", "owner", PW), ("test-guest", "user", PW2), ("test-other", "user", PW2)),
                 hermes=Hermes(default.url, OWNER_KEY), config=cfg)
    body = {"agent_url": separate.url, "agent_key": GUEST_KEY}
    assert owner.put(AGENT, json=body, headers=H).status_code == 401
    login(owner, "test-guest", PW2)
    assert owner.put(AGENT, json=body, headers=H).status_code == 403
    owner.cookies.clear()
    login(owner, "test-owner", PW)
    assert owner.put(AGENT, json=body, headers={"origin": "https://other.test"}).status_code == 403
    assert owner.put(AGENT, json={**body, "agent_url": default.url}, headers=H).status_code == 409
    assert owner.put(AGENT, json={**body, "agent_key": OWNER_KEY}, headers=H).status_code == 409
    assert owner.put(AGENT, json={**body, "agent_url": separate.url + "/v1"}, headers=H).status_code == 409
    assert owner.put(AGENT, json=body, headers=H).status_code == 200
    assert GUEST_KEY not in (cfg.data_dir / "users.json").read_text()
    assert GUEST_KEY not in owner.get("/api/people").text
    assert owner.get("/api/people").json()["users"][0]["agent_url"] == separate.url
    assert owner.put("/api/people/test-other/agent", json=body, headers=H).status_code == 409
    assert owner.put(AGENT, json={"agent_url": ""}, headers=H).status_code == 200
    assert "agent_key" not in (cfg.data_dir / "users.json").read_text()
    assert owner.put("/api/people/test-other/agent", json=body, headers=H).status_code == 409


def test_separate_agent_documents_cannot_touch_default_storage(make, cfg, servers, tmp_path, monkeypatch):
    default, separate = servers
    cfg.mail_accounts_key = "test-encryption-key-for-agent-endpoints"
    cfg.hermes_data_dir = str(tmp_path / "default-agent")
    monkeypatch.setenv("HERMES_HOME", cfg.hermes_data_dir)
    owner = make(users=(("test-owner", "owner", PW), ("test-guest", "user", PW2)),
                 hermes=Hermes(default.url, OWNER_KEY), config=cfg)
    guest = TestClient(owner.app, base_url="https://app.test", follow_redirects=False)
    login(guest, "test-guest", PW2)
    upload_url = P + "/doc/upload"
    uploaded = guest.post(upload_url, params={"name": "existing.txt"}, content=b"existing attachment", headers=H)
    assert uploaded.status_code == 200
    document_root = tmp_path / "default-agent" / "atrium"
    original = next((document_root / "uploads" / "test-guest").iterdir())
    login(owner, "test-owner", PW)
    assert owner.put(AGENT, json={"agent_url": separate.url, "agent_key": GUEST_KEY}, headers=H).status_code == 200

    uploads = [guest.post(upload_url, params={"name": "blocked.txt", "keep": keep}, content=b"blocked", headers=H)
               for keep in (0, 1)]
    move = guest.post(P + "/doc/move", json={"path": uploaded.json()["path"], "keep": True}, headers=H)
    for response in (*uploads, move):
        assert response.status_code == 403
        assert response.json() == {"detail": "Attachments aren't available with a separate agent yet."}
    assert list((document_root / "uploads" / "test-guest").iterdir()) == [original]
    assert original.read_bytes() == b"existing attachment"
    assert not (document_root / "kept-docs" / "test-guest").exists()


def test_guest_routes_use_the_separate_agent_and_cannot_reach_owner_data(make, cfg, servers, tmp_path):
    default, separate = servers
    cfg.mail_accounts_key = "test-encryption-key-for-agent-endpoints"
    cfg.mail_user_accounts = True
    cfg.hermes_api_base, cfg.hermes_api_key = default.url, OWNER_KEY
    cfg.hermes_data_dir = str(tmp_path / "owner-agent")
    cfg.host_action_url, cfg.host_action_key = default.url, "test-host-helper-key"
    owner = make(users=(("test-owner", "owner", PW), ("test-guest", "user", PW2)), config=cfg)
    login(owner, "test-owner", PW)
    assert owner.put(AGENT, json={"agent_url": separate.url, "agent_key": GUEST_KEY}, headers=H).status_code == 200
    owner_session = "atrium-chat-owner123"
    assert owner.post(P + "/send", json={"session_id": owner_session, "message": "test"}, headers=H).status_code == 200
    assert owner.get(P + "/runs/run_1").json()["output"] == OWNER_MARKER
    before = list(default.calls)

    guest = TestClient(owner.app, base_url="https://app.test", follow_redirects=False)
    assert login(guest, "test-guest", PW2).headers["location"] == "/"
    assert guest.get(P + "/status").json()["ready"] is True
    guest_session = "atrium-chat-guest123"
    assert guest.post(P + "/send", json={"session_id": guest_session, "message": "test"}, headers=H).status_code == 200
    assert guest.get(P + "/runs/run_1").json()["output"] == GUEST_MARKER
    assert guest.get(P + "/stream/run_1").text == "data: " + GUEST_MARKER + "\n\n"
    assert guest.post(P + "/runs/run_1/stop", headers=H).json()["status"] == "cancelled"
    assert guest.post(P + "/runs/run_1/approval", json={"request_id": "test", "choice": "once"}, headers=H).status_code == 403
    assert guest.post(P + "/send", json={"session_id": owner_session, "message": "test"}, headers=H).status_code == 403
    assert guest.get("/api/sessions").json()["sessions"] == [{"id": guest_session}]
    assert guest.get("/api/sessions/" + guest_session + "/messages").json()["messages"] == [{"content": GUEST_MARKER}]
    assert guest.get("/api/sessions/" + owner_session).status_code == 404
    separate.key = "expired-test-key"
    assert guest.post("/api/ask", json={"message": "test"}, headers=H).status_code == 502
    assert guest.post(P + "/send", json={"session_id": guest_session, "message": "test"}, headers=H).status_code == 502
    separate.key = GUEST_KEY
    run = guest.post("/api/ask", json={"message": "test"}, headers=H).json()["run_id"]
    assert guest.get("/api/runs/" + run).json()["output"] == GUEST_MARKER
    assert guest.post("/api/runs/" + run + "/stop", headers=H).json()["status"] == "cancelled"
    assert guest.post("/api/runs/" + run + "/approval", headers=H).status_code == 403

    home = tmp_path / "owner-agent"
    note = home / "atrium" / "outputs" / "test-owner" / "note.txt"
    note.parent.mkdir(parents=True, exist_ok=True)
    note.write_text(OWNER_MARKER)
    image = home / "cache" / "documents" / "native-inputs" / "sample.png"
    image.parent.mkdir(parents=True)
    image.write_bytes(b"sample")
    for url, file in ((P + "/made/file", note), (P + "/image", image)):
        assert guest.get(url, params={"path": str(file)}).status_code == 404
    for path in ("/memory", "/systems", "/api/systems", "/api/plugins/atrium-memory/graph",
                 "/api/mail/messages?account=server", "/api/host/status"):
        assert guest.get(path).status_code == 403, path
    assert guest.post("/api/host/action", json={}, headers=H).status_code == 403
    assert default.calls == before
