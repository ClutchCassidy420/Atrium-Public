"""The agent's own settings, read from and written to Hermes's config: how it thinks and works, and when it asks first.

This is the one place Atrium changes these Hermes settings. The Settings > Agent and Settings > Safety sections and the approval-mode
switch in Chat all go through these routes (owner-only, mounted under /api/plugins/atrium-settings), so two screens can never write
different values. Each person's per-chat reasoning level stays in chat_reasoning.py; "Default" there means the value set here.

Routes:
  GET  /agent-config     {"values": {field: value}, "options": {...}}   only the fields listed in FIELDS, nothing else of the config
  POST /agent-config     {field: value, ...}                            changes only the fields sent; each one is checked first

Hermes merges a PUT /api/config body into its config.yaml, so only the keys sent here change.
"""
from __future__ import annotations

import re
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError, available_timezones

from fastapi import APIRouter, HTTPException, Request

EFFORTS = ("", "none", "minimal", "low", "medium", "high", "xhigh")          # "" = the model's own default
APPROVAL_MODES = ("manual", "smart", "off")
# Hermes's built-in personalities (hermes_cli/personality.py); an install's own ones are read from its config.
BUILTIN_PERSONALITIES = ("helpful", "concise", "technical", "creative", "teacher", "kawaii", "catgirl", "pirate",
                         "shakespeare", "surfer", "noir")
NEUTRAL = ("", "none", "default", "neutral")
MAX_ALLOW = 200
MAX_ALLOW_LEN = 500

# field -> path in Hermes's config
FIELDS = {
    "auto_archive": ("sessions", "auto_archive"),
    "auto_archive_days": ("sessions", "auto_archive_days"),
    "memory_enabled": ("memory", "memory_enabled"),
    "user_profile_enabled": ("memory", "user_profile_enabled"),
    "memory_char_limit": ("memory", "memory_char_limit"),
    "user_char_limit": ("memory", "user_char_limit"),
    "auto_compression": ("compression", "enabled"),
    "reasoning_effort": ("agent", "reasoning_effort"),
    "max_turns": ("agent", "max_turns"),
    "personality": ("display", "personality"),
    "show_reasoning": ("display", "show_reasoning"),
    "timezone": ("timezone",),
    "approval_mode": ("approvals", "mode"),
    "approval_timeout": ("approvals", "timeout"),
    "command_allowlist": ("command_allowlist",),
    "redact_secrets": ("security", "redact_secrets"),
    "checkpoints": ("checkpoints", "enabled"),
    "checkpoint_limit": ("checkpoints", "max_snapshots"),
}


def _at(config: dict, path: tuple):
    node = config
    for key in path:
        if not isinstance(node, dict):
            return None
        node = node.get(key)
    return node


def approval_mode(value) -> str:
    """Hermes's own reading of approvals.mode: YAML turns a bare `off` into False; anything unknown means manual."""
    if isinstance(value, bool):
        return "off" if value is False else "manual"
    value = value.strip().lower() if isinstance(value, str) else ""
    return value if value in APPROVAL_MODES else "manual"


def personalities(config: dict) -> list[str]:
    names = list(BUILTIN_PERSONALITIES)
    for block in (_at(config, ("personalities",)), _at(config, ("agent", "personalities"))):
        if isinstance(block, dict):
            for name in block:
                key = str(name).strip().lower()
                if key and key not in NEUTRAL and key not in names:
                    names.append(key)
    return names


def view(config: dict) -> dict:
    """The fields as the pages show them, with Hermes's defaults where the config leaves a field out."""
    v = {name: _at(config, path) for name, path in FIELDS.items()}
    effort = v["reasoning_effort"]
    turns = v["max_turns"]
    allow = v["command_allowlist"]
    personality = v["personality"].strip().lower() if isinstance(v["personality"], str) else ""
    return {
        "auto_archive": v["auto_archive"] is True,
        "auto_archive_days": v["auto_archive_days"] or 3,
        "memory_enabled": v["memory_enabled"] is not False,
        "user_profile_enabled": v["user_profile_enabled"] is not False,
        "auto_compression": v["auto_compression"] is not False,
        "memory_char_limit": v["memory_char_limit"] or 2200,
        "user_char_limit": v["user_char_limit"] or 1375,
        "reasoning_effort": effort if effort in EFFORTS else "",
        "max_turns": turns if isinstance(turns, int) and not isinstance(turns, bool) and turns > 0 else None,
        "personality": "" if personality in NEUTRAL else personality,
        "show_reasoning": v["show_reasoning"] is not False,
        "timezone": v["timezone"] if isinstance(v["timezone"], str) else "",
        "approval_mode": approval_mode(v["approval_mode"] if v["approval_mode"] is not None else "smart"),
        "approval_timeout": v["approval_timeout"] if isinstance(v["approval_timeout"], int) and not isinstance(v["approval_timeout"], bool) else 300,
        "command_allowlist": [x for x in allow if isinstance(x, str)] if isinstance(allow, list) else [],
        "redact_secrets": v["redact_secrets"] is not False,
        "checkpoints": v["checkpoints"] is True,
        "checkpoint_limit": v["checkpoint_limit"] if isinstance(v["checkpoint_limit"], int) and not isinstance(v["checkpoint_limit"], bool) else 20,
    }


def _int(value, low, high, what):
    if isinstance(value, bool) or not isinstance(value, int) or not low <= value <= high:
        raise HTTPException(400, "%s must be a whole number from %d to %d." % (what, low, high))
    return value


def _bool(value, what):
    if not isinstance(value, bool):
        raise HTTPException(400, "%s must be on or off." % what)
    return value


def check(name: str, value, config: dict):
    """The value Hermes is sent for one field, or a 400 that says what is wrong. Never echoes the value back."""
    if name == "auto_archive":
        return _bool(value, "Automatic archiving")
    if name == "auto_archive_days":
        return _int(value, 1, 3650, "Idle days")
    if name in ("memory_enabled", "user_profile_enabled", "auto_compression"):
        return _bool(value, "Memory setting")
    if name in ("memory_char_limit", "user_char_limit"):
        return _int(value, 1, 1000000, "Character limit")
    if name == "reasoning_effort":
        if value not in EFFORTS:
            raise HTTPException(400, "Choose one of the reasoning levels.")
        return value
    if name == "max_turns":
        return None if value is None else _int(value, 1, 10000, "Max agent steps")
    if name == "personality":
        if not isinstance(value, str) or (value and value not in personalities(config)):
            raise HTTPException(400, "Choose one of the personalities.")
        return value
    if name == "timezone":
        if not isinstance(value, str) or len(value) > 64:
            raise HTTPException(400, "Choose a time zone from the list.")
        if value:
            try:
                ZoneInfo(value)
            except (ZoneInfoNotFoundError, ValueError):
                raise HTTPException(400, "Choose a time zone from the list.") from None
        return value
    if name == "approval_mode":
        if value not in APPROVAL_MODES:
            raise HTTPException(400, "Choose Manual, Smart or Off.")
        return value
    if name == "approval_timeout":
        return _int(value, 30, 3600, "The approval wait")
    if name == "command_allowlist":
        if not isinstance(value, list) or len(value) > MAX_ALLOW:
            raise HTTPException(400, "The allowlist can hold up to %d commands." % MAX_ALLOW)
        out = []
        for item in value:
            if not isinstance(item, str):
                raise HTTPException(400, "Each allowed command must be text.")
            item = item.strip()
            if len(item) > MAX_ALLOW_LEN or any(ord(c) < 32 or ord(c) == 127 for c in item):
                raise HTTPException(400, "Each allowed command must be one line of up to %d characters." % MAX_ALLOW_LEN)
            if item and item not in out:
                out.append(item)
        return out
    if name == "checkpoint_limit":
        return _int(value, 1, 500, "The checkpoint limit")
    if name in ("show_reasoning", "redact_secrets", "checkpoints"):
        return _bool(value, {"show_reasoning": "Show reasoning", "redact_secrets": "Hide secrets", "checkpoints": "File checkpoints"}[name])
    raise HTTPException(400, "Unknown setting.")


def agent_config_router(hermes):
    router = APIRouter()

    async def diagnostic(method, action):
        if action not in ("doctor", "security-audit", "logs") or (method == "POST" and action == "logs"):
            raise HTTPException(404, "Unknown check.")
        if not hermes.dash_base or not hermes.dash_token:
            raise HTTPException(503, "Connect the Hermes dashboard first.")
        path = "/api/logs?lines=60" if action == "logs" else f"/api/actions/{action}/status?lines=100"
        if method == "POST":
            path = f"/api/ops/{action}"
        status, data = await hermes.dash_call(method, path, timeout=15, allow_redirects=False)
        if status not in (200, 202) or not isinstance(data, dict):
            raise HTTPException(502, "Check unavailable or already running.")
        if method == "POST":
            return {"started": True}
        rows = data.get("lines")
        if not isinstance(rows, list):
            raise HTTPException(502, "No diagnostic output available.")
        # Drop sensitive lines before they leave the server. Keep output bounded.
        sensitive = re.compile(r"(?i)password|passwd|authorization|cookie|token|api[ _-]?key|secret|bearer |private key|://[^/\s]+@|[a-z0-9_/-]{40,}")
        lines = []
        for row in rows[-100:]:
            if isinstance(row, str):
                line = re.sub(r"\x1b\[[0-9;]*m", "", row)
                lines.append("[redacted]" if sensitive.search(line) or hermes.dash_token in line else line[:500])
        code = data.get("exit_code")
        return {"lines": lines, "running": data.get("running") is True, "exit_code": code if type(code) is int else None}

    @router.post("/diagnostics/{action}")
    async def run_check(action: str):
        return await diagnostic("POST", action)

    @router.get("/diagnostics/{action}")
    async def check_output(action: str):
        return await diagnostic("GET", action)

    async def read_config() -> dict:
        if not hermes.dash_base or not hermes.dash_token:
            raise HTTPException(503, "Configure Atrium's Hermes dashboard connection to change the agent's settings.")
        status, data = await hermes.dash_call("GET", "/api/config", timeout=12, allow_redirects=False)
        if status in (401, 403):
            raise HTTPException(502, "Hermes rejected Atrium's dashboard authentication.")
        if status != 200 or not isinstance(data, dict):
            raise HTTPException(502, "Hermes could not report the agent's settings.")
        return data

    async def answer(config: dict) -> dict:
        return {"values": view(config), "options": {
            "reasoning_effort": list(EFFORTS), "approval_mode": list(APPROVAL_MODES), "personality": personalities(config),
            "timezone": sorted(available_timezones()),
        }}

    @router.get("/agent-config")
    async def get_agent_config():
        return await answer(await read_config())

    @router.post("/agent-config")
    async def set_agent_config(request: Request):
        try:
            body = await request.json()
        except ValueError:
            raise HTTPException(400, "Send the settings as JSON.") from None
        if not isinstance(body, dict) or not body or len(body) > len(FIELDS) or any(k not in FIELDS for k in body):
            raise HTTPException(400, "Unknown setting.")
        config = await read_config()
        patch: dict = {}
        for name, value in body.items():
            node = patch
            path = FIELDS[name]
            for key in path[:-1]:
                node = node.setdefault(key, {})
            node[path[-1]] = check(name, value, config)
        status, result = await hermes.dash_call("PUT", "/api/config", {"config": patch}, timeout=20, allow_redirects=False)
        if status == 409:
            raise HTTPException(409, "This Hermes install's config is managed elsewhere and cannot be changed here.")
        if status != 200 or not isinstance(result, dict) or result.get("ok") is not True:
            raise HTTPException(502, "Hermes did not save the change.")
        return await answer(await read_config())

    @router.get("/usage")
    async def usage(days: int = 30):
        if days not in (7, 30, 90):
            raise HTTPException(400, "Choose 7, 30 or 90 days.")
        if not hermes.dash_base or not hermes.dash_token:
            raise HTTPException(503, "Connect the Hermes dashboard first.")
        status, data = await hermes.dash_call("GET", f"/api/analytics/usage?days={days}", timeout=25, allow_redirects=False)
        if status != 200 or not isinstance(data, dict):
            raise HTTPException(502, "Could not load Hermes usage.")
        result = {}
        for group, label in (("daily", "day"), ("by_model", "model")):
            rows = data.get(group)
            if not isinstance(rows, list):
                raise HTTPException(502, "Hermes returned incomplete usage.")
            result[group] = [
                {"label": str(row.get(label) or "Unknown"),
                 **{key: row.get(key) if type(row.get(key)) is int else 0
                    for key in ("input_tokens", "output_tokens", "sessions", "api_calls")}}
                for row in rows if isinstance(row, dict)]
        return result

    async def groups():
        if not hermes.dash_base or not hermes.dash_token:
            raise HTTPException(503, "Connect the Hermes dashboard first.")
        status, rows = await hermes.dash_call("GET", "/api/tools/toolsets", timeout=15, allow_redirects=False)
        if status != 200 or not isinstance(rows, list):
            raise HTTPException(502, "Hermes could not list tool groups.")
        keys = ("name", "label", "description", "platform_label", "configured", "enabled")
        return [{k: row.get(k) for k in keys} for row in rows
                if isinstance(row, dict) and isinstance(row.get("enabled"), bool)
                and isinstance(row.get("name"), str) and re.fullmatch(r"[A-Za-z0-9_-]+", row["name"])]

    @router.get("/toolsets")
    async def toolsets():
        return {"groups": await groups()}

    @router.post("/toolsets")
    async def toggle(request: Request):
        try:
            body = await request.json()
        except ValueError:
            raise HTTPException(400, "Send the tool group as JSON.") from None
        if not isinstance(body, dict) or set(body) != {"name", "enabled"} or type(body["enabled"]) is not bool:
            raise HTTPException(400, "Choose a tool group and an on or off state.")
        name = body["name"]
        if not any(row["name"] == name for row in await groups()):
            raise HTTPException(400, "Unknown tool group.")
        status, result = await hermes.dash_call("PUT", f"/api/tools/toolsets/{name}",
                                               {"enabled": body["enabled"]}, timeout=30, allow_redirects=False)
        if status != 200 or not isinstance(result, dict) or result.get("ok") is not True:
            raise HTTPException(502, "Hermes could not change the tool group.")
        return {"groups": await groups(), "setup": bool(result.get("post_setup_started"))}

    return router
