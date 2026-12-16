"""The Market's Skills tab: Hermes's skill catalog and the skills on this server, through Hermes's own dashboard routes.

Browsing (everyone who may use the app):
  GET  /skills/discover                 featured skills, the official catalog's categories with a shelf each, counts
  GET  /skills?q=&category=&source=     the official catalog filtered here; source=hub searches every hub Hermes knows (network)
  GET  /skills/item?identifier=         one skill: its SKILL.md (cleaned for the page's renderer) and its file list, read before installing
  GET  /skills/installed                the skills on this server, on or off, where each came from, and which have updates

Changing what is installed (owners, same-origin writes). Hermes runs installs and updates as background jobs and its installer
always applies its security scan; the Market scans first so the owner sees the verdict before deciding:
  POST /skills/scan       {"identifier"}      the scan, without installing
  POST /skills/install    {"identifier"}      starts the install job
  POST /skills/uninstall  {"name"}
  POST /skills/update-all                     starts Hermes's skill update job
  PUT  /skills/lock       {"name", "locked"}
  PUT  /skills/enabled    {"name", "enabled"}
  GET  /skills/job/{name}                     a job's progress: running, its exit code and the last lines of its log
"""
from __future__ import annotations

import asyncio
import re
import time
from collections import OrderedDict
from urllib.parse import quote

from fastapi import APIRouter, HTTPException, Query, Request

from market_backend import clean_readme
from market_manage import _flag, _json

IDENT_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._@+/-]{0,255}$")
NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")
JOB_RE = re.compile(r"^skills-(?:(?:install|uninstall)-[a-z0-9-]{1,48}-[0-9a-f]{8}|update)$")
ANSI_RE = re.compile(r"\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07]*\x07")
CATALOG_TTL = 600
SEARCH_TTL = 300
SEARCH_CACHE = 32
SHELF = 12
TRUST = ("builtin", "trusted", "community")
WORDS = {"mlops": "MLOps", "mcp": "MCP", "devops": "DevOps", "ai": "AI"}


def _text(value, limit=300) -> str:
    return "".join(c for c in value if c >= " " or c == "\n")[:limit].strip() if isinstance(value, str) else ""


def category_label(cid: str) -> str:
    words = [WORDS.get(w, w) for w in cid.split("-") if w]
    if not words:
        return "General"
    first = words[0] if words[0] in WORDS.values() else words[0].capitalize()
    return " ".join([first] + words[1:])


def ident_ok(identifier: str) -> bool:
    return bool(IDENT_RE.fullmatch(identifier)) and ".." not in identifier and "//" not in identifier


def skill_row(m: dict, installed: set) -> dict | None:
    if not isinstance(m, dict):
        return None
    ident = _text(m.get("identifier"), 256)
    if not ident_ok(ident):
        return None
    rel = ident.split("/", 1)[-1] if "/" in ident else ident
    category = _text(m.get("category"), 60) or (rel.split("/", 1)[0] if "/" in rel else "general")
    trust = m.get("trust_level") if m.get("trust_level") in TRUST else "community"
    return {"identifier": ident, "name": _text(m.get("name"), 128) or rel.rsplit("/", 1)[-1], "description": _text(m.get("description"), 400),
            "source": _text(m.get("source"), 40), "trust": trust, "repo": _text(m.get("repo"), 200),
            "tags": [_text(t, 40) for t in (m.get("tags") or [])[:12] if isinstance(t, str)], "category": category,
            "installed": m.get("installed") is True or ident in installed}


class Skills:
    def __init__(self, hermes, clock):
        self.hermes, self.clock = hermes, clock
        self.official, self.featured, self.loaded = [], [], 0.0
        self.installed_ids = set()
        self.searches: OrderedDict = OrderedDict()
        self.lock = asyncio.Lock()

    async def call(self, method, path, payload=None, *, timeout=60, what="read the skills"):
        if not (self.hermes.dash_base and self.hermes.dash_token):
            raise HTTPException(503, "Hermes's dashboard is not set up on this server.")
        status, data = await self.hermes.dash_call(method, path, payload, timeout=timeout, allow_redirects=False)
        if status in (401, 403):
            raise HTTPException(502, "Hermes rejected Atrium's dashboard authentication.")
        if status == 400 and isinstance(data, dict):
            raise HTTPException(400, _text(data.get("detail")) or "Hermes could not %s." % what)
        if status == 404:
            raise HTTPException(404, "Hermes does not know that skill.")
        if status != 200 or not isinstance(data, list if path == "/api/skills" else dict):
            raise HTTPException(502, "Hermes could not %s." % what)
        return data

    def forget(self):
        self.loaded = 0.0
        self.searches.clear()

    async def load(self) -> list[dict]:
        async with self.lock:
            if self.loaded and self.clock() - self.loaded < CATALOG_TTL:
                return self.official
            data = await self.call("GET", "/api/skills/hub/official")
            rows = [r for r in (skill_row(m, set()) for m in (data.get("skills") or [] if isinstance(data, dict) else [])) if r]
            installed = {r["identifier"] for r in rows if r["installed"]}
            featured = []
            try:                                       # the featured picks come from Hermes's skill index; without it, none
                src = await self.call("GET", "/api/skills/hub/sources", timeout=45)
                inst = src.get("installed") if isinstance(src.get("installed"), dict) else {}
                installed.update(inst)
                featured = [r for r in (skill_row(m, installed) for m in (src.get("featured") or [])[:SHELF]) if r]
            except HTTPException:
                pass
            self.installed_ids = installed
            self.official, self.featured, self.loaded = sorted(rows, key=lambda r: r["name"].lower()), featured, self.clock()
            return self.official

    async def hub_search(self, q: str) -> list[dict]:
        key = q.lower()
        hit = self.searches.get(key)
        if hit and self.clock() - hit[0] < SEARCH_TTL:
            self.searches.move_to_end(key)
            return hit[1]
        data = await self.call("GET", "/api/skills/hub/search?q=%s&limit=50" % quote(q, safe=""), timeout=45, what="search the skill hubs")
        inst = data.get("installed") if isinstance(data.get("installed"), dict) else {}
        self.installed_ids.update(inst)
        rows = [r for r in (skill_row(m, set(inst)) for m in data.get("results") or []) if r]
        self.searches[key] = (self.clock(), rows)
        while len(self.searches) > SEARCH_CACHE:
            self.searches.popitem(last=False)
        return rows


def _matches(row: dict, words: list[str]) -> bool:
    hay = " ".join([row["name"], row["description"], row["category"], " ".join(row["tags"])]).lower()
    return all(w in hay for w in words)


def skills_router(hermes, clock=time.time):
    router = APIRouter()
    skills = Skills(hermes, clock)
    router.skills = skills

    @router.get("/skills/discover")
    async def discover():
        rows = await skills.load()
        cats = {}
        for r in rows:
            cats.setdefault(r["category"], []).append(r)
        order = sorted(cats, key=lambda c: (-len(cats[c]), c))
        return {"total": len(rows), "installed": sum(1 for r in rows if r["installed"]), "featured": skills.featured,
                "categories": [{"id": c, "label": category_label(c), "count": len(cats[c])} for c in order],
                "shelves": [{"id": c, "label": category_label(c), "count": len(cats[c]), "items": cats[c][:SHELF]} for c in order]}

    @router.get("/skills")
    async def listing(q: str = Query("", max_length=200), category: str = Query("", max_length=60), source: str = Query("official", max_length=10),
                      offset: int = Query(0, ge=0, le=100000), limit: int = Query(30, ge=1, le=60)):
        q = q.strip()
        if source == "hub":
            if len(q) < 2:
                raise HTTPException(400, "Type at least two letters to search the hubs.")
            rows = await skills.hub_search(q)
        elif source == "official":
            words = q.lower().split()
            rows = [r for r in await skills.load() if (not category or r["category"] == category) and _matches(r, words)]
        else:
            raise HTTPException(400, "Unknown source.")
        return {"total": len(rows), "items": rows[offset:offset + limit]}

    @router.get("/skills/item")
    async def item(identifier: str = Query(..., max_length=256)):
        if not ident_ok(identifier):
            raise HTTPException(400, "That is not a skill identifier.")
        data = await skills.call("GET", "/api/skills/hub/preview?identifier=%s" % quote(identifier, safe=""), timeout=60, what="read the skill")
        official = {r["identifier"]: r for r in await skills.load()}
        row = skill_row(dict(data, identifier=data.get("identifier") or identifier), set()) or {}
        known = official.get(identifier)
        return dict(row, identifier=identifier, installed=identifier in skills.installed_ids or row.get("installed", False),
                    category=(known or row).get("category", "general"),
                    skill_md=clean_readme(data.get("skill_md") if isinstance(data.get("skill_md"), str) else ""),
                    files=[_text(f, 200) for f in (data.get("files") or [])[:200] if isinstance(f, str)])

    @router.get("/skills/installed")
    async def installed():
        data = await skills.call("GET", "/api/skills")
        checked = True
        try:
            ups = await skills.call("GET", "/api/skills/hub/updates", timeout=45)
            updates = {_text(u.get("name"), 128) for u in ups.get("updates") or [] if isinstance(u, dict)}
        except HTTPException:
            checked = False
            updates = set()
        rows = []
        for s in data if isinstance(data, list) else []:
            if isinstance(s, dict) and NAME_RE.match(str(s.get("name", ""))):
                rows.append({"name": s["name"], "description": _text(s.get("description"), 400), "category": _text(s.get("category"), 60),
                             "enabled": s.get("enabled") is not False, "locked": s.get("locked") is True,
                             "origin": s.get("provenance") if s.get("provenance") in ("hub", "bundled", "external", "agent") else "agent",
                             "used": s.get("usage") if isinstance(s.get("usage"), int) and not isinstance(s.get("usage"), bool) else 0,
                             "update": s["name"] in updates})
        rows.sort(key=lambda r: (r["origin"] != "hub", r["name"].lower()))
        return {"skills": rows, "checked": checked, "updates": sum(1 for r in rows if r["update"])}

    return router


def skills_manage_router(skills: Skills):
    router = APIRouter()

    def ident_of(body: dict) -> str:
        ident = body.get("identifier")
        if not isinstance(ident, str) or not ident_ok(ident):
            raise HTTPException(400, "That is not a skill identifier.")
        return ident

    def name_of(body: dict) -> str:
        name = body.get("name")
        if not isinstance(name, str) or not NAME_RE.fullmatch(name):
            raise HTTPException(400, "That is not a skill name.")
        return name

    def job(data) -> dict:
        name = data.get("name") if isinstance(data, dict) else None
        if not isinstance(name, str) or not JOB_RE.match(name):
            raise HTTPException(502, "Hermes did not start the job.")
        return {"ok": True, "job": name}

    @router.post("/skills/scan")
    async def scan(request: Request):
        ident = ident_of(await _json(request))
        r = await skills.call("GET", "/api/skills/hub/scan?identifier=%s" % quote(ident, safe=""), timeout=120, what="scan the skill")
        counts = r.get("severity_counts") if isinstance(r.get("severity_counts"), dict) else {}
        return {"verdict": _text(r.get("verdict"), 20) or "unknown", "policy": r.get("policy") if r.get("policy") in ("allow", "ask", "block") else "block",
                "reason": _text(r.get("policy_reason")), "summary": _text(r.get("summary")),
                "counts": {k: counts.get(k) if isinstance(counts.get(k), int) else 0 for k in ("critical", "high", "medium", "low")},
                "findings": [{k: (f.get(k) if k == "line" and isinstance(f.get(k), int) else _text(f.get(k))) for k in ("severity", "category", "file", "line", "description")}
                             for f in (r.get("findings") or [])[:50] if isinstance(f, dict)]}

    @router.post("/skills/install")
    async def install(request: Request):
        ident = ident_of(await _json(request))
        return job(await skills.call("POST", "/api/skills/hub/install", {"identifier": ident}, what="start the install"))

    @router.post("/skills/uninstall")
    async def uninstall(request: Request):
        name = name_of(await _json(request))
        return job(await skills.call("POST", "/api/skills/hub/uninstall", {"name": name}, what="start removing it"))

    @router.post("/skills/update-all")
    async def update_all():
        return job(await skills.call("POST", "/api/skills/hub/update", {}, what="start the update"))

    @router.put("/skills/lock")
    async def lock(request: Request):
        body = await _json(request)
        if "locked" not in body:
            raise HTTPException(400, "Missing locked flag.")
        name, locked = name_of(body), _flag(body, "locked")
        await skills.call("PUT", "/api/skills/lock", {"name": name, "locked": locked}, what="change the skill lock")
        return {"ok": True, "name": name, "locked": locked}

    @router.put("/skills/enabled")
    async def enabled(request: Request):
        body = await _json(request)
        if "enabled" not in body:
            raise HTTPException(400, "Missing enabled flag.")
        name, on = name_of(body), _flag(body, "enabled")
        await skills.call("PUT", "/api/skills/toggle", {"name": name, "enabled": on}, what="turn it on" if on else "turn it off")
        return {"ok": True, "name": name, "enabled": on}

    @router.get("/skills/job/{name}")
    async def job_status(name: str):
        if not JOB_RE.match(name):
            raise HTTPException(404, "Unknown job.")
        r = await skills.call("GET", "/api/actions/%s/status?lines=40" % name, what="read the job")
        running = r.get("running") is True
        code = r.get("exit_code") if isinstance(r.get("exit_code"), int) and not isinstance(r.get("exit_code"), bool) else None
        if not running:
            skills.forget()                           # what is installed has changed: read the catalog again
        lines = [_text(ANSI_RE.sub("", x), 300) for x in (r.get("lines") or []) if isinstance(x, str)]
        return {"running": running, "exit_code": code, "lines": [x for x in lines if x][-20:]}

    return router
