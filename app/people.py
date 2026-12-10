"""Owner management routes and the page policy for the user role."""
from __future__ import annotations

import json
from pathlib import Path

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, Field

from agentkit import atomic_write_text
from auth import file_lock
from users import UserError

DEFAULT_PAGES = {"chat": "Chat", "mail": "Mail", "media": "Media", "settings": "Settings basics"}
USER_PAGES = DEFAULT_PAGES | {"files": "Files", "calendar": "Calendar"}
OWNER_PAGES = {"systems", "code", "live", "people", "server", "site", "approvals"}
OWNER_DATA_PAGES = {"kanban", "memory", "skills", "workflows", "room"}
SECTIONS = {"memory": "Memory", "skills": "Skills"}
API_PAGES = {
    "/api/plugins/atrium-chat": "chat", "/api/auth/me": "chat", "/api/sessions": "chat",
    "/api/audio/transcribe": "chat", "/api/ask": "chat", "/api/runs": "chat", "/api/avatar-look": "home",
    "/api/mail": "mail", "/api/mail-image": "mail", "/api/media": "media",
    "/api/theme": "settings", "/api/themes": "settings", "/api/overview": "home", "/api/home": "home",
    "/api/plugins/atrium-memory": "memory", "/api/plugins/atrium-skills": "skills",
    "/api/plugins/atrium-workflows": "workflows", "/api/plugins/atrium-room": "room",
    "/api/kanban": "kanban", "/api/nextcloud/files": "files", "/api/nextcloud/events": "calendar",
    "/api/nextcloud/status": "calendar",
}


class UserPages:
    def __init__(self, path: Path):
        self.path = path

    def enabled(self) -> set[str]:
        try:
            data = json.loads(self.path.read_text(encoding="utf-8"))
        except FileNotFoundError:
            return set(DEFAULT_PAGES)
        except (OSError, ValueError):
            return set()
        return {key for key in USER_PAGES if key in data} if isinstance(data, list) else set()

    def save(self, pages: list[str]) -> None:
        if set(pages) - USER_PAGES.keys():
            raise HTTPException(422, "Choose from the listed pages.")
        with file_lock(self.path.with_suffix(".lock")):
            atomic_write_text(self.path, json.dumps(sorted(set(pages))), 0o600)


class Password(BaseModel):
    password: str = Field(min_length=1, max_length=256)


class Role(BaseModel):
    role: str


class NewPerson(Password, Role):
    username: str = Field(max_length=32)
    name: str = Field(min_length=1, max_length=40)


class PageSelection(BaseModel):
    pages: list[str] | None = Field(max_length=256)


class PersonName(BaseModel):
    name: str = Field(max_length=40)


class AccountStatus(BaseModel):
    paused: bool


class AgentSelection(BaseModel):
    agent_id: str = Field(default="", max_length=80)
    agent_url: str = Field(default="", max_length=512)
    agent_key: str = Field(default="", max_length=512)


def mount_people(app, cfg, users, sessions, user_pages, agents, current, same_origin, page_catalog, forget_passkeys=None,
                 shared_pages=frozenset()):
    # shared_pages: install pages marked "share": true, which an owner may give to chosen people of the user role
    shared = set(shared_pages) - OWNER_PAGES - OWNER_DATA_PAGES
    # forget_passkeys(username): signing someone out everywhere, resetting their password or removing them also removes
    # their passkeys, so a lost or stolen phone stops working at once (app/passkeys.py)
    forget = forget_passkeys or (lambda username: 0)
    from agent_endpoints import url_id

    async def owner_only(request: Request):
        who = current(request)
        if not who:
            raise HTTPException(401, "Not signed in.")
        if who["role"] != "owner":
            raise HTTPException(403, "Only owners can manage people.")
        if request.method != "GET" and not same_origin(request):
            raise HTTPException(403, "Bad origin.")
        request.state.who = who

    router = APIRouter(prefix="/api/people", dependencies=[Depends(owner_only)])

    def validate_role(role):
        if not cfg.valid_role(role):
            raise HTTPException(422, "Choose a configured role.")

    def update(fn, *args, **kwargs):
        try:
            return fn(*args, **kwargs)
        except UserError as error:
            raise HTTPException(409, str(error)) from None

    @router.get("")
    def list_people():
        enabled = user_pages.enabled()
        return {"users": [{key: person.get(key, default) for key, default in
                           (("username", ""), ("name", ""), ("role", ""), ("temporary", False), ("agent_url", ""),
                            ("agent_id", ""), ("pages", None), ("paused", False))}
                          for person in users.all()],
                "roles": sorted(cfg.roles),
                "agent_settings_enabled": agents.key is not None,
                "agents": [{"id": name, "label": entry["name"]} for name, entry in agents.catalog().items()],
                "page_catalog": [{"id": key, "label": label, "owner_only": key in OWNER_PAGES,
                                  "user_allowed": key in USER_PAGES or key in shared, "shared": key in shared}
                                 for key, label in page_catalog.items()],
                "pages": [{"id": key, "label": label, "enabled": key in enabled} for key, label in USER_PAGES.items()]}

    @router.post("", status_code=201)
    def add_person(body: NewPerson, request: Request):
        validate_role(body.role)
        if not body.name.strip():
            raise HTTPException(422, "Enter a display name.")
        update(users.add, body.username, body.role, password=body.password, name=body.name,
               temporary=True, actor=request.state.who["user"])
        return {"ok": True}

    @router.put("/pages")
    def set_pages(body: PageSelection):
        if body.pages is None:
            raise HTTPException(422, "Choose a list of default pages.")
        user_pages.save(body.pages)
        return {"ok": True}

    @router.put("/{username}/pages")
    def set_person_pages(username: str, body: PageSelection, request: Request):
        if body.pages is not None and set(body.pages) - page_catalog.keys():
            raise HTTPException(422, "Choose from the listed pages.")
        pages = sorted(set(body.pages) - OWNER_PAGES) if body.pages is not None else None
        person = users.get(username.lower())
        if pages is not None and person and person["role"] == "user":
            pages = [key for key in pages if key in USER_PAGES or key in shared]
        update(users.edit_person, username, request.state.who["user"], pages=pages)
        return {"ok": True}

    @router.put("/{username}/name")
    def set_person_name(username: str, body: PersonName, request: Request):
        update(users.edit_person, username, request.state.who["user"], name=body.name.strip())
        return {"ok": True}

    @router.put("/{username}/status")
    def set_person_status(username: str, body: AccountStatus, request: Request):
        update(users.edit_person, username, request.state.who["user"], paused=body.paused)
        if body.paused:
            sessions.delete_user(username.lower())
        return {"ok": True}

    @router.post("/{username}/sign-out")
    def sign_out_person(username: str, request: Request):
        update(users.edit_person, username, request.state.who["user"], revoke_sessions=True)
        sessions.delete_user(username.lower())
        forget(username.lower())
        return {"ok": True}

    @router.put("/{username}/password")
    def reset_password(username: str, body: Password, request: Request):
        update(users.set_password, username, body.password, temporary=True, actor=request.state.who["user"])
        sessions.delete_user(username.lower())
        forget(username.lower())
        return {"ok": True}

    @router.put("/{username}/role")
    def set_role(username: str, body: Role, request: Request):
        validate_role(body.role)
        update(users.set_role, username, body.role, actor=request.state.who["user"])
        return {"ok": True}

    @router.put("/{username}/agent")
    def set_agent(username: str, body: AgentSelection, request: Request):
        username = username.lower()
        url, key = ("", "")
        endpoint = ""
        if body.agent_id:
            if body.agent_url or body.agent_key:
                raise HTTPException(422, "Choose a configured agent or enter an endpoint.")
            entry = agents.catalog().get(body.agent_id)
            if not entry:
                raise HTTPException(422, "That configured agent is unavailable.")
            endpoint = url_id(entry["url"])
        elif body.agent_url.strip() or body.agent_key:
            url, key = update(agents.seal, username, body.agent_url, body.agent_key)
            endpoint = url_id(url)
        update(users.set_agent, username, url, key, endpoint, agent_id=body.agent_id,
               actor=request.state.who["user"])
        return {"ok": True}

    @router.delete("/{username}")
    def remove_person(username: str, request: Request):
        update(users.remove, username, actor=request.state.who["user"])
        sessions.delete_user(username.lower())
        forget(username.lower())
        return {"ok": True}

    app.include_router(router)
