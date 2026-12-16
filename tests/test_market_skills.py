"""The Market's Skills tab (app/market_skills.py): Hermes's skill catalog, its hubs and the skills on this server. Synthetic only."""
import pytest

from conftest import PW, PW2, login
from hermes import Hermes

P = "/api/plugins/atrium-market"
H = {"origin": "https://app.test"}
JOB = "skills-install-tidy-notes-0123abcd"


def official(n, cat, installed=False):
    return {"name": n, "description": "Does %s." % n, "source": "official", "identifier": "official/%s/%s" % (cat, n), "trust_level": "builtin",
            "repo": "example/skills", "tags": ["notes"], "category": cat, "installed": installed}


class FakeHermes(Hermes):
    def __init__(self):
        super().__init__(dash_base="http://dash.test", dash_token="synthetic-dash-token")
        self.sent = []
        self.catalog = [official("tidy-notes", "productivity"), official("plan-day", "productivity", installed=True), official("render-scene", "creative"),
                        official("bad\x00name", "creative") | {"identifier": "../escape"}]
        self.running = False

    async def dash_call(self, method, path, payload=None, timeout=None, allow_redirects=True):
        assert allow_redirects is False
        self.sent.append((method, path, payload))
        if path == "/api/skills/hub/official":
            return 200, {"skills": self.catalog}
        if path == "/api/skills/hub/sources":
            return 200, {"featured": [official("render-scene", "creative")], "installed": {}, "index_available": True, "sources": []}
        if path.startswith("/api/skills/hub/search?"):
            return 200, {"results": [{"name": "web-scrape", "description": "Scrapes.", "source": "github", "identifier": "github/someone/skills/web-scrape",
                                      "trust_level": "community", "repo": "someone/skills", "tags": []}], "installed": {}}
        if path.startswith("/api/skills/hub/preview?"):
            return 200, {"name": "tidy-notes", "description": "Does tidy-notes.", "source": "official", "identifier": "official/productivity/tidy-notes",
                         "trust_level": "builtin", "repo": "example/skills", "tags": ["notes"],
                         "skill_md": "# Tidy notes\n<script>alert(1)</script>\nKeep notes tidy.\n![x](https://example.invalid/x.png)", "files": ["SKILL.md", "notes.py"]}
        if path.startswith("/api/skills/hub/scan?"):
            return 200, {"verdict": "caution", "policy": "ask", "policy_reason": "Network access", "summary": "1 finding", "severity_counts": {"medium": 1},
                         "findings": [{"severity": "medium", "category": "network", "file": "notes.py", "line": 4, "description": "Opens a socket"}]}
        if path == "/api/skills":
            return 200, [{"name": "plan-day", "description": "Plans.", "category": "productivity", "enabled": True, "usage": 3, "provenance": "hub", "locked": False},
                         {"name": "claude-code", "description": "Codes.", "category": "agents", "enabled": False, "usage": 0, "provenance": "bundled"}]
        if path == "/api/skills/hub/updates":
            return 200, {"updates": [{"name": "plan-day", "identifier": "official/productivity/plan-day", "source": "official"}]}
        if path == "/api/skills/hub/install":
            return 200, {"ok": True, "pid": 7, "name": JOB}
        if path == "/api/skills/hub/uninstall":
            return 200, {"ok": True, "pid": 8, "name": "skills-uninstall-plan-day-89abcdef"}
        if path == "/api/skills/hub/update":
            return 200, {"ok": True, "pid": 9, "name": "skills-update"}
        if path in ("/api/skills/toggle", "/api/skills/lock"):
            return 200, {"ok": True}
        if path.startswith("/api/actions/"):
            return 200, {"name": JOB, "running": self.running, "exit_code": None if self.running else 0, "pid": 7,
                         "lines": ["\x1b[32m✓ Installed tidy-notes\x1b[0m", ""]}
        return 404, {"detail": "not found"}


@pytest.fixture
def setup(make):
    hermes = FakeHermes()
    c = make(users=(("alice", "owner", PW), ("bob", "user", PW2)), hermes=hermes)
    return c, hermes


def test_everyone_browses_and_only_owners_change_skills(setup):
    c, hermes = setup
    login(c, "bob", PW2)
    for path in ("/skills/discover", "/skills?q=notes", "/skills/item?identifier=official/productivity/tidy-notes", "/skills/installed"):
        assert c.get(P + path).status_code == 200, path
    before = len(hermes.sent)
    for method, path, body in (("POST", "/skills/scan", {"identifier": "official/productivity/tidy-notes"}), ("POST", "/skills/install", {"identifier": "official/productivity/tidy-notes"}),
                               ("POST", "/skills/uninstall", {"name": "plan-day"}), ("POST", "/skills/update-all", None),
                               ("PUT", "/skills/lock", {"name": "plan-day", "locked": True}),
                               ("PUT", "/skills/enabled", {"name": "plan-day", "enabled": False}), ("GET", "/skills/job/" + JOB, None)):
        assert c.request(method, P + path, json=body, headers=H).status_code == 403, path
    assert len(hermes.sent) == before
    login(c)
    assert c.post(P + "/skills/install", json={"identifier": "official/x/y"}, headers={"origin": "https://other.invalid"}).status_code == 403


def test_the_front_page_has_featured_skills_and_a_shelf_per_category(setup):
    c, _ = setup
    login(c, "bob", PW2)
    d = c.get(P + "/skills/discover").json()
    assert d["total"] == 3 and d["installed"] == 1                     # the entry with a bad identifier is dropped
    assert [x["identifier"] for x in d["featured"]] == ["official/creative/render-scene"]
    assert [(x["id"], x["label"], x["count"]) for x in d["categories"]] == [("productivity", "Productivity", 2), ("creative", "Creative", 1)]
    assert [x["name"] for x in d["shelves"][0]["items"]] == ["plan-day", "tidy-notes"]
    assert d["featured"][0]["trust"] == "builtin" and "trust_level" not in d["featured"][0]


def test_search_filters_the_catalog_here_and_asks_hermes_for_the_hubs(setup):
    c, hermes = setup
    login(c, "bob", PW2)
    assert [x["name"] for x in c.get(P + "/skills?q=tidy").json()["items"]] == ["tidy-notes"]
    assert c.get(P + "/skills?category=creative").json()["total"] == 1
    assert c.get(P + "/skills?source=hub&q=a").status_code == 400
    assert c.get(P + "/skills?source=other").status_code == 400
    r = c.get(P + "/skills?source=hub&q=web scrape").json()
    assert r["items"][0]["trust"] == "community" and r["items"][0]["identifier"] == "github/someone/skills/web-scrape"
    assert ("GET", "/api/skills/hub/search?q=web%20scrape&limit=50", None) in hermes.sent
    c.get(P + "/skills?source=hub&q=web scrape")
    assert sum(1 for s in hermes.sent if s[1].startswith("/api/skills/hub/search")) == 1     # kept for a few minutes


def test_a_skill_page_shows_its_cleaned_skill_md_and_files(setup):
    c, hermes = setup
    login(c, "bob", PW2)
    r = c.get(P + "/skills/item?identifier=official/productivity/tidy-notes").json()
    assert r["name"] == "tidy-notes" and r["files"] == ["SKILL.md", "notes.py"] and r["category"] == "productivity"
    assert "<script" not in r["skill_md"] and "example.invalid" not in r["skill_md"] and "Keep notes tidy." in r["skill_md"]
    for bad in ("../etc/passwd", "https://example.invalid/skill", "a" * 300, ""):
        assert c.get(P + "/skills/item", params={"identifier": bad}).status_code in (400, 422), bad


def test_installed_skills_show_where_they_came_from_and_updates(setup):
    c, _ = setup
    login(c, "bob", PW2)
    r = c.get(P + "/skills/installed").json()
    assert r["updates"] == 1
    assert [(s["name"], s["origin"], s["enabled"], s["update"]) for s in r["skills"]] == [("plan-day", "hub", True, True), ("claude-code", "bundled", False, False)]


def test_owners_scan_install_toggle_remove_and_update_through_hermes_jobs(setup):
    c, hermes = setup
    login(c)
    s = c.post(P + "/skills/scan", json={"identifier": "official/productivity/tidy-notes"}, headers=H).json()
    assert s["policy"] == "ask" and s["counts"]["medium"] == 1 and s["findings"][0]["line"] == 4
    assert c.post(P + "/skills/install", json={"identifier": "official/productivity/tidy-notes"}, headers=H).json() == {"ok": True, "job": JOB}
    assert hermes.sent[-1] == ("POST", "/api/skills/hub/install", {"identifier": "official/productivity/tidy-notes"})
    assert c.post(P + "/skills/install", json={"identifier": "https://example.invalid/x"}, headers=H).status_code == 400
    hermes.running = True
    assert c.get(P + "/skills/job/" + JOB).json()["running"] is True
    hermes.running = False
    reads = sum(1 for x in hermes.sent if x[1] == "/api/skills/hub/official")
    done = c.get(P + "/skills/job/" + JOB).json()
    assert done == {"running": False, "exit_code": 0, "lines": ["✓ Installed tidy-notes"]}
    c.get(P + "/skills/discover")
    assert sum(1 for x in hermes.sent if x[1] == "/api/skills/hub/official") == reads + 1       # the catalog is read again after a job
    assert c.get(P + "/skills/job/hermes-update").status_code == 404                               # only skill jobs
    assert c.put(P + "/skills/lock", json={"name": "plan-day"}, headers=H).status_code == 400
    for locked in (True, False):
        body = {"name": "plan-day", "locked": locked}
        assert c.put(P + "/skills/lock", json=body, headers=H).json()["locked"] is locked
        assert hermes.sent[-1] == ("PUT", "/api/skills/lock", body)
    assert c.put(P + "/skills/lock", json={"name": "plan-day", "locked": "false"}, headers=H).status_code == 400
    assert c.put(P + "/skills/enabled", json={"name": "plan-day", "enabled": False}, headers=H).json()["enabled"] is False
    assert hermes.sent[-1] == ("PUT", "/api/skills/toggle", {"name": "plan-day", "enabled": False})
    assert c.put(P + "/skills/enabled", json={"name": "../x", "enabled": False}, headers=H).status_code == 400
    assert c.post(P + "/skills/uninstall", json={"name": "plan-day"}, headers=H).json()["job"].startswith("skills-uninstall-")
    assert c.post(P + "/skills/update-all", headers=H).json() == {"ok": True, "job": "skills-update"}


def test_no_dashboard_means_a_plain_503(make):
    c = make(users=(("alice", "owner", PW),), hermes=Hermes(dash_base="", dash_token=""))
    login(c)
    r = c.get(P + "/skills/discover")
    assert r.status_code == 503 and "not set up" in r.json()["detail"]
