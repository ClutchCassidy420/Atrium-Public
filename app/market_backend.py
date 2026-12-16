"""The Market: the Hermes catalog and the complete installed agent plugin inventory.

Where the data comes from
  * Hermes's own catalog route, GET /api/dashboard/plugins/catalog (the dashboard token), is the source of truth: every curated plugin
    with its tier, pinned commit and whether it is installed, enabled or has an update. It is about 12 MB, so it is read at most every
    CATALOG_TTL seconds, kept here, and the pages get only pages, shelves and single items from it.
  * The public feed Hermes Desktop reads (FEED_URL) adds what the dashboard route leaves out: the weekly featured picks, GitHub stars,
    dates and the readme address. It is optional: when it cannot be reached the Market still works, without stars or a featured slider.

Images and readmes come from the catalog's own addresses only (an item's name and a slot, never an address from the page), from a
short list of hosts, never as SVG, with size caps. The readme is cleaned before it is sent: no HTML, no images, no visual code blocks.

Routes (everyone signed in may browse; changing what is installed is owner-only):
  GET /plugins/discover                     featured picks, the Official and Verified shelves, one shelf per category
  GET /plugins?q=&tier=&category=&installed=&updates=&sort=&offset=&limit=     a page of matching plugins
  GET /plugins/item/{name}                  everything about one plugin
  GET /plugins/item/{name}/readme           its readme, cleaned
  GET /plugins/image/{name}/{slot}          its banner ("banner") or a screenshot ("0" to "9"), proxied
"""
from __future__ import annotations

import asyncio
import json
import re
import time
from collections import OrderedDict
from urllib.parse import urljoin, urlsplit

from fastapi import APIRouter, HTTPException, Query, Request, Response

import httpkit
import plugin_settings

FEED_URL = "https://nousresearch.github.io/hermes-agent/docs/api/plugins.json"      # the docs site address redirects here
CATALOG_TTL = 600
FEED_TTL = 3600
FAILED_RETRY = 60                       # after a failed read, wait this long before asking again
TIERS = ("official", "verified", "community")
CATEGORIES = {                          # Hermes's own names and order (apps/shared/src/catalog-browse.ts)
    "desktop": ("Desktop", "Panes, tabs and views for Hermes Desktop"),
    "memory": ("Memory", "Memory providers and context engines"),
    "platform": ("Platforms", "Messaging and channel adapters"),
    "web": ("Web & Browser", "Search backends, extraction and browser control"),
    "tools": ("Tools", "New tools the agent can call"),
    "voice": ("Voice", "Speech, TTS and realtime audio"),
    "automation": ("Automation", "Hooks, wake triggers and session automation"),
    "models": ("Models", "Model and inference providers"),
    "general": ("General", "Plugins that span several areas"),
}
SORTS = ("relevance", "stars", "newest", "updated", "name")
NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$")
IMAGE_HOSTS = {"raw.githubusercontent.com", "gist.githubusercontent.com", "github.com", "user-images.githubusercontent.com",
               "private-user-images.githubusercontent.com", "objects.githubusercontent.com"}
README_HOSTS = {"raw.githubusercontent.com", "gitlab.com"}
IMAGE_TYPES = {"image/png", "image/jpeg", "image/webp", "image/gif"}
MAX_IMAGE = 5 * 1024 * 1024
MAX_README = 256 * 1024
MAX_CATALOG = 64 * 1024 * 1024
IMAGE_CACHE = 64
SHELF = 12                              # cards a shelf sends at first
TIER_SHELF = 16
MIN_SHELF = 3                           # a smaller category folds into "More to explore"
WEEK = 7 * 24 * 3600


def _text(value, limit: int) -> str:
    if not isinstance(value, str):
        return ""
    value = "".join(c for c in value if c >= " " or c in "\n\t").strip()
    return value[:limit]


def _https(value) -> str:
    """A link the page may show: https only, no user name or password, no odd characters."""
    if not isinstance(value, str) or len(value) > 2048:
        return ""
    try:
        url = urlsplit(value)
    except ValueError:
        return ""
    if url.scheme != "https" or not url.hostname or url.username or url.password or any(c <= " " or c in "\"'<>\\" for c in value):
        return ""
    return value


def _strings(value, count: int, limit: int) -> list[str]:
    return [_text(x, limit) for x in value[:count] if isinstance(x, str) and _text(x, limit)] if isinstance(value, list) else []


def _stamp(value) -> str:
    return _text(value, 40) if isinstance(value, str) and re.match(r"^\d{4}-\d\d-\d\d", value) else ""


def _shots(value) -> list[str]:
    out = []
    for shot in value if isinstance(value, list) else []:
        url = shot if isinstance(shot, str) else shot.get("url") if isinstance(shot, dict) else ""
        url = _https(url)
        if url and len(out) < 10:
            out.append(url)
    return out


def row_from(entry: dict, feed: dict) -> dict | None:
    """One plugin as the Market keeps it, or None when the entry has no usable name."""
    name = entry.get("name")
    if not isinstance(name, str) or not NAME_RE.match(name):
        return None
    extra = feed.get(name) or {}
    tier = entry.get("tier") if entry.get("tier") in TIERS else "community"
    category = entry.get("category") if entry.get("category") in CATEGORIES else "general"
    caps = entry.get("capabilities") if isinstance(entry.get("capabilities"), dict) else {}
    stars = extra.get("stars")
    featured = extra.get("featured")
    image = _https(entry.get("image")) or _https(extra.get("image"))
    shots = _shots(entry.get("screenshots")) or _shots(extra.get("screenshots"))
    sha = entry.get("sha") if isinstance(entry.get("sha"), str) and re.fullmatch(r"[0-9a-f]{7,64}", entry.get("sha")) else ""
    installed_sha = entry.get("installed_sha") if isinstance(entry.get("installed_sha"), str) and re.fullmatch(r"[0-9a-f]{7,64}", entry["installed_sha"]) else ""
    readme = _https(extra.get("readmeUrl"))
    return {
        "name": name,
        "title": _text(entry.get("title"), 120) or name,
        "description": _text(entry.get("description"), 600),
        "maintainer": _text(entry.get("maintainer"), 120),
        "tier": tier,
        "category": category,
        "version": _text(entry.get("version"), 40),
        "repo": _https(entry.get("repo")),
        "docs_url": _https(entry.get("docs_url")),
        "sha": sha,
        "sha_short": sha[:7],
        "subdir": _text(entry.get("subdir"), 200),
        "requires_hermes": _text(entry.get("requires_hermes"), 40),
        "platforms": _strings(entry.get("platforms"), 6, 20),
        "tools": _strings(caps.get("provides_tools"), 40, 80),
        "hooks": _strings(caps.get("provides_hooks"), 40, 80),
        "middleware": _strings(caps.get("provides_middleware"), 20, 80),
        "requires_env": _strings(caps.get("requires_env"), 20, 80),
        "known_issues": _strings(entry.get("known_issues"), 10, 400),
        "installed": entry.get("installed") is True,
        "installed_sha": installed_sha[:7],
        "update_available": entry.get("update_available") is True,
        "status": entry.get("runtime_status") if entry.get("runtime_status") in ("enabled", "disabled", "inactive") else "",
        "default": entry.get("default") is True,
        "featured": featured if isinstance(featured, int) and not isinstance(featured, bool) and 0 < featured < 1000 else 0,
        "stars": stars if isinstance(stars, int) and not isinstance(stars, bool) and stars >= 0 else None,
        "added_at": _stamp(extra.get("addedAt")),
        "updated_at": _stamp(extra.get("updatedAt")),
        "_image": image,
        "_shots": shots,
        "_readme": readme,
    }


def card(row: dict) -> dict:
    """What a card or a list row needs: no long text, no addresses the page could misuse."""
    return {k: row[k] for k in ("name", "title", "maintainer", "tier", "category", "version", "installed", "update_available", "status",
                                 "featured", "stars", "added_at", "updated_at")} | {
        "description": row["description"][:220], "image": bool(row["_image"])}


def item(row: dict) -> dict:
    out = {k: v for k, v in row.items() if not k.startswith("_")}
    out["image"] = bool(row["_image"])
    out["screenshots"] = len(row["_shots"])
    out["readme"] = bool(row["_readme"])
    return out


def _by_stars(rows: list[dict]) -> list[dict]:
    return sorted(rows, key=lambda r: (-(r["stars"] if r["stars"] is not None else -1), r["name"]))


def featured_picks(rows: list[dict], now: float) -> list[dict]:
    """Hermes Desktop's hero picks (apps/shared/src/catalog-featured.ts): the curated ranks rotated weekly; with none, the newest
    pictured official plugin of the last 30 days, else the official one with a picture and the most stars."""
    curated = sorted((r for r in rows if r["featured"]), key=lambda r: r["featured"])
    if curated:
        start = int(now // WEEK) % len(curated)
        return curated[start:] + curated[:start]
    official = [r for r in rows if r["tier"] == "official"]
    month = time.strftime("%Y-%m-%d", time.gmtime(max(0.0, now - 30 * 86400)))
    fresh = sorted((r for r in official if r["_image"] and r["added_at"] >= month), key=lambda r: r["added_at"], reverse=True)
    if fresh:
        return fresh[:1]
    official.sort(key=lambda r: (not r["_image"], -(r["stars"] or 0), r["name"]))
    return official[:1]


def discover(rows: list[dict], now: float) -> dict:
    picks = featured_picks(rows, now)
    taken = {r["name"] for r in picks}
    rest = [r for r in rows if r["name"] not in taken]
    tiers = []
    for tier in ("official", "verified"):
        items = _by_stars([r for r in rest if r["tier"] == tier])
        if items:
            tiers.append({"tier": tier, "count": len(items), "items": [card(r) for r in items[:TIER_SHELF]]})
    community = [r for r in rest if r["tier"] == "community"]
    shelves, loose = [], []
    for key, (label, blurb) in CATEGORIES.items():
        items = _by_stars([r for r in community if r["category"] == key])
        if len(items) >= MIN_SHELF:
            shelves.append({"category": key, "label": label, "blurb": blurb, "count": len(items), "top": items[0]["stars"] or -1,
                            "items": [card(r) for r in items[:SHELF]]})
        else:
            loose.extend(items)
    shelves.sort(key=lambda s: -s.pop("top"))
    return {"featured": [card(r) | {"description": r["description"]} for r in picks[:8]], "tiers": tiers, "shelves": shelves,
            "more": [card(r) for r in _by_stars(loose)[:SHELF]], "more_count": len(loose)}


def search(rows: list[dict], q: str, tiers: list[str], categories: list[str], installed: bool, updates: bool, sort: str) -> list[dict]:
    words = [w for w in q.lower().split() if w][:8]
    out = []
    for r in rows:
        if tiers and r["tier"] not in tiers or categories and r["category"] not in categories:
            continue
        if installed and not r["installed"] or updates and not r["update_available"]:
            continue
        score = 0
        if words:
            name, title, hay = r["name"].lower(), r["title"].lower(), " ".join((r["description"], r["maintainer"])).lower()
            for w in words:
                part = 100 if w == name else 50 if name.startswith(w) else 30 if w in name or w in title else 10 if w in hay else 0
                if not part:
                    break
                score += part
            else:
                out.append((score, r))
            continue
        out.append((0, r))
    if sort == "relevance" and words:
        out.sort(key=lambda p: (-p[0], -(p[1]["stars"] or 0), p[1]["name"]))
    elif sort in ("newest", "updated"):
        field = "added_at" if sort == "newest" else "updated_at"
        out.sort(key=lambda p: p[1]["name"])
        out.sort(key=lambda p: p[1][field], reverse=True)
    elif sort == "name":
        out.sort(key=lambda p: (p[1]["title"].lower(), p[1]["name"]))
    else:
        out.sort(key=lambda p: (-(p[1]["stars"] if p[1]["stars"] is not None else -1), p[1]["name"]))
    return [r for _, r in out]


_BLOCK_HTML = re.compile(r"<(script|style|iframe|object|svg)\b.*?</\1\s*>", re.I | re.S)


def clean_readme(text: str) -> str:
    """Plain markdown for the page's own renderer: no HTML, no images, no code blocks that would be drawn as a visual."""
    text = text.replace("\r\n", "\n")[:MAX_README]
    text = re.sub(r"<!--.*?-->", "", text, flags=re.S)
    text = _BLOCK_HTML.sub("", text)
    text = re.sub(r"!\[[^\]]*\]\([^)]*\)", "", text)                      # images
    text = re.sub(r"\[!\[[^\]]*\]\([^)]*\)\]\([^)]*\)", "", text)           # linked badges
    text = re.sub(r"</?[A-Za-z][^<>\n]{0,800}>", "", text)                   # every other tag; its text stays
    text = re.sub(r"^(\s*)(```|~~~)[^\n]*$", r"\1\2", text, flags=re.M)       # no language: nothing is drawn as a visual
    text = re.sub(r"\n{3,}", "\n\n", text)
    return text.strip()


class Market:
    def __init__(self, hermes):
        self.hermes = hermes
        self.inventory = None
        self.inventory_until = 0.0
        self.inventory_lock = asyncio.Lock()
        self.rows: list[dict] = []
        self.by_name: dict[str, dict] = {}
        self.generated_at = ""
        self.loaded = 0.0
        self.failed = 0.0
        self.feed: dict[str, dict] = {}
        self.feed_loaded = 0.0
        self.feed_failed = 0.0
        self.lock = asyncio.Lock()
        self.images: "OrderedDict[tuple, tuple[str, bytes]]" = OrderedDict()
        self.readmes: "OrderedDict[str, str]" = OrderedDict()

    async def _read_feed(self, now: float) -> None:
        if now - self.feed_loaded < FEED_TTL or now - self.feed_failed < FAILED_RETRY:
            return
        try:
            response = await httpkit.shared(follow_redirects=False).get(FEED_URL, timeout=20)
            data = response.json() if response.status_code == 200 else None
        except Exception:                                  # a feed that is down or malformed must never stop the Market
            data = None
        if not isinstance(data, list):
            self.feed_failed = now
            return
        self.feed = {e["name"]: e for e in data if isinstance(e, dict) and isinstance(e.get("name"), str)}
        self.feed_loaded = now

    async def load(self) -> list[dict]:
        now = time.time()
        if self.rows and now - self.loaded < CATALOG_TTL:
            return self.rows
        async with self.lock:
            now = time.time()
            if self.rows and now - self.loaded < CATALOG_TTL:
                return self.rows
            if not self.hermes.dash_base or not self.hermes.dash_token:
                raise HTTPException(503, "Configure Atrium's Hermes dashboard connection to browse the Market.")
            if now - self.failed < FAILED_RETRY and self.rows:
                return self.rows
            await self._read_feed(now)
            status, data = await self.read_catalog()
            entries = data.get("entries") if status == 200 and isinstance(data, dict) else None
            if not isinstance(entries, list):
                self.failed = now
                if self.rows:
                    return self.rows                       # keep showing the last good catalog
                if status in (401, 403):
                    raise HTTPException(502, "Hermes rejected Atrium's dashboard authentication.")
                raise HTTPException(502, "Hermes could not list its plugin catalog.")
            rows = [r for r in (row_from(e, self.feed) for e in entries if isinstance(e, dict)) if r]
            self.rows, self.by_name = rows, {r["name"]: r for r in rows}
            self.generated_at = _stamp(data.get("generated_at"))
            self.loaded, self.failed = now, 0.0
            return rows

    async def installed(self, catalog):
        # The catalog only knows its own pins. The agent inventory also includes bundled and local plugins.
        async with self.inventory_lock:
            if time.monotonic() >= self.inventory_until:
                try:
                    self.inventory = list(plugin_settings.summaries(await plugin_settings.installed_plugins(self.hermes)))
                except HTTPException:
                    self.inventory = None
                self.inventory_until = time.monotonic() + (30 if self.inventory is not None else 5)
        matches = {r["name"]: r for r in catalog if r["installed"]}
        if self.inventory is None:
            return list(matches.values())
        # Resolve explicit pins and keys before attempting any short-name matches.
        linked = {}
        for attr in ("catalog", "key", "name"):
            for plugin in self.inventory:
                alias = plugin[attr]
                if attr == "name" and plugin["title"] != alias:
                    continue  # ambiguous display name
                if plugin["id"] not in linked and alias in matches:
                    linked[plugin["id"]] = matches.pop(alias)
        rows = []
        for plugin in self.inventory:
            if plugin["id"] in linked:
                row = dict(linked[plugin["id"]])
            else:
                row = row_from({"name": plugin["id"], "title": plugin["title"], "installed": True,
                                "description": plugin["description"], "version": plugin["version"]}, {})
                # A reserved prefix keeps these read-only details outside catalog management routes.
                row.update(name="~" + plugin["id"], tier=plugin["source"], maintainer=plugin["key"],
                           status=plugin["status"], inventory_only=True)
            if plugin["has_settings"]:
                row["settings_id"] = plugin["id"]
            rows.append(row)
        return rows

    async def read_catalog(self) -> tuple[int, object]:
        """Hermes's catalog route. It is bigger than the shared Hermes client reads (8 MB), so it is streamed here, up to MAX_CATALOG."""
        try:
            client = httpkit.shared(follow_redirects=False)
            async with client.stream("GET", self.hermes.dash_base + "/api/dashboard/plugins/catalog", timeout=90,
                                     headers={"X-Hermes-Session-Token": self.hermes.dash_token}) as response:
                if response.status_code != 200:
                    return response.status_code, None
                body = bytearray()
                async for chunk in response.aiter_bytes():
                    body.extend(chunk)
                    if len(body) > MAX_CATALOG:
                        return 0, None
            return 200, await asyncio.to_thread(json.loads, bytes(body))
        except Exception:                                  # Hermes down, a timeout or bad JSON
            return 0, None

    async def get(self, name: str) -> dict:
        if not NAME_RE.match(name):
            raise HTTPException(404, "No such plugin.")
        await self.load()
        row = self.by_name.get(name)
        if row is None:
            raise HTTPException(404, "No such plugin.")
        return row

    async def fetch(self, url: str, hosts: set, limit: int) -> tuple[str, bytes] | None:
        """GET a catalog address, following up to three redirects that stay on the allowed hosts. None when it is not there or too big."""
        client = httpkit.shared(follow_redirects=False)
        for _ in range(4):
            if urlsplit(url).hostname not in hosts or not _https(url):
                return None
            try:
                async with client.stream("GET", url, timeout=20) as response:
                    if response.status_code in (301, 302, 303, 307, 308):
                        url = urljoin(url, response.headers.get("location", ""))
                        continue
                    if response.status_code != 200:
                        return None
                    kind = response.headers.get("content-type", "").split(";")[0].strip().lower()
                    body = bytearray()
                    async for chunk in response.aiter_bytes():
                        body.extend(chunk)
                        if len(body) > limit:
                            return None
                    return kind, bytes(body)
            except Exception:                          # network trouble: treat as missing
                return None
        return None

    async def image(self, name: str, slot: str) -> tuple[str, bytes]:
        row = await self.get(name)
        if slot == "banner":
            url = row["_image"]
        elif slot.isdigit() and len(slot) == 1 and int(slot) < len(row["_shots"]):
            url = row["_shots"][int(slot)]
        else:
            url = ""
        key = (name, slot, url)
        if key in self.images:
            self.images.move_to_end(key)
            return self.images[key]
        got = await self.fetch(url, IMAGE_HOSTS, MAX_IMAGE) if url else None
        if not got or got[0] not in IMAGE_TYPES:
            raise HTTPException(404, "No picture.")
        self.images[key] = got
        while len(self.images) > IMAGE_CACHE:
            self.images.popitem(last=False)
        return got

    async def readme(self, name: str) -> str:
        row = await self.get(name)
        url = row["_readme"]
        if not url:
            raise HTTPException(404, "This plugin has no readme.")
        if url in self.readmes:
            return self.readmes[url]
        got = await self.fetch(url, README_HOSTS, MAX_README * 2)
        if not got or not (got[0].startswith("text/") or got[0] in ("", "application/octet-stream")):
            raise HTTPException(502, "The readme could not be read right now.")
        text = clean_readme(got[1].decode("utf-8", "replace"))
        self.readmes[url] = text
        while len(self.readmes) > 64:
            self.readmes.popitem(last=False)
        return text


def _list(value: str, allowed) -> list[str]:
    parts = [p for p in value.split(",") if p][:12]
    if any(p not in allowed for p in parts):
        raise HTTPException(400, "Unknown filter.")
    return parts


def market_router(hermes, clock=time.time):
    router = APIRouter()
    market = Market(hermes)
    router.market = market                              # for tests

    @router.get("/plugins/discover")
    async def plugins_discover(request: Request):
        rows = await market.load()
        installed = await market.installed(rows)
        return discover(rows, clock()) | {"addons": request.app.state.addons.status(), "total": len(rows), "generated_at": market.generated_at, "feed": bool(market.feed),
                                           "installed": len(installed), "inventory_available": market.inventory is not None, "updates": sum(1 for r in rows if r["update_available"]),
                                           "categories": [{"id": k, "label": v[0], "blurb": v[1]} for k, v in CATEGORIES.items()]}

    @router.get("/plugins")
    async def plugins_list(q: str = Query("", max_length=200), tier: str = Query("", max_length=100),
                           category: str = Query("", max_length=200), installed: bool = False, updates: bool = False,
                           sort: str = "", offset: int = Query(0, ge=0, le=100000), limit: int = Query(30, ge=1, le=60)):
        if sort and sort not in SORTS:
            raise HTTPException(400, "Unknown sort.")
        if installed:
            try:
                catalog = await market.load()
            except HTTPException:
                catalog = []
            rows = await market.installed(catalog)
            if market.inventory is None and not catalog:
                raise HTTPException(502, "Could not load installed plugins.")
        else:
            rows = await market.load()
            if q.strip():
                rows = rows + [r for r in await market.installed(rows) if r.get("inventory_only")]
        found = search(rows, q, _list(tier, TIERS), _list(category, CATEGORIES), installed, updates, sort or ("relevance" if q.strip() else "stars"))
        return {"total": len(found), "offset": offset, "items": [card(r) for r in found[offset:offset + limit]]}

    @router.get("/plugins/item/{name}")
    async def plugins_item(name: str):
        if name.startswith("~"):
            # A direct detail link can load before catalog discovery finishes.
            for row in await market.installed([]):
                if row["name"] == name:
                    return item(row)
            raise HTTPException(404, "That plugin is no longer installed.")
        row = await market.get(name)
        if row["installed"]:
            row = next((r for r in await market.installed(market.rows) if r["name"] == name), row)
        return item(row)

    @router.get("/plugins/item/{name}/readme")
    async def plugins_readme(name: str):
        return {"text": await market.readme(name)}

    @router.get("/plugins/image/{name}/{slot}")
    async def plugins_image(name: str, slot: str):
        kind, body = await market.image(name, slot)
        return Response(body, media_type=kind, headers={"Cache-Control": "private, max-age=86400", "X-Content-Type-Options": "nosniff",
                                                         "Content-Security-Policy": "default-src 'none'; sandbox"})

    return router
