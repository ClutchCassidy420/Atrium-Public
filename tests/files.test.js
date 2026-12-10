// Files page on the UI kit: loading, empty and error states. Synthetic only (no network).
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { JSDOM } = require("jsdom");

const ROOT = path.join(__dirname, "../app/static");
const settle = () => new Promise(resolve => setTimeout(resolve, 80));

async function files(fetchJSON) {
  const dom = new JSDOM('<main id="root"></main>', { url: "https://app.test/files", runScripts: "outside-only", pretendToBeVisual: true });
  const w = dom.window, load = f => w.eval(fs.readFileSync(path.join(ROOT, f), "utf8"));
  load("vendor/react.production.min.js"); load("vendor/react-dom.production.min.js");
  let Page;
  w.__HERMES_PLUGINS__ = { register: (_, c) => { Page = c; } };
  w.__HERMES_PLUGIN_SDK__ = { React: w.React, hooks: w.React, fetchJSON };
  ["pages/common.js", "pages/kit.js", "pages/nextcloud.js", "pages/files/index.js"].forEach(load);
  w.ReactDOM.createRoot(w.document.getElementById("root")).render(w.React.createElement(Page));
  return w;
}

(async () => {
  const connected = { connected: true, personal: false, can_connect: true };
  const ownFiles = fetch => (url, options) => url.endsWith("/connection") ? Promise.resolve(connected) : fetch(url, options);
  // loading: skeleton while the request is pending
  let w = await files(ownFiles(() => new Promise(() => {})));
  await settle();
  assert.ok(w.document.querySelector(".kit-skel"));

  // empty folder: kit empty state with an Upload action
  w = await files(ownFiles(async () => ({ items: [], url: "" })));
  await settle();
  assert.match(w.document.querySelector(".kit-empty-title").textContent, /empty/);

  // failure: danger alert with a working retry
  let calls = 0;
  w = await files(ownFiles(async () => { calls++; if (calls === 1) throw new Error("500: nope"); return { items: [], url: "" }; }));
  await settle();
  assert.ok(w.document.querySelector("[role=alert]"));
  [...w.document.querySelectorAll("button")].find(b => /Try again/.test(b.textContent)).click();
  await settle();
  assert.ok(w.document.querySelector(".kit-empty"));

  const requests = [];
  w = await files(async (url, options = {}) => {
    requests.push([url, options.method || "GET"]);
    if (url.endsWith("/connection") && options.method === "PUT") {
      assert.deepEqual(JSON.parse(options.body), { username: "test-cloud", password: "synthetic-app-password" });
      return { ...connected, personal: true, username: "test-cloud" };
    }
    if (url.endsWith("/connection")) return { connected: false, personal: false, can_connect: true };
    if (url.endsWith("/connection/test")) return { ok: true };
    return { items: [], url: "" };
  });
  const button = text => [...w.document.querySelectorAll("button")].find(b => b.textContent === text);
  await settle();
  assert.match(w.document.body.textContent, /Connect your Nextcloud/);
  assert.deepEqual(requests, [["/api/nextcloud/connection", "GET"]]);
  button("Use an app password").click();
  await settle();
  const setInput = (input, value) => {
    Object.getOwnPropertyDescriptor(w.HTMLInputElement.prototype, "value").set.call(input, value);
    input.dispatchEvent(new w.Event("input", { bubbles: true }));
  };
  setInput(w.document.querySelector('[autocomplete="username"]'), "test-cloud");
  setInput(w.document.querySelector('[type="password"]'), "synthetic-app-password");
  button("Connect").click();
  await settle();
  assert.match(w.document.body.textContent, /Connected as test-cloud/);
  assert.ok(w.document.querySelector(".kit-empty"));
  button("Test connection").click();
  await settle();
  assert.match(w.document.body.textContent, /Nextcloud connection works/);
  button("Disconnect").click();
  await settle();
  w.document.querySelector('[role="alertdialog"] button.kit-btn-primary').click();
  await settle();
  assert.match(w.document.body.textContent, /Connect your Nextcloud/);
  assert.equal(w.document.querySelector('[type="password"]'), null);

  // one-tap connect: a tab opens on the Nextcloud sign-in, the page asks until Nextcloud has handed over the app password
  let polls = 0;
  const flowCalls = [];
  w = await files(async (url, options = {}) => {
    flowCalls.push([url, options.method || "GET"]);
    if (url.endsWith("/connection/flow")) return { id: "flow-1", login_url: "https://cloud.test/login/v2/flow/abc", expires_in: 1200 };
    if (url.endsWith("/connection/flow/flow-1")) { polls++; return polls < 2 ? { pending: true } : { ...connected, personal: true, username: "test-cloud" }; }
    if (url.endsWith("/connection")) return { connected: false, personal: false, can_connect: true };
    return { items: [], url: "" };
  });
  const tab = { closed: false, location: { href: "" }, opener: "page" };
  w.open = () => tab;
  await settle();
  [...w.document.querySelectorAll("button")].find(b => b.textContent === "Connect with Nextcloud").click();
  await settle();
  assert.equal(tab.location.href, "https://cloud.test/login/v2/flow/abc");
  assert.equal(tab.opener, null);
  assert.match(w.document.body.textContent, /Grant access/);
  await new Promise(resolve => setTimeout(resolve, 5600));
  assert.equal(polls, 2);
  assert.match(w.document.body.textContent, /Connected as test-cloud/);
  assert.match(w.document.body.textContent, /Nextcloud is connected/);
  assert.ok(flowCalls.every(([, method], i) => i === 0 || method === "POST" || method === "GET"));
  // a picked file opens a preview first: the picture itself, a way to the next file, and Download inside
  const listing = { url: "", items: [
    { name: "Pics", path: "Pics", folder: true },
    { name: "beach.jpg", path: "beach.jpg", folder: false, size: 2048, modified: "2026-12-01T10:00:00Z" },
    { name: "notes.docx", path: "notes.docx", folder: false, size: 10, modified: "" }] };
  w = await files(ownFiles(async () => listing));
  await settle();
  [...w.document.querySelectorAll(".fl-name")].find(b => b.textContent.includes("beach.jpg")).click();
  await settle();
  let dlg = w.document.querySelector(".fl-pv");
  assert.ok(dlg, "the preview opens");
  assert.equal(dlg.querySelector("img").getAttribute("src"), "/api/nextcloud/files/download?path=beach.jpg&inline=1");
  const dl = [...dlg.querySelectorAll("a")].find(a => /Download/.test(a.textContent));
  assert.equal(dl.getAttribute("href"), "/api/nextcloud/files/download?path=beach.jpg") ;
  assert.equal(dl.getAttribute("download"), "beach.jpg");
  assert.match(dlg.textContent, /1 of 2/);
  dlg.querySelector("[aria-label='Next file']").click();
  await settle();
  dlg = w.document.querySelector(".fl-pv");
  assert.match(dlg.textContent, /no preview for this kind of file/);           // a Word file: no preview, but still Download
  assert.ok([...dlg.querySelectorAll("a")].some(a => a.getAttribute("href") === "/api/nextcloud/files/download?path=notes.docx"));
  assert.equal(dlg.querySelector("[aria-label='Next file']"), null);
  console.log("files tests passed");
})().catch(e => { console.error(e); process.exit(1); });
