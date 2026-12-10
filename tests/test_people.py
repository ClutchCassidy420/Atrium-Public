import json

import pytest
from fastapi.testclient import TestClient

from conftest import PW, PW2, login
from users import UserError, UserStore

API = "/api/people"
TEMP = "temporary-test-password"
H = {"origin": "https://app.test"}


@pytest.mark.parametrize(("method", "path", "body", "ok"), [
    ("GET", "", None, 200),
    ("POST", "", {"username": "test-new", "name": "Test account", "role": "user", "password": TEMP}, 201),
    ("PUT", "/test-guest/password", {"password": TEMP}, 200),
    ("PUT", "/test-guest/role", {"role": "owner"}, 200),
    ("DELETE", "/test-guest", None, 200),
    ("PUT", "/pages", {"pages": ["chat"]}, 200),
    ("PUT", "/test-guest/pages", {"pages": ["chat"]}, 200),
    ("PUT", "/test-guest/name", {"name": "Test name"}, 200),
    ("PUT", "/test-guest/status", {"paused": True}, 200),
    ("POST", "/test-guest/sign-out", None, 200),
])
def test_people_routes_require_owner(make, method, path, body, ok):
    client = make(users=(("alice", "owner", PW), ("test-guest", "user", PW2)))
    def call():
        return client.request(method, API + path, json=body, headers=H)

    assert call().status_code == 401
    login(client, "test-guest", PW2)
    assert call().status_code == 403
    client.cookies.clear()
    login(client)
    response = call()
    assert response.status_code == ok
    if method == "GET":
        assert [u["username"] for u in response.json()["users"]] == ["alice", "test-guest"]
        assert set(response.json()["users"][0]) == {"username", "role", "name", "temporary", "agent_url", "agent_id", "pages", "paused"}
        assert {p["id"] for p in response.json()["pages"] if p["enabled"]} == {"chat", "mail", "media", "settings"}


def test_owner_cannot_remove_or_demote_self_or_last_owner(make):
    client = make()
    login(client)
    for method, path, body in (("DELETE", "/alice", None), ("PUT", "/alice/role", {"role": "user"})):
        assert client.request(method, API + path, json=body, headers=H).status_code == 409

    store = UserStore(client.app.state.users.path)
    with pytest.raises(UserError, match="At least one owner"):
        store.remove("alice")
    with pytest.raises(UserError, match="At least one owner"):
        store.set_role("alice", "user")
    assert store.get("alice")["role"] == "owner"


def test_temporary_password_limits_session_and_must_be_replaced(make):
    owner = make()
    login(owner)
    new = {"username": "test-new", "name": "Test account", "role": "user", "password": TEMP}
    assert owner.post(API, json=new, headers=H).status_code == 201
    guest = TestClient(owner.app, base_url="https://app.test", follow_redirects=False)
    assert login(guest, "test-new", TEMP).headers["location"] == "/change-password"
    second = TestClient(owner.app, base_url="https://app.test", follow_redirects=False)
    login(second, "test-new", TEMP)
    assert guest.get("/chat").headers["location"] == "/change-password"
    assert guest.get("/change-password").status_code == 200
    for path in ("/api/me", "/api/media", "/shell-config.js"):
        assert guest.get(path).status_code == 403
    assert guest.post("/change-password", data={"password": TEMP, "confirm": TEMP}, headers=H).status_code == 422
    assert guest.post("/change-password", data={"password": PW2, "confirm": PW2},
                      headers={"origin": "https://other.test"}).status_code == 403
    assert guest.post("/change-password", data={"password": PW2, "confirm": PW2}, headers=H).headers["location"] == "/"
    assert guest.get("/api/me").json()["user"] == "test-new"
    assert second.get("/api/me").status_code == 401

    assert owner.put(API + "/test-new/password", json={"password": TEMP}, headers=H).status_code == 200
    assert guest.get("/api/me").status_code == 401
    assert login(guest, "test-new", TEMP).headers["location"] == "/change-password"
    assert owner.delete(API + "/test-new", headers=H).status_code == 200
    assert guest.get("/api/me").status_code == 401
    assert owner.post(API, json=new, headers=H).status_code == 409


def test_user_page_controls_cover_navigation_and_direct_api_requests(make, cfg):
    cfg.mail_user_accounts = True
    cfg.mail_accounts_key = "a" * 32
    owner = make(users=(("alice", "owner", PW), ("test-guest", "user", PW2)))
    login(owner)
    guest = TestClient(owner.app, base_url="https://app.test", follow_redirects=False)
    login(guest, "test-guest", PW2)
    assert guest.get("/settings").status_code == 200
    for path in ("/chat", "/media", "/email/inbox"):
        assert guest.get(path).status_code == 200
    for path in ("/systems", "/memory", "/api/host/status", "/api/plugins/atrium-memory/graph",
                 "/api/plugins/atrium-settings/schedule"):
        assert guest.get(path).status_code == 403
    shell = guest.get("/shell-config.js").text
    data = json.loads(shell.removeprefix("window.__APP_CONFIG__=").rstrip(";"))
    assert data["settingsAdmin"] is False
    assert {p["id"] for p in data["pages"]} == {"home", "chat", "media", "settings"} | {
        "mail-" + name for name in ("compose", "inbox", "drafts", "sent", "junk", "trash")
    }
    assert owner.put(API + "/pages", json={"pages": ["systems"]}, headers=H).status_code == 422
    assert owner.put(API + "/pages", json={"pages": []}, headers=H).status_code == 200
    for path in ("/chat", "/media", "/email/inbox", "/settings", "/api/sessions", "/api/mail/account",
                 "/api/media/servers", "/api/themes", "/api/plugins/atrium-chat/status", "/api/runs/example"):
        assert guest.get(path).status_code == 403, path
    assert guest.post("/api/ask", json={"message": "test"}, headers=H).status_code == 403
    assert owner.get("/chat").status_code == 200
    assert owner.get("/api/themes").status_code == 200


def test_person_rules_apply_to_existing_sessions_and_inherit_when_cleared(make):
    owner = make(users=(("alice", "owner", PW), ("test-guest", "user", PW2)))
    login(owner)
    guest = TestClient(owner.app, base_url="https://app.test", follow_redirects=False)
    login(guest, "test-guest", PW2)
    path = API + "/test-guest"
    assert owner.put(path + "/name", json={"name": "Test display"}, headers=H).status_code == 200
    assert guest.get("/api/me").json()["name"] == "Test display"
    assert owner.put(path + "/pages", json={"pages": ["settings", "memory", "systems", "people"]}, headers=H).status_code == 200
    assert guest.get("/settings").status_code == 200
    assert owner.app.state.users.get("test-guest")["pages"] == ["settings"]
    assert guest.get("/systems").status_code == 403
    assert guest.get("/api/people").status_code == 403
    assert guest.get("/api/sessions").status_code == 403
    assert owner.put(path + "/pages", json={"pages": None}, headers=H).status_code == 200
    assert guest.get("/chat").status_code == 200
    assert owner.put(path + "/status", json={"paused": True}, headers=H).status_code == 200
    assert guest.get("/api/me").status_code == 401
    assert login(guest, "test-guest", PW2).status_code == 401
    assert owner.put(path + "/status", json={"paused": False}, headers=H).status_code == 200
    assert guest.get("/api/me").status_code == 401
    assert login(guest, "test-guest", PW2).status_code == 303
    assert owner.post(path + "/sign-out", headers=H).status_code == 200
    assert guest.get("/api/me").status_code == 401


@pytest.mark.parametrize(("page", "urls", "read", "write"), [
    ("kanban", ("/kanban", "/agent-kanban"), "/api/kanban/board", ("POST", "/api/kanban/tasks")),
    ("memory", ("/memory", "/agent-memory"), "/api/plugins/atrium-memory/graph",
     ("POST", "/api/plugins/atrium-memory/note")),
    ("skills", ("/skills",), "/api/plugins/atrium-skills/list", ("POST", "/api/plugins/atrium-skills/skill")),
    ("workflows", ("/workflows", "/agent-workflows"), "/api/plugins/atrium-workflows/jobs",
     ("POST", "/api/plugins/atrium-workflows/jobs/test-job/run")),
    ("room", ("/room", "/agent-room"), "/api/plugins/atrium-room/rooms", ("POST", "/api/plugins/atrium-room/rooms")),
])
def test_stored_user_grant_cannot_expose_owner_data(make, cfg, page, urls, read, write):
    cfg.nextcloud_url = "http://127.0.0.1:8190"
    cfg.nextcloud_user = "test-account"
    cfg.nextcloud_password = "test-only-credential"
    owner = make(users=(("test-owner", "owner", PW), ("test-guest", "user", PW2)))
    # Simulate a stored grant from before the owner-data restriction.
    owner.app.state.users.edit_person("test-guest", "test-owner", pages=[page, "settings"])
    guest = TestClient(owner.app, base_url="https://app.test", follow_redirects=False)
    assert guest.get(read).status_code == 401
    assert guest.request(*write, headers=H, json={}).status_code == 401
    login(guest, "test-guest", PW2)
    for url in urls:
        assert guest.get(url).status_code == 403
    assert guest.get(read).status_code == 403
    assert guest.request(*write, headers=H, json={}).status_code == 403
    assert guest.get("/api/nextcloud/status").status_code == 403
    shell = guest.get("/shell-config.js").text
    data = json.loads(shell.removeprefix("window.__APP_CONFIG__=").rstrip(";"))
    assert {p["id"] for p in data["pages"]} == {"home", "settings"}
    login(owner, "test-owner", PW)
    catalog = owner.get(API).json()["page_catalog"]
    assert {p["id"] for p in catalog if p["user_allowed"]} == {"chat", "mail", "media", "settings", "files", "calendar"}


def test_server_agent_catalog_is_private_and_missing_assignment_fails_closed(make, tmp_path, monkeypatch):
    catalog = tmp_path / "guest-agents.json"
    catalog.write_text(json.dumps({"first": {"name": "Test agent", "url": "http://127.0.0.1:8643", "key": "test-only-key"}}))
    monkeypatch.setenv("GUEST_AGENTS_FILE", str(catalog))
    owner = make(users=(("alice", "owner", PW), ("test-guest", "user", PW2)))
    guest = TestClient(owner.app, base_url="https://app.test", follow_redirects=False)
    path = API + "/test-guest/agent"
    assert guest.put(path, json={"agent_id": "first"}).status_code == 401
    login(guest, "test-guest", PW2)
    assert guest.put(path, json={"agent_id": "first"}).status_code == 403
    login(owner)
    assert owner.get(API).json()["agents"] == [{"id": "first", "label": "Test agent"}]
    assert owner.put(path, json={"agent_id": "first"}, headers=H).status_code == 200
    catalog.unlink()
    response = guest.post("/api/ask", json={"message": "test"}, headers=H)
    assert response.status_code == 503 and "assigned guest agent" in response.json()["detail"]
    assert owner.put(path, json={}, headers=H).status_code == 200


def _install_pages(cfg, pages):
    d = cfg.instance_dir / "pages.d"
    d.mkdir(parents=True, exist_ok=True)
    (d / "tools.json").write_text(json.dumps(pages), encoding="utf-8")


TOOL = {"id": "test-tool", "path": "/tools/test-tool", "label": "Test tool", "plugin": "test-tool", "group": "Tools",
        "permission": "admin", "share": True, "scripts": [], "styles": []}
PRIVATE = {"id": "test-books", "path": "/business/books", "label": "Books", "plugin": "test-books", "group": "Business",
           "permission": "admin", "scripts": [], "styles": []}


def test_an_owner_can_give_a_shared_page_to_one_person_only(make, cfg):
    _install_pages(cfg, [TOOL, PRIVATE])
    client = make(users=(("alice", "owner", PW), ("test-guest", "user", PW2), ("test-other", "user", PW2)))
    login(client)
    catalog = {p["id"]: p for p in client.get(API).json()["page_catalog"]}
    assert catalog["test-tool"]["shared"] and catalog["test-tool"]["user_allowed"]
    assert not catalog["test-books"]["user_allowed"] and not catalog["test-books"]["shared"]
    # the role defaults can never include it
    assert client.put(API + "/pages", json={"pages": ["chat", "test-tool"]}, headers=H).status_code == 422
    # given to test-guest; an unshared admin page in the same request is dropped
    assert client.put(API + "/test-guest/pages", json={"pages": ["chat", "media", "test-tool", "test-books"]}, headers=H).status_code == 200
    person = next(u for u in client.get(API).json()["users"] if u["username"] == "test-guest")
    assert person["pages"] == ["chat", "media", "test-tool"]

    client.cookies.clear()
    login(client, "test-guest", PW2)
    assert "/tools/test-tool" in client.get("/shell-config.js").text
    assert "/business/books" not in client.get("/shell-config.js").text
    shell = json.loads(client.get("/shell-config.js").text.removeprefix("window.__APP_CONFIG__=").rstrip(";"))
    assert {p["id"]: p["share"] for p in shell["pages"]}["test-tool"] is True     # Home gives an extra page its own button
    assert not {p["id"]: p["share"] for p in shell["pages"]}["chat"]
    assert client.get("/tools/test-tool").status_code == 200
    assert client.get("/business/books").status_code in (403, 404)

    client.cookies.clear()
    login(client, "test-other", PW2)                        # role defaults: no extra pages
    assert "/tools/test-tool" not in client.get("/shell-config.js").text
    assert client.get("/tools/test-tool").status_code in (403, 404)


def test_share_must_be_true_or_false(make, cfg):
    _install_pages(cfg, [dict(TOOL, share="yes")])
    with pytest.raises(ValueError, match="share"):
        make()
