"""user_chat_needs_own_agent: people of the user role never reach the install's agent unless they have their own."""
import json

from conftest import PW, PW2, login

H = {"origin": "https://app.test"}
AGENT_PATHS = ("/api/plugins/atrium-chat/status", "/api/sessions", "/api/runs/run_1", "/api/home/me/refresh")


def shell(c):
    return json.loads(c.get("/shell-config.js").text.removeprefix("window.__APP_CONFIG__=").rstrip(";"))


def people(make, cfg):
    return make(users=(("alice", "owner", PW), ("bob", "user", PW2)), config=cfg)


def test_without_the_setting_people_share_the_installs_agent(make, cfg):
    c = people(make, cfg)
    login(c, "bob", PW2)
    assert shell(c)["ownAgent"] is True
    r = c.get("/api/plugins/atrium-chat/status")
    assert not (r.status_code == 403 and r.json().get("no_agent"))


def test_with_the_setting_a_person_without_their_own_agent_is_refused(make, cfg):
    cfg.user_chat_needs_own_agent = True
    c = people(make, cfg)
    login(c, "bob", PW2)
    assert shell(c)["ownAgent"] is False
    for path in AGENT_PATHS:
        r = c.post(path, headers=H) if path.endswith("refresh") else c.get(path)
        assert r.status_code == 403 and r.json()["no_agent"], path
    assert c.get("/api/plugins/atrium-chat/manifest.webmanifest").status_code != 403     # the app can still be installed
    assert c.get("/api/home/me").status_code == 200                                      # Home, mail, media and the rest keep working
    assert c.get("/api/avatar-look").status_code == 200
    # owners are never limited by it
    c.cookies.clear()
    login(c)
    assert shell(c)["ownAgent"] is True
    r = c.get("/api/plugins/atrium-chat/status")
    assert not (r.status_code == 403 and r.json().get("no_agent"))


def test_a_person_with_their_own_agent_passes_the_guard(make, cfg):
    cfg.user_chat_needs_own_agent = True
    c = people(make, cfg)
    c.app.state.users.set_agent("bob", "", "", "endpoint-1", actor="alice", agent_id="guest-01")   # as People does
    login(c, "bob", PW2)
    assert shell(c)["ownAgent"] is True
    r = c.get("/api/sessions")
    assert not (r.status_code == 403 and r.json().get("no_agent"))     # past the guard (their agent's own answer, whatever it is)
