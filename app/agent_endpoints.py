"""Optional, owner-configured agent endpoints for individual accounts."""
from __future__ import annotations

import base64
import hashlib
import json
import os
import secrets
from pathlib import Path
from urllib.parse import urlsplit, urlunsplit

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from fastapi import HTTPException

from hermes import Hermes
from mail_accounts import derive_key
from users import UserError


def clean_url(url: str) -> str:
    try:
        parts = urlsplit(url)
        port = parts.port
        host = parts.hostname
        if (any(c.isspace() or ord(c) < 32 for c in url) or "\\" in url or "?" in url or "#" in url
                or parts.scheme not in ("http", "https") or not host or parts.username is not None
                or "%" in host or port == 0 or any(p in (".", "..") for p in parts.path.split("/"))
                or parts.path.rstrip("/").endswith("/v1")):
            raise ValueError
    except ValueError:
        raise UserError("Enter an HTTP or HTTPS agent base URL without credentials, a query, or /v1.") from None
    authority = ("[" + host + "]") if ":" in host else host.rstrip(".")
    if port and port != (443 if parts.scheme == "https" else 80):
        authority += ":" + str(port)
    return urlunsplit((parts.scheme, authority, parts.path.rstrip("/"), "", ""))


def url_id(url: str) -> str:
    return hashlib.sha256(url.encode()).hexdigest()


class AgentEndpoints:
    def __init__(self, secret: str, default_url: str, default_key: str):
        self.key = derive_key(secret) if secret else None
        self.default_url = default_url
        self.default_key = default_key
        self.catalog_path = os.environ.get("GUEST_AGENTS_FILE", "")

    def catalog(self) -> dict:
        if not self.catalog_path:
            return {}
        try:
            raw = json.loads(Path(self.catalog_path).read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return {}
        if not isinstance(raw, dict):
            return {}
        out = {}
        seen = set()
        for ident, entry in raw.items():
            if not isinstance(entry, dict) or not 0 < len(ident) <= 80:
                continue
            try:
                name, url, key = (entry[field] for field in ("name", "url", "key"))
                if not all(isinstance(value, str) and value for value in (name, url, key)):
                    continue
                url, _ = self.validate(url, key)
            except (KeyError, UserError):
                continue
            if url not in seen:
                out[ident] = {"name": name[:80], "url": url, "key": key}
                seen.add(url)
        return out

    @staticmethod
    def _aad(user: str, url: str) -> bytes:
        return ("atrium-agent-key\0" + user + "\0" + url).encode()

    def validate(self, url: str, key: str) -> tuple[str, str]:
        url = clean_url(url.strip())
        if (self.default_url and url == clean_url(self.default_url)) or (self.default_key and key == self.default_key):
            raise UserError("Use a separate agent endpoint and API key.")
        if not key or not key.isascii() or any(c.isspace() or ord(c) < 33 or ord(c) > 126 for c in key):
            raise UserError("Enter the API key for the separate agent.")
        return url, key

    def seal(self, user: str, url: str, key: str) -> tuple[str, str]:
        if not self.key:
            raise UserError("Configure the server encryption key before connecting a separate agent.")
        url, key = self.validate(url, key)
        nonce = secrets.token_bytes(12)
        sealed = AESGCM(self.key).encrypt(nonce, key.encode(), self._aad(user, url))
        return url, base64.b64encode(nonce + sealed).decode()

    def get(self, user: dict) -> Hermes | None:
        if ident := user.get("agent_id"):
            entry = self.catalog().get(ident)
            if not entry or url_id(entry["url"]) != user.get("agent_binding"):
                raise HTTPException(503, "The assigned guest agent is unavailable. Ask an owner to reconnect it.")
            return Hermes(entry["url"], entry["key"], api_redirects=False)
        url = user.get("agent_url")
        if not url:
            return None
        try:
            if not self.key:
                raise ValueError
            raw = base64.b64decode(user["agent_key"], validate=True)
            key = AESGCM(self.key).decrypt(raw[:12], raw[12:], self._aad(user["username"], url)).decode()
        except (InvalidTag, ValueError, KeyError):
            raise HTTPException(503, "The separate agent credentials are unavailable.") from None
        return Hermes(url, key, api_redirects=False)
