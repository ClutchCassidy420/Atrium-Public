"""Owner-editable settings layered over the install configuration."""
from __future__ import annotations

import json
from pathlib import Path
from urllib.parse import urlsplit

from fastapi import Depends, HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field, field_validator

import agentkit
from auth import file_lock

RESTART_FIELDS = {"pages_disabled", "mail_user_accounts", "media_allow_private"}


class Service(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    name: str = Field(min_length=1, max_length=80)
    url: str | None = Field(default=None, max_length=500)
    monitor: str | None = Field(default=None, max_length=100)

    @field_validator("url")
    @classmethod
    def validate_url(cls, value):
        if not value:
            return None
        url = urlsplit(value)
        if url.scheme not in ("https", "http") or not url.hostname or url.username is not None or url.query or url.fragment:
            raise ValueError("Use a public-facing HTTP or HTTPS link without credentials, a query or a fragment.")
        return value


class SiteValues(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    brand: str = Field(min_length=1, max_length=80)
    agent_name: str = Field(min_length=1, max_length=40)
    pages_disabled: list[str] = Field(max_length=200)
    nav_groups: list[str] = Field(max_length=60)
    nav_icons: dict[str, str] = Field(max_length=60)
    max_fails: int = Field(ge=1, le=100)
    lock_minutes: int = Field(ge=1, le=1440)
    mail_user_accounts: bool
    media_allow_private: bool
    services: list[Service] = Field(max_length=100)


class SiteSettings:
    def __init__(self, cfg):
        self.cfg = cfg
        self.path = cfg.data_dir / "site-settings.json"
        self.base = {key: getattr(cfg, key) for key in SiteValues.model_fields if key != "services"}
        self.base["services"] = [
            {k: v for k, v in row.items() if k in Service.model_fields} for row in cfg.systems.get("services", [])
            if isinstance(row, dict)
        ]
        self.base_systems = cfg.systems

    def saved(self) -> dict:
        try:
            return SiteValues.model_validate_json(self.path.read_text(encoding="utf-8")).model_dump()
        except (OSError, ValueError):
            return {}

    def apply(self, overrides: dict, *, startup: bool = False) -> None:
        values = self.base | overrides
        for key, value in values.items():
            if key != "services" and (startup or key not in RESTART_FIELDS):
                setattr(self.cfg, key, value)
        self.cfg.systems = self.base_systems | {"services": overrides["services"]} if overrides else self.base_systems
        agentkit.SITE_AGENT_NAME = overrides.get("agent_name")

    def mount(self, app, current, same_origin, throttle, overview, pages, check_pages=None):
        def authorize(request: Request, *, write=False):
            who = current(request)
            if not who:
                raise HTTPException(401, "Not signed in.")
            if who["role"] != "owner":
                raise HTTPException(403, "Only owners can change site settings.")
            if write and not same_origin(request):
                raise HTTPException(403, "Bad origin.")

        def response():
            # Until the owner saves this page, the name is the one set in Settings > General (agentkit reads it from the
            # Hermes home); show that one, so a first save here never quietly puts the name back to the install default.
            values = self.base | {"agent_name": agentkit.agent_name()} | self.saved()
            return {"values": values, "pages": pages, "restart_fields": sorted(RESTART_FIELDS),
                    "pending_restart": sorted(key for key in RESTART_FIELDS if getattr(self.cfg, key) != values[key])}

        def refresh(values):
            self.apply(values)
            throttle.max_fails = self.cfg.max_fails
            throttle.lock_s = self.cfg.lock_minutes * 60
            overview.systems = self.cfg.systems

        def owner_write(request: Request):
            authorize(request, write=True)

        @app.get("/api/site-settings")
        def read_site(request: Request):
            authorize(request)
            return response()

        @app.put("/api/site-settings", dependencies=[Depends(owner_write)])
        def save_site(body: SiteValues):
            values = body.model_dump()
            if not agentkit.valid_agent_name(body.agent_name):
                raise HTTPException(422, "Enter a supported agent name.")
            if set(body.pages_disabled) - pages.keys():
                raise HTTPException(422, "Choose pages from the list.")
            if check_pages:
                try:
                    check_pages(body.pages_disabled)     # the next start must still be able to load the pages
                except ValueError:
                    raise HTTPException(422, "Those pages can't all be shown: two of them use the same address. "
                                             "Keep one of them hidden.") from None
            with file_lock(self.path.with_suffix(".lock")):
                agentkit.atomic_write_text(self.path, json.dumps(values, indent=2), 0o600)
                refresh(values)
            return response()

        @app.delete("/api/site-settings", dependencies=[Depends(owner_write)])
        def reset_site():
            with file_lock(self.path.with_suffix(".lock")):
                self.path.unlink(missing_ok=True)
                refresh({})
            return response()
