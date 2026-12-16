"""Synthetic plugin inventory, public metadata, and owner-only settings."""
import httpx
import pytest
from fastapi import HTTPException

from conftest import PW, PW2, login
import market_backend
import market_manage
from plugin_settings import plugin_id
from test_market import Upstream
from test_market_manage import FakeHermes, H, P

S = "/api/plugins/atrium-settings/plugin-settings"
DETAIL = S + "/" + plugin_id("tools/notes")
SECRET = "synthetic-private-input"


@pytest.fixture
def plugins(make, monkeypatch):
    upstream = Upstream()
    monkeypatch.setattr(market_backend.httpkit, "shared", lambda **kw: httpx.AsyncClient(transport=httpx.MockTransport(upstream), **kw))
    h = FakeHermes()
    h.rows = [
        {"name": "notes", "key": "tools/notes", "source": "bundled", "version": "1", "status": "enabled",
         "install_dir": "/private/folder", "settings_schema": [
             {"key": "enabled", "label": "Enabled", "type": "boolean", "value": False},
             {"key": "limit", "type": "number", "default": 0},
             {"key": "format", "type": "enum", "choices": ["short", "long"]},
             {"key": "options", "type": "json", "value": []},
             {"key": "title", "type": "string", "required": True, "value": "Inbox"},
             {"key": "token", "type": "secret", "env": "NOTES_TOKEN", "value": SECRET, "default": SECRET, "has_value": True}]},
        {"name": "notes", "key": "memory/notes", "source": "user", "status": "disabled"},
        {"name": "second", "key": "second", "catalog_name": "beta", "source": "user",
         "settings_schema": [{"key": "active", "type": "boolean", "value": True}]}]
    h.saved = []
    h.fail = None

    async def ws(hermes, method, params, timeout=120):
        assert method == "plugins.manage"
        if params["action"] == h.fail:
            raise HTTPException(400, SECRET)
        if params["action"] == "list":
            return {"plugins": h.rows}
        assert params["action"] == "settings"
        h.saved.append(params)
        return {"ok": True, "plugin": h.rows[0]}

    monkeypatch.setattr(market_manage, "ws_call", ws)
    c = make(users=(("alice", "owner", PW), ("bob", "user", PW2)), hermes=h)
    return c, h


def test_full_inventory_with_duplicate_names_and_catalog_alias(plugins):
    c, h = plugins
    login(c, "bob", PW2)
    h.rows.extend({"key": f"extra-{i}", "name": f"extra-{i}", "source": "bundled"} for i in range(59))
    data = c.get(P + "/plugins/discover").json()
    assert data["total"] == 9 and data["installed"] == 62
    url = P + "/plugins?installed=true&sort=name&limit=30"
    rows = [r for offset in (0, 30, 60) for r in c.get(url + f"&offset={offset}").json()["items"]]
    assert len(rows) == len({r["name"] for r in rows}) == 62
    assert {r["title"] for r in rows if "notes" in r["title"]} == {"tools/notes", "memory/notes"}
    assert c.get(url + "&q=memory").json()["total"] == 1
    assert c.get(P + "/plugins?q=memory%2Fnotes").json()["total"] == 1
    assert c.get(P + "/plugins/item/beta").json()["settings_id"] == plugin_id("second")
    item_url = P + "/plugins/item/~" + plugin_id("tools/notes")
    item = c.get(item_url)
    assert item.json()["inventory_only"] and item.json()["tier"] == "bundled"
    for private in (SECRET, "NOTES_TOKEN", "settings_schema", "/private/folder", "Inbox"):
        assert private not in item.text and private not in str(rows)
    login(c)
    assert c.delete(item_url, headers=H).status_code == 404
    assert not h.sent


def test_catalog_fallback_is_explicit(plugins):
    c, h = plugins
    login(c)
    h.fail = "list"
    d = c.get(P + "/plugins/discover").json()
    assert d["inventory_available"] is False and d["installed"] == 1
    assert c.get(P + "/plugins?installed=true").json()["total"] == 1
    r = c.get(S)
    assert r.status_code == 502 and SECRET not in r.text


def test_guards_and_no_secret_echo(plugins):
    c, h = plugins
    assert c.get(S).status_code == 401
    login(c, "bob", PW2)
    assert c.get(S).status_code == c.get(DETAIL).status_code == 403
    body = {"secrets": {"token": SECRET}}
    assert c.post(DETAIL, json=body, headers=H).status_code == 403
    login(c)
    assert c.post(DETAIL, json=body, headers={"origin": "https://other.invalid"}).status_code == 403
    assert not h.sent and not h.saved
    listing = c.get(S)
    assert len(listing.json()["plugins"]) == 2 and "Inbox" not in listing.text
    r = c.get(DETAIL)
    assert SECRET not in r.text and "NOTES_TOKEN" not in r.text
    fields = r.json()["fields"]
    assert fields[0]["value"] is False and fields[1]["value"] == 0
    assert fields[-1]["has_value"] and "value" not in fields[-1]
    assert c.get(S + "/" + plugin_id("memory/notes")).status_code == 404


def test_separate_key_store_and_changed_fields(plugins):
    c, h = plugins
    login(c)
    values = {"enabled": True, "limit": 2.5, "format": "short", "options": {"a": 1}}
    r = c.post(DETAIL, json={"values": values, "secrets": {"token": SECRET}}, headers=H)
    assert r.json() == {"ok": True}
    assert h.sent == [("PUT", "/api/env", {"key": "NOTES_TOKEN", "value": SECRET})]
    assert h.saved == [{"action": "settings", "key": "tools/notes", "values": values}]
    h.fail = "settings"
    r = c.post(DETAIL, json={"secrets": {"token": SECRET}}, headers=H)
    assert r.status_code == 502 and SECRET not in r.text and "Reload" in r.text
    h.fail = None
    h.answers[("PUT", "/api/env")] = (400, {"detail": SECRET})
    r = c.post(DETAIL, json={"secrets": {"token": SECRET}}, headers=H)
    assert r.status_code == 502 and SECRET not in r.text


def test_validate_before_writing_and_recheck_manifest(plugins):
    c, h = plugins
    login(c)
    for key, value in [("enabled", 1), ("limit", True), ("options", "bad"), ("format", "other"), ("title", ""),
                       ("unknown", 1), ("token", SECRET)]:
        r = c.post(DETAIL, json={"values": {key: value}, "secrets": {"token": SECRET}}, headers=H)
        assert r.status_code == 400 and SECRET not in r.text
    for secrets in [{"NOTES_TOKEN": SECRET}, {"title": SECRET}, {"token": "two\nlines"}, {"token": ""}]:
        assert c.post(DETAIL, json={"secrets": secrets}, headers=H).status_code == 400
    h.rows.pop(0)
    assert c.post(DETAIL, json={"values": {"enabled": True}}, headers=H).status_code == 404
    assert not h.sent and not h.saved
