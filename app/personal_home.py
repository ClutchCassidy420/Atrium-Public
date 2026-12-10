"""A person's own Home (the user role): their interests, and once a day a short radar and daily log written by their agent.

  GET  /api/home/me                 interests, today's radar and log (if made), whether one is being made, the install's weather
  PUT  /api/home/me/interests       {interests: [...]} up to 12 short topics the person cares about
  POST /api/home/me/refresh         make today's radar and log now (at most once an hour, a few times a day)

The radar and log are made by the person's own agent (their separate agent when they have one, otherwise the default one),
from their interests and the titles of their own recent chats only. Nothing from anyone else's chats is ever sent. The result is
kept in <data>/home/<username>.json. A day's brief is started by the Home page itself the first time the person opens it that day.
"""
from __future__ import annotations

import datetime
import json
import re
import threading
import time
from pathlib import Path

from fastapi import HTTPException, Request
from pydantic import BaseModel, Field

from agentkit import atomic_write_text

TERMINAL = {"completed", "failed", "cancelled", "interrupted"}
RUN_ID = re.compile(r"^[A-Za-z0-9_-]{1,80}$")
USER_RE = re.compile(r"^[a-z0-9][a-z0-9._-]{0,31}$")
MAX_INTERESTS = 12
MAX_PER_DAY = 4
MIN_GAP_S = 3600
RUN_TIMEOUT_S = 20 * 60
MARK = "ATRIUM-HOME-BRIEF"


class Interests(BaseModel):
    interests: list[str] = Field(max_length=MAX_INTERESTS)


def clean_interests(items) -> list[str]:
    out = []
    for raw in items or []:
        text = re.sub(r"\s+", " ", str(raw)).strip()[:40]
        if text and text.casefold() not in {x.casefold() for x in out}:
            out.append(text)
    return out[:MAX_INTERESTS]


def parse_brief(output: str) -> dict | None:
    """The agent's answer, cut down to what the page shows: a log of short lines and up to 6 radar picks with safe links."""
    if not isinstance(output, str):
        return None
    start, end = output.find("{"), output.rfind("}")
    if start < 0 or end <= start:
        return None
    try:
        data = json.loads(output[start:end + 1])
    except ValueError:
        return None
    if not isinstance(data, dict):
        return None
    log = [re.sub(r"\s+", " ", str(x)).strip()[:200] for x in (data.get("log") or []) if isinstance(x, str) and x.strip()][:6]
    radar = []
    for it in data.get("radar") or []:
        if not isinstance(it, dict) or not str(it.get("title") or "").strip():
            continue
        url = str(it.get("url") or "").strip()
        radar.append({"title": str(it["title"]).strip()[:140], "tag": str(it.get("tag") or "").strip()[:24],
                      "why": str(it.get("why") or "").strip()[:300],
                      "url": url[:500] if re.match(r"^https?://[^\s\"'<>]+$", url) else ""})
        if len(radar) >= 6:
            break
    return {"log": log, "radar": radar}


def brief_prompt(name: str, interests: list[str], chats: list[str], today: str) -> str:
    lines = [MARK + " " + today,
             "You are making the Home page brief for %s. Answer with JSON only, no other text, in this shape:" % (name or "this person"),
             '{"log": ["..."], "radar": [{"title": "...", "tag": "...", "why": "...", "url": "https://..."}]}',
             "log: 2 to 5 short, friendly lines (under 20 words each) about what they talked with you about lately, from the chat titles below. "
             "If there are no chats, give one line inviting them to chat. Do not invent anything that is not in the titles.",
             "radar: up to 5 fresh things worth a look today that match their interests: news, ideas, how-tos, events or deals. "
             "Search the web, prefer things from the last few days, and give the real link for each. "
             "tag: one or two words naming the interest it matches. why: one sentence on why they would care.",
             "Keep it light and kind. Nothing about anyone else."]
    lines.append("Their interests: " + (", ".join(interests) if interests else "(none given yet; pick from the chat titles)"))
    lines.append("Their recent chat titles: " + ("; ".join(chats) if chats else "(none)"))
    return "\n".join(lines)


class HomeStore:
    def __init__(self, folder: Path):
        self.folder = Path(folder)
        self.lock = threading.Lock()

    def path(self, user: str) -> Path:
        if not USER_RE.fullmatch(user):
            raise HTTPException(400, "Bad user.")
        return self.folder / (user + ".json")

    def load(self, user: str) -> dict:
        try:
            data = json.loads(self.path(user).read_text(encoding="utf-8"))
            return data if isinstance(data, dict) else {}
        except (OSError, ValueError):
            return {}

    def save(self, user: str, data: dict) -> None:
        with self.lock:
            self.folder.mkdir(parents=True, exist_ok=True)
            atomic_write_text(self.path(user), json.dumps(data), 0o600)

    def forget(self, user: str) -> None:
        try:
            self.path(user).unlink()
        except (OSError, HTTPException):
            pass


def mount(app, cfg, hermes, overview, current, same_origin, agent_for, owners_of, model_override=None):
    """owners_of(): the ChatOwners store (which chats are whose). model_override(user): extra run fields for the default agent
    (the person's chosen model). Page access is checked by the app's middleware (/api/home belongs to the Home page)."""
    store = HomeStore(Path(cfg.data_dir) / "home")
    app.state.personal_home = store

    def who_of(request: Request, write: bool = False) -> dict:
        who = current(request)
        if not who:
            raise HTTPException(401, "Not signed in.")
        if not cfg.allows(who["role"], "use"):
            raise HTTPException(403, "Not allowed for your role.")
        if write and not same_origin(request):
            raise HTTPException(403, "Bad origin.")
        return who

    def today() -> str:
        return datetime.date.today().isoformat()

    async def recent_titles(request: Request, user: str) -> list[str]:
        """Titles of this person's own chats from the last two days (never anyone else's)."""
        agent = agent_for(request)
        try:
            if agent:
                status, data = await agent.api_call("GET", "/api/sessions?limit=200&offset=0")
            else:
                status, data = await hermes.dash_call("GET", "/api/sessions?limit=200&offset=0")
        except Exception:      # noqa: BLE001 - the brief still works from the interests alone
            return []
        if status != 200 or not isinstance(data, dict):
            return []
        mine, cutoff, out = owners_of().mine(user), time.time() - 2 * 86400, []
        for s in data.get("sessions") or []:
            if not isinstance(s, dict) or s.get("id") not in mine:
                continue
            when = s.get("last_activity_at") or s.get("last_active") or 0
            try:
                when = float(when)
            except (TypeError, ValueError):
                when = 0
            title = re.sub(r"\s+", " ", str(s.get("title") or "")).strip()[:80]
            if title and when >= cutoff:
                out.append(title)
            if len(out) >= 10:
                break
        return out

    async def check_run(request: Request, user: str, state: dict) -> dict:
        run = state.get("run")
        if not isinstance(run, dict):
            return state
        agent = agent_for(request)
        if (run.get("endpoint") or "") != (agent.api_base if agent else ""):
            state.pop("run", None)                 # the person's agent changed since: that run is not ours to read
            store.save(user, state)
            return state
        status, data = await (agent or hermes).api_call("GET", "/v1/runs/" + run["id"])
        finished = status == 200 and isinstance(data, dict) and data.get("status") in TERMINAL
        if not finished and time.time() - run.get("started", 0) < RUN_TIMEOUT_S and status in (200, 202):
            return state
        brief = parse_brief(data.get("output")) if finished and data.get("status") == "completed" else None
        state.pop("run", None)
        if brief:
            state.update({"day": run.get("day"), "log": brief["log"], "radar": brief["radar"], "made": time.time()})
            state.pop("failed", None)
        else:
            state["failed"] = run.get("day")
        store.save(user, state)
        return state

    def public(state: dict) -> dict:
        fresh = state.get("day") == today()
        return {"interests": state.get("interests") or [], "day": state.get("day"), "fresh": fresh,
                "log": state.get("log") or [], "radar": state.get("radar") or [],
                "making": isinstance(state.get("run"), dict), "failed_today": state.get("failed") == today(),
                "can_refresh": can_start(state), "weather": overview.deck_file("weather.json")}

    def can_start(state: dict) -> bool:
        if isinstance(state.get("run"), dict):
            return False
        starts = [t for t in state.get("starts") or [] if isinstance(t, (int, float)) and t > time.time() - 86400]
        return len(starts) < MAX_PER_DAY and (not starts or time.time() - max(starts) >= MIN_GAP_S)

    @app.get("/api/home/me")
    async def home_me(request: Request):
        who = who_of(request)
        state = await check_run(request, who["user"], store.load(who["user"]))
        return public(state)

    @app.put("/api/home/me/interests")
    async def set_interests(body: Interests, request: Request):
        who = who_of(request, write=True)
        state = store.load(who["user"])
        state["interests"] = clean_interests(body.interests)
        store.save(who["user"], state)
        return public(state)

    @app.post("/api/home/me/refresh")
    async def refresh(request: Request):
        who = who_of(request, write=True)
        user = who["user"]
        state = await check_run(request, user, store.load(user))
        if not can_start(state):
            if isinstance(state.get("run"), dict):
                return public(state)
            raise HTTPException(429, "Your brief was made a little while ago. Try again later.")
        agent = agent_for(request)
        chats = await recent_titles(request, user)
        payload = {"input": brief_prompt(who.get("name") or user, state.get("interests") or [], chats, today()),
                   "session_id": "home-%s-%s" % (user, today())}
        if not agent and model_override:
            payload.update(model_override(user))
        status, run = await (agent or hermes).api_call("POST", "/v1/runs", payload)
        rid = run.get("run_id") if isinstance(run, dict) else None
        if status not in (200, 201, 202) or not isinstance(rid, str) or not RUN_ID.match(rid):
            raise HTTPException(502, "Could not reach %s right now." % cfg.agent_name)
        state["run"] = {"id": rid, "endpoint": agent.api_base if agent else "", "day": today(), "started": time.time()}
        state["starts"] = [t for t in state.get("starts") or [] if isinstance(t, (int, float)) and t > time.time() - 86400] + [time.time()]
        store.save(user, state)
        return public(state)

    return store
