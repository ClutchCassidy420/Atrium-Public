"""Files and Calendar over WebDAV and CalDAV: synthetic tests with a scripted server (no real Nextcloud, no network)."""
import base64
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "app"))

import httpx
import pytest
from fastapi.testclient import TestClient

import config as configmod
import nextcloud_backend as nc
from conftest import PW, PW2, login

H = {"origin": "https://app.test"}


class Server:
    """Records every request and answers from a script: {(method, path-suffix): (status, headers, body)}."""

    def __init__(self):
        self.seen, self.script = [], {}

    def __call__(self, request: httpx.Request) -> httpx.Response:
        self.seen.append(request)
        for (method, suffix), (status, headers, body) in self.script.items():
            if request.method == method and request.url.path.endswith(suffix):
                return httpx.Response(status, headers=headers, content=body)
        return httpx.Response(404)

    def last(self, method):
        return [r for r in self.seen if r.method == method][-1]


@pytest.fixture()
def dav(make, tmp_path, monkeypatch):
    c = configmod.Config(data_dir=tmp_path / "d", instance_dir=tmp_path / "i", trusted_proxies=["testclient"],
                         nextcloud_url="https://cloud.example.test/nc", nextcloud_user="alice", nextcloud_password="app-pw", nextcloud_host="")
    client = make(config=c)
    login(client)
    server = Server()
    monkeypatch.setattr(nc, "_client", lambda cfg, account: httpx.AsyncClient(base_url=cfg.nextcloud_url.rstrip("/"), auth=(account.username, account.password),
                                                                transport=httpx.MockTransport(server)))
    client.server, client.cfg = server, c
    return client


# ---------------------------------------------------------------- the pages exist only when a Nextcloud is configured

def test_files_and_calendar_appear_only_when_configured(make, dav):
    plain = make()
    login(plain)
    text = plain.get("/shell-config.js").text
    assert "calendar-page" not in text and "files-page" not in text and plain.get("/api/nextcloud/status").status_code == 404
    text = dav.get("/shell-config.js").text
    assert "calendar-page" in text and "files-page" in text


# ---------------------------------------------------------------- uploads never silently replace a file

def test_upload_does_not_replace_an_existing_file_by_default(dav):
    dav.server.script[("PUT", "/report.txt")] = (412, {}, b"")
    r = dav.post("/api/nextcloud/files/upload?path=Docs&name=report.txt", content=b"new", headers=H)
    assert r.status_code == 409 and "already there" in r.json()["detail"]
    assert dav.server.last("PUT").headers["if-none-match"] == "*"


def test_upload_replaces_only_when_asked(dav):
    dav.server.script[("PUT", "/report.txt")] = (204, {}, b"")
    r = dav.post("/api/nextcloud/files/upload?path=Docs&name=report.txt&replace=1", content=b"new", headers=H)
    assert r.status_code == 200 and "if-none-match" not in dav.server.last("PUT").headers


def test_new_file_uploads_under_the_configured_base_path(dav):
    dav.server.script[("PUT", "/a.txt")] = (201, {}, b"")
    assert dav.post("/api/nextcloud/files/upload?name=a.txt", content=b"x", headers=H).status_code == 200
    assert dav.server.last("PUT").url.path == "/nc/remote.php/dav/files/alice/a.txt"


# ---------------------------------------------------------------- move builds its own absolute destination

def test_move_destination_uses_the_configured_scheme_host_and_base_path(dav):
    dav.server.script[("MOVE", "/a.txt")] = (201, {}, b"")
    assert dav.post("/api/nextcloud/files/move", json={"path": "a.txt", "to": "Docs/b.txt"}, headers=H).status_code == 200
    req = dav.server.last("MOVE")
    assert req.headers["destination"] == "https://cloud.example.test/nc/remote.php/dav/files/alice/Docs/b.txt" and req.headers["overwrite"] == "F"


def test_move_destination_honours_the_host_header_setting(dav):
    dav.cfg.nextcloud_host = "files.example.test"
    dav.server.script[("MOVE", "/a.txt")] = (201, {}, b"")
    dav.post("/api/nextcloud/files/move", json={"path": "a.txt", "to": "b.txt"}, headers=H)
    assert dav.server.last("MOVE").headers["destination"].startswith("https://files.example.test/nc/")


def test_move_will_not_overwrite(dav):
    dav.server.script[("MOVE", "/a.txt")] = (412, {}, b"")
    assert dav.post("/api/nextcloud/files/move", json={"path": "a.txt", "to": "b.txt"}, headers=H).status_code == 409


# ---------------------------------------------------------------- paths and access

@pytest.mark.parametrize("bad", ["../etc", "a/../../b", "a/\x00b"])
def test_paths_cannot_climb_out(dav, bad):
    assert dav.get("/api/nextcloud/files", params={"path": bad}).status_code == 400


def test_writes_from_another_origin_are_refused(dav):
    dav.server.script[("PUT", "/a.txt")] = (201, {}, b"")
    r = dav.post("/api/nextcloud/files/upload?name=a.txt", content=b"x", headers={"origin": "https://evil.test"})
    assert r.status_code in (400, 403)
    assert not [q for q in dav.server.seen if q.method == "PUT"]


# ---------------------------------------------------------------- calendar text handling

ICS = ("BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:u1\r\nDTSTART;TZID=America/Chicago:20261125T090000\r\nDTEND;TZID=America/Chicago:20261125T100000\r\n"
       "SUMMARY:Dentist\\, 9am\r\nEND:VEVENT\r\nBEGIN:VEVENT\r\nUID:u2\r\nDTSTART;VALUE=DATE:20261126\r\nSUMMARY:Holiday\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n")


def test_events_are_parsed_with_zones_and_all_day():
    a, b = nc._parse_event(ICS)
    assert a["title"] == "Dentist, 9am" and a["start"] == "2026-11-25T15:00:00Z" and a["all_day"] is False
    assert b["all_day"] is True and b["start"] == "2026-11-26"


def test_event_text_round_trips_through_escaping_and_folding():
    ev = nc.EventIn(title="Lunch; with, commas and a long tail " + "x" * 120, start="2026-11-25T12:00:00Z", end="2026-11-25T13:00:00Z")
    text = nc._wrap(["BEGIN:VEVENT", "UID:u"] + nc._event_lines(ev) + ["END:VEVENT"])
    assert all(len(line.encode()) <= 75 for line in text.split("\r\n"))
    assert nc._parse_event(text)[0]["title"] == ev.title


def test_event_end_before_start_is_refused(dav):
    body = {"title": "x", "start": "2026-11-25T12:00:00Z", "end": "2026-11-25T11:00:00Z"}
    assert dav.post("/api/nextcloud/events", json=body, headers=H).status_code == 400


def test_repeating_events_are_not_edited_in_place(dav):
    ics = "BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:u\r\nRRULE:FREQ=WEEKLY\r\nDTSTART:20261125T120000Z\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"
    dav.server.script[("GET", "/work/u.ics")] = (200, {"etag": '"1"'}, ics.encode())
    body = {"title": "x", "start": "2026-11-25T12:00:00Z", "end": "2026-11-25T13:00:00Z"}
    r = dav.put("/api/nextcloud/events/work/u.ics", json=body, headers=H)
    assert r.status_code == 400 and not [q for q in dav.server.seen if q.method == "PUT"]


def test_a_repeating_event_can_be_deleted_whole(dav):
    dav.server.script[("DELETE", "/work/u.ics")] = (204, {}, b"")
    assert dav.delete("/api/nextcloud/events/work/u.ics", headers=H).status_code == 200
    assert dav.server.last("DELETE").url.path.endswith("/work/u.ics")


def test_files_can_be_previewed_only_when_safe(dav):
    dav.server.script[("GET", "/photo.JPG")] = (200, {"content-length": "3"}, b"abc")
    dav.server.script[("GET", "/page.html")] = (200, {}, b"<script>alert(1)</script>")
    dav.server.script[("GET", "/doc.pdf")] = (200, {}, b"%PDF")
    r = dav.get("/api/nextcloud/files/download", params={"path": "photo.JPG", "inline": "1"})
    assert r.status_code == 200 and r.headers["content-type"] == "image/jpeg" and r.headers["content-disposition"].startswith("inline")
    assert r.headers["content-security-policy"].startswith("sandbox") and r.headers["x-content-type-options"] == "nosniff"
    plain = dav.get("/api/nextcloud/files/download", params={"path": "photo.JPG"})                  # without inline: a download, as before
    assert plain.headers["content-type"] == "application/octet-stream" and plain.headers["content-disposition"].startswith("attachment")
    assert dav.get("/api/nextcloud/files/download", params={"path": "page.html", "inline": "1"}).status_code == 415   # never shown in the page
    assert dav.get("/api/nextcloud/files/download", params={"path": "page.html"}).headers["content-type"] == "application/octet-stream"
    pdf = dav.get("/api/nextcloud/files/download", params={"path": "doc.pdf", "inline": "1"})
    assert pdf.headers["content-type"] == "application/pdf" and not pdf.headers["content-security-policy"].startswith("sandbox")


def test_a_preview_can_ask_for_part_of_a_file(dav):
    dav.server.script[("GET", "/clip.mp4")] = (206, {"content-range": "bytes 0-1/10", "content-length": "2"}, b"ab")
    r = dav.get("/api/nextcloud/files/download", params={"path": "clip.mp4", "inline": "1"}, headers={"range": "bytes=0-1"})
    assert r.status_code == 206 and r.headers["content-range"] == "bytes 0-1/10" and r.content == b"ab"
    assert dav.server.last("GET").headers["range"] == "bytes=0-1"
    dav.get("/api/nextcloud/files/download", params={"path": "clip.mp4", "inline": "1"}, headers={"range": "bytes=0-1, 5-6"})
    assert "range" not in dav.server.last("GET").headers                         # only one plain range is passed on


def test_event_range_is_limited(dav):
    r = dav.get("/api/nextcloud/events", params={"start": "2026-01-01T00:00:00Z", "end": "2027-06-01T00:00:00Z"})
    assert r.status_code == 400


# ---------------------------------------------------------------- the 15-minute reminder

def _alarm_ics(extra_alarm: str = "") -> str:
    return ("BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:u\r\nDTSTART:20261125T180000Z\r\nDTEND:20261125T190000Z\r\nSUMMARY:Haircut\r\nDESCRIPTION:Smart Style\r\n"
            "BEGIN:VALARM\r\nACTION:DISPLAY\r\nDESCRIPTION:Haircut\r\nTRIGGER:-PT15M\r\nEND:VALARM\r\n" + extra_alarm + "END:VEVENT\r\nEND:VCALENDAR\r\n")


def test_alarm_text_does_not_overwrite_the_event_and_sets_the_remind_flag():
    ev = nc._parse_event(_alarm_ics())[0]
    assert ev["description"] == "Smart Style" and ev["remind"] is True
    assert nc._parse_event(ICS)[0]["remind"] is False


API = "/api/nextcloud"
EMPTY_DAV = b'<d:multistatus xmlns:d="DAV:"/>'


def basic_auth(username, password):
    return "Basic " + base64.b64encode(f"{username}:{password}".encode()).decode()


@pytest.fixture()
def personal(make, cfg, monkeypatch):
    cfg.nextcloud_url = "https://cloud.example.test/nc"
    cfg.nextcloud_host = "dav.example.test"
    cfg.nextcloud_user = "default-account"
    cfg.nextcloud_password = "example-default-secret"
    cfg.mail_accounts_key = "test-encryption-key-" * 2
    owner = make(users=(("test-owner", "owner", PW), ("test-guest", "user", PW2), ("test-other", "user", PW2)))
    login(owner, "test-owner", PW)
    sessions = [TestClient(owner.app, base_url="https://app.test", follow_redirects=False) for _ in range(3)]
    guest, other, anonymous = sessions
    login(guest, "test-guest", PW2)
    login(other, "test-other", PW2)
    seen = []

    def dav(request):
        seen.append(request)
        if request.headers["authorization"] == basic_auth("guest-cloud", "synthetic-rejected-password"):
            return httpx.Response(401, content=b"synthetic-rejected-password")
        if request.method == "PROPFIND":
            return httpx.Response(207, content=EMPTY_DAV)
        return httpx.Response(200, content=b"sample")

    def client(config, account):
        return httpx.AsyncClient(base_url=config.nextcloud_url, auth=(account.username, account.password),
                                 headers={"Host": config.nextcloud_host}, transport=httpx.MockTransport(dav))

    monkeypatch.setattr(nc, "_client", client)
    return owner, guest, other, anonymous, seen


def grant(owner, user, pages):
    assert owner.put(f"/api/people/{user}/pages", headers=H, json={"pages": pages}).status_code == 200


def attach(client, username, password):
    response = client.put(API + "/connection", headers=H, json={"username": username, "password": password})
    assert response.status_code == 200 and response.json()["personal"] is True
    assert password not in response.text and "sealed" not in response.json()


def test_nextcloud_requires_page_access_and_never_falls_back_for_users(personal):
    owner, guest, _, anonymous, seen = personal
    for method, path in (("GET", "/connection"), ("PUT", "/connection"), ("POST", "/connection/test"),
                         ("DELETE", "/connection"), ("GET", "/files"), ("GET", "/status")):
        assert anonymous.request(method, API + path).status_code == 401
    assert guest.get("/files").status_code == guest.get("/calendar").status_code == 403
    grant(owner, "test-guest", ["files", "settings"])
    assert guest.get("/files").status_code == 200
    assert guest.get(API + "/connection").json()["connected"] is False
    assert guest.get(API + "/files").status_code == 409
    assert guest.get(API + "/status").status_code == 403
    assert guest.post(API + "/files/mkdir", json={"path": "Sample"}, headers=H).status_code == 409
    assert seen == []
    grant(owner, "test-guest", ["calendar"])
    assert guest.get("/calendar").status_code == 200
    assert guest.get(API + "/status").status_code == 409
    assert guest.get(API + "/files").status_code == 403
    assert seen == []
    grant(owner, "test-guest", ["chat"])
    assert guest.get(API + "/connection").status_code == 403
    assert owner.get(API + "/files").status_code == owner.get(API + "/status").status_code == 200
    assert {r.headers["authorization"] for r in seen} == {basic_auth("default-account", "example-default-secret")}


def test_owner_can_switch_back_and_failed_reconnect_preserves_the_existing_login(personal):
    owner, guest, _, _, seen = personal
    grant(owner, "test-guest", ["files"])
    password = "example-private-app-password"
    attach(guest, "guest-cloud", password)
    bad = guest.put(API + "/connection", headers=H, json={"username": "guest-cloud", "password": "synthetic-rejected-password"})
    assert bad.status_code == 502 and "synthetic-rejected-password" not in bad.text
    assert guest.get(API + "/files").status_code == 200
    assert seen[-1].headers["authorization"] == basic_auth("guest-cloud", password)
    attach(owner, "owner-personal", "example-owner-personal-password")
    assert owner.get(API + "/files").status_code == 200
    assert seen[-1].headers["authorization"] == basic_auth("owner-personal", "example-owner-personal-password")
    removed = owner.delete(API + "/connection", headers=H)
    assert removed.json()["connected"] and not removed.json()["personal"]
    assert owner.get(API + "/files").status_code == 200
    assert seen[-1].headers["authorization"] == basic_auth("default-account", "example-default-secret")


def test_personal_requests_use_only_the_signed_in_account(personal):
    owner, guest, other, _, seen = personal
    grant(owner, "test-guest", ["files", "calendar"])
    grant(owner, "test-other", ["files", "calendar"])
    attach(guest, "guest-cloud", "example-private-app-password")
    attach(other, "other-cloud", "example-other-app-password")
    assert guest.post(API + "/connection/test", headers=H).status_code == 200
    assert guest.get(API + "/files").status_code == 200
    assert guest.get(API + "/files/download", params={"path": "sample.txt"}).content == b"sample"
    assert guest.post(API + "/files/upload?name=sample.txt", content=b"sample", headers=H).status_code == 200
    assert guest.delete(API + "/events/local/sample.ics", headers=H).status_code == 200
    events = {"start": "2026-01-01T00:00:00Z", "end": "2026-01-02T00:00:00Z"}
    assert guest.get(API + "/events", params=events).status_code == 200
    assert other.get(API + "/files").status_code == 200
    assert owner.get(API + "/files").status_code == 200
    credentials = {"guest-cloud": "example-private-app-password", "other-cloud": "example-other-app-password",
                   "default-account": "example-default-secret"}
    for request in seen:
        username = request.url.path.split("/dav/", 1)[1].split("/")[1]
        assert request.headers["authorization"] == basic_auth(username, credentials[username])
        assert request.url.host == "cloud.example.test" and request.headers["host"] == "dav.example.test"
    assert guest.get(API + "/connection").json()["username"] == "guest-cloud"
    assert "example-private-app-password" not in owner.get("/api/people").text
    assert "example-private-app-password" not in owner.app.state.users.path.read_text()
    assert guest.delete(API + "/connection", headers=H).json()["connected"] is False
    assert guest.get(API + "/files").status_code == 409
    assert other.get(API + "/files").status_code == 200


def test_cannot_reuse_another_users_sealed_login_or_supply_a_server(personal):
    owner, guest, other, _, seen = personal
    grant(owner, "test-other", ["files", "calendar"])
    password = "example-private-app-password"
    attach(guest, "guest-cloud", password)
    store = owner.app.state.users
    record = store.get("test-guest")["nextcloud"]
    store.set_nextcloud("test-other", record)
    store.set_nextcloud("test-owner", {"username": "bad", "sealed": "not-a-cipher"})
    seen.clear()
    assert other.get(API + "/connection").json()["needs_reconnect"] is True
    assert other.get(API + "/files").status_code == owner.get(API + "/files").status_code == 409
    assert other.get(API + "/status").status_code == 409
    bad = other.put(API + "/connection", json={"username": "other-cloud", "password": password, "url": "http://127.0.0.1"}, headers=H)
    assert bad.status_code == 422 and password not in bad.text
    bad = other.put(API + "/connection", json={"username": "default-account", "password": password}, headers=H)
    assert bad.status_code == 403 and password not in bad.text
    bad = other.put(API + "/connection", json={"username": "other-cloud", "password": password}, headers={"origin": "https://other.test"})
    assert bad.status_code == 403 and password not in bad.text
    assert seen == []


def test_new_event_with_remind_carries_a_15_minute_display_alarm():
    ev = nc.EventIn(title="Haircut", start="2026-11-25T18:00:00Z", end="2026-11-25T19:00:00Z", remind=True)
    text = nc._wrap(["BEGIN:VEVENT", "UID:u"] + nc._event_lines(ev) + ["END:VEVENT"])
    assert "BEGIN:VALARM\r\nACTION:DISPLAY\r\nDESCRIPTION:Haircut\r\nTRIGGER:-PT15M\r\nEND:VALARM" in text
    assert nc._parse_event(text)[0]["remind"] is True
    assert "VALARM" not in nc._wrap(nc._event_lines(ev.model_copy(update={"remind": False})))


def _put_body(dav, ics, remind):
    dav.server.script[("GET", "/work/u.ics")] = (200, {"etag": '"1"'}, ics.encode())
    dav.server.script[("PUT", "/work/u.ics")] = (204, {}, b"")
    body = {"title": "Haircut", "description": "Smart Style", "start": "2026-11-25T18:00:00Z", "end": "2026-11-25T19:00:00Z", "remind": remind}
    assert dav.put("/api/nextcloud/events/work/u.ics", json=body, headers=H).status_code == 200
    return [q for q in dav.server.seen if q.method == "PUT"][-1].content.decode()


def test_unticking_remind_removes_only_the_15_minute_alarm(dav):
    other = "BEGIN:VALARM\r\nACTION:DISPLAY\r\nDESCRIPTION:Leave now\r\nTRIGGER:-PT1H\r\nEND:VALARM\r\n"
    sent = _put_body(dav, _alarm_ics(other), remind=False)
    assert "-PT15M" not in sent and "TRIGGER:-PT1H" in sent and "DESCRIPTION:Leave now" in sent
    assert nc._parse_event(sent)[0]["description"] == "Smart Style"


def test_ticking_remind_on_an_edit_keeps_exactly_one_alarm_and_the_event_text(dav):
    sent = _put_body(dav, _alarm_ics(), remind=True)
    assert sent.count("TRIGGER:-PT15M") == 1
    plain = _put_body(dav, ICS.replace("DTSTART;TZID=America/Chicago:20261125T090000", "DTSTART:20261125T180000Z"), remind=True)
    assert plain.count("BEGIN:VALARM") >= 1 and "TRIGGER:-PT15M" in plain


class LoginFlow:
    """A pretend Nextcloud Login Flow v2: start, then 404 on poll until someone grants access, then the app password once."""

    def __init__(self, login_name="guest-cloud", app_password="example-flow-app-password"):
        self.granted = False
        self.answered = False
        self.login_name, self.app_password = login_name, app_password
        self.requests = []
        self.n = 0

    def __call__(self, request):
        self.requests.append(request)
        if request.url.path.endswith("/login/v2"):
            self.n += 1
            token = "polltoken%d" % self.n
            # Nextcloud builds these from the internal address it was reached on
            return httpx.Response(200, json={"poll": {"token": token, "endpoint": "http://10.1.2.3/nc/login/v2/poll"},
                                             "login": "http://10.1.2.3/nc/login/v2/flow/abcDEF123"})
        if request.url.path.endswith("/login/v2/poll"):
            if not self.granted or self.answered:
                return httpx.Response(404)
            self.answered = True
            return httpx.Response(200, json={"server": "https://evil.example", "loginName": self.login_name,
                                             "appPassword": self.app_password})
        return httpx.Response(500)


@pytest.fixture()
def flow(personal, cfg, monkeypatch):
    cfg.nextcloud_public_url = "https://cloud.public.test"
    cfg.brand = "Test Hub"
    server = LoginFlow()

    def client(config):
        return httpx.AsyncClient(base_url=config.nextcloud_url, headers={"Host": config.nextcloud_host, "User-Agent": config.brand},
                                 transport=httpx.MockTransport(server))

    monkeypatch.setattr(nc, "_server_client", client)
    return personal + (server,)


def test_one_tap_connect_saves_the_app_password_nextcloud_hands_over(flow):
    owner, guest, other, anonymous, seen, server = flow
    grant(owner, "test-guest", ["files"])
    assert anonymous.post(API + "/connection/flow", headers=H).status_code == 401
    started = guest.post(API + "/connection/flow", headers=H)
    assert started.status_code == 200, started.text
    body = started.json()
    assert body["login_url"] == "https://cloud.public.test/login/v2/flow/abcDEF123"
    assert "polltoken" not in started.text
    poll = API + "/connection/flow/" + body["id"]
    assert guest.post(poll, headers=H).json() == {"pending": True}
    # nobody else can finish or watch it
    grant(owner, "test-other", ["files"])
    assert other.post(poll, headers=H).status_code == 404
    server.granted = True
    done = guest.post(poll, headers=H)
    assert done.status_code == 200 and done.json()["connected"] and done.json()["username"] == "guest-cloud"
    assert "example-flow-app-password" not in done.text
    # the poll went to the configured server with the token, never to the address Nextcloud named
    polls = [r for r in server.requests if r.url.path.endswith("/poll")]
    assert all(r.url.host == "cloud.example.test" and r.url.path == "/nc/login/v2/poll" and r.headers["host"] == "dav.example.test"
               for r in polls)
    assert b"token=polltoken1" in polls[-1].content
    assert guest.get(API + "/files").status_code == 200
    assert seen[-1].headers["authorization"] == basic_auth("guest-cloud", "example-flow-app-password")
    assert guest.post(poll, headers=H).status_code == 404          # used up
    assert other.get(API + "/connection").json()["connected"] is False


def test_one_tap_connect_refuses_the_shared_account_and_other_sites(flow, cfg):
    owner, guest, _, _, _, server = flow
    grant(owner, "test-guest", ["files"])
    server.login_name = "default-account"
    fid = guest.post(API + "/connection/flow", headers=H).json()["id"]
    server.granted = True
    assert guest.post(API + "/connection/flow/" + fid, headers=H).status_code == 403
    assert guest.get(API + "/connection").json()["connected"] is False
    assert guest.post(API + "/connection/flow", headers={"origin": "https://evil.example"}).status_code == 403
    cfg.nextcloud_public_url = "http://cloud.public.test"
    assert guest.post(API + "/connection/flow", headers=H).status_code == 503


def test_one_tap_connect_needs_page_access(flow):
    owner, guest, *_ = flow
    grant(owner, "test-guest", ["chat"])
    assert guest.post(API + "/connection/flow", headers=H).status_code == 403
