"""Chat for signed-in people: the vendored chat backend behind the app's login, with each person's chats kept separate,
plus the few Hermes dashboard routes the chat page itself calls (past chats, transcription, who am I).

Chats are Hermes sessions whose id starts with "atrium-chat-". The page makes up the id; the first person to send in an
id owns it. Plain users only ever see and change their own chats; owners (the "admin" permission) can see them all.
Chats that existed before this app (no recorded owner) belong to owners only.
"""
from __future__ import annotations

import asyncio
import json
import os
import re
import threading
import time
from pathlib import Path
from urllib.parse import parse_qs, urlencode, urlsplit

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import JSONResponse

from agentkit import atomic_write_text
from chat_reactions import Reactions
import chat_reasoning

PREFIX = "/api/plugins/atrium-chat"
CHAT_PREFIX = "atrium-chat-"
SESSION_ID = re.compile(r"^[A-Za-z0-9_\-:.]{1,100}$")
CHAT_ID = re.compile(r"^atrium-chat-[a-z0-9]{6,40}$")
# push notifications and the installable phone app: off unless the install turns them on (PUSH_ENABLED=1)
PUSH_ROUTES = ("/push", "/sw.js", "/manifest.webmanifest", "/icon-", "/settings/notify")
# these change settings that everyone shares, so they are for owners only
ADMIN_WRITES = ("/agent", "/voice", "/engine", "/actions/")
# the notification store belongs to the install (every subscribed device gets the agent's pings, approvals included): owners only
ADMIN_ANY = ("/push", "/settings")
# the app icons are plain pictures that the browser may fetch without cookies (notification and home-screen icons)
PUBLIC = ("/icon-",)
MAX_TRANSCRIBE_BYTES = 14 * 1024 * 1024
TERMINAL = {"completed", "failed", "cancelled", "interrupted"}
MAX_ACTIVE_RUNS = 300
ACTIVE_WINDOW = 6 * 3600       # a turn older than this is not looked for by the chat list's dots
ACTIVE_CHECKS = 30
MAX_LINKS = 5000


class ActiveRuns:
    """The last run this app started in each chat or coding session, so a page that is reloaded (or a session that is opened
    again) can find a turn that is still working and follow it again. A small JSON file next to the chat owners file:
    {session id: {"run": run id, "endpoint": the separate agent's address or "" for the default agent, "at": seconds}}."""

    def __init__(self, path: Path):
        self.path = Path(path)
        self.lock = threading.Lock()

    def _load(self) -> dict:
        try:
            data = json.loads(self.path.read_text(encoding="utf-8"))
            return data if isinstance(data, dict) else {}
        except (OSError, ValueError):
            return {}

    def _save(self, data: dict) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        atomic_write_text(self.path, json.dumps(data), 0o600)

    def record(self, sid: str, run_id: str, endpoint: str = "") -> None:
        with self.lock:
            data = self._load()
            data[sid] = {"run": run_id, "endpoint": endpoint or "", "at": time.time()}
            if len(data) > MAX_ACTIVE_RUNS:                 # keep the newest; old entries are finished runs anyway
                keep = sorted(data.items(), key=lambda kv: kv[1].get("at", 0) if isinstance(kv[1], dict) else 0)[-MAX_ACTIVE_RUNS:]
                data = dict(keep)
            self._save(data)

    def get(self, sid: str):
        entry = self._load().get(sid)
        return entry if isinstance(entry, dict) and isinstance(entry.get("run"), str) else None

    def recent(self, within: float) -> dict:
        """{session id: entry} for runs recorded in the last `within` seconds, newest first."""
        cut = time.time() - within
        rows = [(k, v) for k, v in self._load().items() if isinstance(v, dict) and isinstance(v.get("run"), str) and v.get("at", 0) >= cut]
        rows.sort(key=lambda kv: kv[1].get("at", 0), reverse=True)
        return dict(rows)

    def clear(self, sid: str, run_id: str) -> None:
        """Forget a run once it has ended (only if it is still the one recorded)."""
        with self.lock:
            data = self._load()
            entry = data.get(sid)
            if isinstance(entry, dict) and entry.get("run") == run_id:
                del data[sid]
                self._save(data)


class SessionLinks:
    """Which session was started from which: {child session id: parent session id}. Optional and only ever added to, so
    sessions from before it existed simply have no parent. The chat and coding lists show a child nested under its parent."""

    def __init__(self, path: Path):
        self.path = Path(path)
        self.lock = threading.Lock()

    def all(self) -> dict:
        try:
            data = json.loads(self.path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return {}
        return {k: v for k, v in data.items() if isinstance(k, str) and isinstance(v, str)} if isinstance(data, dict) else {}

    def parent(self, sid: str):
        return self.all().get(sid)

    def record(self, child: str, parent) -> bool:
        """Remember that child was started from parent. The first link wins; a session is never its own parent or ancestor."""
        if not (isinstance(parent, str) and SESSION_ID.fullmatch(parent) and SESSION_ID.fullmatch(child)) or parent == child:
            return False
        with self.lock:
            data = self.all()
            if child in data:
                return data[child] == parent
            seen, up = {child}, parent
            while up in data and up not in seen:             # no loops: the parent must not descend from the child
                seen.add(up)
                up = data[up]
            if up in seen:
                return False
            data[child] = parent
            if len(data) > MAX_LINKS:
                data = dict(list(data.items())[-MAX_LINKS:])
            self.path.parent.mkdir(parents=True, exist_ok=True)
            atomic_write_text(self.path, json.dumps(data), 0o600)
            return True

    def annotate(self, rows) -> None:
        """Give each listed session that has a parent a parent_session field: the recorded link, else the agent's own parent_session_id."""
        links = self.all()
        for s in rows if isinstance(rows, list) else []:
            if isinstance(s, dict) and isinstance(s.get("id"), str):
                parent = links.get(s["id"]) or s.get("parent_session_id")
                if isinstance(parent, str) and parent and parent != s["id"]:
                    s["parent_session"] = parent


class ChatOwners:
    """Which person owns which chat. A small JSON file in the app's data folder."""

    def __init__(self, path: Path):
        self.path = Path(path)
        self.lock = threading.Lock()
        self.active = ActiveRuns(self.path.with_name("chat_active_runs.json"))
        self.links = SessionLinks(self.path.with_name("session_links.json"))

    def _load(self) -> dict:
        try:
            data = json.loads(self.path.read_text(encoding="utf-8"))
            return data if isinstance(data, dict) else {}
        except (OSError, ValueError):
            return {}

    def owner(self, sid: str):
        return self._load().get(sid)

    def mine(self, user: str) -> set:
        return {k for k, v in self._load().items() if v == user}

    def claim(self, sid: str, user: str) -> bool:
        """Record the owner of a new chat. False if somebody else already owns it."""
        with self.lock:
            data = self._load()
            if data.get(sid, user) != user:
                return False
            if sid not in data:
                data[sid] = user
                self.path.parent.mkdir(parents=True, exist_ok=True)
                atomic_write_text(self.path, json.dumps(data), 0o600)
            return True

    def forget(self, sid: str) -> None:
        with self.lock:
            data = self._load()
            if data.pop(sid, None) is not None:
                atomic_write_text(self.path, json.dumps(data), 0o600)
        entry = self.active.get(sid)
        if entry:
            self.active.clear(sid, entry["run"])


def context_reading(session, config):
    """Last inference, never cumulative session billing counters."""
    meta = session.get("model_config")
    if isinstance(meta, str):
        try:
            meta = json.loads(meta)
        except ValueError:
            return {}
    if not isinstance(meta, dict) or not isinstance(meta.get("_usage_anchor"), dict):
        return {}
    anchor = meta["_usage_anchor"]
    prompt, completion = anchor.get("prompt_tokens"), anchor.get("completion_tokens", 0)
    if type(prompt) is not int or prompt <= 0 or type(completion) is not int or completion < 0:
        return {}
    route = meta.get("_context_route")
    model = (route.get("model") if isinstance(route, dict) else None) or session.get("model")
    active = config.get("model")
    if isinstance(active, dict):
        default = active.get("default") or active.get("model")
        limit = active.get("context_length") or config.get("model_context_length")
    else:
        default, limit = active, config.get("model_context_length")
    return {"used": prompt + completion,
            "limit": limit if model and model == default and type(limit) is int and limit > 0 else None}


def mount_chat(app, cfg, hermes, current, same_origin, agent_for) -> ChatOwners:
    # the vendored backend reads its settings from the environment; set them from this app's configuration
    if cfg.hermes_api_key:
        os.environ["API_SERVER_KEY"] = cfg.hermes_api_key
    if cfg.hermes_api_base:
        u = urlsplit(cfg.hermes_api_base)
        os.environ["API_SERVER_HOST"] = u.hostname or ""
        os.environ["API_SERVER_PORT"] = str(u.port or 8642)
    if cfg.hermes_data_dir:
        os.environ["HERMES_HOME"] = cfg.hermes_data_dir
    os.environ["PUSH_ENABLED"] = "1" if cfg.push_enabled else "0"
    os.environ["PUSH_PROXY"] = cfg.push_proxy
    if cfg.tts_url:
        os.environ["TTS_URL"] = cfg.tts_url
    if cfg.action_gate_url:
        os.environ["ACTION_GATE_URL"] = cfg.action_gate_url
    import chat_backend as backend
    import chat_push
    chat_push.PUSH_ENABLED = cfg.push_enabled
    chat_push.PUSH_PROXY = cfg.push_proxy or None
    import chat_approvals
    import chat_files
    import chat_uploads
    import chat_voice
    if cfg.tts_url:
        chat_voice.KOKORO_URL = cfg.tts_url
    if cfg.action_gate_url:
        chat_approvals.ACTIOND = cfg.action_gate_url

    owners = ChatOwners(cfg.data_dir / "chat_owners.json")
    backend.RUN_STARTED = lambda request, sid, run_id: owners.active.record(
        sid, run_id, request.state.agent.api_base if request.state.agent else "")
    is_admin = lambda who: cfg.allows(who["role"], "admin")
    chat_files.IS_ADMIN = is_admin
    chat_files.EXTRA_ROOTS = list(cfg.chat_file_roots)
    app.state.guest_outputs_root = cfg.guest_outputs_root

    async def may_use_session(who, sid: str) -> bool:
        """Owners may use any session; others only chats they own."""
        return is_admin(who) or owners.owner(sid) == who["user"]

    async def session_request(agent, method: str, path: str, payload=None):
        if agent:
            return await agent.api_call(method, path, payload)
        return await hermes.dash_call(method, path, payload) if payload is not None else await hermes.dash_call(method, path)

    async def guard(request: Request):
        rel = request.url.path[len(PREFIX):] or "/"
        if request.method in ("GET", "HEAD") and any(rel.startswith(p) for p in PUBLIC):
            return
        who = current(request)
        if not who:
            raise HTTPException(status_code=401, detail="Not signed in.")
        if not cfg.allows(who["role"], "use"):
            raise HTTPException(status_code=403, detail="Not allowed for your role.")
        if request.method not in ("GET", "HEAD") and not same_origin(request):
            raise HTTPException(status_code=403, detail="Bad origin.")
        if request.method == "POST" and any(rel == p or rel.startswith(p) for p in ADMIN_WRITES) and not is_admin(who):
            raise HTTPException(status_code=403, detail="Only owners can change that.")
        if cfg.action_gate_url and (rel == "/actions" or rel.startswith("/actions/")) and not is_admin(who):
            raise HTTPException(status_code=403, detail="Only owners can view approval records.")
        if any(rel == p or rel.startswith(p + "/") or rel.startswith(p + "?") for p in ADMIN_ANY) and not is_admin(who):
            raise HTTPException(status_code=403, detail="Only owners can use that.")
        if who["separate_agent"] and request.method == "POST" and rel in ("/doc/upload", "/doc/move"):
            raise HTTPException(status_code=403, detail="Attachments aren't available with a separate agent yet.")
        agent = agent_for(request)
        request.state.agent = agent
        if agent and rel == "/image":
            raise HTTPException(status_code=404, detail="This image is unavailable.")
        if request.method == "POST" and rel.endswith("/approval") and (agent or not is_admin(who)):
            raise HTTPException(status_code=403, detail="Only owners can approve runs on the default agent.")
        if request.method == "POST" and rel == "/send":
            try:
                body = await request.json()
            except ValueError:
                body = None
            body = body if isinstance(body, dict) else {}
            sid = body.get("session_id")
            if isinstance(sid, str) and CHAT_ID.fullmatch(sid):
                current_owner = owners.owner(sid)
                if current_owner is None and not is_admin(who):
                    status, _ = await session_request(agent, "GET", "/api/sessions/" + sid)
                    if status == 200:                              # an older chat nobody has claimed: owners only
                        raise HTTPException(status_code=403, detail="That chat belongs to someone else.")
                    if status != 404:
                        raise HTTPException(status_code=503, detail="Chat ownership could not be verified.")
                if not owners.claim(sid, who["user"]) and not is_admin(who):
                    raise HTTPException(status_code=403, detail="That chat belongs to someone else.")
                parent = body.get("parent_session")                # a chat started from another one (a hand-off): remember the link
                if isinstance(parent, str) and SESSION_ID.fullmatch(parent) and (is_admin(who) or owners.owner(parent) == who["user"]):
                    owners.links.record(sid, parent)
        m = re.match(r"^/(?:runs|stream)/([A-Za-z0-9_\-]{1,100})", rel)
        if m and not is_admin(who):
            status, run = await (agent or hermes).api_call("GET", "/v1/runs/" + m.group(1))
            if status == 404:
                raise HTTPException(status_code=404, detail="Run not found.")
            if status != 200 or not isinstance(run, dict):
                raise HTTPException(status_code=503, detail="Run ownership could not be verified.")
            if not await may_use_session(who, run.get("session_id") or ""):
                raise HTTPException(status_code=403, detail="That run belongs to someone else.")
        request.state.who = who

    router = APIRouter()
    # without an approval service the page's pending-actions checks would fail every few seconds, so they answer "none"
    off = (() if cfg.push_enabled else PUSH_ROUTES) + (() if cfg.action_gate_url else ("/actions",))
    for route in [r for m in (backend, chat_voice, chat_uploads, chat_files, chat_approvals) for r in m.router.routes]:
        path = getattr(route, "path", "")
        if any(path == p or path.startswith(p) for p in off):
            continue
        router.routes.append(route)
    if not cfg.action_gate_url:
        @router.get("/actions")
        async def no_actions():
            return {"pending": [], "recent": []}

        @router.get("/actions/log")
        async def no_action_log():
            return {"entries": []}
    reactions = Reactions(cfg.data_dir / "chat_reactions.json")

    @router.get("/reactions/{sid}")
    async def reactions_get(sid: str, request: Request):
        who = request.state.who
        if not SESSION_ID.fullmatch(sid) or not await may_use_session(who, sid):
            raise HTTPException(status_code=404, detail="Not found.")
        return {"reactions": reactions.get(sid, who["user"])}

    @router.post("/reactions/{sid}")
    async def reactions_toggle(sid: str, request: Request):
        who = request.state.who
        if not SESSION_ID.fullmatch(sid) or not await may_use_session(who, sid):
            raise HTTPException(status_code=404, detail="Not found.")
        try:
            body = await request.json()
        except ValueError:
            body = {}
        if not isinstance(body, dict):
            body = {}
        try:
            return {"reactions": reactions.toggle(sid, body.get("index"), body.get("emoji"), who["user"])}
        except ValueError as e:
            raise HTTPException(status_code=400, detail=str(e))

    @router.get("/reasoning/{sid}")
    async def reasoning_get(sid: str, request: Request):
        """The effort level this chat thinks at: the stored override, or "default" (the install's own setting governs)."""
        who = request.state.who
        if not CHAT_ID.fullmatch(sid) or not await may_use_session(who, sid):
            raise HTTPException(status_code=404, detail="Not found.")
        return {"effort": chat_reasoning.get(sid) or "default", "levels": list(chat_reasoning.LEVELS)}

    @router.post("/reasoning/{sid}")
    async def reasoning_set(sid: str, request: Request):
        who = request.state.who
        if not CHAT_ID.fullmatch(sid) or not await may_use_session(who, sid):
            raise HTTPException(status_code=404, detail="Not found.")
        try:
            body = await request.json()
        except ValueError:
            body = {}
        effort = body.get("effort") if isinstance(body, dict) else None
        if not isinstance(effort, str) or effort not in chat_reasoning.LEVELS:
            raise HTTPException(status_code=400, detail="That reasoning effort is not one of the options.")
        chat_reasoning.save(sid, effort)
        return {"effort": effort}

    @router.get("/sessions/active")
    async def sessions_active(request: Request):
        """Which of your chats and coding chats have a turn working right now, for the dots in the chat list:
        {"sessions": {session id: "working" or "approval"}} ("approval": the turn waits for your yes). Only runs recorded
        in the last ACTIVE_WINDOW seconds are checked, at most ACTIVE_CHECKS of them; ended ones are forgotten."""
        who = request.state.who
        agent = request.state.agent
        endpoint = agent.api_base if agent else ""
        rows = []
        for sid, entry in owners.active.recent(ACTIVE_WINDOW).items():
            if len(rows) >= ACTIVE_CHECKS:
                break
            if entry.get("endpoint", "") == endpoint and SESSION_ID.fullmatch(sid) and await may_use_session(who, sid):
                rows.append((sid, entry["run"]))

        async def check(sid: str, run_id: str):
            try:
                status, run = await (agent or hermes).api_call("GET", "/v1/runs/" + run_id)
            except Exception:                                   # one unreachable run does not hide the others
                return None
            if status == 404 or (status == 200 and isinstance(run, dict) and (run.get("status") in TERMINAL or run.get("session_id") != sid)):
                owners.active.clear(sid, run_id)
                return None
            if status != 200 or not isinstance(run, dict):
                return None
            return sid, "approval" if run.get("pending_controls") else "working"

        found = await asyncio.gather(*(check(sid, rid) for sid, rid in rows))
        return {"sessions": dict(x for x in found if x)}

    @router.get("/sessions/{sid}/run")
    async def session_run(sid: str, request: Request):
        """The turn still working in this session, if any: {"run": the run as GET /runs/{id} gives it} or {"run": null}.
        The page asks when a session is opened (also after a reload) so it can follow that turn again: its text, tool
        activity, Stop and messages added while it works. Same rule as the session itself: your own, or any for an owner."""
        who = request.state.who
        if not SESSION_ID.fullmatch(sid) or not await may_use_session(who, sid):
            raise HTTPException(status_code=404, detail="Not found.")
        entry = owners.active.get(sid)
        agent = request.state.agent
        if not entry or entry.get("endpoint", "") != (agent.api_base if agent else ""):
            return {"run": None}
        run_id = entry["run"]
        status, run = await (agent or hermes).api_call("GET", "/v1/runs/" + run_id)
        if status == 404:
            owners.active.clear(sid, run_id)
            return {"run": None}
        if status != 200 or not isinstance(run, dict):
            raise HTTPException(status_code=503, detail="Could not check this session's run.")
        if run.get("session_id") != sid:
            return {"run": None}
        if run.get("status") in TERMINAL:
            owners.active.clear(sid, run_id)
            return {"run": None}
        return {"run": backend._public_run(run)}

    app.state.chat_reactions = reactions
    app.include_router(router, prefix=PREFIX, dependencies=[Depends(guard)])

    # ---- the dashboard routes the chat page calls (answered here, with the fixed token) ---------------------------------
    def reply(status: int, data):
        return JSONResponse(data if data is not None else {}, status_code=status if status else 502)

    async def signed_in(request: Request, write: bool = False):
        who = current(request)
        if not who:
            return None, JSONResponse({"detail": "Not signed in."}, status_code=401)
        if not cfg.allows(who["role"], "use"):
            return None, JSONResponse({"detail": "Not allowed for your role."}, status_code=403)
        if write and not same_origin(request):
            return None, JSONResponse({"detail": "Bad origin."}, status_code=403)
        return who, None

    @app.get("/api/auth/me")
    async def auth_me(request: Request):
        who, refused = await signed_in(request)
        if refused:
            return refused
        return {"authenticated": True, "user": who["user"], "display_name": who.get("name") or who["user"],
                "role": who["role"], "separate_agent": bool(who.get("separate_agent"))}

    @app.get("/api/sessions/stats")
    async def sessions_stats(request: Request):
        who, refused = await signed_in(request)
        if refused:
            return refused
        if not is_admin(who):
            return JSONResponse({"detail": "Not allowed for your role."}, status_code=403)
        status, data = await hermes.dash_call("GET", "/api/sessions/stats")
        return reply(status, data)

    @app.get("/api/sessions")
    async def sessions_list(request: Request):
        who, refused = await signed_in(request)
        if refused:
            return refused
        q = parse_qs(request.url.query, keep_blank_values=True)
        agent = agent_for(request)
        if is_admin(who):
            status, data = await session_request(agent, "GET", "/api/sessions" + ("?" + request.url.query if request.url.query else ""))
            if status == 200 and isinstance(data, dict):
                owners.links.annotate(data.get("sessions"))
            return reply(status, data)
        try:
            limit = max(1, min(200, int((q.get("limit") or ["50"])[0])))
            offset = max(0, int((q.get("offset") or ["0"])[0]))
        except ValueError:
            return JSONResponse({"detail": "Bad paging."}, status_code=400)
        upstream = {"limit": 500, "offset": 0}
        for k in ("archived", "min_messages"):
            if k in q:
                upstream[k] = q[k][0]
        status, data = await session_request(agent, "GET", "/api/sessions?" + urlencode(upstream))
        if status != 200 or not isinstance(data, dict):
            return reply(status, data)
        mine = owners.mine(who["user"])
        rows = [s for s in data.get("sessions", []) if isinstance(s, dict) and s.get("id") in mine]
        owners.links.annotate(rows)
        return {"sessions": rows[offset:offset + limit], "total": len(rows), "limit": limit, "offset": offset, "storage": {}}

    async def session_call(request: Request, sid: str, method: str, sub: str = "", write: bool = False, with_body: bool = False):
        who, refused = await signed_in(request, write)
        if refused:
            return refused
        if not SESSION_ID.fullmatch(sid):
            return JSONResponse({"detail": "Invalid chat id."}, status_code=400)
        if not await may_use_session(who, sid):
            return JSONResponse({"detail": "Not found."}, status_code=404)
        payload = None
        if with_body:
            try:
                payload = await request.json()
            except ValueError:
                payload = {}
        path = "/api/sessions/" + sid + sub + ("?" + request.url.query if request.url.query else "")
        status, data = await session_request(agent_for(request), method, path, payload)
        if method == "DELETE" and status == 200:
            owners.forget(sid)
            reactions.forget(sid)
            chat_reasoning.forget(sid)
        return reply(status, data)

    @app.get("/api/sessions/{sid}/context")
    async def session_context(sid: str, request: Request):
        who, refused = await signed_in(request)
        if refused:
            return refused
        if not SESSION_ID.fullmatch(sid) or not await may_use_session(who, sid):
            return JSONResponse({"detail": "Not found."}, status_code=404)
        agent = agent_for(request)
        status, data = await session_request(agent, "GET", "/api/sessions/" + sid)
        if status != 200 or not isinstance(data, dict):
            return {}
        config = {}
        if not agent and context_reading(data, {}):
            code, raw = await hermes.dash_call("GET", "/api/config", timeout=8, allow_redirects=False)
            if code == 200 and isinstance(raw, dict):
                config = raw
        return context_reading(data, config)

    @app.get("/api/sessions/{sid}")
    async def session_get(sid: str, request: Request):
        return await session_call(request, sid, "GET")

    @app.get("/api/sessions/{sid}/messages")
    async def session_messages(sid: str, request: Request):
        return await session_call(request, sid, "GET", "/messages")

    @app.patch("/api/sessions/{sid}")
    async def session_patch(sid: str, request: Request):
        return await session_call(request, sid, "PATCH", write=True, with_body=True)

    @app.delete("/api/sessions/{sid}")
    async def session_delete(sid: str, request: Request):
        return await session_call(request, sid, "DELETE", write=True)

    @app.post("/api/audio/transcribe")
    async def transcribe(request: Request):
        who, refused = await signed_in(request, write=True)
        if refused:
            return refused
        if agent_for(request):
            return JSONResponse({"detail": "Transcription is unavailable with a separate agent."}, status_code=503)
        declared = request.headers.get("content-length")
        if declared and declared.isdigit() and int(declared) > MAX_TRANSCRIBE_BYTES:
            return JSONResponse({"detail": "That recording is too long."}, status_code=413)
        raw = await request.body()
        if len(raw) > MAX_TRANSCRIBE_BYTES:
            return JSONResponse({"detail": "That recording is too long."}, status_code=413)
        try:
            payload = json.loads(raw or b"{}")
        except ValueError:
            return JSONResponse({"detail": "Bad request."}, status_code=400)
        status, data = await hermes.dash_call("POST", "/api/audio/transcribe", payload, timeout=90)
        return reply(status, data)

    return owners
