"""Owner-facing setup for an OpenAI-compatible chat endpoint, and a test that lists the models such an endpoint serves."""
import ipaddress
from urllib.parse import urlsplit

import httpx
from fastapi import APIRouter, HTTPException, Request

MAX_DISCOVERED = 100                           # how many model ids a test answer may carry
PROBE_TIMEOUT_S = 10.0


async def probe_endpoint(base_url: str, api_key: str) -> dict:
    """Ask a model endpoint which models it serves (an OpenAI-style /models list). The key is only ever sent as a header and
    never appears in the answer. Returns {"ok": True, "models": [...]} or {"ok": False, "error": "..."}."""
    url = base_url.strip().rstrip("/")
    if url.endswith("/models"):
        url = url[: -len("/models")]
    headers = {"Authorization": "Bearer " + api_key} if api_key else {}
    try:
        async with httpx.AsyncClient(timeout=PROBE_TIMEOUT_S, follow_redirects=False) as client:
            answer = await client.get(url + "/models", headers=headers)
    except Exception:
        return {"ok": False, "error": "The endpoint did not answer."}
    if answer.status_code != 200:
        return {"ok": False, "error": "The endpoint answered with status %d." % answer.status_code}
    try:
        data = answer.json()
    except ValueError:
        return {"ok": False, "error": "The endpoint did not answer with a model list."}
    rows = data.get("data") if isinstance(data, dict) else None
    models = [row["id"] for row in (rows or [])
              if isinstance(row, dict) and isinstance(row.get("id"), str) and row["id"]]
    return {"ok": True, "models": models[:MAX_DISCOVERED]}


def valid_endpoint(url):
    try:
        parts = urlsplit(url)
        host = parts.hostname
        port = parts.port
        if not host or port == 0 or parts.username is not None or parts.password is not None:
            return False
        if parts.query or parts.fragment or any(c.isspace() or ord(c) < 32 or c == "\\" for c in url):
            return False
        if parts.scheme == "https":
            return True
        if parts.scheme != "http":
            return False
        return host == "localhost" or ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False


def model_setup_router(hermes):
    router = APIRouter()

    @router.get("/model")
    async def current_model():
        status, data = await hermes.dash_call("GET", "/api/model/info", timeout=12, allow_redirects=False)
        if status != 200 or not isinstance(data, dict):
            raise HTTPException(502, "The runtime could not report its model.")
        return {k: data[k] for k in ("model", "provider") if isinstance(data.get(k), str)}

    @router.post("/model")
    async def save_model(request: Request):
        try:
            body = await request.json()
        except ValueError:
            raise HTTPException(400, "Invalid setup form.") from None
        if not isinstance(body, dict):
            raise HTTPException(400, "Invalid setup form.")
        model, url, key = (body.get(k, "") for k in ("model", "base_url", "api_key"))
        if not all(isinstance(v, str) for v in (model, url, key)):
            raise HTTPException(400, "Invalid setup form.")
        model, url = model.strip(), url.strip()
        if not model or len(model) > 256 or len(key) > 8192 or len(url) > 2048 or not valid_endpoint(url):
            raise HTTPException(400, "Enter a model ID and an HTTPS base URL (HTTP is allowed on loopback).")
        payload = dict(scope="main", provider="custom", model=model, base_url=url, api_key=key,
                       confirm_expensive_model=body.get("confirm") is True)
        status, result = await hermes.dash_call("POST", "/api/model/set", payload, timeout=60, allow_redirects=False)
        if status == 200 and isinstance(result, dict):
            if result.get("confirm_required"):
                return {"confirm_required": True}
            if result.get("ok") is True:
                return {"ok": True}
        raise HTTPException(400 if status in (400, 422) else 502,
                            "The runtime could not save this model. Check the endpoint, model ID and key.")

    @router.post("/model/test")
    async def test_model(request: Request):
        """Test the endpoint the form holds: does it answer, and which models does it serve? (The key stays on the server.)"""
        try:
            body = await request.json()
        except ValueError:
            raise HTTPException(400, "Invalid setup form.") from None
        if not isinstance(body, dict):
            raise HTTPException(400, "Invalid setup form.")
        url, key = body.get("base_url", ""), body.get("api_key", "")
        if not isinstance(url, str) or not isinstance(key, str):
            raise HTTPException(400, "Invalid setup form.")
        url = url.strip()
        if not url or len(url) > 2048 or len(key) > 8192 or not valid_endpoint(url):
            raise HTTPException(400, "Enter the endpoint address (HTTPS, or HTTP on this machine).")
        return await probe_endpoint(url, key)

    return router
