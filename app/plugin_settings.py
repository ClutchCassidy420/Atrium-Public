"""Installed agent plugins and their owner-only, manifest-declared settings."""
from __future__ import annotations

import hashlib
import math
from collections import Counter

from fastapi import APIRouter, Depends, HTTPException, Request

from guards import OWNERS_ONLY

import market_manage as manage


def plugin_id(key: str) -> str:
    # Keys may include slashes and names need not be unique. Use a stable URL segment.
    return hashlib.sha256(key.encode()).hexdigest()[:24]


async def installed_plugins(hermes) -> list[dict]:
    if not hermes.dash_base or not hermes.dash_token:
        raise HTTPException(503, "The Hermes dashboard is not configured.")
    try:
        result = await manage.ws_call(hermes, "plugins.manage", {"action": "list"}, timeout=20)
    except HTTPException:
        raise HTTPException(502, "Could not load installed plugins from Hermes.") from None
    rows = result.get("plugins")
    if not isinstance(rows, list):
        raise HTTPException(502, "Hermes did not return an installed plugin list.")
    plugins = {}
    for row in rows:
        if not isinstance(row, dict):
            continue
        key = row.get("key")
        if not isinstance(key, str) or not key.strip() or key != key.strip():
            continue
        plugins[key] = row
    return list(plugins.values())


def summaries(rows):
    """Only display metadata may leave the owner routes. Never include paths, schemas or values."""
    names = Counter(manage._text(r.get("name")) for r in rows)
    for r in rows:
        key = r["key"]
        name = manage._text(r.get("name")) or key
        yield {"id": plugin_id(key), "key": key, "name": name,
               "title": key if names[name] > 1 else name,
               "catalog": manage._text(r.get("catalog_name")),
               "description": manage._text(r.get("description"), 600),
               "version": manage._text(r.get("version"), 40),
               "source": "bundled" if r.get("source") == "bundled" else "local",
               "status": manage._text(r.get("status"), 40),
               "has_settings": bool(r.get("settings_schema"))}


def fields(row):
    schema = row.get("settings_schema")
    for f in schema if isinstance(schema, list) else []:
        if not isinstance(f, dict) or not isinstance(f.get("key"), str) or not f["key"]:
            continue
        kind = f.get("type")
        if kind not in ("string", "number", "boolean", "enum", "json", "secret"):
            continue
        out = {"key": f["key"], "type": kind, "label": manage._text(f.get("label")) or f["key"],
               "description": manage._text(f.get("description"), 1000), "required": f.get("required") is True}
        if kind == "secret":
            out["has_value"] = f.get("has_value") is True
        else:
            out["value"] = f.get("value", f.get("default"))
            if kind == "enum":
                out["choices"] = [c for c in f.get("choices") or [] if isinstance(c, str)]
        yield out


def valid(field, value):
    kind = field["type"]
    if kind == "boolean":
        return isinstance(value, bool)
    if kind == "number":
        return type(value) is int or (type(value) is float and math.isfinite(value))
    if kind == "json":
        return isinstance(value, (dict, list))
    if kind == "enum":
        return value in field["choices"]
    return isinstance(value, str) and (not field["required"] or bool(value.strip()))


def plugin_settings_router(hermes):
    async def owner(request: Request):
        if request.state.who["role"] != "owner":
            raise HTTPException(403, OWNERS_ONLY)

    router = APIRouter(dependencies=[Depends(owner)])

    @router.get("/plugin-settings")
    async def sections():
        rows = await installed_plugins(hermes)
        return {"plugins": sorted([{"id": p["id"], "title": p["title"]} for p in summaries(rows)
                                   if p["has_settings"]], key=lambda p: p["title"].lower())}

    async def lookup(pid):
        for row in await installed_plugins(hermes):
            if plugin_id(row["key"]) == pid and row.get("settings_schema"):
                return row
        raise HTTPException(404, "This plugin no longer has settings available.")

    @router.get("/plugin-settings/{pid}")
    async def read(pid: str):
        row = await lookup(pid)
        return {"fields": list(fields(row))}

    @router.post("/plugin-settings/{pid}")
    async def save(pid: str, request: Request):
        body = await manage._json(request, limit=65536)
        values, secrets = body.get("values", {}), body.get("secrets", {})
        if (not isinstance(values, dict) or not isinstance(secrets, dict) or not (values or secrets)
                or body.keys() - {"values", "secrets"}):
            raise HTTPException(400, "Send the changed settings.")
        row = await lookup(pid)  # revalidate against the current manifest before the first write
        schema = {f["key"]: f for f in fields(row)}
        for key, value in values.items():
            field = schema.get(key)
            if not field or field["type"] == "secret" or not valid(field, value):
                raise HTTPException(400, "A setting is unknown or has an invalid value.")

        env = {f["key"]: f.get("env") for f in row["settings_schema"]
               if isinstance(f, dict) and f.get("type") == "secret" and isinstance(f.get("key"), str)}
        for key, value in secrets.items():
            if not isinstance(env.get(key), str) or not manage.KEY_RE.fullmatch(env[key]):
                raise HTTPException(400, "This plugin does not declare that secret.")
            manage.validate_secret(value)

        try:
            for key, value in secrets.items():
                await manage.store_secret(hermes, env[key], value)
            result = await manage.ws_call(hermes, "plugins.manage",
                                          {"action": "settings", "key": row["key"], "values": values})
            if result.get("ok") is not True:
                raise HTTPException(502)
        except HTTPException:
            # Never forward upstream messages or the refreshed plugin object.
            raise HTTPException(502, "Could not finish saving. Reload to check which changes were applied.") from None
        return {"ok": True}

    return router
