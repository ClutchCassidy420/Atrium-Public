// Market page: the front page (featured slider, tier and category shelves), search with filters, card and list views, and a
// plugin's own page with its readme. Pictures go through the app's proxy. Synthetic only (no network).
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { JSDOM } = require("jsdom");

const ROOT = path.join(__dirname, "../app/static");
const API = "/api/plugins/atrium-market";
const settle = (ms = 120) => new Promise(resolve => setTimeout(resolve, ms));

const card = (name, tier, extra) => Object.assign({ name, title: name.toUpperCase(), maintainer: "Maker", tier, category: "tools", version: "1.0",
  installed: false, update_available: false, status: "", featured: 0, stars: 1200, added_at: "", updated_at: "", description: "About " + name, image: false }, extra || {});
const DISCOVER = {
  total: 3131, feed: true, generated_at: "2026-12-15",
  categories: [{ id: "tools", label: "Tools", blurb: "New tools" }, { id: "memory", label: "Memory", blurb: "Memory providers" }],
  featured: [card("hero-one", "official", { image: true }), card("hero-two", "official")],
  tiers: [{ tier: "official", count: 29, items: [card("off-a", "official", { installed: true, status: "enabled" })] },
          { tier: "verified", count: 1, items: [card("ver-a", "verified")] }],
  shelves: [{ category: "tools", label: "Tools", blurb: "New tools the agent can call", count: 40, items: [card("tool-a", "community", { update_available: true, installed: true })] }],
  more: [], more_count: 0
};
const ITEM = Object.assign(card("tool-a", "community"), { repo: "https://github.com/example/tool-a", docs_url: "", sha: "a".repeat(40), sha_short: "aaaaaaa",
  subdir: "", requires_hermes: ">=0.22", platforms: ["linux", "macos"], tools: ["tool_a"], hooks: [], middleware: [], requires_env: ["TOOL_KEY"],
  known_issues: ["Sign in once after installing."], installed_sha: "", default: false, image: true, screenshots: 1, readme: true });

async function run(role) {
  const dom = new JSDOM('<main id="root"></main>', { url: "https://app.test/market", runScripts: "outside-only", pretendToBeVisual: true });
  const w = dom.window, load = f => w.eval(fs.readFileSync(path.join(ROOT, f), "utf8"));
  load("vendor/react.production.min.js"); load("vendor/react-dom.production.min.js");
  const calls = [], posts = [];
  let installed = false;
  let Page;
  w.__HERMES_PLUGINS__ = { register: (n, p) => { if (n === "market-page") Page = p; }, registerSlot() {} };
  w.__HERMES_PLUGIN_SDK__ = { React: w.React, hooks: w.React, fetchJSON: async (url, o) => {
    calls.push(url);
    const method = (o && o.method) || "GET", body = o && o.body ? JSON.parse(o.body) : null;
    if (method !== "GET") posts.push([method, url, body]);
    if (url === API + "/plugins/auto-update") return method === "PUT" ? { enabled: body.enabled } : { enabled: false, check_hours: 24 };
    if (url === API + "/plugins/update-all") return { results: [{ name: "tool-a", status: "updated", detail: "" }], skipped: [] };
    if (url === API + "/plugins/item/tool-a/check") return { ok: true, agent: true, desktop: false, sha: "c".repeat(40), warnings: [], insecure: false, error: "" };
    if (url === API + "/plugins/item/tool-a/install") { installed = true; return { ok: true, plugin: "tool-a", enabled: true, missing_env: ["TOOL_KEY"], warnings: [], restart_required: false }; }
    if (url === API + "/plugins/item/tool-a/key") return { ok: true, key: body.key };
    if (url === API + "/plugins/item/tool-a/enabled") return { ok: true, enabled: body.enabled };
    if (url === API + "/plugins/discover") return Object.assign({}, DISCOVER, { installed: 2, updates: 1, addons: { checked: 1750000000, plugins: "manual", skills: "review" } });
    if (url.startsWith(API + "/plugins?")) {
      const qs = new URLSearchParams(url.split("?")[1]);
      const off = Number(qs.get("offset"));
      return { total: 31, offset: off, items: off ? [card("page-two", "community")] : Array.from({ length: 30 }, (_, i) => card("hit-" + i, "community")) };
    }
    if (url === API + "/plugins/item/~local") return Object.assign({}, ITEM, { inventory_only: true, installed: true, title: "Notes",
      repo: "", tier: "bundled", settings_id: "abc", image: false, screenshots: 0, readme: false });
    if (url === API + "/plugins/item/idle") return Object.assign({}, ITEM, { name: "idle", installed: true, status: "inactive", readme: false });
    if (url === API + "/plugins/item/tool-a") return Object.assign({}, ITEM, installed ? { installed: true, status: "enabled" } : {});
    if (url === API + "/plugins/item/tool-a/readme") return { text: "# Tool A\n\nUse **it** well." };
    throw new Error("404: unexpected " + url);
  } };
  w.__APP_CONFIG__ = { role, settingsAdmin: role === "owner" };
  w.__APP_UI__ = { h: w.React.createElement, React: w.React };
  w.scrollTo = () => {};
  load("pages/markdown.js"); load("pages/market/index.js");
  const root = w.document.getElementById("root");
  const click = el => el.dispatchEvent(new w.MouseEvent("click", { bubbles: true, cancelable: true }));
  const text = () => root.textContent;
  const q = s => root.querySelector(s), qa = s => Array.from(root.querySelectorAll(s));
  w.ReactDOM.createRoot(root).render(w.React.createElement(Page));
  await settle();
  try {
    // the front page
    assert.match(text(), /3,131 plugins/);
    assert.match(text(), /Last checked after a Hermes update/);
    assert.match(text(), /Automatic plugin updates off/);
    assert.match(text(), /Skill updates held for review/);
    assert.equal(q(".mk-hero-title").textContent, "HERO-ONE");
    assert.equal(q(".mk-hero img").getAttribute("src"), API + "/plugins/image/hero-one/banner", "pictures come through the proxy");
    click(qa(".mk-dot")[1]); await settle();
    assert.equal(q(".mk-hero-title").textContent, "HERO-TWO");
    assert.deepEqual(qa(".mk-h2").map(x => x.textContent), ["Official", "Verified", "Tools"]);
    assert.ok(qa(".mk-pill-on").some(x => x.textContent === "Installed"));
    assert.ok(qa(".mk-pill-update").length === 1);

    // See all on a shelf becomes a filtered list
    click(qa(".mk-textbtn").find(b => /See all 40/.test(b.textContent))); await settle(350);
    const last = calls.filter(u => u.startsWith(API + "/plugins?")).pop();
    assert.match(last, /category=tools/);
    assert.match(text(), /31 plugins/);
    assert.equal(qa(".mk-card").length, 30);
    click(q(".mk-more")); await settle();
    assert.match(calls.filter(u => u.startsWith(API + "/plugins?")).pop(), /offset=30/);
    assert.equal(qa(".mk-card").length, 31);

    // list view, tier chip, then clear
    click(q('.mk-vbtn[aria-label="List"]')); await settle();
    assert.equal(qa(".mk-row").length, 31);
    assert.equal(w.localStorage.getItem("atrium.market.view"), "list");
    click(qa(".mk-fchip").find(b => b.textContent === "Verified")); await settle(350);
    assert.match(calls.filter(u => u.startsWith(API + "/plugins?")).pop(), /tier=verified&category=tools/);
    click(qa(".mk-textbtn").find(b => b.textContent === "Clear filters")); await settle(350);
    assert.ok(q(".mk-hero"), "back on the front page");

    // Installed plugins outside the catalog have details and an owner link, no catalog mutations.
    w.location.hash = "plugin/~local";
    await settle();
    assert.equal(q(".mk-h1").textContent, "Notes");
    assert.match(text(), /Bundled/);
    assert.equal(!!q('a[href="/settings#plugin-abc"]'), role === "owner");
    assert.ok(!q(".mk-manage"));
    click(q(".mk-back")); await settle();

    w.location.hash = "plugin/idle";
    await settle();
    assert.match(text(), /Installed · off/);
    if (role === "owner") assert.equal(q('.mk-manage [role="switch"]').getAttribute("aria-checked"), "false");
    click(q(".mk-back")); await settle();

    // a plugin's page
    w.location.hash = "plugin/tool-a";
    w.dispatchEvent(new w.HashChangeEvent("hashchange"));
    await settle(200);
    assert.equal(q(".mk-h1").textContent, "TOOL-A");
    assert.match(text(), /Pinned commit/); assert.match(text(), /aaaaaaa/);
    assert.match(text(), /Sign in once after installing/);
    assert.ok(qa(".mk-chip").some(c => c.textContent === "TOOL_KEY"));
    assert.equal(q(".mk-shots img").getAttribute("src"), API + "/plugins/image/tool-a/0");
    assert.equal(q(".mk-readme strong").textContent, "it", "the readme is rendered as markdown");
    assert.equal(q('a.mk-btn').getAttribute("rel"), "noopener noreferrer");
    const button = label => qa("button").find(b => b.textContent === label);
    if (role !== "owner") {
      assert.match(q(".mk-note").textContent, /Only an owner can install/);
      assert.equal(button("Install"), undefined);
      assert.equal(posts.length, 0, "a plain user's page changes nothing");
    } else {
      // install: check the source at its pin, review, install, then the key it still needs
      click(button("Install")); await settle();
      assert.match(text(), /Commit/); assert.match(text(), /cccccccccccc/);
      assert.match(text(), /community plugin/);
      click(button("Install TOOL-A")); await settle(200);
      assert.deepEqual(posts.find(p => p[1].endsWith("/install"))[2], { inspected_sha: "c".repeat(40) });
      assert.match(text(), /Installed and turned on/);
      const key = q("#mk-key-TOOL_KEY");
      const setIn = Object.getOwnPropertyDescriptor(w.HTMLInputElement.prototype, "value").set;
      setIn.call(key, "synthetic-key"); key.dispatchEvent(new w.Event("input", { bubbles: true })); await settle();
      key.form.dispatchEvent(new w.Event("submit", { bubbles: true, cancelable: true })); await settle();
      assert.deepEqual(posts.find(p => p[1].endsWith("/key"))[2], { key: "TOOL_KEY", value: "synthetic-key" });
      assert.equal(key.value, "", "the key is cleared once saved");
      assert.equal(key.type, "password");
      // once installed: the on/off switch and Uninstall
      await settle(200);
      const sw = q('.mk-manage [role="switch"]');
      assert.ok(sw && sw.getAttribute("aria-checked") === "true");
      click(sw); await settle();
      assert.deepEqual(posts.find(p => p[1].endsWith("/enabled"))[2], { enabled: false });
      click(button("Uninstall")); await settle();
      assert.ok(button("Remove") && button("Keep"), "Uninstall asks first");
      click(button("Keep")); await settle();
      // the header: Update all and automatic updates
      click(button("Update all (1)")); await settle();
      assert.match(text(), /1 updated/);
      click(q('[aria-label="Automatic updates"]')); await settle();
      assert.deepEqual(posts.find(p => p[1].endsWith("/auto-update"))[2], { enabled: true });
    }
    click(q(".mk-back")); await settle();
    assert.ok(q(".mk-hero"), "Back returns to the front page");
  } finally { w.close(); }
}

(async () => {
  await run("owner");
  await run("user");
  console.log("market.test.js: all checks passed");
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
