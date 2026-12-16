"""Per-chat reasoning effort: how hard the agent thinks in one chat session.

The chat page carries an effort picker beside the message box (Default, Off, Minimal, Low, Medium, High, X-High).
The choice is stored per session and sent to Hermes as a per-run model option on every chat run in that
session, so it overrides the install's own setting for that chat only. "Default" removes the override and the
install's setting governs again. Hermes accepts these levels on POST /v1/runs (model_options.reasoning.effort)
and clamps them to whatever the answering model supports; "none" turns thinking off.

The shape of a choice on disk is one small file per session, named by a hash of the session id, never the
id itself:
  {"effort": "low"}    the chat thinks at this level

A damaged or hand-edited file is ignored, never trusted — the same rule as chat_model.py.
"""
from __future__ import annotations

import hashlib
import json
import os
import tempfile
from pathlib import Path
from typing import Optional

# The levels the picker offers. "default" means no override (the file is removed); the rest go to Hermes as-is.
LEVELS = ("default", "none", "minimal", "low", "medium", "high", "xhigh")

DATA: Optional[Path] = None


def configure(data_dir) -> None:
    global DATA
    DATA = Path(data_dir)


def path(sid: str) -> Path:
    base = DATA if DATA is not None else Path(os.environ.get("DATA_DIR", "/data"))
    return base / "chat-reasoning" / (hashlib.sha256(sid.encode()).hexdigest() + ".json")


def _valid(value) -> Optional[str]:
    """The effort level a file holds, or None if it is not one this code could have written."""
    if not isinstance(value, dict):
        return None
    effort = value.get("effort")
    return effort if isinstance(effort, str) and effort in LEVELS and effort != "default" else None


def get(sid: str) -> Optional[str]:
    try:
        return _valid(json.loads(path(sid).read_text(encoding="utf-8")))
    except (OSError, ValueError):
        return None


def save(sid: str, effort: str) -> None:
    """Store the level for a chat. "default" removes the override; anything unknown is refused."""
    if not isinstance(effort, str) or effort not in LEVELS:
        raise ValueError("That reasoning effort is not one of the options.")
    file = path(sid)
    if effort == "default":
        try:
            file.unlink()
        except OSError:
            pass
        return
    file.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    tmp = tempfile.NamedTemporaryFile(mode="w", dir=file.parent, delete=False, encoding="utf-8")
    try:
        with tmp:
            json.dump({"effort": effort}, tmp)
            tmp.flush()
            os.fsync(tmp.fileno())
        os.replace(tmp.name, file)
    finally:
        Path(tmp.name).unlink(missing_ok=True)


def forget(sid: str) -> None:
    """Drop a chat's stored effort when its session is deleted."""
    try:
        path(sid).unlink()
    except OSError:
        pass


def run_fields(sid: str) -> dict:
    """The extra fields for a run: this chat's effort level, or nothing (the install's setting governs)."""
    effort = get(sid)
    return {"model_options": {"reasoning": {"effort": effort}}} if effort else {}