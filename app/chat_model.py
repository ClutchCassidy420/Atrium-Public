"""Per-person chat model: which model answers a person's chats, when it is not the install's default.

A person (an owner, from Settings) can pick a model from a cloud provider that is already connected to the agent. It is saved per person, and
sent to Hermes with every chat run as a locked model, so nothing else (a profile, another person's choice) can change which model answers.
Choosing "the install's default" removes the override.

What a selection looks like on disk (one small file per person, named by a hash of the user name, never the name itself):
  {"engine": "cloud", "provider": "anthropic", "model": "claude-..."}      a model from a connected provider
  {"engine": "cloud", ..., "until": 1767225600.0}                           the same, for a while: after that time it no longer applies
  {"engine": "local"}                                                       the install's default model, even if the whole install is switched to cloud
  {"engine": "local", "provider": "ollama", "model": "llama3"}              one particular model on this machine (when the agent offers several)
  {"engine": ..., "backups": [{"provider": "ollama", "model": "llama3"}, ...]}  up to five backup models; when the chosen model refuses a
                                                                                   run, the next backup that answers takes it (chat_backend)

An install that manages its own local models (for example by switching a model server) can set LOCAL_ROUTE to a function
`route(personal: bool) -> dict` that returns the run fields for its default model; it may raise HTTPException (for example 503 while a switch is in progress).
"""
from __future__ import annotations

import hashlib
import json
import os
import re
import tempfile
import time
from pathlib import Path
from typing import Callable, Optional

DATA: Optional[Path] = None
LOCAL_ROUTE: Optional[Callable[[bool], dict]] = None
NAME = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,239}$")          # a model or provider id as Hermes writes them


def configure(data_dir) -> None:
    global DATA
    DATA = Path(data_dir)


def path(user: str) -> Path:
    base = DATA if DATA is not None else Path(os.environ.get("DATA_DIR", "/data"))
    return base / "chat-models" / (hashlib.sha256(str(user).lower().encode()).hexdigest() + ".json")


def _backups(value) -> Optional[list]:
    """The backup models of a selection: an ordered list of {"provider", "model"} pairs, or None if it is not one this code could have written."""
    if not isinstance(value, list) or len(value) > 5:
        return None
    out, seen = [], set()
    for entry in value:
        if not isinstance(entry, dict):
            return None
        provider, model = entry.get("provider"), entry.get("model")
        if not (isinstance(provider, str) and isinstance(model, str)
                and NAME.fullmatch(provider) and NAME.fullmatch(model)):
            return None
        if (provider, model) not in seen:
            seen.add((provider, model))
            out.append({"provider": provider, "model": model})
    return out


def _valid(value) -> Optional[dict]:
    """A selection read from disk, or None if it is not one this code could have written (a damaged or hand-edited file is ignored, never trusted)."""
    if not isinstance(value, dict):
        return None
    provider, model = value.get("provider"), value.get("model")
    named = isinstance(provider, str) and isinstance(model, str) and bool(NAME.fullmatch(provider)) and bool(NAME.fullmatch(model))
    backups = _backups(value["backups"]) if "backups" in value else []
    if backups is None:
        return None
    if value.get("engine") == "local":
        if provider is None and model is None:
            out = {"engine": "local"}
        else:
            if not named:
                return None
            out = {"engine": "local", "provider": provider, "model": model}
        backups = [b for b in backups if (provider, model) != (b["provider"], b["model"])]
        if backups:
            out["backups"] = backups
        return out
    if value.get("engine") == "cloud" and named:
        out = {"engine": "cloud", "provider": provider, "model": model}
        until = value.get("until")
        if until is not None:
            if isinstance(until, bool) or not isinstance(until, (int, float)) or until != until:
                return None
            out["until"] = float(until)
        backups = [b for b in backups if (provider, model) != (b["provider"], b["model"])]
        if backups:
            out["backups"] = backups
        return out
    return None


def selection(user: Optional[str]) -> dict:
    if user:
        try:
            value = _valid(json.loads(path(user).read_text(encoding="utf-8"))) or {}
        except (OSError, ValueError):
            return {}
        if value.get("until") is not None and time.time() > value["until"]:
            return {}                                       # the paid time is up: back to the install's default
        return value
    return {}


def save(user: str, value: dict) -> None:
    value = _valid(value)
    if value is None:
        raise ValueError("Not a valid model selection.")
    file = path(user)
    file.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    tmp = tempfile.NamedTemporaryFile(mode="w", dir=file.parent, delete=False, encoding="utf-8")
    try:
        with tmp:                                   # closed before the rename: Windows cannot rename a file that is still open
            json.dump(value, tmp)
            tmp.flush()
            os.fsync(tmp.fileno())
        os.replace(tmp.name, file)
    finally:
        Path(tmp.name).unlink(missing_ok=True)


def backups(user: Optional[str]) -> list:
    """The person's backup models, in order: the entries to try when their chosen model refuses a run. Empty when they have no choice."""
    sel = selection(user)
    return list(sel.get("backups") or []) if sel else []


def override(user: Optional[str], legacy: Optional[dict] = None) -> dict:
    """The extra fields for a run: the person's own choice first, then the install-wide engine (`legacy`), then nothing (the install's default)."""
    personal = selection(user)
    model = personal or legacy or {}
    if model.get("engine") in ("cloud", "claude") and model.get("model"):
        route = {"model": model["model"], "provider": model.get("provider") or "anthropic"}
        if personal:
            route["require_model_lock"] = True              # Hermes must use exactly this model, whatever else is configured
        return route
    if model.get("engine") == "local" and model.get("model"):
        return {"model": model["model"], "provider": model["provider"], "require_model_lock": True}
    if LOCAL_ROUTE is not None:
        return LOCAL_ROUTE(bool(personal))
    return {}
