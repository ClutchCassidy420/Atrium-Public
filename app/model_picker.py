"""The model picker on Home: one list with the models on this machine and the paid cloud models, and one place to choose.

Owner-only (mounted with the owner guard under /api/plugins/atrium-mission/models). A choice is the person's own chat model
(chat_model.py), so it applies to their chats from the app (Chat and the Ask box); scheduled jobs keep the install's default.

Where the local models come from, first that answers:
  1. The host helper (Settings > Server), if it offers GET /models: {"current": id, "job": {...}, "choices": [{"id", "label", "group"}]}.
     Choosing another one there asks the helper to load it (POST /models {"id", "cookie"}); that takes minutes and changes the model
     for everyone, so it is refused while the agent is busy. The helper itself checks that the cookie belongs to an owner.
  2. Otherwise the agent's own catalogue: models of the connected providers that run on this machine (custom, Ollama, LM Studio,
     or any provider whose address is this machine or the private network, see on_this_machine).
     Choosing one locks the person's chats to it; nothing is loaded or unloaded.

Paid models are the connected cloud providers in the agent's catalogue, plus the built-in Claude list when an Anthropic key is set
but the catalogue does not list Anthropic. Choosing one needs an explicit yes (chat text is sent to that provider and costs money)
and can be limited in time.

Routes:
  GET  /models    {"current": {...}, "local": {...}, "cloud": [...], "hidden": [...], "backups": [...]}
  POST /models    {"kind": "local"|"cloud", "provider": str, "id": str, "minutes": int, "confirm": bool}
  GET  /models/hidden    {"hidden": [...]}                    models kept out of the lists above (an owner's decluttering)
  POST /models/hidden    {"hidden": [...]}                    replaces the whole hidden list
  POST /models/backups   {"backups": [{"provider", "model"}, ...]}   the person's backup models, in order (up to 5)
"""
from __future__ import annotations

import asyncio
import ipaddress
import json
import os
import time
from pathlib import Path
from typing import Literal
from urllib.parse import urlparse

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, Field

import chat_model

router = APIRouter()
LOCAL_PROVIDERS = ("custom", "ollama", "lmstudio")
HIDDEN_MAX = 50
BACKUPS_MAX = 5


class Pick(BaseModel):
    kind: Literal["local", "cloud"]
    provider: str = Field(default="", max_length=80)
    id: str = Field(default="", max_length=240)
    minutes: int = Field(default=60, ge=0, le=1440)       # paid models only; 0 = until switched back
    confirm: bool = False


class HiddenBody(BaseModel):
    hidden: list[str] = Field(default_factory=list)


class BackupEntry(BaseModel):
    provider: str = Field(min_length=1, max_length=80)
    model: str = Field(min_length=1, max_length=240)


class BackupsBody(BaseModel):
    backups: list[BackupEntry] = Field(default_factory=list)


def on_this_machine(p: dict) -> bool:
    """A provider that is the machine's own model server, not a paid service: a local kind, one the owner defined, or one whose address
    is a private, loopback or link-local IP, localhost, a bare container name (no dot) or a .local/.internal/.lan/.localhost name."""
    if p.get("slug") in LOCAL_PROVIDERS or p.get("is_user_defined") or p.get("_local_alias"):
        return True
    url = p.get("api_url")
    if not isinstance(url, str) or not url:
        return False
    try:
        host = (urlparse(url).hostname or "").lower()
    except ValueError:
        return False
    if not host:
        return False
    try:
        ip = ipaddress.ip_address(host)
        return ip.is_private or ip.is_loopback or ip.is_link_local
    except ValueError:
        return host == "localhost" or "." not in host or host.endswith((".local", ".internal", ".lan", ".localhost"))


def providers_of(catalog) -> list:
    """The provider entries of an /api/model/options reply, with `_local_alias` set on one that only repeats the machine's own default model.

    Hermes can list a built-in provider (for example "openai-api") as connected with just the current default model in it, even though that
    model is served by the local endpoint. Such an entry is the local model under another name, not a paid service. It is marked when it has
    no address of its own, every one of its models is the reply's default "model", and the reply's default "provider" is on this machine."""
    if not isinstance(catalog, dict):
        return []
    providers = [dict(p) for p in (catalog.get("providers") or []) if isinstance(p, dict)]
    default, owner = catalog.get("model"), catalog.get("provider")
    home = next((p for p in providers if p.get("slug") == owner), None)
    if isinstance(default, str) and default and home is not None and on_this_machine(home):
        for p in providers:
            models = p.get("models") or []
            if p is not home and not p.get("api_url") and models and all(m == default for m in models):
                p["_local_alias"] = True
    return providers


def _hidden_path() -> Path:
    base = chat_model.DATA if chat_model.DATA is not None else Path(os.environ.get("DATA_DIR", "/data"))
    return base / "model-hidden.json"


def _atomic_json(path: Path, value) -> None:
    """Write beside the target and swap it in, so a crash never leaves a half-written file."""
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".tmp")
    with open(tmp, "w", encoding="utf-8") as handle:
        json.dump(value, handle, ensure_ascii=False)
        handle.flush()
        os.fsync(handle.fileno())
    os.replace(tmp, path)
    try:
        os.chmod(path, 0o600)
    except OSError:
        pass


def hidden_models() -> list:
    """The model ids kept out of the picker. A missing or damaged file hides nothing."""
    try:
        value = json.loads(_hidden_path().read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return []
    ids = value.get("hidden") if isinstance(value, dict) else None
    if not isinstance(ids, list):
        return []
    return [str(i) for i in ids if isinstance(i, str) and chat_model.NAME.fullmatch(i)][:HIDDEN_MAX]


def _hermes():
    import settings_backend
    return settings_backend.HERMES


async def _catalog() -> list:
    hermes = _hermes()
    if hermes is None:
        return []
    code, data = await hermes.dash_call("GET", "/api/model/options", timeout=25)
    return providers_of(data) if code == 200 else []


async def _host_models():
    """The host helper's list of local models, or None when there is no helper or it does not manage models."""
    import hostctl_backend as hb
    if not hb._enabled():
        return None
    code, data = await asyncio.to_thread(hb._call, "GET", "/models")
    if code != 200 or not isinstance(data, dict) or not isinstance(data.get("choices"), list):
        return None
    choices = [{"id": str(c["id"]), "label": str(c.get("label") or c["id"]), "group": str(c.get("group") or "")}
               for c in data["choices"] if isinstance(c, dict) and isinstance(c.get("id"), str) and chat_model.NAME.fullmatch(c["id"])]
    job = data.get("job") if isinstance(data.get("job"), dict) else {}
    return {"models": choices, "active": data.get("current") if isinstance(data.get("current"), str) else None,
            "job": {k: job[k][:300] for k in ("state", "id", "error", "note") if isinstance(job.get(k), str)} or None}


def _agent_models(providers: list) -> list:
    out = []
    for p in providers:
        if p.get("authenticated") and on_this_machine(p) and not p.get("_local_alias") and isinstance(p.get("slug"), str):
            for m in p.get("models") or []:
                if isinstance(m, str) and chat_model.NAME.fullmatch(m) and chat_model.NAME.fullmatch(p["slug"]):
                    out.append({"id": m, "label": m, "provider": p["slug"], "group": p.get("name") or p["slug"]})
    return out


def _cloud_models(providers: list) -> list:
    from mission_backend import CLAUDE_MODELS, _claude_key_present
    out = []
    for p in providers:
        slug = p.get("slug")
        if not p.get("authenticated") or on_this_machine(p) or not isinstance(slug, str):
            continue
        gone = set(m for m in (p.get("unavailable_models") or []) if isinstance(m, str))         # listed, but this account cannot use them
        models = [m for m in (p.get("models") or []) if isinstance(m, str) and chat_model.NAME.fullmatch(m) and m not in gone]
        if models and chat_model.NAME.fullmatch(slug):
            featured = [m for m in (p.get("featured_models") or []) if isinstance(m, str) and m in models]   # the provider's own short list, shown first
            out.append({"id": slug, "label": p.get("name") or slug, "models": [{"id": m, "label": CLAUDE_MODELS.get(m, m)} for m in models], "featured": featured})
    if not any(p["id"] == "anthropic" for p in out) and _claude_key_present():
        out.insert(0, {"id": "anthropic", "label": "Anthropic", "models": [{"id": k, "label": v} for k, v in CLAUDE_MODELS.items()], "featured": []})
    return out


async def _state(user: str) -> dict:
    from mission_backend import CLAUDE_MODELS, engine_state
    providers = await _catalog()
    host = await _host_models()
    local = dict(host, source="host") if host is not None else {"source": "agent", "models": _agent_models(providers), "active": None, "job": None}
    cloud = _cloud_models(providers)
    hidden = hidden_models()
    hidden_l = {h.lower() for h in hidden}
    local["models"] = [m for m in local["models"] if str(m.get("id", "")).lower() not in hidden_l]
    cloud = [dict(p, models=[m for m in p["models"] if m["id"].lower() not in hidden_l]) for p in cloud]
    cloud = [p for p in cloud if p["models"]]
    backupable = [{"provider": m["provider"], "id": m["id"], "label": m["label"]}
                  for m in _agent_models(providers) if m["id"].lower() not in hidden_l]
    backupable += [{"provider": p["id"], "id": m["id"], "label": m["label"] + " (" + p["label"] + ")"}
                   for p in cloud for m in p["models"]]
    mine = chat_model.selection(user)
    legacy = await asyncio.to_thread(engine_state)

    def cloud_label(provider, model):
        for p in cloud:
            if p["id"] == provider:
                for m in p["models"]:
                    if m["id"] == model:
                        return m["label"]
        return CLAUDE_MODELS.get(model, model)

    if mine.get("engine") == "cloud":
        left = max(0, int(mine["until"] - time.time())) if mine.get("until") else None
        current = {"kind": "cloud", "provider": mine["provider"], "id": mine["model"], "label": cloud_label(mine["provider"], mine["model"]), "seconds_left": left}
    elif not mine and legacy.get("engine") == "claude":
        left = max(0, int(float(legacy["until"]) - time.time())) if legacy.get("until") else None
        current = {"kind": "cloud", "provider": "anthropic", "id": legacy["model"], "label": cloud_label("anthropic", legacy["model"]), "seconds_left": left}
    elif mine.get("model"):
        current = {"kind": "local", "provider": mine["provider"], "id": mine["model"], "label": mine["model"]}
    elif local["source"] == "host" and local["active"]:
        name = next((m["label"] for m in local["models"] if m["id"] == local["active"]), local["active"])
        current = {"kind": "local", "provider": "", "id": local["active"], "label": name}
    else:
        current = {"kind": "local", "provider": "", "id": "", "label": "Server default"}
    return {"current": current, "local": local, "cloud": cloud, "hidden": hidden,
            "backups": list(mine.get("backups") or []), "backupable": backupable}


def _count(n, one, many) -> str:
    return "%d %s" % (n, one if n == 1 else many)


async def _agent_busy() -> str:
    """Why the agent counts as busy, in words ("" when it is not). The message says what was seen, so a stale count can be told from real work."""
    import hostctl_backend as hb
    code, status = await _hermes().dash_call("GET", "/api/status")
    if code != 200 or not isinstance(status, dict):
        raise HTTPException(503, "Could not check whether the agent is busy.")
    work = await hb._agent_busy()
    try:
        agents = int(status.get("active_agents") or 0)
    except (TypeError, ValueError):
        agents = 1
    gateway = bool(status.get("gateway_busy"))
    if not (gateway or agents or work.get("runs") or work.get("cards")):
        return ""
    seen = "Hermes reports %s%s, %s and %s" % (_count(agents, "active agent", "active agents"), " (gateway busy)" if gateway else "",
                                               _count(work.get("runs") or 0, "running chat", "running chats"), _count(work.get("cards") or 0, "running board card", "running board cards"))
    return "The agent is busy: %s. Try again when that work is done." % seen


def _back_to_local() -> None:
    """Turn off an install-wide cloud switch made with the older engine chip, so "local" really means local."""
    from mission_backend import _write_engine, engine_state
    if engine_state().get("engine") != "local":
        _write_engine({"engine": "local"})


@router.get("/models")
async def models(request: Request) -> dict:
    return await _state(request.state.who["user"])


@router.get("/models/hidden")
def get_hidden() -> dict:
    return {"hidden": hidden_models()}


@router.post("/models/hidden")
def set_hidden(body: HiddenBody) -> dict:
    ids: list[str] = []
    for item in body.hidden or []:
        key = item.strip()
        if not chat_model.NAME.fullmatch(key):
            raise HTTPException(400, "A hidden model name is not acceptable.")
        if key not in ids:
            ids.append(key)
    if len(ids) > HIDDEN_MAX:
        raise HTTPException(400, "At most %d models can be hidden." % HIDDEN_MAX)
    _atomic_json(_hidden_path(), {"hidden": ids})
    return {"hidden": ids}


@router.post("/models/backups")
async def set_backups(body: BackupsBody, request: Request) -> dict:
    """Keep an ordered list of backup models: when the person's chosen model refuses a run, the next one answers (chat_backend)."""
    user = request.state.who["user"]
    mine = chat_model.selection(user)
    providers = await _catalog()
    hidden_l = {h.lower() for h in hidden_models()}
    offered = {(m["provider"], m["id"]) for m in _agent_models(providers) if m["id"].lower() not in hidden_l}
    offered |= {(p["id"], m["id"]) for p in _cloud_models(providers) for m in p["models"] if m["id"].lower() not in hidden_l}
    primary = (mine.get("provider"), mine.get("model"))
    backups: list[dict] = []
    seen = set()
    for entry in body.backups or []:
        pair = (entry.provider.strip(), entry.model.strip())
        if not chat_model.NAME.fullmatch(pair[0]) or not chat_model.NAME.fullmatch(pair[1]):
            raise HTTPException(400, "A backup model name is not acceptable.")
        if pair == primary:
            raise HTTPException(409, "That is the model you already answer with.")
        if pair not in offered:
            raise HTTPException(409, "Choose one of the listed models.")
        if pair in seen:
            continue
        seen.add(pair)
        backups.append({"provider": pair[0], "model": pair[1]})
    if len(backups) > BACKUPS_MAX:
        raise HTTPException(400, "At most %d backup models." % BACKUPS_MAX)
    keep = dict(mine) if mine else {"engine": "local"}
    keep["backups"] = backups
    try:
        await asyncio.to_thread(chat_model.save, user, keep)
    except ValueError:
        raise HTTPException(400, "The backup list is not acceptable.") from None
    return await _state(user)


@router.post("/models")
async def choose(body: Pick, request: Request) -> dict:
    user = request.state.who["user"]
    if body.kind == "cloud":
        if not body.confirm:
            raise HTTPException(400, "Confirm that your chats are sent to this provider and cost money.")
        providers = await _catalog()
        if not any(p["id"] == body.provider and any(m["id"] == body.id for m in p["models"]) for p in _cloud_models(providers)):
            raise HTTPException(409, "Choose one of the listed paid models.")
        pick = {"engine": "cloud", "provider": body.provider, "model": body.id}
        if body.minutes:
            pick["until"] = time.time() + body.minutes * 60
        await asyncio.to_thread(chat_model.save, user, pick)
        return await _state(user)

    host = await _host_models()
    if host is not None:
        if not any(m["id"] == body.id for m in host["models"]):
            raise HTTPException(409, "Choose one of the models on this server.")
        if (host.get("job") or {}).get("state") == "starting":
            raise HTTPException(409, "A model is already loading. Wait for it to finish.")
        if body.id != host.get("active"):
            why = await _agent_busy()
            if why:
                raise HTTPException(409, why)
            import hostctl_backend as hb
            code, result = await asyncio.to_thread(hb._call, "POST", "/models", {"id": body.id, "cookie": request.headers.get("cookie", "")})
            if code != 200:
                raise HTTPException(code if code in (400, 401, 403, 409) else 502, str((result or {}).get("error") or "The server could not load that model."))
        await asyncio.to_thread(chat_model.save, user, {"engine": "local"})
    else:
        if body.id:
            if not any(m["id"] == body.id and m["provider"] == body.provider for m in _agent_models(await _catalog())):
                raise HTTPException(409, "Choose one of the models on this server.")
            await asyncio.to_thread(chat_model.save, user, {"engine": "local", "provider": body.provider, "model": body.id})
        else:
            await asyncio.to_thread(chat_model.save, user, {"engine": "local"})
    await asyncio.to_thread(_back_to_local)
    return await _state(user)
