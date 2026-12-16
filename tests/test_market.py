"""The Market (app/market_backend.py): Hermes's plugin catalog to browse, the public feed's extras, and the picture and readme proxy.
Synthetic only: Hermes's catalog route, the feed, the pictures and the readmes are all answered here, nothing reaches the network."""
import json

import httpx
import pytest

import market_backend
from conftest import PW, PW2, login
from hermes import Hermes

P = "/api/plugins/atrium-market"
TOKEN = "synthetic-dash-token"
PNG = b"\x89PNG\r\n\x1a\n" + b"0" * 64


def entry(name, tier="community", category="tools", **extra):
    return {"name": name, "title": name.title(), "description": "Does %s things." % name, "maintainer": "Maker of " + name, "tier": tier,
            "category": category, "version": "1.0.0", "repo": "https://github.com/example/" + name, "docs_url": "https://docs.example/" + name,
            "sha": "a" * 40, "subdir": "", "requires_hermes": ">=0.22.0", "platforms": ["linux"], "image": "", "screenshots": [],
            "capabilities": {"provides_tools": [name + "_tool"], "provides_hooks": [], "provides_middleware": [], "requires_env": ["EXAMPLE_KEY"]},
            "known_issues": [], "installed": False, "installed_sha": None, "update_available": False, "runtime_status": None, "default": False,
            "readme": True} | extra


ENTRIES = [
    entry("alpha", "official", "memory", image="https://raw.githubusercontent.com/example/alpha/aaaa/banner.png",
          screenshots=["https://raw.githubusercontent.com/example/alpha/aaaa/one.png", "https://raw.githubusercontent.com/example/alpha/aaaa/two.svg"]),
    entry("beta", "official", "tools", installed=True, installed_sha="b" * 40, update_available=True, runtime_status="enabled"),
    entry("gamma", "verified", "web"),
    entry("tool-one"), entry("tool-two"), entry("tool-three"), entry("tool-four"),
    entry("lonely-voice", category="voice"),
    entry("odd-category", category="not-a-category"),
    entry("bad name!"),
]
FEED = [
    {"name": "alpha", "stars": 500, "featured": 2, "addedAt": "2026-10-01T00:00:00Z", "updatedAt": "2026-12-01T00:00:00Z",
     "readmeUrl": "https://raw.githubusercontent.com/example/alpha/aaaa/README.md"},
    {"name": "gamma", "stars": 900, "featured": 1, "addedAt": "2026-11-01T00:00:00Z", "updatedAt": "2026-11-02T00:00:00Z",
     "readmeUrl": "https://evil.example/README.md"},
    {"name": "tool-one", "stars": 40, "addedAt": "2026-12-10T00:00:00Z"},
    {"name": "tool-two", "stars": 30, "addedAt": "2026-09-10T00:00:00Z"},
    {"name": "tool-three", "stars": 20}, {"name": "tool-four", "stars": 10},
]
README = """<p align="center"><img src="https://x.example/a.png"></p>
# Alpha
<!-- hidden note -->
![banner](https://x.example/b.png)
Use **alpha** for <b>memory</b>.
<script>alert(1)</script>
```mermaid
graph TD; A-->B
```
"""


class Upstream:
    """Everything outside Atrium: Hermes's catalog route, the public feed, the pictures and readmes."""
    def __init__(self):
        self.calls = []
        self.catalog = {"entries": ENTRIES, "generated_at": "2026-12-15T00:00:00Z", "removed": []}
        self.catalog_status = 200
        self.feed_status = 200

    def __call__(self, request: httpx.Request) -> httpx.Response:
        url = str(request.url)
        self.calls.append(url)
        if url == "http://dash.test/api/dashboard/plugins/catalog":
            assert request.headers.get("x-hermes-session-token") == TOKEN
            return httpx.Response(self.catalog_status, json=self.catalog if self.catalog_status == 200 else {"detail": "no"})
        assert "x-hermes-session-token" not in request.headers, "the dashboard token must never go anywhere else"
        if url == market_backend.FEED_URL:
            return httpx.Response(self.feed_status, json=FEED)
        if url.endswith("/banner.png"):
            return httpx.Response(200, content=PNG, headers={"content-type": "image/png"})
        if url.endswith("/one.png"):
            return httpx.Response(302, headers={"location": "https://evil.example/one.png"})
        if url.endswith("/two.svg"):
            return httpx.Response(200, content=b"<svg/>", headers={"content-type": "image/svg+xml"})
        if url.endswith("/README.md"):
            return httpx.Response(200, text=README, headers={"content-type": "text/plain; charset=utf-8"})
        return httpx.Response(404)


@pytest.fixture
def upstream(monkeypatch):
    async def inventory(hermes):
        return [{"key": "beta", "name": "beta"}]
    monkeypatch.setattr(market_backend.plugin_settings, "installed_plugins", inventory)
    up = Upstream()
    monkeypatch.setattr(market_backend.httpkit, "shared", lambda **kw: httpx.AsyncClient(transport=httpx.MockTransport(up), **kw))
    return up


@pytest.fixture
def client(make, upstream):
    c = make(users=(("alice", "owner", PW), ("bob", "user", PW2)), hermes=Hermes(dash_base="http://dash.test", dash_token=TOKEN))
    login(c, "bob", PW2)                                  # browsing is for everyone signed in, not only owners
    return c


def test_browsing_needs_a_sign_in_and_no_owner(make, upstream):
    c = make(users=(("bob", "user", PW2),), hermes=Hermes(dash_base="http://dash.test", dash_token=TOKEN))
    assert c.get(P + "/plugins/discover").status_code == 401
    login(c, "bob", PW2)
    assert c.get(P + "/plugins/discover").status_code == 200


def test_the_front_page_has_featured_picks_tier_shelves_and_category_shelves(client, upstream):
    data = client.get(P + "/plugins/discover").json()
    assert TOKEN not in json.dumps(data)
    assert data["total"] == 9 and data["feed"] is True              # the entry with a bad name is dropped
    assert {x["name"] for x in data["featured"]} == {"gamma", "alpha"}
    assert data["featured"][0]["description"] == "Does %s things." % data["featured"][0]["name"]
    assert [t["tier"] for t in data["tiers"]] == ["official"]       # gamma, the one verified plugin, is featured, so it leaves its shelf
    assert [x["name"] for x in data["tiers"][0]["items"]] == ["beta"]
    shelves = {s["category"]: s for s in data["shelves"]}
    assert list(shelves) == ["tools"] and [x["name"] for x in shelves["tools"]["items"]] == ["tool-one", "tool-two", "tool-three", "tool-four"]
    assert sorted(x["name"] for x in data["more"]) == ["lonely-voice", "odd-category"] and data["more_count"] == 2
    card = data["featured"][0]
    assert not any(k.startswith("_") for k in card) and "repo" not in card and "sha" not in card


def test_featured_picks_turn_weekly_as_in_hermes_desktop():
    rows = [market_backend.row_from(e, {f["name"]: f for f in FEED}) for e in ENTRIES[:3]]
    week = market_backend.WEEK
    assert [r["name"] for r in market_backend.featured_picks(rows, 0)] == ["gamma", "alpha"]
    assert [r["name"] for r in market_backend.featured_picks(rows, week)] == ["alpha", "gamma"]
    plain = [market_backend.row_from(e, {}) for e in ENTRIES[:3]]
    assert [r["name"] for r in market_backend.featured_picks(plain, 0)] == ["alpha"]   # no curated picks: the official one with a picture


def test_search_filters_sorts_and_pages(client):
    def names(query):
        return [x["name"] for x in client.get(P + "/plugins?" + query).json()["items"]]
    assert names("q=tool")[:1] == ["tool-one"]
    assert names("q=tool%20four") == ["tool-four"]
    assert names("q=nothing-like-it") == []
    assert names("tier=official") == ["alpha", "beta"]
    assert names("tier=verified,official&category=web") == ["gamma"]
    assert names("installed=true") == ["beta"] and names("updates=true") == ["beta"]
    assert names("category=tools&sort=newest")[:2] == ["tool-one", "tool-two"]
    assert names("sort=name")[:2] == ["alpha", "beta"]
    page = client.get(P + "/plugins?sort=stars&limit=2&offset=2").json()
    assert page["total"] == 9 and [x["name"] for x in page["items"]] == ["tool-one", "tool-two"]
    for bad in ("tier=gold", "category=../x", "sort=random", "limit=500", "offset=-1"):
        assert client.get(P + "/plugins?" + bad).status_code in (400, 422), bad


def test_an_item_page_has_everything_but_never_the_raw_addresses(client):
    data = client.get(P + "/plugins/item/beta").json()
    assert data["installed"] and data["update_available"] and data["status"] == "enabled" and data["installed_sha"] == "b" * 7
    assert data["sha_short"] == "a" * 7 and data["tools"] == ["beta_tool"] and data["requires_env"] == ["EXAMPLE_KEY"]
    assert data["repo"] == "https://github.com/example/beta" and data["readme"] is False
    alpha = client.get(P + "/plugins/item/alpha").json()
    assert alpha["image"] is True and alpha["screenshots"] == 2 and alpha["readme"] is True and alpha["stars"] == 500
    assert "raw.githubusercontent" not in json.dumps(alpha)
    assert client.get(P + "/plugins/item/nope").status_code == 404
    assert client.get(P + "/plugins/item/bad%20name!").status_code == 404


def test_the_readme_comes_cleaned_and_only_from_known_hosts(client, upstream):
    text = client.get(P + "/plugins/item/alpha/readme").json()["text"]
    assert "# Alpha" in text and "Use **alpha** for memory." in text
    for gone in ("<", "img", "hidden note", "alert", "![", "mermaid"):
        assert gone not in text, gone
    assert "```\ngraph TD" in text
    assert client.get(P + "/plugins/item/gamma/readme").status_code == 502       # its readme sits on a host that is not allowed
    assert not any("evil.example" in u for u in upstream.calls)
    assert client.get(P + "/plugins/item/beta/readme").status_code == 404


def test_pictures_are_proxied_from_the_catalog_only(client, upstream):
    r = client.get(P + "/plugins/image/alpha/banner")
    assert r.status_code == 200 and r.content == PNG and r.headers["content-type"] == "image/png"
    assert r.headers["x-content-type-options"] == "nosniff"
    before = len(upstream.calls)
    assert client.get(P + "/plugins/image/alpha/banner").content == PNG
    assert len(upstream.calls) == before                                     # kept, not fetched again
    assert client.get(P + "/plugins/image/alpha/0").status_code == 404       # redirects to a host that is not allowed
    assert not any("evil.example" in u for u in upstream.calls)
    assert client.get(P + "/plugins/image/alpha/1").status_code == 404       # SVG is never passed on
    for slot in ("2", "9", "x", "10", "-1"):
        assert client.get(P + "/plugins/image/alpha/" + slot).status_code == 404
    assert client.get(P + "/plugins/image/beta/banner").status_code == 404


def test_without_the_feed_the_market_still_works(client, upstream):
    upstream.feed_status = 503
    data = client.get(P + "/plugins/discover").json()
    assert data["feed"] is False and data["total"] == 9
    assert [x["name"] for x in data["featured"]] == ["alpha"]
    assert client.get(P + "/plugins/item/alpha").json()["stars"] is None


def test_hermes_trouble_is_plain_and_the_last_good_catalog_stays(client, upstream, monkeypatch):
    upstream.catalog_status = 500
    r = client.get(P + "/plugins/discover")
    assert r.status_code == 502 and "could not list" in r.json()["detail"]
    upstream.catalog_status = 200
    assert client.get(P + "/plugins/discover").status_code == 200
    monkeypatch.setattr(market_backend, "CATALOG_TTL", 0)
    upstream.catalog_status = 500
    assert client.get(P + "/plugins/discover").json()["total"] == 9


def test_without_a_dashboard_connection_it_says_so(make, upstream):
    c = make(hermes=Hermes())
    login(c)
    r = c.get(P + "/plugins/discover")
    assert r.status_code == 503 and upstream.calls == []
