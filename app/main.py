"""The web app framework: login with users and roles, a signed-in shell, page manifests, the Hermes link.

Everything specific to one install (names, brand, hosts, extra pages, colours) comes from the instance folder and the
environment, never from this file. See docs/FRAMEWORK.md.
"""
from __future__ import annotations

import asyncio
import hashlib
import html
import json
import mimetypes
import re
import time
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.exception_handlers import request_validation_exception_handler
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse, PlainTextResponse, RedirectResponse, Response

import config as configmod
from agent_endpoints import AgentEndpoints
from agentkit import RUN_ID_RE, atomic_write_text
from auth import Sessions, Throttle, hash_password, verify_password
from hermes import Hermes
from overview import Overview
import personal_home
from passkeys import PasskeyError, Passkeys
from chatmount import PREFIX as CHAT_PREFIX, mount_chat
from code_backend import mount_code
import chat_model
import chat_reasoning
import firstrun
import themes as themesmod
from site_settings import SiteSettings
from pages import load_pages
from pagesmount import mount_owner_pages
from people import API_PAGES, OWNER_DATA_PAGES, OWNER_PAGES, SECTIONS, USER_PAGES, UserPages, mount_people
import extension_hooks
from users import UserError, UserStore
from server_connections import mount_connections_status

COOKIE = "__Host-app_session"        # the "__Host-" prefix needs a Secure cookie, i.e. HTTPS (the normal case)
HERE = Path(__file__).parent
STATIC = (HERE / "static").resolve()
VISUAL_FRAME = "/static/pages/visual-frame.html"
VISUAL_FRAME_CSP = ("default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; "
                    "media-src data: blob:; connect-src 'none'; frame-src 'none'; worker-src 'none'; object-src 'none'; "
                    "form-action 'none'; base-uri 'none'; frame-ancestors 'self'; sandbox allow-scripts")
# a valid hash of nothing in particular: checked when a username does not exist, so a wrong name and a wrong
# password take the same time
_DUMMY_HASH = hash_password("not-a-real-password")      # same cost as a real hash, or the response time would reveal which usernames exist


def make_app(cfg: configmod.Config | None = None, hermes: Hermes | None = None, secure_cookie: bool = True) -> FastAPI:
    cfg = cfg or configmod.load()
    hermes = hermes if hermes is not None else Hermes(cfg.hermes_api_base, cfg.hermes_api_key, cfg.hermes_dashboard_base,
                                                      cfg.hermes_dashboard_token, cfg.hermes_data_dir)
    cookie = COOKIE if secure_cookie else "app_session"      # plain-HTTP local development cannot use the "__Host-" name
    cfg.data_dir.mkdir(parents=True, exist_ok=True)
    site_settings = SiteSettings(cfg)
    site_settings.apply(site_settings.saved(), startup=True)
    users = UserStore(cfg.data_dir / "users.json")
    agents = AgentEndpoints(cfg.mail_accounts_key, cfg.hermes_api_base or getattr(hermes, "api_base", ""),
                            cfg.hermes_api_key or getattr(hermes, "api_key", ""))
    user_pages = UserPages(cfg.data_dir / "user-pages.json")
    if users.empty() and cfg.bootstrap_hash:
        try:                                   # first start of an install that had a single owner password
            users.add(cfg.bootstrap_user, "owner", password_hash=cfg.bootstrap_hash)
        except ValueError:
            pass
    sessions = Sessions(cfg.data_dir / "sessions.json")
    overview = Overview(hermes, cfg.hermes_data_dir, cfg.deck_dir, cfg.systems)
    throttle = Throttle(cfg.max_fails, cfg.lock_minutes * 60)
    chat_model.configure(cfg.data_dir)
    chat_reasoning.configure(cfg.data_dir)
    configured = {"mail": bool(cfg.mail_address and cfg.mail_token and cfg.mail_imap_host) or cfg.mail_user_accounts,
                  "nextcloud": bool(cfg.nextcloud_url)}
    all_pages = load_pages(HERE / "pages.json", cfg.instance_dir, cfg.pages_disabled, keep_disabled=True)
    page_catalog = {("mail" if p["requires"] == "mail" else p["id"]):
                    ("Mail" if p["requires"] == "mail" else p["label"]) for p in all_pages}
    page_catalog.update(SECTIONS, people="People", site="Site", server="Server", approvals="Approvals")
    PWA_FILES = {CHAT_PREFIX + "/manifest.webmanifest", CHAT_PREFIX + "/sw.js"}
    # What reaches the agent. With user_chat_needs_own_agent (instance.toml), a person of the user role talks only to their own separate
    # agent: without one these are refused, so only owners ever chat with the install's agent (which may have tools for the server, code
    # and accounts). Off by default: then people of the user role share the install's agent, each with their own chats.
    AGENT_PATHS = (CHAT_PREFIX, "/api/sessions", "/api/ask", "/api/runs", "/api/audio/transcribe", "/api/home/me/refresh")
    NO_AGENT_MESSAGE = "Your own assistant is not set up yet. Ask the owner to set it up for you."

    def has_own_agent(user: dict) -> bool:
        return bool(user.get("agent_url") or user.get("agent_id"))

    def needs_own_agent(user: dict, path: str) -> bool:
        if not cfg.user_chat_needs_own_agent or user.get("role") != "user" or has_own_agent(user) or path in PWA_FILES or path.startswith(CHAT_PREFIX + "/icon-"):
            return False
        return any(path == p or path.startswith(p + "/") for p in AGENT_PATHS)
    owner_data_paths = {path for p in all_pages if p["id"] in OWNER_DATA_PAGES for path in (p["path"], *p.get("aliases", []))}
    owner_data_paths.update(("/memory", "/agent-memory", "/skills", "/persona", "/avatar", "/agent-avatar"))
    pages = [p for p in all_pages if p["id"] not in cfg.pages_disabled and
             (not p["requires"] or configured[p["requires"]])]
    if cfg.mail_user_accounts:                          # personal mailboxes: the Email pages are for everyone who may use the app, not only owners
        for p in pages:
            if p["requires"] == "mail" and p["permission"] == "admin":
                p["permission"] = "use"
    available_user_pages = {"mail" if p["requires"] == "mail" else p["id"] for p in pages}
    # install pages an owner may give to chosen people of the user role (never part of the role's defaults)
    shared_pages = {p["id"] for p in all_pages if p["share"] and not p["requires"]} - OWNER_PAGES - OWNER_DATA_PAGES - USER_PAGES.keys()
    if not cfg.mail_user_accounts:
        available_user_pages.discard("mail")
    instance_static = (cfg.instance_dir / "static").resolve()
    theme_file = cfg.instance_dir / "theme.css"
    app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)
    extension_hooks.call("on_app", app, cfg)             # a private layer may add its own routes here (app/extension_hooks.py)

    # ---- helpers ---------------------------------------------------------------------------------------------
    def client_address(request: Request) -> str:
        peer = request.client.host if request.client else "?"
        if peer in cfg.trusted_proxies:
            return request.headers.get("x-real-ip") or peer
        return peer

    def session_user(request: Request):
        if hasattr(request.state, "session_user"):
            return request.state.session_user
        request.state.session_user = None
        s = sessions.get(request.cookies.get(cookie))
        if not s or not s.get("user"):
            return None
        u = users.get(s["user"])
        if not u or u.get("paused") or not cfg.valid_role(u["role"]):
            return None
        if (s.get("credential") or u.get("session_version")) and s.get("credential") != credential(u["hash"], u):
            return None
        request.state.session_user = u
        return u

    def current(request: Request):
        """The signed-in user, once they have chosen a permanent password."""
        u = session_user(request)
        if u and not u.get("temporary"):
            return {"user": u["username"], "role": u["role"], "name": u.get("name") or "",
                    "pages": u.get("pages"), "separate_agent": bool(u.get("agent_url") or u.get("agent_id"))}

    def credential(stored, user):
        version = user.get("session_version", 0)
        return hashlib.sha256((stored + ("\0" + str(version) if version else "")).encode()).hexdigest()

    def agent_for(request: Request):
        return agents.get(session_user(request) or {})

    def same_origin(request: Request) -> bool:
        origin = request.headers.get("origin")
        if not origin:
            # No Origin header: command-line tools and older requests. A browser that says the request came from another site is refused.
            return request.headers.get("sec-fetch-site", "").lower() != "cross-site"
        return urlsplit(origin).netloc == request.headers.get("host", "")

    def page_doc(body: str, title: str, status: int = 200, shell: bool = False, theme: str = "") -> HTMLResponse:
        # the person's chosen color theme goes on <html> so the very first paint already has it (no flash of the default look)
        attr = ' data-theme="%s"' % html.escape(theme) if theme and theme != themesmod.DEFAULT else ""
        doc = ('<!doctype html><html lang="en"%s><head><meta charset="utf-8">'
               '<meta name="viewport" content="width=device-width, initial-scale=1, interactive-widget=resizes-content"><meta name="color-scheme" content="dark">'
               '<title>%s</title><link rel="stylesheet" href="/static/tokens.css"><link rel="stylesheet" href="/static/themes.css">'
               '<link rel="stylesheet" href="/static/app.css">'
               '%s<link rel="stylesheet" href="/instance/theme.css"><script src="/static/reading.js"></script></head><body class="%s">%s</body></html>'
               % (attr, html.escape(title), '<link rel="stylesheet" href="/static/shell.css">' if shell else "",
                  "vn" if shell else "", body))
        return HTMLResponse(doc, status_code=status)

    def theme_of(who: dict) -> str:
        return themesmod.clean((users.get(who["user"]) or {}).get("theme")) or themesmod.DEFAULT

    def login_page(error: str = "", status: int = 200) -> HTMLResponse:
        err = '<p class="err" role="alert">%s</p>' % html.escape(error) if error else ""
        return page_doc(
            '<main class="card"><h1>%s</h1><p class="sub">Sign in to continue.</p>%s'
            '<form method="post" action="/login"><label for="un">Username</label>'
            '<input id="un" name="username" autocomplete="username" autocapitalize="none" spellcheck="false" required autofocus>'
            '<label for="pw">Password</label>'
            '<input id="pw" name="password" type="password" autocomplete="current-password" required>'
            '<button type="submit">Sign in</button></form>'
            # shown by passkey-login.js only on a device that can use a passkey (fingerprint or screen lock)
            '<div class="passkey-signin" id="passkey-signin" hidden><p class="sub">or</p>'
            '<button type="button" id="passkey-button">Sign in with fingerprint</button>'
            '<p class="err" id="passkey-error" role="alert" hidden></p></div>'
            '<script src="/static/passkey-login.js" defer></script></main>' % (html.escape(cfg.brand), err),
            title="Sign in - " + cfg.brand, status=status)

    def shell(who: dict) -> HTMLResponse:
        brand, name = html.escape(cfg.brand), html.escape(who.get("name") or who["user"])
        body = ('<div class="vn-shell" id="vn-shell">'
                '<aside class="vn-side" id="vn-side" aria-label="Main">'
                '<div class="vn-side-head"><span class="vn-brand">%s</span>'
                '<button type="button" class="vn-icon vn-close" id="vn-close" aria-label="Close menu">&times;</button></div>'
                '<nav id="vn-nav" aria-label="Pages"></nav><div id="vn-install"></div>'
                '<div class="vn-side-foot"><span class="vn-user" title="Signed in as %s">%s</span>'
                '<a class="vn-gear" id="vn-gear" href="#" aria-label="Settings" title="Settings" hidden>'
                '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
                '<circle cx="12" cy="12" r="3.2"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.9l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.9-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.9.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.9 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.9l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.9.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.9-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.9V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/></svg></a>'
                '<form class="vn-out" id="vn-out" method="post" action="/logout"><button type="submit">Sign out</button></form></div></aside>'
                '<div class="vn-scrim" id="vn-scrim"></div>'
                '<div class="vn-content"><header class="vn-bar"><button type="button" class="vn-icon" id="vn-menu" aria-label="Open menu" '
                'aria-controls="vn-side" aria-expanded="false">&#9776;</button><span class="vn-brand">%s</span></header>'
                '<main id="vn-root"></main></div></div>'
                '<script src="/static/vendor/react.production.min.js"></script>'
                '<script src="/static/vendor/react-dom.production.min.js"></script>'
                '<script src="/shell-config.js"></script><script src="/static/shim.js"></script>'
                % (brand, html.escape(who["user"]), name, brand))
        return page_doc(body, cfg.brand, shell=True, theme=theme_of(who))

    def allowed(who: dict, key: str, enabled: set[str]) -> bool:
        selection = who.get("pages")
        if who["role"] == "user":
            if not cfg.allows("user", "use") or key not in available_user_pages:
                return False
            if key == "home":                              # everyone's own start page (app/personal_home.py)
                return True
            if key in shared_pages:                        # a shared page: only for the people an owner chose
                return selection is not None and key in selection
            return key in USER_PAGES and key in (enabled if selection is None else selection)
        return selection is None or key in selection or key in OWNER_PAGES or (who["role"] == "owner" and key == "settings")

    def page_allowed(who: dict, page: dict, enabled: set[str]) -> bool:
        key = "mail" if page["requires"] == "mail" else page["id"]
        if who["role"] == "user":
            return allowed(who, key, enabled)
        return allowed(who, key, enabled) and cfg.allows(who["role"], page["permission"])

    @app.exception_handler(RequestValidationError)
    async def validation_error(request: Request, error: RequestValidationError):
        if request.url.path.startswith(("/api/people", "/api/nextcloud/connection")):
            return JSONResponse({"detail": "Check the fields and try again."}, status_code=422)
        return await request_validation_exception_handler(request, error)

    def deny(who, permission: str):
        """None if allowed. Otherwise the right refusal: sign in first, or 'not for your role'."""
        if not who:
            return JSONResponse({"detail": "Not signed in."}, status_code=401)
        if not cfg.allows(who["role"], permission):
            return JSONResponse({"detail": "Not allowed for your role."}, status_code=403)
        return None

    def guard(request: Request, permission: str, *, write: bool = False, plain_origin: bool = False, also=None):
        """The checks every signed-in route needs, in one place and always in the same order:
        signed in -> role -> ``also(who)`` (for example "is this your run") -> same origin (when the route changes something).
        Returns (who, None) when the request may go on, or (None, the refusal to send back)."""
        who = current(request)
        refused = deny(who, permission) or (also(who) if also else None)
        if not refused and write and not same_origin(request):
            refused = PlainTextResponse("Bad origin.", status_code=403) if plain_origin else JSONResponse({"detail": "Bad origin."}, status_code=403)
        return (None, refused) if refused else (who, None)

    @app.middleware("http")
    async def headers(request: Request, call_next):
        path = request.url.path
        resp = None
        if path not in ("/change-password", "/logout", "/healthz") and not path.startswith(("/static/", "/instance/")):
            user = session_user(request)
            if user and user.get("temporary"):
                resp = (JSONResponse({"detail": "Change your temporary password first."}, status_code=403)
                        if path.startswith("/api/") or path == "/shell-config.js"
                        else RedirectResponse("/change-password", status_code=303))
            elif user and user["role"] == "user" and path.rstrip("/") in owner_data_paths:
                message = "This page is not part of your role."
                resp = (JSONResponse({"detail": message}, status_code=403) if path.startswith("/api/")
                        else PlainTextResponse(message, status_code=403))
            elif user:
                key = next((key for prefix, key in API_PAGES.items() if path == prefix or path.startswith(prefix + "/")), None)
                if path == "/api/nextcloud/connection" or path.startswith("/api/nextcloud/connection/"):
                    enabled = user_pages.enabled()
                    permitted = any(allowed(user, area, enabled) for area in ("settings", "files", "calendar"))
                elif path in PWA_FILES:
                    permitted = True                       # the installed app's own files: whoever is signed in may install it
                elif user["role"] == "user" and (path == "/api/overview" or path.startswith("/api/overview/")):
                    permitted = False                      # the owners' overview (notes, jobs, everybody's chats); people get /api/home
                else:
                    permitted = not key or allowed(user, key, user_pages.enabled())
                if not permitted:
                    resp = JSONResponse({"detail": "This page is not part of your role."}, status_code=403)
                elif needs_own_agent(user, path):
                    resp = JSONResponse({"detail": NO_AGENT_MESSAGE, "no_agent": True}, status_code=403)
        if resp is None:
            resp = await call_next(request)
        resp.headers["X-Content-Type-Options"] = "nosniff"
        resp.headers["Referrer-Policy"] = "same-origin"      # "no-referrer" would make browsers send "Origin: null"
        resp.headers["X-Frame-Options"] = "DENY"
        # strict by default; audio and images made in the browser (recording, read-aloud, picture previews, the 3D stage's textures) are the only extras.
        # Inline styles are
        # allowed because the terminal library sets them (styles cannot run code).
        # a response that already carries a sandbox policy (a file shown in the browser) keeps it: it is stricter than this one
        if not resp.headers.get("content-security-policy", "").startswith("sandbox"):
            resp.headers["Content-Security-Policy"] = ("default-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self' blob:; script-src 'self'; style-src 'self' 'unsafe-inline'; "
                                                       "frame-ancestors 'none'; form-action 'self'; base-uri 'none'")
        if path == VISUAL_FRAME:
            # the host page for interactive visuals in chat (static/pages/visuals.js): it may be framed by this site only, runs
            # sandboxed even if opened directly, and may run inline code but reach nothing: no requests, no forms, no plugins.
            resp.headers["X-Frame-Options"] = "SAMEORIGIN"
            resp.headers["Content-Security-Policy"] = VISUAL_FRAME_CSP
        resp.headers["Permissions-Policy"] = "camera=(), geolocation=(), payment=(), usb=()"
        resp.headers["Cross-Origin-Opener-Policy"] = "same-origin"
        if secure_cookie:                                     # HTTPS installs only; plain-HTTP local development must not pin a browser to HTTPS
            resp.headers["Strict-Transport-Security"] = "max-age=31536000"
        if not request.url.path.startswith(("/static/", "/instance/")):
            resp.headers["Cache-Control"] = "no-store"
        return resp

    # ---- open routes -------------------------------------------------------------------------------------------
    @app.get("/healthz")
    async def healthz():
        return {"ok": True}

    def serve_from(root: Path, path: str):
        target = (root / path).resolve()
        if root not in target.parents or not target.is_file():
            return PlainTextResponse("Not found.", status_code=404)
        ctype = "text/javascript" if target.suffix == ".js" else (mimetypes.guess_type(str(target))[0] or "application/octet-stream")
        return FileResponse(target, media_type=ctype, headers={"Cache-Control": "no-cache"})

    @app.get("/static/{path:path}")
    async def static_file(path: str):
        return serve_from(STATIC, path)

    @app.get("/instance/theme.css")
    async def instance_theme():
        css = theme_file.read_text(encoding="utf-8") if theme_file.is_file() else "/* no instance theme */"
        return Response(css, media_type="text/css", headers={"Cache-Control": "no-cache"})

    @app.get("/instance/static/{path:path}")
    async def instance_static_file(path: str):
        return serve_from(instance_static, path)

    # ---- login ---------------------------------------------------------------------------------------------------
    first_run = firstrun.mount(app, cfg, users, throttle, page_doc, same_origin, client_address)     # /setup: the first owner, made in the browser

    @app.get("/login")
    async def login_get(request: Request):
        if first_run.open():                      # a brand-new install has nobody to sign in yet
            return RedirectResponse("/setup", status_code=303)
        return RedirectResponse("/", status_code=303) if current(request) else login_page()

    @app.post("/login")
    async def login_post(request: Request):
        if not same_origin(request):
            return PlainTextResponse("Bad origin.", status_code=403)
        ip = client_address(request)
        body = (await request.body())[:4096].decode("utf-8", "replace")
        form = parse_qs(body)
        username = ((form.get("username") or [""])[0]).strip().lower()[:64]
        password = (form.get("password") or [""])[0]
        keys = ["ip:" + ip, "user:" + username]
        left = max(throttle.locked(k) for k in keys)
        if left:
            return login_page("Too many wrong passwords. Try again in %d minutes." % ((left + 59) // 60), 429)
        user = users.get(username) if username else None
        stored = user["hash"] if user else _DUMMY_HASH
        # the slow password check runs in a worker thread so one login never freezes every other request
        good = bool(password) and await asyncio.to_thread(verify_password, password, stored)
        if not (good and user and not user.get("paused") and cfg.valid_role(user["role"])):
            throttle.failed(keys[0])                           # one address: locked after a few wrong passwords
            if user:                                           # one name: only a flood from many addresses locks it, and briefly, so a stranger cannot keep the real person out
                throttle.failed(keys[1], max_fails=cfg.max_fails * 6, lock_s=min(cfg.lock_minutes * 60, 300))
            await asyncio.sleep(0.4)
            return login_page("Wrong username or password.", 401)
        for k in keys:
            throttle.ok(k)
        return sign_in(user, stored, "/change-password" if user.get("temporary") else "/")

    def sign_in(user: dict, stored: str, target: str, resp=None):
        resp = resp if resp is not None else RedirectResponse(target, status_code=303)
        # SameSite=Lax, not Strict: phones open an installed app, a notification or a link from another app as a navigation
        # "from elsewhere", and a Strict cookie is left out of it, so the person landed on the sign-in page every time.
        # Lax still keeps the cookie off cross-site form posts and fetches, and every route that changes something
        # also checks the origin (guard(write=True), same_origin), so other sites still cannot act as the person.
        resp.set_cookie(cookie, sessions.create(user["username"], credential(stored, user)), max_age=30 * 24 * 3600, path="/",
                        secure=secure_cookie, httponly=True, samesite="lax")
        return resp

    def change_password_page(error="", status=200):
        message = '<p class="err" role="alert">%s</p>' % html.escape(error) if error else ""
        return page_doc('<main class="card"><h1>Change your password</h1>'
                        '<p class="sub">Choose a new password with at least 12 characters.</p>' + message +
                        '<form method="post" action="/change-password">'
                        '<label for="new-password">New password</label>'
                        '<input id="new-password" name="password" type="password" autocomplete="new-password" minlength="12" maxlength="256" required autofocus>'
                        '<label for="confirm">Confirm new password</label>'
                        '<input id="confirm" name="confirm" type="password" autocomplete="new-password" minlength="12" maxlength="256" required>'
                        '<button type="submit">Change password</button></form>'
                        '<form method="post" action="/logout"><button type="submit">Sign out</button></form></main>',
                        title="Change password - " + cfg.brand, status=status)

    @app.get("/change-password")
    async def change_password_get(request: Request):
        user = session_user(request)
        if not user or not user.get("temporary"):
            return RedirectResponse("/" if user else "/login", status_code=303)
        return change_password_page()

    @app.post("/change-password")
    async def change_password_post(request: Request):
        user = session_user(request)
        if not user or not user.get("temporary"):
            return RedirectResponse("/" if user else "/login", status_code=303)
        if not same_origin(request):
            return PlainTextResponse("Bad origin.", status_code=403)
        form = parse_qs((await request.body())[:8192].decode("utf-8", "replace"))
        password = form.get("password", [""])[0]
        if password != form.get("confirm", [""])[0]:
            return change_password_page("The passwords did not match.", 422)
        if len(password) > 256:
            return change_password_page("Use at most 256 characters.", 422)
        try:
            new_hash = await asyncio.to_thread(users.set_password, user["username"], password, expected_hash=user["hash"])
        except UserError as error:
            return change_password_page(str(error), 422)
        sessions.delete(request.cookies.get(cookie))
        return sign_in(user, new_hash, "/")

    # ---- passkeys: sign in with the device's fingerprint or screen lock (app/passkeys.py) -------------------------------
    passkeys = Passkeys(cfg.data_dir / "passkeys.json")

    def site_of(request: Request) -> tuple[str, str]:
        """(rp id, origin) for passkeys: the address the browser used, which Caddy and same_origin() already vouch for."""
        host = request.headers.get("host", "")
        return host.rsplit(":", 1)[0] if not host.startswith("[") else host, ("https://" if secure_cookie else "http://") + host

    async def json_body(request: Request, limit: int = 32768) -> dict:
        raw = (await request.body())[:limit]
        try:
            body = json.loads(raw.decode("utf-8") or "{}")
        except (ValueError, UnicodeDecodeError):
            return {}
        return body if isinstance(body, dict) else {}

    def passkey_refused(message: str, status: int = 400):
        return JSONResponse({"detail": message}, status_code=status)

    @app.post("/login/passkey/options")
    async def passkey_sign_in_options(request: Request):
        if not same_origin(request):
            return passkey_refused("Bad origin.", 403)
        left = throttle.locked("ip:" + client_address(request))
        if left:
            return passkey_refused("Too many tries. Try again in %d minutes." % ((left + 59) // 60), 429)
        try:
            return passkeys.sign_in_options(site_of(request)[0])
        except PasskeyError as error:
            return passkey_refused(str(error), 429)

    @app.post("/login/passkey")
    async def passkey_sign_in(request: Request):
        if not same_origin(request):
            return passkey_refused("Bad origin.", 403)
        key = "ip:" + client_address(request)
        left = throttle.locked(key)
        if left:
            return passkey_refused("Too many tries. Try again in %d minutes." % ((left + 59) // 60), 429)
        body = await json_body(request)
        rp_id, origin = site_of(request)
        try:
            response = body.get("response") if isinstance(body.get("response"), dict) else {}
            username = await asyncio.to_thread(passkeys.sign_in, body.get("token"), body.get("id"), response, rp_id, origin)
        except PasskeyError as error:
            throttle.failed(key)
            return passkey_refused(str(error), 401)
        user = users.get(username)
        if not user or user.get("paused") or not cfg.valid_role(user["role"]):
            throttle.failed(key)
            return passkey_refused("This account cannot sign in right now.", 403)
        throttle.ok(key)
        target = "/change-password" if user.get("temporary") else "/"
        return sign_in(user, user["hash"], target, JSONResponse({"next": target}))

    @app.get("/api/passkeys")
    async def passkey_list(request: Request):
        who, refused = guard(request, "use")
        return refused or {"passkeys": passkeys.list(who["user"])}

    @app.post("/api/passkeys/options")
    async def passkey_add_options(request: Request):
        who, refused = guard(request, "use", write=True)
        if refused:
            return refused
        try:
            return passkeys.add_options(who["user"], who.get("name") or who["user"], site_of(request)[0], cfg.brand)
        except PasskeyError as error:
            return passkey_refused(str(error), 409)

    @app.post("/api/passkeys")
    async def passkey_add(request: Request):
        who, refused = guard(request, "use", write=True)
        if refused:
            return refused
        body = await json_body(request)
        rp_id, origin = site_of(request)
        try:
            response = body.get("response") if isinstance(body.get("response"), dict) else {}
            added = await asyncio.to_thread(passkeys.add, who["user"], body.get("token"), response, body.get("name"), rp_id, origin)
        except PasskeyError as error:
            return passkey_refused(str(error), 400)
        return JSONResponse(added, status_code=201)

    @app.post("/api/passkeys/remove")
    async def passkey_remove(request: Request):
        who, refused = guard(request, "use", write=True)
        if refused:
            return refused
        body = await json_body(request, 4096)
        if not passkeys.remove(who["user"], str(body.get("id") or "")):
            return passkey_refused("That passkey was not found.", 404)
        return {"ok": True}

    @app.post("/logout")
    async def logout(request: Request):
        if not same_origin(request):
            return PlainTextResponse("Bad origin.", status_code=403)
        sessions.delete(request.cookies.get(cookie))
        resp = RedirectResponse("/login", status_code=303)
        resp.delete_cookie(cookie, path="/", secure=secure_cookie, httponly=True, samesite="lax")
        return resp

    # ---- signed-in routes ----------------------------------------------------------------------------------------
    @app.get("/api/me")
    async def me(request: Request):
        who, refused = guard(request, "use")
        return refused or {"user": who["user"], "role": who["role"], "name": who["name"]}

    def _clean_look(raw):
        """The saved avatar look: a flat dict of short settings. Anything else is refused."""
        if not isinstance(raw, dict) or len(raw) > 40:
            return None
        out = {}
        for k, v in raw.items():
            if not isinstance(k, str) or not re.fullmatch(r"[A-Za-z]{1,24}", k):
                return None
            if isinstance(v, bool) or isinstance(v, (int, float)):
                out[k] = v
            elif isinstance(v, str) and len(v) <= 40:
                out[k] = v
            else:
                return None
        return out

    def _look_file(who):
        """Where a look is kept: owners and admins set the install's look (everyone sees it until they pick their own);
        a person with the user role keeps their own look, which nobody else sees."""
        if who["role"] == "user":
            return cfg.data_dir / "avatar-looks" / (who["user"] + ".json")
        return cfg.data_dir / "avatar-look.json"

    def _read_look(path):
        try:
            return _clean_look(json.loads(path.read_text(encoding="utf-8")))
        except (OSError, ValueError):
            return None

    def forget_look(username):
        try:
            (cfg.data_dir / "avatar-looks" / (username + ".json")).unlink()
        except OSError:
            pass

    @app.get("/api/avatar-look")
    async def avatar_look_get(request: Request):
        """How the agent looks to this person: their own look if they saved one, otherwise the install's. {"look": null} until one is saved."""
        who, refused = guard(request, "use")
        if refused:
            return refused
        own = _read_look(_look_file(who))
        return {"look": own if own is not None else _read_look(cfg.data_dir / "avatar-look.json")}

    @app.put("/api/avatar-look")
    async def avatar_look_put(request: Request):
        who, refused = guard(request, "use", write=True, plain_origin=True)
        if refused:
            return refused
        if who["role"] != "user" and not cfg.allows(who["role"], "admin"):
            return JSONResponse({"detail": "Only owners change the agent's look."}, status_code=403)
        try:
            look = _clean_look((await request.json()).get("look"))
        except Exception:
            look = None
        if look is None:
            return JSONResponse({"detail": "That look is not valid."}, status_code=422)
        target = _look_file(who)
        target.parent.mkdir(parents=True, exist_ok=True)
        atomic_write_text(target, json.dumps(look))
        return {"ok": True}

    @app.get("/api/themes")
    async def themes_get(request: Request):
        """The color themes on offer and the one this person has picked."""
        who, refused = guard(request, "use")
        if refused:
            return refused
        return {"themes": themesmod.THEMES, "current": theme_of(who), "default": themesmod.DEFAULT}

    @app.put("/api/theme")
    async def theme_put(request: Request):
        """Save this person's own theme (everyone may choose theirs; it changes nothing for anyone else)."""
        who, refused = guard(request, "use", write=True, plain_origin=True)
        if refused:
            return refused
        try:
            theme = themesmod.clean((await request.json()).get("theme"))
        except Exception:
            theme = None
        if theme is None:
            return JSONResponse({"detail": "That theme does not exist."}, status_code=422)
        users.set_theme(who["user"], theme)
        return {"ok": True, "current": theme}

    @app.get("/api/health")
    async def health(request: Request):
        """Yes/no answers about the connections to Hermes. Owners only. Never returns a secret."""
        _, refused = guard(request, "admin")
        return refused or await hermes.health()

    @app.get("/api/overview")
    async def overview_route(request: Request):
        """Everything the Home page shows. Infrastructure parts are included only for roles that may see them."""
        who, refused = guard(request, "use")
        return refused or await overview.home(infra=cfg.allows(who["role"], "admin"), personal=cfg.allows(who["role"], "admin"))

    @app.get("/api/tool-activity")
    async def tool_activity_route(request: Request):
        """The agent's latest tool call (kind, name, time), for the glowing tool icons. Owners only; never any arguments."""
        _, refused = guard(request, "admin")
        return refused or await overview.tool_activity()

    @app.get("/api/systems")
    async def systems_route(request: Request):
        _, refused = guard(request, "admin")
        return refused or await overview.systems_page()

    # ---- asking the agent: start a run, watch it, stop it, answer an approval (one at a time per person) -------------
    RUN_ID = RUN_ID_RE
    TERMINAL = {"completed", "failed", "cancelled", "interrupted"}
    last_run: dict[str, dict] = {}                     # username -> {"id": run id, "at": monotonic time}
    owner_of: dict[tuple[str, str], str] = {}          # (endpoint, run id) -> username (bounded)

    def own_run(who, run_id: str, endpoint: str):
        """Refusal unless this run is the person's own (owners may look at any run)."""
        if not RUN_ID.match(run_id or ""):
            return JSONResponse({"detail": "Invalid run id."}, status_code=400)
        if owner_of.get((endpoint, run_id)) != who["user"] and not cfg.allows(who["role"], "admin"):
            return JSONResponse({"detail": "Not your run."}, status_code=403)
        return None

    def public_run(run: dict) -> dict:
        err = run.get("error")
        if isinstance(err, dict):
            err = err.get("message")
        return {"run_id": run.get("run_id"), "status": run.get("status"), "output": run.get("output") if isinstance(run.get("output"), str) else None,
                "execution_generation": run.get("execution_generation"), "error": err[:400] if isinstance(err, str) else None,
                "pending_controls": run.get("pending_controls") if isinstance(run.get("pending_controls"), list) else []}

    @app.post("/api/ask")
    async def ask(request: Request):
        who, refused = guard(request, "use", write=True)
        if refused:
            return refused
        try:
            message = str((await request.json()).get("message", "")).strip()
        except ValueError:
            message = ""
        if not message:
            return JSONResponse({"detail": "Type a question first."}, status_code=400)
        if len(message) > 8000:
            return JSONResponse({"detail": "That message is too long."}, status_code=400)
        separate = agent_for(request)
        target = separate or hermes
        endpoint = separate.api_base if separate else ""
        prev = last_run.get(who["user"])
        if prev and prev["endpoint"] == endpoint:
            if time.monotonic() - prev["at"] < 1.0:
                return JSONResponse({"detail": "Slow down a moment."}, status_code=429)
            status, run = await target.api_call("GET", "/v1/runs/" + prev["id"])
            if status == 200 and run and run.get("status") not in TERMINAL:
                return JSONResponse({"detail": "%s is still working on your last question." % cfg.agent_name}, status_code=409)
        payload = {"input": message, "session_id": "ask-" + who["user"]}
        if not separate:
            payload.update(chat_model.override(who["user"]))
        status, run = await target.api_call("POST", "/v1/runs", payload)
        rid = run.get("run_id") if isinstance(run, dict) else None
        if status not in (200, 201, 202) or not isinstance(rid, str) or not RUN_ID.match(rid):
            return JSONResponse({"detail": "Could not reach %s right now." % cfg.agent_name}, status_code=502)
        last_run[who["user"]] = {"id": rid, "at": time.monotonic(), "endpoint": endpoint}
        owner_of[endpoint, rid] = who["user"]
        if len(owner_of) > 500:
            owner_of.pop(next(iter(owner_of)))
        return {"run_id": rid, "status": run.get("status", "started")}

    @app.get("/api/runs/{run_id}")
    async def run_get(run_id: str, request: Request):
        who, refused = guard(request, "use")
        if refused:
            return refused
        separate = agent_for(request)
        if refused := own_run(who, run_id, separate.api_base if separate else ""):
            return refused
        status, run = await (separate or hermes).api_call("GET", "/v1/runs/" + run_id)
        return public_run(run) if status == 200 and isinstance(run, dict) else JSONResponse({"detail": "Run not found."}, status_code=404)

    @app.post("/api/runs/{run_id}/stop")
    async def run_stop(run_id: str, request: Request):
        who, refused = guard(request, "use", write=True)
        if refused:
            return refused
        separate = agent_for(request)
        if refused := own_run(who, run_id, separate.api_base if separate else ""):
            return refused
        status, res = await (separate or hermes).api_call("POST", "/v1/runs/" + run_id + "/stop", {})
        return {"ok": status == 200, "status": (res or {}).get("status")}

    @app.post("/api/runs/{run_id}/approval")
    async def run_approval(run_id: str, request: Request):
        who, refused = guard(request, "admin", write=True)
        if refused:
            return refused
        if agent_for(request):
            return JSONResponse({"detail": "Approvals are available on the default agent only."}, status_code=403)
        if refused := own_run(who, run_id, ""):
            return refused
        try:
            body = await request.json()
        except ValueError:
            body = {}
        rid, choice = str(body.get("request_id", ""))[:200], body.get("choice")
        if not rid or choice not in ("once", "deny"):
            return JSONResponse({"detail": "Bad approval."}, status_code=400)
        payload = {"request_id": rid, "choice": choice}
        if isinstance(body.get("execution_generation"), int):
            payload["execution_generation"] = body["execution_generation"]
        status, res = await hermes.api_call("POST", "/v1/runs/" + run_id + "/approval", payload)
        return {"ok": status == 200, "status": (res or {}).get("status")}

    @app.get("/api/gate-check")
    async def gate_check(request: Request):
        """For the approval service: 200 only if the session cookie it replays belongs to someone who may approve (owners)."""
        who, refused = guard(request, "admin")
        return refused or {"ok": True, "user": who["user"]}

    @app.get("/shell-config.js")
    async def shell_config(request: Request):
        who = current(request)
        if not who:
            return PlainTextResponse("", status_code=401)
        enabled = user_pages.enabled()
        data = {"brand": cfg.brand, "agentName": cfg.agent_name, "user": who["user"], "name": who["name"], "role": who["role"],
                "settingsAdmin": cfg.allows(who["role"], "admin") and who["role"] != "user",
                "ownAgent": not cfg.user_chat_needs_own_agent or who["role"] != "user" or bool(who.get("separate_agent")),
                "nextcloudConfigured": configured["nextcloud"],
                "navGroups": cfg.nav_groups,
                "accordionNav": cfg.accordion_nav,
                "avatarPresets": cfg.avatar_presets,
                "navIcons": cfg.nav_icons,
                "pwa": ({"manifest": CHAT_PREFIX + "/manifest.webmanifest", "sw": CHAT_PREFIX + "/sw.js", "icon": CHAT_PREFIX + "/icon-192.png"} if cfg.push_enabled else None),
                "pages": [{k: p[k] for k in ("id", "path", "label", "plugin", "scripts", "styles", "group", "subgroup", "order", "nav", "icon", "share")}
                          for p in pages if page_allowed(who, p, enabled)]}
        return Response("window.__APP_CONFIG__=%s;" % json.dumps(data), media_type="text/javascript")

    @app.get("/")
    async def home(request: Request):
        who = current(request)
        return shell(who) if who else RedirectResponse("/login", status_code=303)

    def add_page(page: dict):
        async def page_route(request: Request):
            who = current(request)
            if not who:
                return RedirectResponse("/login", status_code=303)
            if not page_allowed(who, page, user_pages.enabled()):
                return page_doc('<main class="card"><h1>Not available</h1><p class="sub">This page is not part of your role.</p>'
                                '<p><a href="/">Back to the start</a></p></main>', "Not available", status=403)
            return shell(who)
        app.add_api_route(page["path"], page_route, methods=["GET"], response_class=HTMLResponse)

    def add_alias(alias: str, target: str):
        async def alias_route(request: Request):
            return RedirectResponse(target + ("?" + request.url.query if request.url.query else ""), status_code=303)
        app.add_api_route(alias, alias_route, methods=["GET"], include_in_schema=False)

    for pg in pages:
        if pg["path"] != "/":
            add_page(pg)
        for alias in pg.get("aliases", []):
            add_alias(alias, pg["path"])        # old addresses (such as links in earlier notifications) land on the page

    taken = {pg["path"] for pg in pages} | {a for pg in pages for a in pg.get("aliases", [])}
    for old, new in cfg.redirects.items():
        if old not in taken and old != "/" and not old.startswith("//") and not new.startswith("//"):
            add_alias(old, new)                  # an install's own list of old addresses (the instance file's [redirects])

    app.state.chat_owners = mount_chat(app, cfg, hermes, current, same_origin, agent_for)
    home_store = personal_home.mount(app, cfg, hermes, overview, current, same_origin, agent_for, lambda: app.state.chat_owners,
                                     model_override=chat_model.override)
    mount_code(app, cfg, hermes, current, same_origin, app.state.chat_owners)
    site_settings.mount(app, current, same_origin, throttle, overview,
                        {p["id"]: p["label"] for p in all_pages if p["id"] != "settings"},
                        lambda off: load_pages(HERE / "pages.json", cfg.instance_dir, off))
    mount_owner_pages(app, cfg, hermes, current, same_origin, users)
    mount_people(app, cfg, users, sessions, user_pages, agents, current, same_origin, page_catalog, forget_passkeys=lambda username: (passkeys.forget(username), home_store.forget(username), forget_look(username)),
                 shared_pages=shared_pages)
    mount_connections_status(app, cfg, hermes, current)
    app.state.users = users
    app.state.sessions = sessions
    app.state.config = cfg
    return app
