// Chat: the per-chat reasoning-effort picker. A person picks a level beside the message box; the page stores
// it per chat, rolls back when the store fails, and reloads it when the chat is opened. Synthetic only.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { JSDOM } = require("jsdom");

const ROOT = path.join(__dirname, "../app/static");
const settle = (ms = 150) => new Promise(resolve => setTimeout(resolve, ms));
const SID = "atrium-chat-abcdef123";
const LEVELS = ["default", "none", "minimal", "low", "medium", "high", "xhigh"];

(async () => {
  const dom = new JSDOM('<main id="root"></main>', { url: "https://app.test/chat", runScripts: "outside-only", pretendToBeVisual: true });
  const w = dom.window, load = f => w.eval(fs.readFileSync(path.join(ROOT, f), "utf8"));
  w.HTMLElement.prototype.scrollIntoView = function () {};
  const noop = () => {};
  w.HTMLCanvasElement.prototype.getContext = () => new Proxy({ canvas: {}, measureText: () => ({ width: 0 }), createLinearGradient: () => ({ addColorStop: noop }), createRadialGradient: () => ({ addColorStop: noop }) }, { get: (t, k) => (k in t ? t[k] : noop), set: () => true });
  w.requestAnimationFrame = () => 0; w.cancelAnimationFrame = noop;
  w.matchMedia = w.matchMedia || (() => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
  load("vendor/react.production.min.js"); load("vendor/react-dom.production.min.js");
  const calls = [], pages = {};
  let stored = {};                 // sid -> effort, as the server would store it
  let failPost = false;            // make the store fail, to check the rollback
  w.__HERMES_PLUGINS__ = { register: (n, c) => { pages[n] = c; }, registerSlot() {} };
  w.__HERMES_PLUGIN_SDK__ = {
    React: w.React, hooks: w.React,
    fetchJSON: async (url, o) => {
      o = o || {};
      calls.push([o.method || "GET", url, o.body ? JSON.parse(o.body) : null]);
      if (url.startsWith("/api/sessions?")) return { sessions: [{ id: SID, title: "Greetings", message_count: 4, last_active: Date.now() / 1000, source: "atrium" }], total: 1 };
      if (url.includes("/messages")) return { messages: [{ role: "user", content: "hi" }, { role: "assistant", content: "hello" }] };
      if (url.includes("/reasoning/")) {
        const sid = decodeURIComponent(url.split("/reasoning/")[1]);
        if (o.method === "POST") {
          if (failPost) throw new Error("503: the service is down");
          const body = JSON.parse(o.body);
          if (!body || typeof body.effort !== "string") throw new Error("400: bad effort");
          if (body.effort === "default") delete stored[sid]; else stored[sid] = body.effort;
          return { effort: body.effort };
        }
        return { effort: stored[sid] || "default", levels: LEVELS };
      }
      if (url.includes("/engine")) return { engine: "local" };
      if (url.includes("/status")) return { ready: true };
      if (url === "/api/auth/me") return { user: "bob", display_name: "Bob", role: "user" };
      return {};
    },
  };
  w.__APP_CONFIG__ = { brand: "", agentName: "Robo", name: "", user: "bob" };
  w.atriumEvery = () => () => {};
  const scripts = JSON.parse(fs.readFileSync(path.join(__dirname, "../app/pages.json"), "utf8")).filter(p => p.id === "chat")[0].scripts;
  scripts.forEach(s => load(s.replace(/^\/static\//, "")));
  const root = w.document.getElementById("root");
  const rootHandle = w.ReactDOM.createRoot(root);
  rootHandle.render(w.React.createElement(pages["atrium-chat"]));
  await settle(400);

  const click = el => el.dispatchEvent(new w.MouseEvent("click", { bubbles: true, cancelable: true }));
  const q = sel => root.querySelector(sel);
  const qa = sel => Array.from(root.querySelectorAll(sel));
  const pill = () => q(".atc-effort-btn");
  const label = () => q(".atc-effort-label").textContent;
  const reasoningPosts = () => calls.filter(c => c[0] === "POST" && c[1].includes("/reasoning/"));

  // A new chat: the picker is there at Default.
  assert.ok(pill(), "effort pill is missing from the composer");
  assert.equal(label(), "Default");

  // Open the past chat; the pill loads its stored level (none yet -> Default).
  const item = [...root.querySelectorAll(".atc-chatitem button, .atc-chatitem")].find(b => /Greetings/.test(b.textContent));
  assert.ok(item, "the past chat is listed");
  click(item.querySelector("button") || item);
  await settle(400);
  assert.equal(label(), "Default");
  assert.ok(calls.some(c => c[1].includes("/reasoning/" + SID)), "the page should load the chat's level");

  // Open the popover: every level is offered, Default is marked.
  click(pill());
  await settle();
  assert.ok(q(".atc-effort-pop"), "popover did not open");
  const rows = qa(".atc-effort-row");
  assert.equal(rows.length, 7, "expected 7 effort levels");
  assert.deepEqual(rows.map(r => r.querySelector(".atc-effort-name").textContent), ["Default", "Off", "Minimal", "Low", "Medium", "High", "X-High"]);
  assert.equal(rows[0].getAttribute("aria-checked"), "true");

  // Pick Low: stored for this chat, pill follows, popover closes.
  click(rows[3]);
  await settle(300);
  assert.equal(reasoningPosts().length, 1, "exactly one POST to /reasoning expected");
  assert.deepEqual(reasoningPosts()[0][2], { effort: "low" });
  assert.equal(stored[SID], "low");
  assert.equal(label(), "Low");
  assert.ok(q(".atc-effort-set"), "pill should be highlighted once a level is set");
  assert.ok(!q(".atc-effort-pop"), "popover should close after a pick");

  // A failed store rolls the pill back and shows the error.
  failPost = true;
  click(pill());
  await settle();
  click(qa(".atc-effort-row").find(r => r.querySelector(".atc-effort-name").textContent === "X-High"));
  await settle(300);
  assert.equal(label(), "Low", "pill should roll back when the store fails");
  assert.equal(stored[SID], "low", "nothing should be stored when the POST failed");
  assert.ok(q(".atc-pop-msg"), "error message should show");
  failPost = false;

  // Back to Default removes the stored level (the failed pick left the popover open).
  if (!q(".atc-effort-pop")) { click(pill()); await settle(); }
  click(qa(".atc-effort-row")[0]);
  await settle(300);
  assert.equal(stored[SID], undefined, "default should clear the stored level");
  assert.equal(label(), "Default");
  assert.ok(!q(".atc-effort-set"), "pill highlight should go away at default");

  // Reopening the chat reloads the stored level from the server.
  stored[SID] = "high";
  rootHandle.unmount();
  root.innerHTML = "";
  calls.length = 0;
  const root2 = w.ReactDOM.createRoot(root);
  root2.render(w.React.createElement(pages["atrium-chat"]));
  await settle(400);
  // the page may reopen the remembered chat on its own; if it did not, open it from the sidebar
  if (label() !== "High") {
    const item2 = [...root.querySelectorAll(".atc-chatitem button, .atc-chatitem")].find(b => /Greetings/.test(b.textContent));
    click(item2.querySelector("button") || item2);
    await settle(400);
  }
  assert.equal(label(), "High", "pill should load the stored level when the chat is opened");

  // A brand-new chat: picking is local until the first message carries it (no POST without a session).
  const newChat = () => click([...root.querySelectorAll(".asl-action")].find(b => b.textContent === "New chat"));
  newChat();
  await settle();
  assert.equal(label(), "Default", "a new chat starts at default");
  const before = reasoningPosts().length;
  click(pill());
  await settle();
  click(qa(".atc-effort-row").find(r => r.querySelector(".atc-effort-name").textContent === "Medium"));
  await settle(300);
  assert.equal(label(), "Medium");
  assert.equal(reasoningPosts().length, before, "no POST should happen while the chat has no session id");
  assert.ok(q(".atc-effort-set"), "pill should still highlight the pending pick");

  console.log("chat-effort.test.js: all checks passed");
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });