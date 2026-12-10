"""Files and Calendar, backed by a Nextcloud server (WebDAV for files, CalDAV for the calendar).

The browser never sees the Nextcloud password: the app holds an app password (revocable in Nextcloud) and only does what is listed here.
Requests use the signed-in person's Nextcloud account. Read and write: you can add, change and remove calendar events, and upload,
rename, move and delete files (Nextcloud keeps deleted files in its own trash).

  GET    /status                          whether it is connected, the calendars, the public Nextcloud address
  GET    /events?start=&end=              events in a time range (repeating events come back as separate occurrences)
  POST   /events                          add an event
  PUT    /events/{calendar}/{name}        change an event
  DELETE /events/{calendar}/{name}        remove an event
  GET    /files?path=                     list a folder
  GET    /files/download?path=            download a file
  POST   /files/upload?path=&name=        upload (the request body is the file). A file of the same name is never replaced unless replace=1.
  POST   /files/mkdir                     {path}
  POST   /files/move                      {path, to}   (rename or move)
  DELETE /files?path=

Connecting (the "connection" routes, for a person's own account):
  GET    /connection                      whether this person is connected
  PUT    /connection                      {username, password}: an app password made by hand in Nextcloud
  POST   /connection/flow                 start the one-tap sign-in (Nextcloud Login Flow v2): returns the Nextcloud page to open
  POST   /connection/flow/{id}            ask once whether that sign-in is done; when it is, the app password Nextcloud made is saved
  POST   /connection/test                 check the saved login
  DELETE /connection                      forget the saved login
In the one-tap sign-in the person signs in on Nextcloud's own page and taps "Grant access"; Nextcloud then hands this server a new
app password named after the app. The browser never sees it, and the poll token never leaves this server.
"""
from __future__ import annotations

import base64
import json
import re
import secrets
import time
import uuid
from dataclasses import dataclass, field
from datetime import date, datetime, timedelta, timezone
from typing import Optional
from urllib.parse import quote, unquote, urlsplit
from xml.etree import ElementTree as ET

import httpx
from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, ConfigDict, Field, SecretStr

from auth import Throttle
from guards import role_guard
from mail_accounts import AccountError, derive_key
from users import UserError

router = APIRouter()
MAX_UPLOAD = 512 * 1024 * 1024
NS = {"d": "DAV:", "c": "urn:ietf:params:xml:ns:caldav", "cs": "http://calendarserver.org/ns/", "ic": "http://apple.com/ns/ical/", "oc": "http://owncloud.org/ns", "nc": "http://nextcloud.org/ns"}
NAME_RE = re.compile(r"^[A-Za-z0-9._@-]{1,120}$")


@dataclass(frozen=True)
class Login:
    username: str
    password: str = field(repr=False)


class Nextcloud:
    def __init__(self, cfg, users):
        self.cfg = cfg
        self.users = users
        try:
            self.key = derive_key(cfg.mail_accounts_key) if cfg.mail_accounts_key else None
        except AccountError:
            self.key = None
        self.throttle = Throttle(max_fails=10, lock_s=600)
        self.flows: dict[str, dict] = {}        # one-tap sign-ins in progress: id -> {user, token, endpoint, until}

    def person(self, request: Request) -> dict:
        person = self.users.get(request.state.who["user"])
        if not person or person.get("paused"):
            raise HTTPException(401, "Not signed in.")
        return person

    def aad(self, person: dict, username: str) -> bytes:
        return json.dumps(["atrium-nextcloud-v1", person["username"], username,
                           self.cfg.nextcloud_url.rstrip("/"), self.cfg.nextcloud_host]).encode()

    def seal(self, person: dict, login: Login) -> dict:
        nonce = secrets.token_bytes(12)
        cipher = AESGCM(self.key).encrypt(nonce, login.password.encode(), self.aad(person, login.username))
        return {"username": login.username, "sealed": base64.b64encode(nonce + cipher).decode()}

    def validate_account(self, person: dict, username: str):
        if person["role"] != "owner" and username.casefold() == self.cfg.nextcloud_user.casefold():
            raise HTTPException(403, "Use your own Nextcloud account.")

    def login(self, person: dict) -> Login | None:
        if "nextcloud" not in person:
            if person["role"] == "owner" and self.cfg.nextcloud_user and self.cfg.nextcloud_password:
                return Login(self.cfg.nextcloud_user, self.cfg.nextcloud_password)
            return None
        try:
            if self.key is None:
                raise ValueError
            record = person["nextcloud"]
            username = record["username"]
            cipher = base64.b64decode(record["sealed"], validate=True)
            password = AESGCM(self.key).decrypt(cipher[:12], cipher[12:], self.aad(person, username)).decode()
            self.validate_account(person, username)
            return Login(username, password)
        except (InvalidTag, ValueError, KeyError, TypeError, HTTPException):
            raise HTTPException(409, "Reconnect your Nextcloud account to continue.") from None

    def connection(self, person: dict) -> dict:
        personal = "nextcloud" in person
        try:
            login = self.login(person)
        except HTTPException:
            return {"connected": False, "personal": personal, "needs_reconnect": True, "can_connect": self.key is not None}
        return {"connected": login is not None, "personal": personal, "needs_reconnect": False,
                "can_connect": self.key is not None, "username": login.username if login and personal else "",
                "url": self.cfg.nextcloud_public_url}

    def save(self, person: dict, record: dict | None):
        try:
            self.users.set_nextcloud(person["username"], record)
        except UserError as error:
            raise HTTPException(409, str(error)) from None


def mount(app, cfg, users, current, same_origin):
    app.state.nextcloud = Nextcloud(cfg, users)
    app.include_router(router, prefix="/api/nextcloud", dependencies=[Depends(role_guard(cfg, current, same_origin, "use"))])


def _client(cfg, login: Login) -> httpx.AsyncClient:
    headers = {"Host": cfg.nextcloud_host} if cfg.nextcloud_host else {}
    return httpx.AsyncClient(base_url=cfg.nextcloud_url.rstrip("/"), auth=(login.username, login.password),
                             headers=headers, timeout=30.0, follow_redirects=False)


@dataclass
class Dav:
    cfg: object
    username: str
    client: httpx.AsyncClient

    def files_url(self, path: str) -> str:
        return "/remote.php/dav/files/%s/%s" % (quote(self.username, safe=""), "/".join(quote(s, safe="") for s in path.split("/")))

    def calendar_url(self) -> str:
        return "/remote.php/dav/calendars/%s/" % quote(self.username, safe="")


async def connection_dav(request: Request):
    service = request.app.state.nextcloud
    login = service.login(service.person(request))
    if login is None:
        raise HTTPException(409, "Connect your Nextcloud account to continue.")
    # Keep one client per request. It is reused for CalDAV calls within that request and closed after streaming.
    async with _client(service.cfg, login) as client:
        yield Dav(service.cfg, login.username, client)


async def _dav(dav: Dav, method: str, path: str, body: Optional[str] = None, headers: Optional[dict] = None, ok=(200, 201, 204, 207)) -> httpx.Response:
    try:
        r = await dav.client.request(method, path, content=body.encode("utf-8") if body is not None else None, headers=headers or {})
    except httpx.HTTPError:
        raise HTTPException(status_code=502, detail="Nextcloud did not answer.")
    if r.status_code == 401:
        raise HTTPException(status_code=502, detail="Nextcloud refused the app password.")
    if r.status_code == 404:
        raise HTTPException(status_code=404, detail="Not found.")
    if r.status_code in (409, 412):
        raise HTTPException(status_code=409, detail="That conflicts with something already there.")
    if r.status_code not in ok:
        raise HTTPException(status_code=502, detail="Nextcloud said %d." % r.status_code)
    return r


class Credentials(BaseModel):
    model_config = ConfigDict(extra="forbid")
    username: str = Field(min_length=1, max_length=180)
    password: SecretStr = Field(min_length=1, max_length=512)


async def _test_login(service: Nextcloud, person: dict, login: Login):
    user = person["username"]
    if service.throttle.locked(user):
        raise HTTPException(429, "Too many attempts. Wait a few minutes and try again.")
    async with _client(service.cfg, login) as client:
        dav = Dav(service.cfg, login.username, client)
        try:
            await _dav(dav, "PROPFIND", dav.files_url(""), headers={"Depth": "0"}, ok=(207,))
        except HTTPException:
            service.throttle.failed(user)
            raise
    service.throttle.ok(user)


def _clean_username(username: str) -> str:
    username = username.strip()
    if not username or username in (".", "..") or len(username) > 180 or re.search(r"[:/%\\\x00-\x1f\x7f]", username):
        raise HTTPException(422, "Enter a Nextcloud username.")
    return username


FLOW_SECONDS = 20 * 60                 # Nextcloud keeps a Login Flow v2 open for 20 minutes
FLOW_PATH = re.compile(r"^(/index\.php)?/login/v2/(poll|flow/[A-Za-z0-9]{1,256})$")
MAX_FLOWS = 200


def _public_base(cfg) -> str:
    url = (cfg.nextcloud_public_url or "").strip().rstrip("/")
    parts = urlsplit(url)
    if parts.scheme != "https" or not parts.hostname:
        raise HTTPException(503, "One-tap connect needs the public Nextcloud address (https). Ask an owner to check the server settings.")
    return "https://" + parts.netloc + parts.path.rstrip("/")


def _below_base(cfg, url: str) -> str:
    """The part of an address Nextcloud sent back after its own base path (Nextcloud may live in a sub-folder)."""
    path = urlsplit(url).path
    base = urlsplit(cfg.nextcloud_url).path.rstrip("/")
    if base and not path.startswith(base + "/"):
        return ""
    return path[len(base):]


def _server_client(cfg) -> httpx.AsyncClient:
    headers = {"Host": cfg.nextcloud_host} if cfg.nextcloud_host else {}
    headers["User-Agent"] = (cfg.brand or "Atrium")[:60]      # Nextcloud names the new app password after this
    return httpx.AsyncClient(base_url=cfg.nextcloud_url.rstrip("/"), headers=headers, timeout=15.0, follow_redirects=False)


@router.get("/connection")
def connection(request: Request):
    service = request.app.state.nextcloud
    return service.connection(service.person(request))


@router.put("/connection")
async def connect(body: Credentials, request: Request):
    service = request.app.state.nextcloud
    person = service.person(request)
    if service.key is None:
        raise HTTPException(503, "Personal Nextcloud connections are unavailable. Ask an owner to check the server settings.")
    username = _clean_username(body.username)
    service.validate_account(person, username)
    login = Login(username, body.password.get_secret_value())
    await _test_login(service, person, login)
    service.save(person, service.seal(person, login))
    return service.connection(service.person(request))


@router.post("/connection/flow")
async def start_flow(request: Request):
    service = request.app.state.nextcloud
    person = service.person(request)
    if service.key is None:
        raise HTTPException(503, "Personal Nextcloud connections are unavailable. Ask an owner to check the server settings.")
    if service.throttle.locked(person["username"]):
        raise HTTPException(429, "Too many attempts. Wait a few minutes and try again.")
    base = _public_base(service.cfg)
    now = time.monotonic()
    for fid in [f for f, flow in service.flows.items() if flow["until"] < now or flow["user"] == person["username"]]:
        service.flows.pop(fid, None)             # expired ones, and this person's earlier unfinished one
    if len(service.flows) >= MAX_FLOWS:
        raise HTTPException(429, "Too many sign-ins are waiting. Try again in a few minutes.")
    try:
        async with _server_client(service.cfg) as client:
            r = await client.post("/index.php/login/v2")
        data = r.json() if r.status_code == 200 else {}
        token = str(data["poll"]["token"])
        poll = _below_base(service.cfg, str(data["poll"]["endpoint"]))
        page = _below_base(service.cfg, str(data["login"]))
    except (httpx.HTTPError, ValueError, KeyError, TypeError):
        raise HTTPException(502, "Nextcloud did not start the sign-in. Try again, or use an app password.") from None
    if not (FLOW_PATH.match(poll) and poll.endswith("/poll") and FLOW_PATH.match(page) and "/flow/" in page
            and 1 <= len(token) <= 256):
        raise HTTPException(502, "Nextcloud did not start the sign-in. Try again, or use an app password.")
    fid = secrets.token_urlsafe(18)
    service.flows[fid] = {"user": person["username"], "token": token, "endpoint": poll, "until": now + FLOW_SECONDS}
    # always the public address: Nextcloud builds this link from the internal address this server reached it on
    return {"id": fid, "login_url": base + page, "expires_in": FLOW_SECONDS}


@router.post("/connection/flow/{fid}")
async def poll_flow(fid: str, request: Request):
    service = request.app.state.nextcloud
    person = service.person(request)
    flow = service.flows.get(fid)
    if not flow or flow["user"] != person["username"] or flow["until"] < time.monotonic():
        if flow and flow["user"] == person["username"]:
            service.flows.pop(fid, None)
        raise HTTPException(404, "That sign-in has expired. Start again.")
    try:
        async with _server_client(service.cfg) as client:
            r = await client.post(flow["endpoint"], data={"token": flow["token"]})
    except httpx.HTTPError:
        raise HTTPException(502, "Nextcloud did not answer.") from None
    if r.status_code == 404:
        return {"pending": True}
    if r.status_code != 200:
        raise HTTPException(502, "Nextcloud said %d." % r.status_code)
    service.flows.pop(fid, None)                 # Nextcloud answers only once; the server it names is ignored
    try:
        data = r.json()
        username = _clean_username(str(data["loginName"]))
        password = str(data["appPassword"])
        if not 1 <= len(password) <= 512:
            raise ValueError
    except (ValueError, KeyError, TypeError, HTTPException):
        raise HTTPException(502, "Nextcloud sent an answer this app cannot use. Try again.") from None
    service.validate_account(person, username)
    login = Login(username, password)
    await _test_login(service, person, login)
    service.save(person, service.seal(person, login))
    return service.connection(service.person(request))


@router.post("/connection/test")
async def test_connection(request: Request):
    service = request.app.state.nextcloud
    person = service.person(request)
    login = service.login(person)
    if login is None:
        raise HTTPException(409, "Connect your Nextcloud account to continue.")
    await _test_login(service, person, login)
    return {"ok": True}


@router.delete("/connection")
def disconnect(request: Request):
    service = request.app.state.nextcloud
    service.save(service.person(request), None)
    return service.connection(service.person(request))


# ---------------------------------------------------------------- paths

def _clean_path(p: str) -> str:
    p = (p or "").replace("\\", "/")
    parts = [s for s in p.split("/") if s not in ("", ".")]
    if any(s == ".." for s in parts) or any("\x00" in s or len(s) > 200 for s in parts):
        raise HTTPException(status_code=400, detail="Bad path.")
    return "/".join(parts)


def _absolute(cfg, path: str) -> str:
    """An absolute URL for `path` on the configured server (WebDAV MOVE needs one). Uses the configured scheme, and the Host the server expects."""
    u = urlsplit(cfg.nextcloud_url)
    return "%s://%s%s%s" % (u.scheme, cfg.nextcloud_host or u.netloc, u.path.rstrip("/"), path)


# ---------------------------------------------------------------- calendar helpers

def _unfold(text: str) -> list[str]:
    out: list[str] = []
    for line in text.replace("\r\n", "\n").replace("\r", "\n").split("\n"):
        if line[:1] in (" ", "\t") and out:
            out[-1] += line[1:]
        else:
            out.append(line)
    return out


def _unescape(v: str) -> str:
    return re.sub(r"\\([nN,;\\])", lambda m: "\n" if m.group(1) in "nN" else m.group(1), v)


def _escape(v: str) -> str:
    return v.replace("\\", "\\\\").replace(";", "\\;").replace(",", "\\,").replace("\r\n", "\n").replace("\n", "\\n")


def _fold(line: str) -> str:
    raw = line.encode("utf-8")
    if len(raw) <= 73:
        return line
    out, cur = [], ""
    for ch in line:
        if len((cur + ch).encode("utf-8")) > (73 if not out else 72):
            out.append(cur)
            cur = ch
        else:
            cur += ch
    out.append(cur)
    return "\r\n ".join(out)


def _when(name: str, params: dict, value: str) -> tuple[str, bool]:
    """An iCalendar date or date-time as (text for the browser, all_day). UTC stays UTC; a named zone is converted to UTC if the zone is known."""
    value = value.strip()
    if params.get("VALUE") == "DATE" or re.fullmatch(r"\d{8}", value):
        return "%s-%s-%s" % (value[0:4], value[4:6], value[6:8]), True
    m = re.fullmatch(r"(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)", value)
    if not m:
        return value, False
    y, mo, d, hh, mm, ss, z = m.groups()
    dt = datetime(int(y), int(mo), int(d), int(hh), int(mm), int(ss))
    if z:
        return dt.strftime("%Y-%m-%dT%H:%M:%SZ"), False
    tzid = params.get("TZID")
    if tzid:
        try:
            from zoneinfo import ZoneInfo
            return dt.replace(tzinfo=ZoneInfo(tzid)).astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"), False
        except Exception:
            pass
    return dt.strftime("%Y-%m-%dT%H:%M:%S"), False


def _parse_event(ics: str) -> list[dict]:
    """Every VEVENT in an iCalendar document, as plain dicts."""
    events, cur, in_alarm = [], None, False
    for line in _unfold(ics):
        if line == "BEGIN:VEVENT":
            cur, in_alarm = {"_triggers": []}, False
        elif line == "END:VEVENT":
            if cur is not None:
                events.append(cur)
            cur = None
        elif cur is not None and line == "BEGIN:VALARM":
            in_alarm = True
        elif cur is not None and line == "END:VALARM":
            in_alarm = False
        elif cur is not None and in_alarm:
            # An alarm has its own DESCRIPTION and TRIGGER; they must not overwrite the event's fields.
            if line.upper().startswith("TRIGGER") and ":" in line:
                cur["_triggers"].append(line.partition(":")[2].strip().upper())
        elif cur is not None and ":" in line:
            head, _, value = line.partition(":")
            bits = head.split(";")
            key, params = bits[0].upper(), {}
            for b in bits[1:]:
                k, _, v = b.partition("=")
                params[k.upper()] = v.strip('"')
            cur[key] = (value, params)
    out = []
    for ev in events:
        if "DTSTART" not in ev:
            continue
        start, all_day = _when("DTSTART", ev["DTSTART"][1], ev["DTSTART"][0])
        if "DTEND" in ev:
            end, _ = _when("DTEND", ev["DTEND"][1], ev["DTEND"][0])
        else:
            end = start
        out.append({"uid": ev.get("UID", ("", {}))[0], "title": _unescape(ev.get("SUMMARY", ("", {}))[0]) or "(no title)", "start": start, "end": end, "all_day": all_day,
                    "location": _unescape(ev.get("LOCATION", ("", {}))[0]), "description": _unescape(ev.get("DESCRIPTION", ("", {}))[0]),
                    "recurring": "RECURRENCE-ID" in ev or "RRULE" in ev, "status": ev.get("STATUS", ("", {}))[0], "remind": REMINDER_TRIGGER in ev["_triggers"]})
    return out


def _ical_time(prop: str, value: str, all_day: bool) -> str:
    if all_day:
        d = date.fromisoformat(value[:10])
        return "%s;VALUE=DATE:%s" % (prop, d.strftime("%Y%m%d"))
    dt = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if dt.tzinfo is not None:
        return "%s:%s" % (prop, dt.astimezone(timezone.utc).strftime("%Y%m%dT%H%M%SZ"))
    return "%s:%s" % (prop, dt.strftime("%Y%m%dT%H%M%S"))


REMINDER_TRIGGER = "-PT15M"  # the "remind me" box: a display alarm 15 minutes before the start


def _reminder_lines(title: str) -> list[str]:
    return ["BEGIN:VALARM", "ACTION:DISPLAY", "DESCRIPTION:" + _escape(title.strip() or "Event"), "TRIGGER:" + REMINDER_TRIGGER, "END:VALARM"]


def _event_lines(ev: "EventIn") -> list[str]:
    lines = [_ical_time("DTSTART", ev.start, ev.all_day), _ical_time("DTEND", ev.end, ev.all_day), "SUMMARY:" + _escape(ev.title.strip() or "(no title)")]
    if ev.location.strip():
        lines.append("LOCATION:" + _escape(ev.location.strip()))
    if ev.description.strip():
        lines.append("DESCRIPTION:" + _escape(ev.description.strip()))
    if ev.remind:
        lines.extend(_reminder_lines(ev.title))
    return lines


def _wrap(lines: list[str]) -> str:
    return "\r\n".join(_fold(l) for l in lines) + "\r\n"


class EventIn(BaseModel):
    calendar: str = Field("", max_length=120)
    title: str = Field("", max_length=300)
    start: str = Field(..., max_length=40)
    end: str = Field(..., max_length=40)
    all_day: bool = False
    location: str = Field("", max_length=300)
    description: str = Field("", max_length=8000)
    remind: bool = False  # add (or keep) a reminder 15 minutes before it starts


def _valid_times(ev: EventIn) -> None:
    try:
        a = date.fromisoformat(ev.start[:10]) if ev.all_day else datetime.fromisoformat(ev.start.replace("Z", "+00:00"))
        b = date.fromisoformat(ev.end[:10]) if ev.all_day else datetime.fromisoformat(ev.end.replace("Z", "+00:00"))
        if (a.tzinfo is None) != (b.tzinfo is None) if not ev.all_day else False:
            raise ValueError("mixed")
        if b < a:
            raise HTTPException(status_code=400, detail="The end is before the start.")
    except HTTPException:
        raise
    except Exception:
        raise HTTPException(status_code=400, detail="Bad date or time.")


def _cal_name(name: str) -> str:
    if name in (".", "..") or not NAME_RE.fullmatch(name or ""):
        raise HTTPException(status_code=400, detail="Bad calendar or event name.")
    return name


async def _calendars(dav: Dav) -> list[dict]:
    body = ('<?xml version="1.0"?><d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav" xmlns:ic="http://apple.com/ns/ical/">'
            "<d:prop><d:displayname/><d:resourcetype/><ic:calendar-color/><c:supported-calendar-component-set/><d:current-user-privilege-set/></d:prop></d:propfind>")
    r = await _dav(dav, "PROPFIND", dav.calendar_url(), body, {"Depth": "1", "Content-Type": "application/xml"})
    out = []
    for resp in ET.fromstring(r.content).findall("d:response", NS):
        href = unquote(resp.findtext("d:href", "", NS)).rstrip("/")
        name = href.rsplit("/", 1)[-1]
        if name in ("", ".", ".."):
            continue
        prop = resp.find("d:propstat/d:prop", NS)
        if prop is None or prop.find("d:resourcetype/c:calendar", NS) is None:
            continue
        comps = [e.get("name") for e in prop.findall("c:supported-calendar-component-set/c:comp", NS)]
        if comps and "VEVENT" not in comps:
            continue
        privs = {e.tag.split("}")[1] for e in prop.findall("d:current-user-privilege-set/d:privilege/*", NS)}
        out.append({"id": name, "name": prop.findtext("d:displayname", "", NS) or name,
                    "color": (prop.findtext("ic:calendar-color", "", NS) or "")[:7], "writable": bool({"write", "all", "write-content"} & privs) or not privs})
    return out


def _cal_color(c: str) -> str:
    return c if re.fullmatch(r"#[0-9A-Fa-f]{6}", c or "") else ""


# ---------------------------------------------------------------- routes: calendar

@router.get("/status")
async def status(dav: Dav = Depends(connection_dav)):
    cals = await _calendars(dav)
    for c in cals:
        c["color"] = _cal_color(c["color"])
    return {"connected": True, "user": dav.username, "calendars": cals, "url": dav.cfg.nextcloud_public_url}


def _utc_stamp(v: str) -> str:
    dt = datetime.fromisoformat(v.replace("Z", "+00:00"))
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc).strftime("%Y%m%dT%H%M%SZ")


@router.get("/events")
async def events(start: str, end: str, dav: Dav = Depends(connection_dav)):
    try:
        s, e = _utc_stamp(start), _utc_stamp(end)
    except ValueError:
        raise HTTPException(status_code=400, detail="Bad range.")
    if datetime.fromisoformat(end.replace("Z", "+00:00")) - datetime.fromisoformat(start.replace("Z", "+00:00")) > timedelta(days=100):
        raise HTTPException(status_code=400, detail="That range is too long.")
    cals = await _calendars(dav)
    out = []
    body = ('<?xml version="1.0"?><c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><d:getetag/>'
            '<c:calendar-data><c:expand start="%s" end="%s"/></c:calendar-data></d:prop><c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VEVENT">'
            '<c:time-range start="%s" end="%s"/></c:comp-filter></c:comp-filter></c:filter></c:calendar-query>') % (s, e, s, e)
    for cal in cals:
        r = await _dav(dav, "REPORT", dav.calendar_url() + quote(cal["id"], safe="") + "/", body, {"Depth": "1", "Content-Type": "application/xml"})
        for resp in ET.fromstring(r.content).findall("d:response", NS):
            href = unquote(resp.findtext("d:href", "", NS))
            data = resp.findtext("d:propstat/d:prop/c:calendar-data", "", NS)
            if not data:
                continue
            for ev in _parse_event(data):
                ev.update({"calendar": cal["id"], "calendar_name": cal["name"], "color": _cal_color(cal["color"]), "writable": cal["writable"],
                           "name": href.rsplit("/", 1)[-1]})
                out.append(ev)
    out.sort(key=lambda x: (x["start"], x["title"]))
    return {"events": out}


@router.post("/events")
async def add_event(ev: EventIn, dav: Dav = Depends(connection_dav)):
    _valid_times(ev)
    cals = await _calendars(dav)
    first_writable = next((c["id"] for c in cals if c["writable"]), "")
    cal = ev.calendar or first_writable
    if not any(c["id"] == cal and c["writable"] for c in cals):
        raise HTTPException(status_code=400, detail="Pick a calendar you can write to.")
    uid = str(uuid.uuid4())
    lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Atrium//Calendar//EN", "BEGIN:VEVENT", "UID:" + uid, "DTSTAMP:" + datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")] + _event_lines(ev) + ["END:VEVENT", "END:VCALENDAR"]
    name = uid + ".ics"
    await _dav(dav, "PUT", dav.calendar_url() + quote(cal, safe="") + "/" + name, _wrap(lines), {"Content-Type": "text/calendar; charset=utf-8", "If-None-Match": "*"})
    return {"ok": True, "calendar": cal, "name": name}


@router.put("/events/{calendar}/{name}")
async def change_event(calendar: str, name: str, ev: EventIn, dav: Dav = Depends(connection_dav)):
    _cal_name(calendar), _cal_name(name)
    _valid_times(ev)
    url = dav.calendar_url() + quote(calendar, safe="") + "/" + quote(name, safe="")
    cur = await _dav(dav, "GET", url)
    text = cur.text
    if "RRULE" in text or "RECURRENCE-ID" in text:
        raise HTTPException(status_code=400, detail="This event repeats. Change it in Nextcloud so the whole series stays right.")
    keep, inside, done = [], False, False
    drop = ("DTSTART", "DTEND", "DURATION", "SUMMARY", "LOCATION", "DESCRIPTION")
    alarm = None  # lines of the VALARM being read; other alarms are kept as they were, the 15-minute one follows the box
    for line in _unfold(text):
        if inside and line == "BEGIN:VALARM":
            alarm = [line]
            continue
        if alarm is not None:
            alarm.append(line)
            if line == "END:VALARM":
                if not any(l.upper().startswith("TRIGGER") and l.partition(":")[2].strip().upper() == REMINDER_TRIGGER for l in alarm):
                    keep.extend(alarm)
                alarm = None
            continue
        if line == "BEGIN:VEVENT":
            inside = True
        if inside and line.split(":")[0].split(";")[0].upper() in drop:
            continue
        if inside and line == "END:VEVENT" and not done:
            keep.extend(_event_lines(ev))
            done = True
            inside = False
        if line:
            keep.append(line)
    if not done:
        raise HTTPException(status_code=502, detail="Could not read that event.")
    await _dav(dav, "PUT", url, _wrap(keep), {"Content-Type": "text/calendar; charset=utf-8", "If-Match": cur.headers.get("etag", "*")})
    return {"ok": True}


@router.delete("/events/{calendar}/{name}")
async def delete_event(calendar: str, name: str, dav: Dav = Depends(connection_dav)):
    _cal_name(calendar), _cal_name(name)
    await _dav(dav, "DELETE", dav.calendar_url() + quote(calendar, safe="") + "/" + quote(name, safe=""))
    return {"ok": True}


# ---------------------------------------------------------------- routes: files

@router.get("/files")
async def list_files(path: str = "", dav: Dav = Depends(connection_dav)):
    path = _clean_path(path)
    body = ('<?xml version="1.0"?><d:propfind xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns"><d:prop><d:getlastmodified/><d:getcontentlength/><d:getcontenttype/>'
            "<d:resourcetype/><oc:fileid/></d:prop></d:propfind>")
    r = await _dav(dav, "PROPFIND", dav.files_url(path), body, {"Depth": "1", "Content-Type": "application/xml"})
    base = unquote(dav.files_url(""))
    items = []
    for resp in ET.fromstring(r.content).findall("d:response", NS):
        href = unquote(resp.findtext("d:href", "", NS))
        rel = href.split(base, 1)[-1].strip("/")
        if rel == path:
            continue
        prop = resp.find("d:propstat/d:prop", NS)
        if prop is None:
            continue
        folder = prop.find("d:resourcetype/d:collection", NS) is not None
        size = prop.findtext("d:getcontentlength", "", NS)
        items.append({"name": rel.rsplit("/", 1)[-1], "path": rel, "folder": folder, "size": int(size) if size.isdigit() else None,
                      "modified": prop.findtext("d:getlastmodified", "", NS), "type": prop.findtext("d:getcontenttype", "", NS) or ""})
    items.sort(key=lambda i: (not i["folder"], i["name"].lower()))
    return {"path": path, "items": items, "url": dav.cfg.nextcloud_public_url}


# Kinds of file the browser may show in place (the preview). The type comes from the name, never from Nextcloud or the file itself, and only
# kinds that cannot run code in the page are here (no HTML, SVG or XML). Everything else is only ever sent as a download.
PREVIEW_TYPES = {
    "jpg": "image/jpeg", "jpeg": "image/jpeg", "png": "image/png", "gif": "image/gif", "webp": "image/webp", "avif": "image/avif",
    "bmp": "image/bmp", "heic": "image/heic", "heif": "image/heif",
    "mp4": "video/mp4", "m4v": "video/mp4", "webm": "video/webm", "mov": "video/quicktime", "ogv": "video/ogg",
    "mp3": "audio/mpeg", "m4a": "audio/mp4", "aac": "audio/aac", "ogg": "audio/ogg", "oga": "audio/ogg", "opus": "audio/ogg",
    "wav": "audio/wav", "flac": "audio/flac",
    "pdf": "application/pdf",
    "txt": "text/plain; charset=utf-8", "md": "text/plain; charset=utf-8", "csv": "text/plain; charset=utf-8", "log": "text/plain; charset=utf-8",
    "json": "text/plain; charset=utf-8", "yml": "text/plain; charset=utf-8", "yaml": "text/plain; charset=utf-8",
}
RANGE_RE = re.compile(r"^bytes=\d*-\d*$")


def preview_type(path: str) -> str | None:
    name = path.rsplit("/", 1)[-1]
    return PREVIEW_TYPES.get(name.rsplit(".", 1)[-1].lower()) if "." in name else None


@router.get("/files/download")
async def download(request: Request, path: str, inline: bool = False, dav: Dav = Depends(connection_dav)):
    """The file as a download; with inline=1, shown in the browser instead (pictures, video, music, PDF and plain text only).
    A video or song may ask for part of the file (Range), so the player can skip ahead."""
    path = _clean_path(path)
    if not path:
        raise HTTPException(status_code=400, detail="Pick a file.")
    shown = preview_type(path) if inline else None
    if inline and not shown:
        raise HTTPException(status_code=415, detail="This kind of file can't be previewed. Download it instead.")
    want = request.headers.get("range", "")
    extra = {"Range": want} if shown and RANGE_RE.match(want) else {}
    try:
        req = dav.client.build_request("GET", dav.files_url(path), headers=extra)
        r = await dav.client.send(req, stream=True)
    except httpx.HTTPError:
        raise HTTPException(status_code=502, detail="Nextcloud did not answer.")
    if r.status_code not in (200, 206) or (r.status_code == 206 and not extra):
        await r.aclose()
        raise HTTPException(status_code=404 if r.status_code == 404 else 502, detail="Could not get that file.")

    async def body():
        try:
            async for chunk in r.aiter_bytes():
                yield chunk
        finally:
            await r.aclose()
    fname = path.rsplit("/", 1)[-1]
    heads = {"Content-Disposition": "%s; filename*=UTF-8''%s" % ("inline" if shown else "attachment", quote(fname)),
             "X-Content-Type-Options": "nosniff", "Cache-Control": "private, no-store"}
    if shown:
        heads["Accept-Ranges"] = "bytes"
        if not shown.startswith("application/pdf"):         # a PDF needs the browser's own viewer, which a sandbox blocks
            heads["Content-Security-Policy"] = "sandbox; default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'"
        if r.status_code == 206 and r.headers.get("content-range"):
            heads["Content-Range"] = r.headers["content-range"]
    if r.headers.get("content-length"):
        heads["Content-Length"] = r.headers["content-length"]
    return StreamingResponse(body(), status_code=r.status_code if shown else 200, media_type=shown or "application/octet-stream", headers=heads)


@router.post("/files/upload")
async def upload(request: Request, path: str = "", name: str = "", replace: bool = False, dav: Dav = Depends(connection_dav)):
    path = _clean_path(path)
    name = _clean_path(name)
    if not name or "/" in name:
        raise HTTPException(status_code=400, detail="Bad file name.")
    declared = int(request.headers.get("content-length") or 0)
    if declared > MAX_UPLOAD:
        raise HTTPException(status_code=413, detail="That file is too big for this page.")
    target = (path + "/" if path else "") + name

    async def gen():
        total = 0
        async for chunk in request.stream():
            total += len(chunk)
            if total > MAX_UPLOAD:
                raise HTTPException(status_code=413, detail="That file is too big for this page.")
            yield chunk
    try:
        r = await dav.client.put(dav.files_url(target), content=gen(), headers={} if replace else {"If-None-Match": "*"})
    except httpx.HTTPError:
        raise HTTPException(status_code=502, detail="Nextcloud did not answer.")
    if r.status_code in (409, 412):
        raise HTTPException(status_code=409, detail="A file with that name is already there.")
    if r.status_code not in (200, 201, 204):
        raise HTTPException(status_code=502, detail="Nextcloud said %d." % r.status_code)
    return {"ok": True, "path": target}


class PathIn(BaseModel):
    path: str = Field(..., max_length=1000)


class MoveIn(BaseModel):
    path: str = Field(..., max_length=1000)
    to: str = Field(..., max_length=1000)


@router.post("/files/mkdir")
async def mkdir(body: PathIn, dav: Dav = Depends(connection_dav)):
    p = _clean_path(body.path)
    if not p:
        raise HTTPException(status_code=400, detail="Give the folder a name.")
    await _dav(dav, "MKCOL", dav.files_url(p))
    return {"ok": True}


@router.post("/files/move")
async def move(body: MoveIn, dav: Dav = Depends(connection_dav)):
    src, dst = _clean_path(body.path), _clean_path(body.to)
    if not src or not dst:
        raise HTTPException(status_code=400, detail="Bad path.")
    await _dav(dav, "MOVE", dav.files_url(src), None, {"Destination": _absolute(dav.cfg, dav.files_url(dst)), "Overwrite": "F"})
    return {"ok": True}


@router.delete("/files")
async def remove(path: str, dav: Dav = Depends(connection_dav)):
    p = _clean_path(path)
    if not p:
        raise HTTPException(status_code=400, detail="Pick something to delete.")
    await _dav(dav, "DELETE", dav.files_url(p))
    return {"ok": True}
