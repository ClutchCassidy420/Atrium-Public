"""A person's own Home: interests, the daily radar and log made by their agent, and who may see what. Stub agent only."""
import json
import time

import pytest

import personal_home as ph
from conftest import PW, PW2, login

H = {"origin": "https://app.test"}
ME = "/api/home/me"


class Stub:
    """Stands in for Hermes: lists chats, starts runs, and answers a run with a brief once told to."""

    def __init__(self):
        self.runs, self.output, self.status = [], None, "running"
        self.sessions = []

    async def dash_call(self, method, path, body=None, timeout=15, **k):
        if path.startswith("/api/sessions"):
            return 200, {"sessions": self.sessions}
        return 404, {}

    async def dash_json(self, path):
        return 200, {}

    async def api_call(self, method, path, body=None, **k):
        if method == "POST" and path == "/v1/runs":
            self.runs.append(body)
            return 202, {"run_id": "run_%d" % len(self.runs), "status": "started"}
        if method == "GET" and path.startswith("/v1/runs/"):
            return 200, {"run_id": path.rsplit("/", 1)[1], "status": self.status, "output": self.output}
        return 404, {}


BRIEF = {"log": ["You planned a garden.", "  "], "radar": [
    {"title": "Seed starting", "tag": "gardening", "why": "Spring is coming.", "url": "https://example.org/seeds"},
    {"title": "Bad link", "tag": "x", "why": "y", "url": "javascript:alert(1)"},
    {"title": "", "tag": "empty"}]}


@pytest.fixture()
def home(make, cfg, tmp_path):
    stub = Stub()
    c = make(users=(("alice", "owner", PW), ("carol", "user", PW2), ("test-other", "user", PW2)), hermes=stub, config=cfg)
    c.stub = stub
    return c


def chats_for(client, user, *sids):
    owners = client.app.state.chat_owners
    for sid in sids:
        owners.claim(sid, user)


def test_a_person_gets_their_own_home_page_and_brief(home):
    stub = home.stub
    login(home, "carol", PW2)
    assert home.get("/").status_code == 200                         # Home is every person's start page
    assert '"path": "/"' in home.get("/shell-config.js").text or '"path":"/"' in home.get("/shell-config.js").text
    me = home.get(ME).json()
    assert me["interests"] == [] and me["radar"] == [] and not me["fresh"] and me["can_refresh"]
    r = home.put(ME + "/interests", json={"interests": ["Gardening", " gardening ", "Recipes", ""]}, headers=H)
    assert r.json()["interests"] == ["Gardening", "Recipes"]
    now = time.time()
    stub.sessions = [{"id": "atrium-chat-keli1", "title": "Tomato seeds", "last_activity_at": now},
                     {"id": "atrium-chat-alice1", "title": "Alice private plans", "last_activity_at": now},
                     {"id": "atrium-chat-carol-old", "title": "Old chat", "last_activity_at": now - 9 * 86400}]
    chats_for(home, "carol", "atrium-chat-keli1", "atrium-chat-carol-old")
    chats_for(home, "alice", "atrium-chat-alice1")
    started = home.post(ME + "/refresh", headers=H)
    assert started.status_code == 200 and started.json()["making"]
    prompt = stub.runs[-1]["input"]
    assert ph.MARK in prompt and "Tomato seeds" in prompt and "Gardening, Recipes" in prompt
    assert "Alice private plans" not in prompt and "Old chat" not in prompt    # only her own, recent chats
    assert stub.runs[-1]["session_id"].startswith("home-carol-")
    assert home.get(ME).json()["making"]                             # still running
    stub.status, stub.output = "completed", "Here you go:\n" + json.dumps(BRIEF)
    me = home.get(ME).json()
    assert not me["making"] and me["fresh"] and me["log"] == ["You planned a garden."]
    assert [x["title"] for x in me["radar"]] == ["Seed starting", "Bad link"] and me["radar"][1]["url"] == ""
    # at most once an hour
    assert not me["can_refresh"] and home.post(ME + "/refresh", headers=H).status_code == 429


def test_homes_are_private_and_need_a_sign_in(home):
    assert home.get(ME).status_code == 401
    login(home, "carol", PW2)
    home.put(ME + "/interests", json={"interests": ["Knitting"]}, headers=H)
    assert home.put(ME + "/interests", json={"interests": ["x"]}, headers={"origin": "https://evil.example"}).status_code == 403
    assert home.post(ME + "/refresh", headers={"origin": "https://evil.example"}).status_code == 403
    home.cookies.clear()
    login(home, "test-other", PW2)
    assert home.get(ME).json()["interests"] == []
    assert home.put(ME + "/interests", json={"interests": ["a"] * 13}, headers=H).status_code == 422


def test_a_failed_or_odd_answer_shows_nothing_and_says_so(home):
    login(home, "carol", PW2)
    home.post(ME + "/refresh", headers=H)
    home.stub.status, home.stub.output = "completed", "sorry, no JSON today"
    me = home.get(ME).json()
    assert me["failed_today"] and me["radar"] == [] and not me["making"]


def test_removing_a_person_forgets_their_home(home):
    login(home, "carol", PW2)
    home.put(ME + "/interests", json={"interests": ["Knitting"]}, headers=H)
    store = home.app.state.personal_home
    assert store.load("carol")["interests"] == ["Knitting"]
    home.cookies.clear()
    login(home)
    assert home.delete("/api/people/carol", headers=H).status_code == 200
    assert store.load("carol") == {}


def test_parse_brief_keeps_only_safe_short_fields():
    out = ph.parse_brief('x {"log": ["' + "a" * 500 + '"], "radar": [{"title": "t", "url": "https://ok.example/a b"}]} y')
    assert len(out["log"][0]) == 200 and out["radar"][0]["url"] == ""
    assert ph.parse_brief("no json") is None and ph.parse_brief(None) is None
