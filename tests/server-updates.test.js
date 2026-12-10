// Settings > Server: model files and apps from the host helper (optional routes). Synthetic only (no network).
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { JSDOM } = require("jsdom");

const ROOT = path.join(__dirname, "../app/static");
const settle = () => new Promise(resolve => setTimeout(resolve, 80));

async function page(fetchJSON) {
  const dom = new JSDOM('<main id="root"></main>', { url: "https://app.test/settings", runScripts: "outside-only", pretendToBeVisual: true });
  const w = dom.window, load = f => w.eval(fs.readFileSync(path.join(ROOT, f), "utf8"));
  load("vendor/react.production.min.js"); load("vendor/react-dom.production.min.js");
  w.__HERMES_PLUGIN_SDK__ = { React: w.React, hooks: w.React, fetchJSON };
  w.atriumEvery = () => () => {};          // the shell's poller (shim.js); not needed for one render
  ["pages/common.js", "pages/kit.js", "pages/settings/server.js"].forEach(load);
  w.ReactDOM.createRoot(w.document.getElementById("root")).render(w.__APP_SUBPAGES__.server());
  return w;
}

const STATUS = { enabled: true, reachable: true, packages: { safe: [], care: [] }, update: {}, log: [], busy: {} };
const CONTAINERS = { projects: [], restore_points: {}, keep_days: 7 };

(async () => {
  // a helper without the optional routes: the page looks as before
  let w = await page(async url => {
    if (url.endsWith("/status")) return STATUS;
    if (url.endsWith("/containers")) return CONTAINERS;
    if (url.endsWith("/models/updates") || url.endsWith("/apps/updates")) return { supported: false };
    return {};
  });
  await settle();
  assert.match(w.document.body.textContent, /Everything is up to date/);
  assert.doesNotMatch(w.document.body.textContent, /Model|Apps:/);

  // models and apps with updates are rows; the Update button sends the right request
  const sent = [];
  w = await page(async (url, opt) => {
    if (opt && opt.method === "POST") { sent.push([url, JSON.parse(opt.body)]); return { ok: true }; }
    if (url.endsWith("/status")) return STATUS;
    if (url.endsWith("/containers")) return CONTAINERS;
    if (url.endsWith("/models/updates")) return { supported: true, updates: 1, checked: Date.now() / 1000, job: {}, models: [
      { id: "big", label: "Big model", state: "update", download_bytes: 23.7e9, loaded: true, published: "2026-12-07" },
      { id: "small", label: "Small model", state: "current" }] };
    if (url.endsWith("/apps/updates")) return { supported: true, updates: 1, checked: Date.now() / 1000, job: {}, apps: [
      { id: "tool", label: "A tool", state: "update", risk: "medium", parts: [{ name: "Tool", have: "1.0", new: "2.0", note: "" }] },
      { id: "other", label: "Other tool", state: "current", parts: [], can_rollback: true, updated: Date.now() / 1000 - 60 }] };
    return {};
  });
  await settle();
  const text = w.document.body.textContent;
  assert.match(text, /3 updates waiting|2 updates waiting/);
  assert.match(text, /Big model/);
  assert.match(text, /23\.7 GB to download · in use now/);
  assert.match(text, /Tool 1\.0 → 2\.0/);
  assert.match(text, /Models: Small model/);
  assert.match(text, /Roll back/);                                   // Other tool was updated recently
  const row = [...w.document.querySelectorAll(".sv-row")].find(r => /A tool/.test(r.textContent));
  row.querySelector("button").click(); await settle();
  [...w.document.querySelectorAll("button")].find(b => b.textContent === "Update now").click(); await settle();
  assert.deepEqual(sent[0], ["/api/host/apps/update", { id: "tool", force: true }]);
  const mrow = [...w.document.querySelectorAll(".sv-row")].find(r => /Big model/.test(r.textContent));
  mrow.querySelector("button").click(); await settle();
  [...w.document.querySelectorAll("button")].find(b => b.textContent === "Update now").click(); await settle();
  assert.deepEqual(sent[1], ["/api/host/models/update", { id: "big", force: true }]);

  // a running app update shows its step in the row
  w = await page(async url => {
    if (url.endsWith("/status")) return STATUS;
    if (url.endsWith("/containers")) return CONTAINERS;
    if (url.endsWith("/models/updates")) return { supported: false };
    if (url.endsWith("/apps/updates")) return { supported: true, updates: 1, job: { state: "running", op: "update", id: "tool", step: "building the new version" }, apps: [
      { id: "tool", label: "A tool", state: "update", risk: "low", parts: [{ name: "Tool", have: "1.0", new: "2.0", note: "" }] }] };
    return {};
  });
  await settle();
  assert.match(w.document.body.textContent, /Updating: building the new version/);
  console.log("server-updates ok");
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
