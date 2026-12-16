// Market, Skills tab: featured skills and category shelves, search of the catalog and of every hub, a skill's own page (its SKILL.md),
// the owner's scan-then-install flow followed as a Hermes job, and the skills on this server with their switches. Synthetic only.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { JSDOM } = require("jsdom");

const ROOT = path.join(__dirname, "../app/static");
const API = "/api/plugins/atrium-market";
const settle = (ms = 120) => new Promise(resolve => setTimeout(resolve, ms));

const skill = (name, cat, extra) => Object.assign({ identifier: "official/" + cat + "/" + name, name, description: "Does " + name, source: "official", trust: "builtin",
  repo: "example/skills", tags: ["notes"], category: cat, installed: false }, extra || {});
const DISCOVER = { total: 3, installed: 1, featured: [skill("render-scene", "creative")],
  categories: [{ id: "productivity", label: "Productivity", count: 14 }, { id: "creative", label: "Creative", count: 1 }],
  shelves: [{ id: "productivity", label: "Productivity", count: 14, items: [skill("plan-day", "productivity", { installed: true }), skill("tidy-notes", "productivity")] },
            { id: "creative", label: "Creative", count: 1, items: [skill("render-scene", "creative")] }] };
const PLUGINS = { total: 1, feed: true, categories: [], featured: [], tiers: [], shelves: [], more: [], more_count: 0, installed: 0, updates: 0 };

async function run(role) {
  const dom = new JSDOM('<main id="root"></main>', { url: "https://app.test/market#skills", runScripts: "outside-only", pretendToBeVisual: true });
  const w = dom.window, load = f => w.eval(fs.readFileSync(path.join(ROOT, f), "utf8"));
  load("vendor/react.production.min.js"); load("vendor/react-dom.production.min.js");
  const calls = [], posts = [];
  let polls = 0, enabled = true, locked = false;
  let Page;
  w.__HERMES_PLUGINS__ = { register: (n, p) => { if (n === "market-page") Page = p; }, registerSlot() {} };
  w.__HERMES_PLUGIN_SDK__ = { React: w.React, hooks: w.React, fetchJSON: async (url, o) => {
    calls.push(url);
    const method = (o && o.method) || "GET", body = o && o.body ? JSON.parse(o.body) : null;
    if (method !== "GET") posts.push([method, url, body]);
    if (url === API + "/plugins/discover") return PLUGINS;
    if (url === API + "/skills/discover") return DISCOVER;
    if (url.startsWith(API + "/skills?")) {
      const qs = new URLSearchParams(url.split("?")[1]);
      if (qs.get("source") === "hub") return { total: 1, items: [skill("web-scrape", "general", { identifier: "github/someone/skills/web-scrape", trust: "community", source: "github" })] };
      return { total: 1, items: [skill("tidy-notes", "productivity")] };
    }
    if (url === API + "/skills/item?identifier=" + encodeURIComponent("official/productivity/tidy-notes"))
      return Object.assign(skill("tidy-notes", "productivity"), { skill_md: "# Tidy notes\n\nKeep **notes** tidy.", files: ["SKILL.md", "notes.py"] });
    if (url === API + "/skills/scan") return { verdict: "caution", policy: "ask", reason: "Network access", summary: "", counts: { medium: 1 },
      findings: [{ severity: "medium", category: "network", file: "notes.py", line: 4, description: "Opens a socket" }] };
    if (url === API + "/skills/install") return { ok: true, job: "skills-install-tidy-notes-0123abcd" };
    if (url === API + "/skills/job/skills-install-tidy-notes-0123abcd") { polls++; return polls < 2 ? { running: true, exit_code: null, lines: ["Fetching"] } : { running: false, exit_code: 0, lines: ["Installed tidy-notes"] }; }
    if (url.endsWith("atrium-skills/list")) return { writable: true, exists: true, skills: [{ id: "productivity/plan-day", name: "plan-day", writable: true }] };
    if (url === API + "/skills/lock") { locked = body.locked; return { ok: true }; }
    if (url === API + "/skills/installed") return { updates: 1, skills: [
      { name: "plan-day", description: "Plans.", category: "productivity", enabled, locked, origin: "hub", used: 3, update: true },
      { name: "claude-code", description: "Codes.", category: "agents", enabled: false, locked: false, origin: "bundled", used: 0, update: false }] };
    if (url === API + "/skills/enabled") { enabled = body.enabled; return { ok: true, name: body.name, enabled: body.enabled }; }
    throw new Error("404: unexpected " + url);
  } };
  w.__APP_CONFIG__ = { role, settingsAdmin: role === "owner" };
  w.__APP_UI__ = { h: w.React.createElement, React: w.React };
  w.scrollTo = () => {};
  load("pages/common.js"); load("pages/kit.js"); load("pages/settings/skills.js"); load("pages/markdown.js"); load("pages/market/skills.js"); load("pages/market/index.js");
  const root = w.document.getElementById("root");
  const click = el => el.dispatchEvent(new w.MouseEvent("click", { bubbles: true, cancelable: true }));
  const text = () => root.textContent;
  const q = s => root.querySelector(s), qa = s => Array.from(root.querySelectorAll(s));
  const button = label => qa("button").find(b => b.textContent === label);
  const type = (el, v) => { Object.getOwnPropertyDescriptor(w.HTMLInputElement.prototype, "value").set.call(el, v); el.dispatchEvent(new w.Event("input", { bubbles: true })); };
  const hashTo = async h => { w.location.hash = h; w.dispatchEvent(new w.HashChangeEvent("hashchange")); await settle(); };
  w.ReactDOM.createRoot(root).render(w.React.createElement(Page));
  await settle();
  try {
    // the address #skills opens the tab; featured and a shelf per category
    assert.equal(q('[role="tab"][aria-selected="true"]').textContent, "Skills");
    assert.deepEqual(qa(".mk-h2").map(x => x.textContent), ["Featured", "Productivity", "Creative"]);
    assert.ok(text().includes("See all 14"));
    assert.ok(qa(".mk-badge").every(b => b.textContent === "Official"));

    // search the catalog, then every hub
    type(q('input[type="search"]'), "tidy"); await settle(400);
    assert.match(calls.filter(u => u.startsWith(API + "/skills?")).pop(), /source=official.*q=tidy|q=tidy.*source=official/);
    assert.ok(text().includes("1 skill"));
    click(button("All hubs")); await settle(800);
    assert.match(calls.filter(u => u.startsWith(API + "/skills?")).pop(), /source=hub/);
    assert.ok(qa(".mk-badge").some(b => b.textContent === "Community"));
    click(button("All hubs")); click(q(".mk-textbtn")); await settle();

    // a skill's page
    await hashTo("#skill/" + encodeURIComponent("official/productivity/tidy-notes"));
    assert.equal(q(".mk-h1").textContent, "tidy-notes");
    assert.ok(q(".mk-readme strong") && q(".mk-readme strong").textContent === "notes", "SKILL.md is drawn by the page's markdown");
    assert.ok(text().includes("notes.py"));
    assert.equal(q("a.mk-btn").getAttribute("href"), "https://github.com/example/skills");
    if (role !== "owner") {
      assert.match(text(), /Only an owner can install skills/);
      assert.equal(button("Install"), undefined);
    } else {
      click(button("Install")); await settle();
      assert.match(text(), /scan asks for care: Network access/);
      assert.match(text(), /notes\.py:4/);
      click(button("Install anyway")); await settle(2000);
      assert.deepEqual(posts.find(p => p[1].endsWith("/skills/install"))[2], { identifier: "official/productivity/tidy-notes" });
      assert.ok(polls >= 2, "the job is followed until it ends");
      assert.match(text(), /Installed\. Your agent can use it/);
    }
    click(q(".mk-back")); await settle();
    assert.ok(qa(".mk-h2").length >= 2, "Back returns to the Skills front page");

    // the skills on this server
    click(button("Installed")); await settle();
    assert.equal(qa(".mk-row-static").length, 2);
    assert.ok(text().includes("From a hub") && text().includes("Comes with Hermes"));
    if (role === "owner") {
      const sw = q('[role="switch"]');
      assert.equal(sw.getAttribute("aria-checked"), "true");
      click(sw); await settle();
      assert.deepEqual(posts.find(p => p[1].endsWith("/skills/enabled"))[2], { name: "plan-day", enabled: false });
      assert.equal(q('[role="switch"]').getAttribute("aria-checked"), "false");
      assert.ok(button("Update skills (1)"));
      assert.ok(button("Edit"));
      click(button("Lock")); await settle();
      assert.ok(button("Unlock"));
      assert.deepEqual(posts.find(p => p[1].endsWith("/skills/lock"))[2], { name: "plan-day", locked: true });
      assert.equal(qa("button").filter(b => b.textContent === "Uninstall").length, 1, "only hub skills can be removed here");
    } else {
      assert.equal(q('[role="switch"]'), null);
      assert.match(text(), /Only an owner can turn skills on or off/);
      assert.equal(posts.length, 0, "a plain user's page changes nothing");
    }

    // back to plugins
    click(button("Plugins")); await settle();
    assert.equal(q('[role="tab"][aria-selected="true"]').textContent, "Plugins");
  } finally { w.close(); }
}

(async () => {
  await run("owner");
  await run("user");
  console.log("market-skills.test.js: all checks passed");
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
