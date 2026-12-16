"""The Market, part two: installing and managing plugins (owner-only). Browsing is in market_backend.py.

Everything goes through Hermes's own machinery, so the Market does what Hermes Desktop does:
  * check     the websocket call plugins.manage "inspect" clones the plugin at its pinned commit and reports what it ships (the agent
              half, the desktop half) and any warning. Nothing is installed or run.
  * install   POST /api/dashboard/agent-plugins/install with the catalog name: Hermes resolves the repository and the pinned commit
              itself (the kill list applies, there is no way around it), scans the code, installs and turns it on. The commit the check
              read is sent along, so a catalog that was re-pinned in between is refused rather than installed unread.
  * on, off, update, remove, update all, automatic updates: the matching /api/dashboard/agent-plugins routes. An update that would
              give the plugin more than it had, or whose scan found something, changes nothing and comes back for the owner to decide.
  * keys      a key the plugin needs is saved with PUT /api/env, Hermes's own key store. Only keys the plugin's manifest names, and the
              value is never sent back.

Routes (under /api/plugins/atrium-market, owner-only, same-origin writes):
  POST   /plugins/item/{name}/check          what Hermes read at the pin
  POST   /plugins/item/{name}/install        {"inspected_sha": "..."}
  POST   /plugins/item/{name}/enabled        {"enabled": true|false}
  POST   /plugins/item/{name}/update         {"accept_capabilities": bool, "force": bool}
  DELETE /plugins/item/{name}
  POST   /plugins/item/{name}/key            {"key": "...", "value": "..."}
  POST   /plugins/update-all
  GET    /plugins/auto-update                PUT {"enabled": bool}
"""
from __future__ import annotations

import asyncio
import itertools
import json
import re
from urllib.parse import quote

from fastapi import APIRouter, HTTPException, Request

SHA_RE = re.compile(r"^[0-9a-f]{40}$")
KEY_RE = re.compile(r"^[A-Z][A-Z0-9_]{0,99}$")
MAX_VALUE = 8192
INSTALL_TIMEOUT = 600           # a clone, the scan and the Python dependencies can take minutes
_ids = itertools.count(1)


def _text(value, limit=400) -> str:
    return "".join(c for c in value if c >= " " or c == "\n")[:limit] if isinstance(value, str) else ""


async def ws_call(hermes, method: str, params: dict, timeout: float = 120) -> dict:
    """One JSON-RPC call over Hermes's dashboard websocket (/api/ws, the dashboard token). Returns the result, or raises 502 with a
    plain message. Event frames that arrive first are skipped."""
    from websockets.asyncio.client import connect
    url = hermes.dash_base.replace("http://", "ws://", 1).replace("https://", "wss://", 1) + "/api/ws?token=" + quote(hermes.dash_token, safe="")
    rid = next(_ids)

    async def run():
        async with connect(url, open_timeout=15, max_size=2 ** 24) as ws:
            await ws.send(json.dumps({"jsonrpc": "2.0", "id": rid, "method": method, "params": params}))
            for _ in range(500):
                message = json.loads(await ws.recv())
                if isinstance(message, dict) and message.get("id") == rid:
                    return message
        return None

    try:
        message = await asyncio.wait_for(run(), timeout)
    except Exception:                                  # refused, closed, timed out or not JSON
        raise HTTPException(502, "Hermes could not be reached to check the plugin.") from None
    if not isinstance(message, dict):
        raise HTTPException(502, "Hermes did not answer.")
    if "error" in message:
        error = message["error"] if isinstance(message["error"], dict) else {}
        raise HTTPException(400, _text(error.get("message")) or "Hermes refused.")
    return message.get("result") if isinstance(message.get("result"), dict) else {}


async def _json(request: Request, limit: int = 16384) -> dict:
    if request.headers.get("content-type", "").split(";")[0].strip() != "application/json":
        raise HTTPException(415, "Send JSON.")
    raw = await request.body()
    if len(raw) > limit:
        raise HTTPException(413, "Too large.")
    try:
        body = json.loads(raw or b"{}")
    except ValueError:
        raise HTTPException(400, "Send JSON.") from None
    if not isinstance(body, dict):
        raise HTTPException(400, "Send a JSON object.")
    return body


def _flag(body: dict, key: str) -> bool:
    value = body.get(key, False)
    if not isinstance(value, bool):
        raise HTTPException(400, "%s must be true or false." % key)
    return value


def _findings(value) -> list[dict]:
    out = []
    for f in value[:50] if isinstance(value, list) else []:
        if isinstance(f, dict):
            out.append({k: _text(f.get(k), 300) if not isinstance(f.get(k), int) else f.get(k)
                        for k in ("severity", "category", "file", "line", "description")})
    return out


def validate_secret(value):
    if not isinstance(value, str) or not value.strip() or len(value) > MAX_VALUE or any(c < " " or c == chr(127) for c in value):
        raise HTTPException(400, "Paste the key as one line.")


async def store_secret(hermes, key, value):
    status, _ = await hermes.dash_call("PUT", "/api/env", {"key": key, "value": value.strip()}, timeout=30, allow_redirects=False)
    if status != 200:
        raise HTTPException(502, "Hermes did not save the key.")


def manage_router(hermes, market):
    router = APIRouter()

    def forget():
        market.inventory_until = 0.0
        market.loaded = 0.0                           # the next listing reads Hermes's catalog again

    async def installed_row(name: str) -> dict:
        row = await market.get(name)
        if not row["installed"]:
            raise HTTPException(409, "That plugin is not installed.")
        return row

    async def call(method: str, path: str, payload=None, *, timeout: float = 120, what: str = "do that"):
        status, data = await hermes.dash_call(method, path, payload, timeout=timeout, allow_redirects=False)
        if status in (401, 403):
            raise HTTPException(502, "Hermes rejected Atrium's dashboard authentication.")
        if status == 400 and isinstance(data, dict):
            raise HTTPException(400, _text(data.get("detail")) or "Hermes could not %s." % what)
        if status != 200 or not isinstance(data, dict):
            raise HTTPException(502, "Hermes could not %s." % what)
        return data

    @router.post("/plugins/item/{name}/check")
    async def check(name: str):
        await market.get(name)
        r = await ws_call(hermes, "plugins.manage", {"action": "inspect", "catalog_name": name})
        sha = r.get("sha") if isinstance(r.get("sha"), str) and SHA_RE.match(r.get("sha")) else ""
        return {"ok": r.get("ok") is True and bool(sha), "agent": r.get("agent") is True, "desktop": r.get("desktop") is True, "sha": sha,
                "warnings": [_text(w) for w in r.get("warnings") or [] if isinstance(w, str)][:10], "insecure": r.get("insecure") is True,
                "error": _text(r.get("error"))}

    @router.post("/plugins/item/{name}/install")
    async def install(name: str, request: Request):
        row = await market.get(name)
        body = await _json(request)
        sha = body.get("inspected_sha", "")
        if not isinstance(sha, str) or not SHA_RE.match(sha):
            raise HTTPException(400, "Check the plugin first.")
        if row["installed"]:
            raise HTTPException(409, "That plugin is already installed.")
        r = await call("POST", "/api/dashboard/agent-plugins/install",
                       {"identifier": "", "catalog_name": name, "enable": True, "inspected_sha": sha}, timeout=INSTALL_TIMEOUT, what="install it")
        forget()
        return {"ok": r.get("ok") is True, "plugin": _text(r.get("plugin_name"), 128), "enabled": r.get("enabled") is True,
                "missing_env": [k for k in r.get("missing_env") or [] if isinstance(k, str) and KEY_RE.match(k)][:20],
                "warnings": [_text(w) for w in r.get("warnings") or [] if isinstance(w, str)][:10],
                "restart_required": r.get("restart_required") is True}

    @router.post("/plugins/item/{name}/enabled")
    async def enabled(name: str, request: Request):
        await installed_row(name)
        on = _flag(await _json(request), "enabled")
        await call("POST", "/api/dashboard/agent-plugins/%s/%s" % (quote(name, safe=""), "enable" if on else "disable"),
                   what="turn it on" if on else "turn it off")
        forget()
        return {"ok": True, "enabled": on}

    @router.post("/plugins/item/{name}/update")
    async def update(name: str, request: Request):
        await installed_row(name)
        body = await _json(request)
        payload = {"accept_capabilities": _flag(body, "accept_capabilities"), "force": _flag(body, "force")}
        r = await call("POST", "/api/dashboard/agent-plugins/%s/update" % quote(name, safe=""), payload, timeout=INSTALL_TIMEOUT, what="update it")
        if r.get("consent_required"):                 # the new pin would give the plugin more than it has: nothing changed yet
            return {"ok": False, "consent_required": True, "changes": [_text(x) for x in r.get("delta_lines") or [] if isinstance(x, str)][:30]}
        if r.get("scan_blocked"):                     # the scan found something: nothing changed; a caution verdict may be accepted
            verdict = r.get("scan_verdict") if r.get("scan_verdict") in ("caution", "dangerous") else "dangerous"
            return {"ok": False, "scan_blocked": True, "verdict": verdict, "findings": _findings(r.get("scan_findings"))}
        forget()
        return {"ok": True, "unchanged": r.get("unchanged") is True, "restart_required": r.get("restart_required") is True,
                "warnings": [_text(w) for w in r.get("warnings") or [] if isinstance(w, str)][:10]}

    @router.delete("/plugins/item/{name}")
    async def remove(name: str):
        await installed_row(name)
        await call("DELETE", "/api/dashboard/agent-plugins/%s" % quote(name, safe=""), what="remove it")
        forget()
        return {"ok": True}

    @router.post("/plugins/item/{name}/key")
    async def key(name: str, request: Request):
        row = await market.get(name)
        body = await _json(request)
        k, value = body.get("key"), body.get("value")
        if not isinstance(k, str) or k not in row["requires_env"] or not KEY_RE.match(k):
            raise HTTPException(400, "This plugin does not use that key.")
        validate_secret(value)
        await store_secret(hermes, k, value)
        return {"ok": True, "key": k}

    @router.post("/plugins/update-all")
    async def update_all():
        r = await call("POST", "/api/dashboard/agent-plugins/update-all", timeout=INSTALL_TIMEOUT, what="update the plugins")
        forget()
        results = []
        for x in r.get("results") or []:
            if isinstance(x, dict):
                results.append({"name": _text(x.get("name"), 128), "status": _text(x.get("status"), 40), "detail": _text(x.get("detail"))})
        skipped = [{"name": _text(x.get("name"), 128), "reason": _text(x.get("reason"))} for x in r.get("skipped") or [] if isinstance(x, dict)]
        return {"results": results[:200], "skipped": skipped[:200]}

    @router.get("/plugins/auto-update")
    async def auto_update():
        r = await call("GET", "/api/dashboard/plugins/auto-update", what="read the automatic updates setting")
        hours = r.get("check_hours")
        return {"enabled": r.get("auto_apply") is True, "check_hours": hours if isinstance(hours, (int, float)) and not isinstance(hours, bool) else None}

    @router.put("/plugins/auto-update")
    async def set_auto_update(request: Request):
        on = _flag(await _json(request), "enabled")
        r = await call("PUT", "/api/dashboard/plugins/auto-update", {"enabled": on}, what="change automatic updates")
        return {"enabled": r.get("auto_apply") is True if "auto_apply" in r else on}

    return router
