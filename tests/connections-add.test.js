// Settings > Connections: adding a remote MCP server by its address (Hermes no longer ships a catalog). Synthetic only (no network).
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { JSDOM } = require("jsdom");

const ROOT = path.join(__dirname, "../app/static");
const settle = (ms = 100) => new Promise(resolve => setTimeout(resolve, ms));
const BASE = "/api/plugins/atrium-settings/connections";

async function open(handler) {
  const dom = new JSDOM('<main id="root"></main>', { url: "https://app.test/settings#connections", runScripts: "outside-only", pretendToBeVisual: true });
  const w = dom.window, load = f => w.eval(fs.readFileSync(path.join(ROOT, f), "utf8"));
  load("vendor/react.production.min.js"); load("vendor/react-dom.production.min.js");
  const calls = [], opened = [];
  let Page;
  w.__HERMES_PLUGINS__ = { register: (_, c) => { Page = c; }, registerSlot() {} };
  w.__HERMES_PLUGIN_SDK__ = { React: w.React, hooks: w.React, fetchJSON: async (url, o) => { calls.push([(o && o.method) || "GET", url, o && o.body]); return handler(url, o || {}); } };
  w.__APP_CONFIG__ = { brand: "", agentName: "Robo", name: "", user: "" };
  w.atriumEvery = () => () => {};
  w.open = (...args) => { opened.push(args); return null; };
  const realSet = w.setInterval; w.setInterval = (fn) => realSet(fn, 30);
  ["pages/common.js", "pages/kit.js", "pages/settings/index.js"].forEach(load);
  w.ReactDOM.createRoot(w.document.getElementById("root")).render(w.React.createElement(Page));
  await settle(150);
  return { w, calls, opened };
}
const btn = (w, re) => [...w.document.querySelectorAll("button, a")].find(b => re.test(b.textContent));
function fill(w, el, value) {
  const proto = el.tagName === "SELECT" ? w.HTMLSelectElement.prototype : w.HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, "value").set.call(el, value);
  el.dispatchEvent(new w.Event(el.tagName === "SELECT" ? "change" : "input", { bubbles: true }));
}
const submit = (w, form) => form.dispatchEvent(new w.Event("submit", { bubbles: true, cancelable: true }));

function hermes() {
  const servers = [];
  return async (url, o) => {
    if (url === BASE + "/catalog") return { entries: [] };
    if (url === BASE + "/installed") return { servers };
    if (url === BASE + "/add") {
      const body = JSON.parse(o.body);
      servers.push({ name: body.name, enabled: true, managed: false, plugin: null, oauth: body.auth === "oauth", host: "x.invalid" });
      return body.auth === "oauth" ? { ok: true, flow: { flow_id: "f1", status: "authorization_required", authorization_url: "https://provider.invalid/go", error: null, tools: [] } } : { ok: true, flow: null };
    }
    if (url === BASE + "/oauth/flows/f1") return { flow_id: "f1", status: "authorization_required", authorization_url: "https://provider.invalid/go", error: null, tools: [] };
    return {};
  };
}

(async () => {
  let { w, calls, opened } = await open(hermes());
  const text = () => w.document.body.textContent;
  assert.ok(!/Hermes MCP catalog/.test(text()), "an empty catalog is left out");
  const form = w.document.querySelector("form.ats-add-connection");
  assert.ok(form, "the add form is there");
  assert.ok(!form.elements.key, "no key field until Access key is chosen");

  // a key: the key field appears, the body carries it, the form is cleared after
  fill(w, form.elements.name, "tools1");
  fill(w, form.elements.url, "https://x.invalid/mcp");
  fill(w, form.elements.auth, "key");
  await settle(30);
  assert.ok(form.elements.key, "key field shows");
  fill(w, form.elements.key, "secret-value");
  submit(w, form);
  await settle(80);
  const sent = calls.find(c => c[1] === BASE + "/add");
  assert.deepEqual(JSON.parse(sent[2]), { name: "tools1", url: "https://x.invalid/mcp", auth: "key", key: "secret-value" });
  assert.match(text(), /tools1 added/);
  assert.equal(form.elements.name.value, "");
  assert.ok(!form.elements.key, "back to no sign-in");
  assert.ok(!/secret-value/.test(w.document.body.innerHTML), "the key is not left on the page");
  assert.match(text(), /x\.invalid/);

  // OAuth: adding starts the sign-in and opens the provider page
  fill(w, form.elements.name, "oauthy");
  fill(w, form.elements.url, "https://x.invalid/o");
  fill(w, form.elements.auth, "oauth");
  await settle(30);
  submit(w, form);
  await settle(80);
  assert.equal(opened[0][0], "https://provider.invalid/go");
  assert.match(text(), /Signing in to oauthy/);

  // an installed OAuth connection offers Sign in again
  ({ w } = await open(async url => url === BASE + "/installed" ? { servers: [{ name: "gh", enabled: true, managed: false, oauth: true, host: "h.invalid" }, { name: "pl", enabled: true, managed: true, plugin: "kit", oauth: true }] } : url === BASE + "/catalog" ? { entries: [] } : {}));
  assert.equal([...w.document.querySelectorAll("button")].filter(b => /Sign in again/.test(b.textContent)).length, 1);
  assert.match(w.document.body.textContent, /Managed by the kit plugin/);
  console.log("connections-add: ok");
})().catch(e => { console.error(e); process.exit(1); });
