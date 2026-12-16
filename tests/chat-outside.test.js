// Chat: an open chat shows what lands in it from elsewhere (another device, a background job) without being closed and
// opened again, and never shows a message twice. Full page in jsdom, synthetic data only.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { JSDOM } = require("jsdom");

const ROOT = path.join(__dirname, "../app/static");
const settle = (ms = 150) => new Promise(resolve => setTimeout(resolve, ms));
const SID = "atrium-chat-outside1";

(async () => {
  const dom = new JSDOM('<main id="root"></main>', { url: "https://app.test/chat", runScripts: "outside-only", pretendToBeVisual: true });
  const w = dom.window, load = f => w.eval(fs.readFileSync(path.join(ROOT, f), "utf8"));
  w.HTMLElement.prototype.scrollIntoView = function () {};
  const noop = () => {};
  w.HTMLCanvasElement.prototype.getContext = () => new Proxy({ canvas: {}, measureText: () => ({ width: 0 }), createLinearGradient: () => ({ addColorStop: noop }), createRadialGradient: () => ({ addColorStop: noop }) }, { get: (t, k) => (k in t ? t[k] : noop), set: () => true });
  w.requestAnimationFrame = () => 0; w.cancelAnimationFrame = noop;
  w.matchMedia = w.matchMedia || (() => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
  w.fetch = () => Promise.reject(new Error("no stream in this test"));   // the run's own stream: lost, so the run poll recovers the answer
  load("vendor/react.production.min.js"); load("vendor/react-dom.production.min.js");
  const pages = {}, calls = [];
  const transcript = [{ role: "user", content: "hi" }, { role: "assistant", content: "hello" }];
  let liveRun = null;              // the turn the server reports for the chat ({run_id, status})
  let runResult = { status: "running" };
  w.__HERMES_PLUGINS__ = { register: (n, c) => { pages[n] = c; }, registerSlot() {} };
  w.__HERMES_PLUGIN_SDK__ = {
    React: w.React, hooks: w.React,
    fetchJSON: async (url, o) => {
      o = o || {};
      calls.push([o.method || "GET", url]);
      if (url.startsWith("/api/sessions?")) return { sessions: [{ id: SID, title: "Errands", message_count: transcript.length, last_active: Date.now() / 1000, source: "atrium" }], total: 1 };
      if (url.includes("/messages")) return { messages: transcript.slice() };
      if (url.endsWith("/sessions/" + SID + "/run")) return { run: liveRun };
      if (url.includes("/runs/")) return Object.assign({ pending_controls: [] }, runResult);
      if (url.includes("/reasoning/")) return { effort: "default", levels: ["default"] };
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
  assert.ok(w.__APP_CHAT_SYNC__, "the page loads chatsync.js");
  w.__APP_CHAT_SYNC__.EVERY_MS = 100;           // poll fast in the test
  const root = w.document.getElementById("root");
  w.ReactDOM.createRoot(root).render(w.React.createElement(pages["atrium-chat"]));
  await settle(400);

  const click = el => el.dispatchEvent(new w.MouseEvent("click", { bubbles: true, cancelable: true }));
  const texts = () => Array.from(root.querySelectorAll(".atc-msg")).map(n => n.textContent);
  const count = t => texts().filter(x => x.includes(t)).length;

  const item = [...root.querySelectorAll(".atc-chatitem button, .atc-chatitem")].find(b => /Errands/.test(b.textContent));
  assert.ok(item, "the chat is listed");
  click(item.querySelector("button") || item);
  await settle(400);
  assert.equal(count("hello"), 1, "the saved chat is shown");

  // 1. a message saved from elsewhere appears in the open window, once
  transcript.push({ role: "user", content: "sent from my phone" }, { role: "assistant", content: "answered on the phone" });
  await settle(500);
  assert.equal(count("sent from my phone"), 1, "a message from another device shows without reopening");
  assert.equal(count("answered on the phone"), 1);
  await settle(400);
  assert.equal(count("answered on the phone"), 1, "and is not added twice");

  // 2. a turn started elsewhere (a background job reporting back) is followed live and its answer shows
  liveRun = { run_id: "run-bg-1", status: "running", pending_controls: [] };
  await settle(400);
  assert.ok(root.querySelector(".atc-msg-agent:last-child") && texts().length === 5, "a working answer is shown for the outside turn");
  await settle(2200);                            // the run poll runs every 2 s
  assert.ok(calls.some(c => c[1].includes("/runs/run-bg-1")), "the page follows the outside turn");
  runResult = { status: "completed", output: "background job finished" };
  liveRun = { run_id: "run-bg-1", status: "completed" };
  transcript.push({ role: "assistant", content: "background job finished" });
  await settle(2600);                            // the run poll runs every 2 s
  assert.equal(count("background job finished"), 1, "the outside turn's answer shows once");
  await settle(500);
  assert.equal(count("background job finished"), 1, "the transcript read after the turn does not repeat it");

  // 3. a hidden tab does not poll
  const before = calls.filter(c => c[1].includes("/messages")).length;
  Object.defineProperty(w.document, "visibilityState", { configurable: true, get: () => "hidden" });
  await settle(500);
  assert.equal(calls.filter(c => c[1].includes("/messages")).length, before, "no reads while the tab is hidden");

  console.log("chat-outside.test.js: all checks passed");
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
