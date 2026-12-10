"""Read-only, owner-only connectivity checks without configuration values."""
import asyncio
from urllib.parse import quote

import httpx
from fastapi import HTTPException, Request


async def check_http(client, origin, path, *, headers=None, auth=None, method="GET"):
    async with client.stream(method, origin.rstrip("/") + path, headers=headers, auth=auth) as response:
        return response.is_success


def check_mail(cfg):
    from mail_backend import _VerifiedIMAP4SSL, _VerifiedSMTPSSL

    with _VerifiedIMAP4SSL(cfg.mail_imap_host, cfg.mail_imap_port,
                           cfg.mail_imap_tls_server_name or cfg.mail_imap_host, timeout=4) as inbox:
        inbox.login(cfg.mail_address, cfg.mail_token)
    with _VerifiedSMTPSSL(cfg.mail_smtp_host, cfg.mail_smtp_port,
                          cfg.mail_smtp_tls_server_name or cfg.mail_smtp_host, timeout=4) as outbox:
        outbox.login(cfg.mail_address, cfg.mail_token)
    return True


def mount_connections_status(app, cfg, hermes, current):
    async def probe(label, configured, check):
        status = "not_set"
        if configured:
            try:
                status = "connected" if await asyncio.wait_for(check(), timeout=6) else "not_reachable"
            except Exception:
                status = "not_reachable"
        return {"label": label, "status": status}

    @app.get("/api/server-connections")
    async def server_connections(request: Request):
        who = current(request)
        if not who:
            raise HTTPException(401, "Not signed in.")
        if who["role"] != "owner":
            raise HTTPException(403, "Only owners can view server connections.")
        async with httpx.AsyncClient(timeout=4, follow_redirects=False) as client:
            api = getattr(hermes, "api_base", "")
            key = getattr(hermes, "api_key", "")
            dashboard = getattr(hermes, "dash_base", "")
            token = getattr(hermes, "dash_token", "")
            checks = (
                ("Hermes API", api and key, lambda: check_http(client, api, "/v1/models",
                    headers={"Authorization": "Bearer " + key})),
                ("Hermes dashboard", dashboard and token, lambda: check_http(client, dashboard, "/api/sessions?limit=1",
                    headers={"X-Hermes-Session-Token": token})),
                ("Mail server", cfg.mail_address and cfg.mail_token and cfg.mail_imap_host and cfg.mail_smtp_host,
                    lambda: asyncio.to_thread(check_mail, cfg)),
                ("Nextcloud", cfg.nextcloud_url and cfg.nextcloud_user and cfg.nextcloud_password,
                    lambda: check_http(client, cfg.nextcloud_url, "/remote.php/dav/files/" + quote(cfg.nextcloud_user, safe="") + "/",
                        method="PROPFIND", auth=(cfg.nextcloud_user, cfg.nextcloud_password),
                        headers={"Depth": "0", **({"Host": cfg.nextcloud_host} if cfg.nextcloud_host else {})})),
                ("Host helper", cfg.host_action_url and cfg.host_action_key,
                    lambda: check_http(client, cfg.host_action_url, "/status", headers={"X-Hostctl-Key": cfg.host_action_key})),
                ("Coding workspace", cfg.code_url and cfg.code_token,
                    lambda: check_http(client, cfg.code_url, "/projects", headers={"X-Code-Token": cfg.code_token})),
            )
            return {"connections": await asyncio.gather(*(probe(*args) for args in checks))}
