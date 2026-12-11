import pytest

from conftest import PW, PW2, login
from config import Config
from main import make_app
from fastapi.testclient import TestClient

SITE = "/api/site-settings"


@pytest.mark.parametrize("method", ("GET", "PUT", "DELETE"))
def test_site_routes_require_owner(make, method):
    client = make(users=(("test-owner", "owner", PW), ("test-user", "user", PW2)))
    assert client.request(method, SITE).status_code == 401
    login(client, "test-user", PW2)
    assert client.request(method, SITE).status_code == 403
    login(client, "test-owner", PW)
    body = {"json": client.get(SITE).json()["values"]} if method == "PUT" else {}
    assert client.request(method, SITE, **body).status_code == 200


def test_site_overrides_and_restart_boundary(make, cfg):
    cfg.systems = {"websites": [{"name": "Example"}], "services": []}
    client = make()
    login(client)
    original = client.get(SITE).json()["values"]
    values = dict(original, brand="Updated site", agent_name="Test Agent", pages_disabled=["media"],
                  max_fails=2, lock_minutes=3, services=[{"name": "Test service"}])
    saved = client.put(SITE, json=values)
    assert saved.status_code == 200
    assert saved.json()["pending_restart"] == ["pages_disabled"]
    assert "Updated site" in client.get("/shell-config.js").text
    assert client.get("/api/systems").json()["services"][0]["name"] == "Test service"
    assert client.get("/media").status_code == 200
    restarted = TestClient(make_app(Config(data_dir=cfg.data_dir, instance_dir=cfg.instance_dir)),
                           base_url="https://app.test", follow_redirects=False)
    login(restarted)
    assert restarted.get("/media").status_code == 404
    assert restarted.get(SITE).json()["pending_restart"] == []
    assert client.delete(SITE).json()["values"] == original


def test_overlay_page_may_take_a_disabled_core_pages_address(make, cfg):
    # an install hides the core Kanban page and puts its own placeholder at /kanban
    import json
    (cfg.instance_dir / "pages.d").mkdir(parents=True, exist_ok=True)
    (cfg.instance_dir / "pages.d" / "local.json").write_text(json.dumps([{
        "id": "kanban-soon", "path": "/kanban", "label": "Kanban", "plugin": "kanban-soon", "scripts": ["/static/x.js"]}]))
    cfg.pages_disabled = ["kanban"]
    client = make()                                       # starts without "repeats an id or a path"
    login(client)
    site = client.get(SITE).json()
    assert "kanban" in site["pages"]                        # still offered in Site, so it can be switched on later
    # switching the core page back on would clash with the placeholder: refused, so the next start can't fail
    clash = client.put(SITE, json=dict(site["values"], pages_disabled=[]))
    assert clash.status_code == 422
    assert "same address" in clash.json()["detail"]
