// Settings > Agent and Safety, and the approval pill in Chat: all three read and change the install's Hermes settings
// through the one route (app/agent_config.py), and the Chat pill is shown only to people who may change it. Synthetic only.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { JSDOM } = require("jsdom");

const ROOT = path.join(__dirname, "../app/static");
const settle = (ms = 120) => new Promise(resolve => setTimeout(resolve, ms));
const CFG = "/api/plugins/atrium-settings/agent-config";

function server() {
  const s = {
    posts: [],
    values: { reasoning_effort: "high", max_turns: null, personality: "", show_reasoning: true, timezone: "", approval_mode: "smart",
      approval_timeout: 300, command_allowlist: ["ls"], redact_secrets: true, checkpoints: false, checkpoint_limit: 20 },
  };
  s.answer = () => ({ values: Object.assign({}, s.values), options: { reasoning_effort: ["", "none", "minimal", "low", "medium", "high", "xhigh"],
    approval_mode: ["manual", "smart", "off"], personality: ["helpful", "pirate"], timezone: ["Europe/Paris", "UTC"] } });
  return s;
}

function page(url, extra) {
  const dom = new JSDOM('<main id="root"></main>', { url, runScripts: "outside-only", pretendToBeVisual: true });
  const w = dom.window, load = f => w.eval(fs.readFileSync(path.join(ROOT, f), "utf8"));
  w.HTMLElement.prototype.scrollIntoView = function () {};
  w.matchMedia = w.matchMedia || (() => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
  load("vendor/react.production.min.js"); load("vendor/react-dom.production.min.js");
  return { w, load, extra };
}

const click = (w, el) => el.dispatchEvent(new w.MouseEvent("click", { bubbles: true, cancelable: true }));
function choose(w, select, value) {
  const set = Object.getOwnPropertyDescriptor(w.HTMLSelectElement.prototype, "value").set;
  set.call(select, value);
  select.dispatchEvent(new w.Event("change", { bubbles: true }));
}

async function settings() {
  const s = server();
  const { w, load } = page("https://app.test/settings#safety");
  let Page;
  w.__HERMES_PLUGINS__ = { register: (_, p) => { Page = p; } };
  w.__HERMES_PLUGIN_SDK__ = { React: w.React, hooks: w.React, fetchJSON: async (url, o) => {
    if (url.startsWith("/api/sessions?archived=only")) {
      return { sessions: s.restored ? [] : [{ id: "archived-chat", title: "Old conversation" }], total: 1 };
    }
    if (url === "/api/sessions/archived-chat") {
      if (!o) return { runtime_revision: 5, runtime_generation: 2 };
      s.restored = JSON.parse(o.body);
      return {};
    }
    if (url.endsWith("/toolsets")) {
      if (o) s.posts.push(JSON.parse(o.body));
      return { groups: [{ name: "files", label: "Files", configured: false, enabled: !!o }] };
    }
    if (url === CFG && o && o.method === "POST") {
      const body = JSON.parse(o.body);
      s.posts.push(body);
      Object.assign(s.values, body);
      return s.answer();
    }
    if (url.includes("/usage?days=")) return {daily: [], by_model: [
      {label: "model-" + url.split("=")[1], sessions: 2, api_calls: 2, input_tokens: 20, output_tokens: 15}
    ]};
    if (url === "/api/themes") return { themes: [] };
    if (url === CFG) return s.answer();
    return {};
  } };
  w.__APP_CONFIG__ = { role: "owner", settingsAdmin: true };
  w.__APP_UI__ = { kit: { Loading: () => null } };
  load("reading.js");
  load("pages/settings/index.js");
  const d = w.document, root = d.getElementById("root");
  w.ReactDOM.createRoot(root).render(w.React.createElement(Page));
  await settle();
  try {
    assert.equal(d.querySelector("h2").textContent, "Safety");
    const names = [...root.querySelectorAll(".ats-navitem")].map(b => b.textContent);
    assert.ok(names.some(n => n.endsWith("Agent")) && names.some(n => n.endsWith("Safety")), "both sections are listed");
    click(w, [...root.querySelectorAll(".ats-navitem")].find(b => b.textContent.endsWith("Usage")));
    await settle();
    assert.match(root.textContent, /model-30/);
    choose(w, root.querySelector('[aria-label="Period"]'), "7"); await settle();
    assert.match(root.textContent, /model-7/);
    click(w, [...root.querySelectorAll(".ats-navitem")].find(b => b.textContent.endsWith("Safety")));
    await settle();
    const mode = root.querySelector('select[aria-label="When to ask first"]');
    assert.equal(mode.value, "smart");
    choose(w, mode, "off");
    await settle();
    assert.deepEqual(s.posts.at(-1), { approval_mode: "off" });
    assert.match(root.querySelector(".ats-warn").textContent, /without asking/);
    const area = root.querySelector('textarea[aria-label="Always allowed commands"]');
    const save = [...root.querySelectorAll("button")].find(b => b.textContent === "Save list");
    assert.ok(save.disabled, "nothing to save yet");
    const setText = Object.getOwnPropertyDescriptor(w.HTMLTextAreaElement.prototype, "value").set;
    setText.call(area, "ls\n  git status \n\n");
    area.dispatchEvent(new w.Event("input", { bubbles: true }));
    await settle();
    click(w, save);
    await settle();
    assert.deepEqual(s.posts.at(-1), { command_allowlist: ["ls", "git status"] });
    const sw = [...root.querySelectorAll(".ats-set")].find(r => /File checkpoints/.test(r.textContent)).querySelector('[role="switch"]');
    click(w, sw);
    await settle();
    assert.deepEqual(s.posts.at(-1), { checkpoints: true });
    assert.ok([...root.querySelectorAll(".ats-set-t")].some(t => t.textContent === "Snapshots to keep"), "the limit appears once checkpoints are on");

    w.location.hash = "agent";
    w.dispatchEvent(new w.HashChangeEvent("hashchange"));
    await settle();
    assert.equal(d.querySelector("h2").textContent, "Agent");
    const effort = root.querySelector('select[aria-label="Reasoning effort"]');
    assert.equal(effort.value, "high");
    choose(w, effort, "");
    await settle();
    assert.deepEqual(s.posts.at(-1), { reasoning_effort: "" });
    const steps = root.querySelector('input[aria-label="Max agent steps"]');
    const setIn = Object.getOwnPropertyDescriptor(w.HTMLInputElement.prototype, "value").set;
    setIn.call(steps, "0");
    steps.dispatchEvent(new w.Event("input", { bubbles: true }));
    steps.dispatchEvent(new w.FocusEvent("focusout", { bubbles: true }));
    await settle();
    assert.equal(s.posts.length, 4, "an out-of-range number is not sent");
    assert.match(root.querySelector(".ats-err").textContent, /whole number/);
    setIn.call(steps, "40");
    steps.dispatchEvent(new w.Event("input", { bubbles: true }));
    steps.dispatchEvent(new w.FocusEvent("focusout", { bubbles: true }));
    await settle();
    assert.deepEqual(s.posts.at(-1), { max_turns: 40 });
    click(w, [...root.querySelectorAll(".ats-navitem")].find(b => b.textContent.endsWith("Tool groups")));
    await settle();
    const group = () => root.querySelector('[role="switch"][aria-label="Files"]');
    assert.equal(group().getAttribute("aria-checked"), "false");
    click(w, group()); await settle();
    assert.deepEqual(s.posts.at(-1), {name: "files", enabled: true});
    assert.equal(group().getAttribute("aria-checked"), "true");
    click(w, [...root.querySelectorAll(".ats-navitem")].find(b => b.textContent.endsWith("Archived chats")));
    await settle();
    click(w, [...root.querySelectorAll("button")].find(b => b.textContent === "Restore"));
    await settle();
    assert.equal(s.restored.expected_revision, 5);
    assert.equal(s.restored.expected_generation, 2);
    assert.equal(s.restored.archived, false);
    assert.match(root.textContent, /No archived chats/);
    click(w, [...root.querySelectorAll(".ats-navitem")].find(b => b.textContent.endsWith("Appearance")));
    await settle();
    choose(w, root.querySelector('[aria-label="Mode"]'), "light"); await settle();
    assert.equal(d.documentElement.dataset.mode, "light");
    click(w, root.querySelector('[aria-label="Detailed tool calls"]')); await settle();
    assert.equal(w.localStorage.getItem("atc.detail"), "1");
    const text = root.textContent;
    assert.ok(!/\b(she|her)\b/i.test(text), "Settings text is neutral");
  } finally { w.close(); }
}

async function chat(admin) {
  const s = server();
  const { w, load } = page("https://app.test/chat");
  const noop = () => {};
  w.HTMLCanvasElement.prototype.getContext = () => new Proxy({ canvas: {}, measureText: () => ({ width: 0 }), createLinearGradient: () => ({ addColorStop: noop }), createRadialGradient: () => ({ addColorStop: noop }) }, { get: (t, k) => (k in t ? t[k] : noop), set: () => true });
  w.requestAnimationFrame = () => 0; w.cancelAnimationFrame = noop;
  const pages = {}, reads = [];
  w.__HERMES_PLUGINS__ = { register: (n, c) => { pages[n] = c; }, registerSlot() {} };
  w.__HERMES_PLUGIN_SDK__ = { React: w.React, hooks: w.React, fetchJSON: async (url, o) => {
    o = o || {};
    if (url === CFG) {
      reads.push(o.method || "GET");
      if (o.method === "POST") { const body = JSON.parse(o.body); s.posts.push(body); Object.assign(s.values, body); }
      return s.answer();
    }
    if (url.startsWith("/api/sessions?")) return { sessions: [], total: 0 };
    if (url.includes("/reasoning/")) return { effort: "default" };
    if (url.includes("/status")) return { ready: true };
    if (url === "/api/auth/me") return { user: "alice", role: admin ? "owner" : "user" };
    return {};
  } };
  w.__APP_CONFIG__ = { brand: "", agentName: "Robo", user: "alice", role: admin ? "owner" : "user", settingsAdmin: admin };
  w.atriumEvery = () => () => {};
  const scripts = JSON.parse(fs.readFileSync(path.join(__dirname, "../app/pages.json"), "utf8")).filter(p => p.id === "chat")[0].scripts;
  scripts.forEach(f => load(f.replace(/^\/static\//, "")));
  const root = w.document.getElementById("root");
  w.ReactDOM.createRoot(root).render(w.React.createElement(pages["atrium-chat"]));
  await settle(400);
  try {
    const pill = () => root.querySelector(".atc-mode-btn");
    if (!admin) {
      assert.equal(pill(), null, "people who cannot change it do not see the switch");
      assert.equal(reads.length, 0, "and the page does not ask for the install's settings");
      return;
    }
    assert.ok(pill(), "the approval pill is in the message bar");
    assert.equal(root.querySelector(".atc-mode-label").textContent, "Smart");
    assert.equal(reads.length, 1, "one read is shared by the effort and approval pills");
    click(w, root.querySelector(".atc-effort-btn"));
    await settle();
    assert.match(root.querySelector(".atc-effort-row").textContent, /install's setting: High/);
    click(w, pill());
    await settle();
    const rows = [...root.querySelectorAll(".atc-mode-row")];
    assert.deepEqual(rows.map(r => r.querySelector(".atc-mode-name").textContent), ["Manual", "Smart", "Off"]);
    click(w, rows[2]);
    await settle(200);
    assert.deepEqual(s.posts, [{ approval_mode: "off" }]);
    assert.equal(root.querySelector(".atc-mode-label").textContent, "Off");
    assert.ok(root.querySelector(".atc-mode-off"), "Off is marked");
    assert.equal(root.querySelector(".atc-mode-pop"), null, "the menu closes after a pick");
  } finally { w.close(); }
}

(async () => {
  await settings();
  await chat(true);
  await chat(false);
  console.log("agent-settings.test.js: all checks passed");
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
