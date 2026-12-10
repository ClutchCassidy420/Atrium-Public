"""The user list: who may sign in and in what role. A small JSON file in the app's data folder (mode 600).

Passwords are stored only as scrypt hashes (see auth.py). Reads notice a changed file at once (its modification stamp is
checked on every request, and the file is parsed again only when the stamp changed), so removing a user or changing a
role takes effect at once, even for people who are already signed in. Writes always start from the file itself.
"""
from __future__ import annotations

import json
import re
import threading
import time
from contextlib import contextmanager
from pathlib import Path

from auth import file_lock, hash_looks_valid, hash_password, verify_password
from agentkit import atomic_write_text

USERNAME_RE = re.compile(r"^[a-z0-9][a-z0-9._-]{1,31}$")
MIN_PASSWORD = 12


class UserError(ValueError):
    pass


class UserStore:
    def __init__(self, path: Path):
        self.path = Path(path)
        self.lock = threading.Lock()
        self._cache: tuple[tuple | None, dict] | None = None      # (file stamp, parsed users), used by reads only

    def _stamp(self) -> tuple | None:
        try:
            st = self.path.stat()
        except OSError:
            return None
        return (st.st_mtime_ns, st.st_size, st.st_ino)

    def _load(self, *, for_write: bool = False) -> dict:
        """The users as they are on disk right now (a fresh copy: callers that write may change it)."""
        try:
            data = json.loads(self.path.read_text(encoding="utf-8"))
            if isinstance(data, dict):
                return data
            raise ValueError("The people file must contain an object.")
        except FileNotFoundError:
            return {}
        except (OSError, ValueError):
            if for_write:
                raise UserError("The people file could not be read.") from None
            return {}

    def _read(self) -> dict:
        """For reads on every request: the parsed file, parsed again only when the file changed. Never modify the result."""
        stamp = self._stamp()
        cached = self._cache
        if stamp is not None and cached is not None and cached[0] == stamp:
            return cached[1]
        data = self._load()
        self._cache = (stamp, data) if stamp is not None else None
        return data

    def _save(self, users: dict) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        atomic_write_text(self.path, json.dumps(users, indent=1, sort_keys=True), 0o600)

    @contextmanager
    def _edit(self):
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with self.lock, file_lock(self.path.with_suffix(".lock")):
            users = self._load(for_write=True)
            yield users
            self._save(users)

    # -- reads ------------------------------------------------------------------------------------------------
    def get(self, username: str) -> dict | None:
        u = self._read().get((username or "").lower())
        return dict(u, username=(username or "").lower()) if u and not u.get("removed") else None

    def all(self) -> list[dict]:
        return [dict(v, username=k) for k, v in sorted(self._read().items()) if v and not v.get("removed")]

    def empty(self) -> bool:
        return not any(v and not v.get("removed") for v in self._read().values())

    @staticmethod
    def _active(users: dict, username: str) -> dict:
        person = users.get(username)
        if not person or person.get("removed"):
            raise UserError("No such user.")
        return person

    # -- writes -----------------------------------------------------------------------------------------------
    def add(self, username: str, role: str, password: str | None = None, password_hash: str | None = None,
            name: str = "", *, temporary: bool = False, actor: str | None = None) -> None:
        username = (username or "").strip().lower()
        if not USERNAME_RE.match(username):
            raise UserError("A username is 2 to 32 characters: lowercase letters, digits, dot, dash, underscore.")
        if password_hash is None:
            if not password or len(password) < MIN_PASSWORD:
                raise UserError("A password needs at least %d characters." % MIN_PASSWORD)
            password_hash = hash_password(password)
        elif not hash_looks_valid(password_hash):
            raise UserError("That password hash is damaged.")
        with self._edit() as users:
            self._check_actor(users, actor)
            if username in users:
                raise UserError("That username is already in use or was used by a removed account.")
            users[username] = {"role": role, "hash": password_hash, "created": int(time.time()),
                               "name": (name or "").strip()[:40], "temporary": temporary}

    def set_password(self, username: str, password: str, *, temporary: bool = False,
                     actor: str | None = None, expected_hash: str | None = None) -> str:
        if not password or len(password) < MIN_PASSWORD:
            raise UserError("A password needs at least %d characters." % MIN_PASSWORD)
        if expected_hash and verify_password(password, expected_hash):
            raise UserError("Choose a password different from the temporary password.")
        new_hash = hash_password(password)
        with self._edit() as users:
            self._check_actor(users, actor)
            u = self._active(users, username.lower())
            if expected_hash is not None and (u["hash"] != expected_hash or not u.get("temporary")):
                raise UserError("Your password has changed. Sign in again.")
            u.update(hash=new_hash, temporary=temporary)
        return new_hash

    def set_name(self, username: str, name: str) -> None:
        with self._edit() as users:
            self._active(users, username.lower())["name"] = (name or "").strip()[:40]

    def set_theme(self, username: str, theme: str) -> None:
        """The color theme this person picked (an id from themes.THEMES; the caller validates it)."""
        with self._edit() as users:
            self._active(users, username.lower())["theme"] = theme

    def set_nextcloud(self, username: str, connection: dict | None) -> None:
        with self._edit() as users:
            person = self._active(users, username)
            if person.get("paused"):
                raise UserError("That account is paused.")
            if connection is None:
                person.pop("nextcloud", None)
            else:
                person["nextcloud"] = connection

    def edit_person(self, username: str, actor: str, **changes) -> None:
        username = username.lower()
        with self._edit() as users:
            self._check_actor(users, actor)
            person = self._active(users, username)
            if changes.get("paused"):
                self._check_role_change(users, username, None, actor)
            if changes.get("paused") or changes.pop("revoke_sessions", False):
                person["session_version"] = person.get("session_version", 0) + 1
            person.update(changes)

    def set_agent(self, username: str, url: str, key: str, endpoint_id: str, *, actor: str, agent_id: str = "") -> None:
        username = username.lower()
        with self._edit() as users:
            self._check_actor(users, actor)
            person = self._active(users, username)
            binding = "catalog:" + agent_id if agent_id else endpoint_id
            if any(other != username and entry and endpoint_id in entry.get("agent_endpoints", [])
                   for other, entry in users.items()):
                raise UserError("That endpoint has already been used by another account.")
            previous = person.get("agent_endpoints", [])
            if binding and any(other != username and entry and binding in entry.get("agent_endpoints", [])
                               for other, entry in users.items()):
                raise UserError("That agent has already been used by another account.")
            person["agent_endpoints"] = list(dict.fromkeys([*previous, *(x for x in (endpoint_id, binding) if x)]))
            for field in ("agent_url", "agent_key", "agent_id", "agent_binding"):
                person.pop(field, None)
            if agent_id:
                person.update(agent_id=agent_id, agent_binding=endpoint_id)
            elif url:
                person.update(agent_url=url, agent_key=key)

    @staticmethod
    def _check_actor(users: dict, actor: str | None) -> None:
        if actor is not None and ((users.get(actor) or {}).get("role") != "owner" or users[actor].get("paused")):
            raise UserError("Only owners can manage people.")

    def _check_role_change(self, users: dict, username: str, role: str | None, actor: str | None) -> None:
        self._check_actor(users, actor)
        user = self._active(users, username)
        if user["role"] != "owner" or role == "owner":
            return
        if username == actor:
            raise UserError("You cannot remove or demote your own account.")
        if not any(key != username and other and other.get("role") == "owner" and not other.get("paused")
                   for key, other in users.items()):
            raise UserError("At least one owner must remain.")

    def set_role(self, username: str, role: str, *, actor: str | None = None) -> None:
        username = username.lower()
        with self._edit() as users:
            self._check_role_change(users, username, role, actor)
            users[username]["role"] = role

    def remove(self, username: str, *, actor: str | None = None) -> None:
        username = username.lower()
        with self._edit() as users:
            self._check_role_change(users, username, None, actor)
            # Chats, mailboxes and files are keyed by username. A new account must never inherit them.
            users[username] = {"removed": True, "agent_endpoints": users[username].get("agent_endpoints", [])}
