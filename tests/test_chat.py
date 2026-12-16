import json
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer

import pytest

from conftest import PW, PW2, login
from hermes import Hermes

KEY, TOKEN = "chat-key", "chat-token"
P = "/api/plugins/atrium-chat"
H = {"origin": "https://app.test"}
SESSIONS = {}          # id -> session dict (what the fake dashboard knows)
RUNS = {}


class Fake(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def reply(self, code, obj=None):
        body = json.dumps(obj if obj is not None else {}).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def api_ok(self):
        return self.headers.get("Authorization") == "Bearer " + KEY

    def dash_ok(self):
        return self.headers.get("X-Hermes-Session-Token") == TOKEN

    def body(self):
        n = int(self.headers.get("Content-Length") or 0)
        return json.loads(self.rfile.read(n) or b"{}")

    def do_GET(self):
        p = self.path.split("?")[0]
        if p == "/health":
            return self.reply(200, {"status": "ok"})
        if p.startswith("/v1/runs/"):
            run = RUNS.get(p.rsplit("/", 1)[1])
            return self.reply(200, run) if run and self.api_ok() else self.reply(404)
        if not self.dash_ok():
            return self.reply(401)
        if p == "/api/sessions":
            return self.reply(200, {"sessions": list(SESSIONS.values()), "total": len(SESSIONS), "limit": 500, "offset": 0, "storage": {}})
        if p == "/api/sessions/stats":
            return self.reply(200, {"total": len(SESSIONS)})
        if p.startswith("/api/sessions/"):
            parts = p.split("/")
            s = SESSIONS.get(parts[3])
            if not s:
                return self.reply(404)
            return self.reply(200, {"messages": [{"role": "user", "content": "hi"}]} if len(parts) > 4 else s)
        self.reply(404)

    def do_POST(self):
        p, body = self.path.split("?")[0], self.body()
        if p == "/v1/runs":
            if not self.api_ok():
                return self.reply(401)
            rid = "run_%d" % (len(RUNS) + 1)
            RUNS[rid] = {"run_id": rid, "status": "running", "session_id": body.get("session_id"), "output": None, "pending_controls": [], "body": body}
            SESSIONS.setdefault(body["session_id"], {"id": body["session_id"], "title": "t", "message_count": 1})
            return self.reply(200, {"run_id": rid, "status": "started"})
        if p.startswith("/v1/runs/") and p.endswith("/approval"):
            run = RUNS.get(p.split("/")[3])
            if not run or not self.api_ok():
                return self.reply(404)
            run.setdefault("approvals", []).append(body)
            return self.reply(200, {"object": "hermes.run.approval_response", "run_id": run["run_id"], "choice": body.get("choice"), "resolved": 1})
        if p.startswith("/v1/runs/") and p.endswith("/steer"):
            run = RUNS.get(p.split("/")[3])
            if not run or not self.api_ok():
                return self.reply(404)
            if run["status"] != "running":
                return self.reply(409, {"error": {"message": "Run is not accepting steer input", "code": "run_not_accepting_steer"}})
            run.setdefault("steers", []).append(body.get("input"))
            return self.reply(200, {"object": "hermes.run.steer", "run_id": run["run_id"], "accepted": True})
        if p == "/api/audio/transcribe":
            return self.reply(200, {"transcript": "hello there", "got": body.get("mime_type")}) if self.dash_ok() else self.reply(401)
        self.reply(404)

    def do_PATCH(self):
        s = SESSIONS.get(self.path.split("?")[0].split("/")[3])
        if not self.dash_ok() or not s:
            return self.reply(404)
        s.update(self.body())
        self.reply(200, s)

    def do_DELETE(self):
        sid = self.path.split("?")[0].split("/")[3]
        if not self.dash_ok() or sid not in SESSIONS:
            return self.reply(404)
        del SESSIONS[sid]
        self.reply(200, {"ok": True})


@pytest.fixture()
def fake():
    SESSIONS.clear(); RUNS.clear()
    srv = HTTPServer(("127.0.0.1", 0), Fake)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    yield "http://127.0.0.1:%d" % srv.server_address[1]
    srv.shutdown()


@pytest.fixture()
def chat(make, cfg, fake, tmp_path):
    cfg.hermes_api_base, cfg.hermes_api_key = fake, KEY
    cfg.hermes_dashboard_base, cfg.hermes_dashboard_token = fake, TOKEN
    cfg.hermes_data_dir = str(tmp_path / "hermes-home")
    (tmp_path / "hermes-home" / "atrium").mkdir(parents=True)
    c = make(users=(("alice", "owner", PW), ("bob", "user", PW2), ("carol", "user", PW2)),
             hermes=Hermes(fake, KEY, fake, TOKEN, cfg.hermes_data_dir), config=cfg)

    def as_(user, pw, ip):
        c.post("/logout", headers=H)
        assert login(c, user, pw, ip=ip).status_code == 303
    c.as_ = as_
    return c


def send(c, sid, text="hello"):
    return c.post(P + "/send", json={"session_id": sid, "message": text}, headers=H)


def test_everything_needs_a_login(chat):
    for path in (P + "/status", "/api/sessions", "/api/sessions/atrium-chat-aaaaaa", "/api/auth/me", P + "/runs/run_1"):
        assert chat.get(path).status_code == 401, path
    assert chat.post("/api/audio/transcribe", json={}, headers=H).status_code == 401
    assert chat.post(P + "/send", json={"session_id": "atrium-chat-aaaaaa", "message": "x"}, headers=H).status_code == 401


def test_status_and_me(chat):
    chat.as_("bob", PW2, "10.5.0.1")
    assert chat.get(P + "/status").json()["ready"] is True
    me = chat.get("/api/auth/me").json()
    assert me["user"] == "bob" and me["display_name"] == "bob" and me["role"] == "user"


def test_a_chat_belongs_to_the_person_who_started_it(chat):
    chat.as_("bob", PW2, "10.5.0.2")
    r = send(chat, "atrium-chat-bobchat1")
    assert r.status_code == 200
    rid = r.json()["run_id"]
    assert RUNS[rid]["session_id"] == "atrium-chat-bobchat1"
    assert chat.app.state.chat_owners.owner("atrium-chat-bobchat1") == "bob"
    assert chat.get(P + "/runs/" + rid).status_code == 200                      # her own run
    chat.as_("carol", PW2, "10.5.0.3")
    assert send(chat, "atrium-chat-bobchat1").status_code == 403                # cannot send into bob's chat
    assert chat.get(P + "/runs/" + rid).status_code == 403                      # or read his run
    assert chat.get(P + "/stream/" + rid).status_code == 403
    assert chat.post(P + "/runs/%s/stop" % rid, headers=H).status_code == 403
    chat.as_("alice", PW, "10.5.0.4")
    assert chat.get(P + "/runs/" + rid).status_code == 200                      # an owner can look


def test_a_message_can_be_added_to_a_run_that_is_still_working(chat):
    chat.as_("bob", PW2, "10.5.0.20")
    rid = send(chat, "atrium-chat-bobsteer1").json()["run_id"]
    r = chat.post(P + "/runs/%s/steer" % rid, json={"text": "  also check the tests  "}, headers=H)
    assert r.status_code == 200 and r.json() == {"ok": True, "accepted": True}
    assert RUNS[rid]["steers"] == ["also check the tests"]                       # passed on as Hermes's "input", trimmed
    for bad in ({"text": ""}, {"text": "   "}, {}):                               # nothing to say
        assert chat.post(P + "/runs/%s/steer" % rid, json=bad, headers=H).status_code == 400
    too_long = {"text": "x" * 8001}
    assert chat.post(P + "/runs/%s/steer" % rid, json=too_long, headers=H).status_code == 422
    assert chat.post(P + "/runs/bad id!/steer", json={"text": "hi"}, headers=H).status_code in (400, 404)
    assert RUNS[rid]["steers"] == ["also check the tests"]
    RUNS[rid]["status"] = "completed"                                             # finished: the page sends it as a new message
    r = chat.post(P + "/runs/%s/steer" % rid, json={"text": "one more thing"}, headers=H)
    assert r.status_code == 409 and "no longer taking messages" in r.json()["detail"]
    RUNS[rid]["pending_steer"] = "also check the tests"                         # accepted but never read before the end
    assert chat.get(P + "/runs/" + rid).json()["pending_steer"] == "also check the tests"


def test_only_the_owner_of_a_run_can_add_to_it(chat):
    chat.as_("bob", PW2, "10.5.0.21")
    rid = send(chat, "atrium-chat-bobsteer2").json()["run_id"]
    chat.as_("carol", PW2, "10.5.0.22")
    assert chat.post(P + "/runs/%s/steer" % rid, json={"text": "do something else"}, headers=H).status_code == 403
    assert "steers" not in RUNS[rid]
    chat.post("/logout", headers=H)
    assert chat.post(P + "/runs/%s/steer" % rid, json={"text": "hi"}, headers=H).status_code == 401
    assert chat.post(P + "/runs/%s/steer" % rid, json={"text": "hi"}, headers={"origin": "https://evil.test"}).status_code in (401, 403)


def test_a_reloaded_page_finds_the_turn_still_working_in_its_chat(chat):
    chat.as_("bob", PW2, "10.5.0.30")
    sid = "atrium-chat-bobwork1"
    assert chat.get(P + "/sessions/%s/run" % sid).status_code == 404                   # not hers yet (nothing sent), like the chat itself
    rid = send(chat, sid).json()["run_id"]
    RUNS[rid]["pending_controls"] = [{"request_id": "r1"}]
    r = chat.get(P + "/sessions/%s/run" % sid)
    assert r.status_code == 200
    got = r.json()["run"]
    assert got["run_id"] == rid and got["status"] == "running" and got["session_id"] == sid
    assert got["pending_controls"] == [{"request_id": "r1"}]                            # an approval it is waiting on shows again
    assert set(got) == {"run_id", "status", "session_id", "output", "execution_generation", "pending_controls", "pending_steer", "error"}
    RUNS[rid]["status"] = "completed"                                                    # finished: nothing to follow, and it is forgotten
    assert chat.get(P + "/sessions/%s/run" % sid).json() == {"run": None}
    assert chat.app.state.chat_owners.active.get(sid) is None
    rid2 = send(chat, sid).json()["run_id"]                                              # the next turn replaces it
    assert chat.get(P + "/sessions/%s/run" % sid).json()["run"]["run_id"] == rid2
    del RUNS[rid2]                                                                       # the agent no longer knows the run (restarted)
    assert chat.get(P + "/sessions/%s/run" % sid).json() == {"run": None}
    assert chat.app.state.chat_owners.active.get(sid) is None


def test_only_the_owner_of_a_chat_can_find_its_working_turn(chat):
    chat.as_("bob", PW2, "10.5.0.31")
    sid = "atrium-chat-bobwork2"
    rid = send(chat, sid).json()["run_id"]
    chat.as_("carol", PW2, "10.5.0.32")
    r = chat.get(P + "/sessions/%s/run" % sid)
    assert r.status_code == 404 and rid not in r.text                                    # someone else's chat: not even its run id
    assert chat.get(P + "/sessions/bad id!/run").status_code in (400, 404)
    chat.as_("alice", PW, "10.5.0.33")
    assert chat.get(P + "/sessions/%s/run" % sid).json()["run"]["run_id"] == rid         # an owner may look, as with the chat itself
    chat.post("/logout", headers=H)
    assert chat.get(P + "/sessions/%s/run" % sid).status_code == 401


def test_the_chat_list_learns_which_chats_are_working_or_waiting(chat):
    chat.as_("bob", PW2, "10.5.0.40")
    assert chat.get(P + "/sessions/active").json() == {"sessions": {}}
    busy = send(chat, "atrium-chat-bobdots1").json()["run_id"]
    waits = send(chat, "atrium-chat-bobdots2").json()["run_id"]
    done = send(chat, "atrium-chat-bobdots3").json()["run_id"]
    RUNS[waits]["pending_controls"] = [{"request_id": "r1"}]
    RUNS[done]["status"] = "completed"
    got = chat.get(P + "/sessions/active").json()["sessions"]
    assert got == {"atrium-chat-bobdots1": "working", "atrium-chat-bobdots2": "approval"}
    assert chat.app.state.chat_owners.active.get("atrium-chat-bobdots3") is None          # an ended run is forgotten
    del RUNS[busy]                                                                          # the agent restarted
    assert chat.get(P + "/sessions/active").json()["sessions"] == {"atrium-chat-bobdots2": "approval"}
    chat.as_("carol", PW2, "10.5.0.41")
    assert chat.get(P + "/sessions/active").json() == {"sessions": {}}                     # someone else's chats stay hidden
    chat.as_("alice", PW, "10.5.0.42")
    assert chat.get(P + "/sessions/active").json()["sessions"] == {"atrium-chat-bobdots2": "approval"}   # an owner sees every chat
    chat.post("/logout", headers=H)
    assert chat.get(P + "/sessions/active").status_code == 401


def test_a_recorded_run_from_another_session_is_not_handed_out(chat):
    chat.as_("bob", PW2, "10.5.0.34")
    sid = "atrium-chat-bobwork3"
    send(chat, sid)
    other = send(chat, "atrium-chat-bobwork4").json()["run_id"]
    chat.app.state.chat_owners.active.record(sid, other)                                 # a stale or tampered entry
    assert chat.get(P + "/sessions/%s/run" % sid).json() == {"run": None}


def test_unclaimed_older_chats_are_for_owners_only(chat):
    SESSIONS["atrium-chat-oldone1"] = {"id": "atrium-chat-oldone1", "title": "old", "message_count": 4}
    chat.as_("bob", PW2, "10.5.0.5")
    assert send(chat, "atrium-chat-oldone1").status_code == 403
    assert chat.get("/api/sessions/atrium-chat-oldone1/context").status_code == 404
    assert chat.get("/api/sessions/atrium-chat-oldone1").status_code == 404
    chat.as_("alice", PW, "10.5.0.6")
    assert chat.get("/api/sessions/atrium-chat-oldone1").status_code == 200
    assert send(chat, "atrium-chat-oldone1").status_code == 200                 # and an owner can continue it


def test_session_list_is_filtered_for_plain_users_and_open_for_owners(chat):
    chat.as_("bob", PW2, "10.5.0.7")
    send(chat, "atrium-chat-bobchat2")
    chat.as_("carol", PW2, "10.5.0.8")
    send(chat, "atrium-chat-carolc2")
    SESSIONS["cron-job-1"] = {"id": "cron-job-1", "title": "cron", "message_count": 2}
    mine = chat.get("/api/sessions?limit=100&archived=include&min_messages=1&offset=0").json()
    assert [s["id"] for s in mine["sessions"]] == ["atrium-chat-carolc2"] and mine["total"] == 1
    assert chat.get("/api/sessions/stats").status_code == 403
    chat.as_("alice", PW, "10.5.0.9")
    all_ = chat.get("/api/sessions?limit=100").json()
    assert {s["id"] for s in all_["sessions"]} == {"atrium-chat-bobchat2", "atrium-chat-carolc2", "cron-job-1"}
    assert chat.get("/api/sessions/stats").json()["total"] == 3


def test_a_chat_started_from_another_is_listed_with_its_parent(chat):
    chat.as_("bob", PW2, "10.5.0.20")
    send(chat, "atrium-chat-bobparent")
    r = chat.post(P + "/send", json={"session_id": "atrium-chat-bobchild1", "message": "carry on", "parent_session": "atrium-chat-bobparent"}, headers=H)
    assert r.status_code == 200
    rows = {s["id"]: s for s in chat.get("/api/sessions?limit=100").json()["sessions"]}
    assert rows["atrium-chat-bobchild1"]["parent_session"] == "atrium-chat-bobparent"
    assert "parent_session" not in rows["atrium-chat-bobparent"]                  # older chats simply have no parent
    links = chat.app.state.chat_owners.links
    assert links.record("atrium-chat-bobchild1", "atrium-chat-other99") is False    # the first link wins
    assert links.record("atrium-chat-bobparent", "atrium-chat-bobchild1") is False  # and a chat never descends from its own child
    chat.as_("carol", PW2, "10.5.0.21")                                             # nobody can hang a chat under someone else's
    send(chat, "atrium-chat-carolc9")
    chat.post(P + "/send", json={"session_id": "atrium-chat-carolkid", "message": "x", "parent_session": "atrium-chat-bobparent"}, headers=H)
    assert links.parent("atrium-chat-carolkid") is None
    chat.as_("alice", PW, "10.5.0.22")                                              # an owner sees the same links, and the agent's own
    SESSIONS["sub-1"] = {"id": "sub-1", "title": "worker", "message_count": 2, "parent_session_id": "atrium-chat-bobparent"}
    rows = {s["id"]: s for s in chat.get("/api/sessions?limit=100").json()["sessions"]}
    assert rows["atrium-chat-bobchild1"]["parent_session"] == "atrium-chat-bobparent" and rows["sub-1"]["parent_session"] == "atrium-chat-bobparent"


def test_rename_delete_and_history_are_limited_to_the_owner_of_the_chat(chat):
    chat.as_("bob", PW2, "10.5.0.10")
    send(chat, "atrium-chat-bobchat3")
    assert chat.get("/api/sessions/atrium-chat-bobchat3/messages?limit=500&order=oldest").json()["messages"][0]["content"] == "hi"
    assert chat.patch("/api/sessions/atrium-chat-bobchat3", json={"title": "renamed"}, headers=H).json()["title"] == "renamed"
    assert chat.patch("/api/sessions/atrium-chat-bobchat3", json={"title": "x"}, headers={"origin": "https://evil.example"}).status_code == 403
    chat.as_("carol", PW2, "10.5.0.11")
    assert chat.patch("/api/sessions/atrium-chat-bobchat3", json={"title": "mine now"}, headers=H).status_code == 404
    assert chat.delete("/api/sessions/atrium-chat-bobchat3", headers=H).status_code == 404
    chat.as_("bob", PW2, "10.5.0.12")
    assert chat.delete("/api/sessions/atrium-chat-bobchat3", headers=H).status_code == 200
    assert chat.app.state.chat_owners.owner("atrium-chat-bobchat3") is None      # forgotten with the chat
    assert chat.get("/api/sessions/bad id!").status_code in (400, 404)


def test_transcription_is_forwarded_and_size_limited(chat):
    chat.as_("bob", PW2, "10.5.0.13")
    r = chat.post("/api/audio/transcribe", json={"data_url": "data:audio/webm;base64,AAAA", "mime_type": "audio/webm"}, headers=H)
    assert r.status_code == 200 and r.json()["transcript"] == "hello there" and r.json()["got"] == "audio/webm"
    assert chat.post("/api/audio/transcribe", content=b"x" * (15 * 1024 * 1024), headers=H).status_code == 413
    assert chat.post("/api/audio/transcribe", json={}, headers={"origin": "https://evil.example"}).status_code == 403


def test_shared_settings_are_for_owners_only(chat):
    chat.as_("bob", PW2, "10.5.0.14")
    assert chat.post(P + "/agent", json={"name": "Nova"}, headers=H).status_code == 403
    assert chat.post(P + "/voice", json={"voice": "x"}, headers=H).status_code == 403
    assert chat.get(P + "/agent").json()["name"] in ("Assistant", "Robo", "Nova")           # reading is fine
    chat.as_("alice", PW, "10.5.0.15")
    assert chat.post(P + "/agent", json={"name": "Nova"}, headers=H).status_code == 200
    assert chat.get(P + "/agent").json()["name"] == "Nova"


def test_the_name_has_one_home_once_site_settings_hold_it(chat):
    import agentkit
    chat.as_("alice", PW, "10.5.0.17")
    assert chat.post(P + "/agent", json={"name": "Nova"}, headers=H).status_code == 200
    site = chat.get("/api/site-settings").json()["values"]
    assert site["agent_name"] == "Nova"                       # Site shows the name set here, so a save there keeps it
    try:
        assert chat.put("/api/site-settings", json=dict(site, brand="Other brand"), headers=H).status_code == 200
        assert chat.get(P + "/agent").json() == {"name": "Nova", "default": "Assistant", "site": True}
        refused = chat.post(P + "/agent", json={"name": "Orion"}, headers=H)
        assert refused.status_code == 409 and "Site" in refused.json()["detail"]
        assert chat.get(P + "/agent").json()["name"] == "Nova"
    finally:
        chat.delete("/api/site-settings", headers=H)
    assert agentkit.SITE_AGENT_NAME is None and chat.get(P + "/agent").json()["site"] is False


def test_push_and_phone_app_routes_are_off_for_now(chat):
    chat.as_("alice", PW, "10.5.0.16")
    for path in ("/push/key", "/push/status", "/sw.js", "/manifest.webmanifest", "/icon-192.png", "/settings/notify"):
        assert chat.get(P + path).status_code == 404, path


def test_bad_input_is_refused_before_anything_is_started(chat):
    chat.as_("bob", PW2, "10.5.0.17")
    assert chat.post(P + "/send", json={"session_id": "not-a-chat-id", "message": "x"}, headers=H).status_code in (400, 422)
    assert chat.post(P + "/send", json={"session_id": "atrium-chat-bobchat9", "message": "x"}, headers={"origin": "https://evil.example"}).status_code == 403
    assert not RUNS


def test_the_browser_rules_allow_recorded_audio_and_nothing_wild(chat):
    csp = chat.get("/login").headers["content-security-policy"]
    assert "media-src 'self' blob:" in csp and "img-src 'self' data: blob:" in csp
    assert "unsafe-eval" not in csp and "script-src 'self';" in csp


def test_chat_page_is_registered_in_the_agent_section(chat):
    chat.as_("bob", PW2, "10.5.0.18")
    cfg_js = chat.get("/shell-config.js").text
    assert '"label": "Chat"' in cfg_js and '"group": "Agent"' in cfg_js
    assert chat.get("/chat").status_code == 200
    assert chat.get("/static/pages/chat/index.js").status_code == 200 and chat.get("/static/pages/chat/style.css").status_code == 200


def test_without_an_approval_service_the_pending_checks_answer_none(chat):
    chat.as_("bob", PW2, "10.5.0.19")
    assert chat.get(P + "/actions").json() == {"pending": [], "recent": []}
    assert chat.get(P + "/actions/log").json() == {"entries": []}
    chat.post("/logout", headers=H)
    assert chat.get(P + "/actions").status_code == 401                     # still behind the login


R = P + "/reactions/"


def test_a_person_can_react_and_take_it_back(chat):
    chat.as_("bob", PW2, "10.6.0.1")
    send(chat, "atrium-chat-bobreact1")
    sid = "atrium-chat-bobreact1"
    assert chat.get(R + sid).json() == {"reactions": {}}
    r = chat.post(R + sid, json={"index": 1, "emoji": "\U0001F44D"}, headers=H)
    assert r.json()["reactions"] == {"1": [{"emoji": "\U0001F44D", "count": 1, "mine": True}]}
    assert chat.get(R + sid).json()["reactions"]["1"][0]["mine"] is True
    r = chat.post(R + sid, json={"index": 1, "emoji": "\U0001F44D"}, headers=H)          # the same again removes it
    assert r.json()["reactions"] == {}


def test_reactions_are_private_to_the_chat_and_checked(chat):
    chat.as_("bob", PW2, "10.6.0.2")
    sid = "atrium-chat-bobreact2"
    send(chat, sid)
    for bad in ({"index": 1, "emoji": "a"}, {"index": 1, "emoji": "<b>"}, {"index": 1, "emoji": ""}, {"index": 1, "emoji": "1"},
                {"index": -1, "emoji": "\U0001F44D"}, {"index": "x", "emoji": "\U0001F44D"}, {"index": True, "emoji": "\U0001F44D"}, {"emoji": "\U0001F44D"}):
        assert chat.post(R + sid, json=bad, headers=H).status_code == 400, bad
    assert chat.post(R + sid, json={"index": 0, "emoji": "\u2764\ufe0f"}, headers=H).status_code == 200          # a heart with its selector
    assert chat.post(R + sid, json={"index": 0, "emoji": "\U0001F44D\U0001F3FD"}, headers=H).status_code == 200   # with a skin tone
    assert chat.post(R + sid, json={"index": 1, "emoji": "\U0001F44D"}, headers={"origin": "https://evil.test"}).status_code == 403   # another site cannot
    chat.as_("carol", PW2, "10.6.0.3")
    assert chat.get(R + sid).status_code == 404                                                                   # not her chat
    assert chat.post(R + sid, json={"index": 1, "emoji": "\U0001F44D"}, headers=H).status_code == 404
    chat.as_("alice", PW, "10.6.0.4")
    assert chat.get(R + sid).status_code == 200                                                                   # owners may look
    chat.post("/logout", headers=H)
    assert chat.get(R + sid).status_code == 401


def test_one_message_holds_a_limited_number_of_kinds_and_reactions_go_with_the_chat(chat):
    chat.as_("bob", PW2, "10.6.0.5")
    sid = "atrium-chat-bobreact3"
    send(chat, sid)
    kinds = ["\U0001F600", "\U0001F601", "\U0001F602", "\U0001F603", "\U0001F604", "\U0001F605", "\U0001F606", "\U0001F607"]
    for e in kinds:
        assert chat.post(R + sid, json={"index": 0, "emoji": e}, headers=H).status_code == 200
    assert chat.post(R + sid, json={"index": 0, "emoji": "\U0001F608"}, headers=H).status_code == 400
    assert chat.delete("/api/sessions/" + sid, headers=H).status_code == 200
    assert chat.app.state.chat_reactions.get(sid, "bob") == {}


def test_voice_choice_is_listed_saved_and_checked(chat):
    chat.as_("alice", PW, "10.5.0.16")
    got = chat.get(P + "/voice").json()
    assert got["voice"] == "af_heart" and {"id": "af_bella", "label": "Bella"} in got["choices"]
    assert chat.post(P + "/voice", json={"voice": "nope"}, headers=H).status_code == 400
    assert chat.post(P + "/voice", json={"voice": "af_bella"}, headers=H).json() == {"voice": "af_bella"}
    assert chat.get(P + "/voice").json()["voice"] == "af_bella"
    assert chat.post(P + "/speak", json={"text": "   "}, headers=H).status_code in (400, 422)


def test_an_approval_can_be_answered_all_four_ways_and_a_denial_reason_rides_on(chat):
    chat.as_("alice", PW, "10.5.0.60")
    sid = "atrium-chat-aliceappr1"
    rid = send(chat, sid).json()["run_id"]
    RUNS[rid]["pending_controls"] = [{"request_id": "r1", "command": "rm -rf build", "choices": ["once", "session", "always", "deny"]}]
    for choice in ("once", "session", "always"):
        r = chat.post(P + "/runs/%s/approval" % rid, json={"request_id": "r1", "choice": choice}, headers=H)
        assert r.status_code == 200 and r.json()["ok"] is True
        sent = RUNS[rid]["approvals"][-1]
        assert sent["choice"] == choice and "reason" not in sent        # the approval call itself carries no reason
    # a denial with a reason: the reason rides on as a steer, so the agent hears why
    r = chat.post(P + "/runs/%s/approval" % rid, json={"request_id": "r1", "choice": "deny", "reason": "  we already did this  "}, headers=H)
    assert r.status_code == 200
    assert RUNS[rid]["approvals"][-1]["choice"] == "deny" and "reason" not in RUNS[rid]["approvals"][-1]
    assert RUNS[rid]["steers"][-1] == "The user denied that command. Reason: we already did this"
    # a denial without a reason sends nothing else
    before = len(RUNS[rid]["steers"])
    assert chat.post(P + "/runs/%s/approval" % rid, json={"request_id": "r1", "choice": "deny"}, headers=H).status_code == 200
    assert len(RUNS[rid]["steers"]) == before
    # a too-long reason, a non-text reason and an unknown choice are refused before anything is sent
    assert chat.post(P + "/runs/%s/approval" % rid, json={"request_id": "r1", "choice": "deny", "reason": "x" * 401}, headers=H).status_code == 422
    assert chat.post(P + "/runs/%s/approval" % rid, json={"request_id": "r1", "choice": "deny", "reason": 5}, headers=H).status_code == 422
    assert chat.post(P + "/runs/%s/approval" % rid, json={"request_id": "r1", "choice": "maybe"}, headers=H).status_code == 422
    assert len(RUNS[rid]["approvals"]) == 5


def test_context_reading():
    from chatmount import context_reading
    cfg = {"model": "small", "model_context_length": 4096}
    session = {"model": "small", "input_tokens": 99999}
    assert context_reading(session, cfg) == {}
    session["model_config"] = '{"_usage_anchor":{"prompt_tokens":100,"completion_tokens":12}}'
    assert context_reading(session, cfg) == {"used": 112, "limit": 4096}
    session["model"] = "other"
    assert context_reading(session, cfg) == {"used": 112, "limit": None}
    session["model_config"] = "bad"
    assert context_reading(session, cfg) == {}
