const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { JSDOM } = require("jsdom");

/* Unsent text stays with its chat: switching between plain chats, a new chat and coding chats brings back what was typed
   in each, it is kept in this browser, and sending clears it. Synthetic data only. */
async function main() {
  const dom = new JSDOM('<main id="root"></main>', { url: "https://atrium.test/chat", runScripts: "outside-only", pretendToBeVisual: true });
  const w = dom.window;
  const load = file => w.eval(fs.readFileSync(path.join(__dirname, "../app/static", file), "utf8"));
  async function until(check) {
    for (let i = 0; i < 150; i++) {
      if (check()) return;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.fail("Timed out waiting for " + check);
  }
  try {
    w.HTMLElement.prototype.scrollIntoView = function () {};
    const noop = () => {};
    w.HTMLCanvasElement.prototype.getContext = () => new Proxy({ canvas: {}, measureText: () => ({ width: 0 }), createLinearGradient: () => ({ addColorStop: noop }), createRadialGradient: () => ({ addColorStop: noop }) }, { get: (t, k) => (k in t ? t[k] : noop), set: () => true });
    w.requestAnimationFrame = () => 0; w.cancelAnimationFrame = noop;
    w.matchMedia = w.matchMedia || (() => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
    load("vendor/react.production.min.js");
    load("vendor/react-dom.production.min.js");
    load("pages/sessionlist.js");

    const now = Date.now() / 1000;
    const plain = [
      { id: "atrium-chat-greeting01", title: "Greetings", message_count: 2, last_active: now - 60, source: "atrium" },
      { id: "atrium-chat-otherchat1", title: "Other chat", message_count: 2, last_active: now - 120, source: "atrium" }];
    const coding = [
      { id: "atrium-chat-codeplan001", title: "Plan the work", project: "demo", last_active: now - 300 },
      { id: "atrium-chat-codesite001", title: "Fix the header", project: "site", last_active: now - 400 }];
    const sends = [];
    const pages = {};
    w.__HERMES_PLUGINS__ = { register: (n, c) => { pages[n] = c; }, registerSlot() {} };
    w.__HERMES_PLUGIN_SDK__ = { React: w.React, hooks: w.React, fetchJSON: async (url, init) => {
      if (url.startsWith("/api/sessions?")) return { sessions: plain.concat(coding.map(s => ({ id: s.id, title: s.title, message_count: 2, last_active: s.last_active, source: "atrium" }))), total: 4 };
      if (url === "/api/plugins/atrium-chat/status") return { ready: true };
      if (url === "/api/plugins/atrium-chat/send") { sends.push(JSON.parse(init.body)); return { run_id: "run1" }; }
      if (url === "/api/code/status") return { configured: true, up: true };
      if (url === "/api/code/projects") return { projects: [{ name: "demo" }, { name: "site" }], total: 2 };
      if (url.startsWith("/api/code/sessions")) return { sessions: coding, related: [] };
      if (url.startsWith("/api/code/messages")) return { messages: [] };
      if (url === "/api/auth/me") return { user: "bob", display_name: "Bob", role: "admin" };
      if (url.includes("/messages")) return { messages: [] };
      return {};
    } };
    w.__APP_CONFIG__ = { brand: "", agentName: "Robo", name: "", user: "bob", role: "admin" };
    w.atriumEvery = () => () => {};
    w.TextDecoder = TextDecoder;
    w.fetch = async () => new Response(new ReadableStream({ start() {} }));
    const scripts = JSON.parse(fs.readFileSync(path.join(__dirname, "../app/pages.json"), "utf8")).filter(p => p.id === "chat")[0].scripts;
    scripts.filter(s => !/react(-dom)?\.production|sessionlist\.js/.test(s)).forEach(s => load(s.replace(/^\/static\//, "")));
    const root = w.ReactDOM.createRoot(w.document.getElementById("root"));
    root.render(w.React.createElement(pages["atrium-chat"]));

    const doc = w.document;
    const rowButton = title => [...doc.querySelectorAll(".asl-open")].find(b => b.textContent.startsWith(title));
    const activeIs = title => { const a = doc.querySelector(".atc-chatitem-active .asl-open"); return !!a && a.textContent.startsWith(title); };
    const chatBox = () => doc.querySelector("textarea.atc-textarea");
    const codeBox = () => doc.querySelector(".cd-emb textarea");
    function type(box, text) {
      Object.getOwnPropertyDescriptor(w.HTMLTextAreaElement.prototype, "value").set.call(box, text);
      box.dispatchEvent(new w.Event("input", { bubbles: true }));
    }
    const kept = () => JSON.parse(w.localStorage.getItem("atc.drafts") || "{}");

    await until(() => rowButton("Greetings") && rowButton("Plan the work") && chatBox());

    // plain chats: each keeps its own text
    rowButton("Greetings").click();
    await until(() => activeIs("Greetings"));
    type(chatBox(), "half a thought");
    rowButton("Other chat").click();
    await until(() => activeIs("Other chat") && chatBox().value === "");
    type(chatBox(), "something else");
    rowButton("Greetings").click();
    await until(() => activeIs("Greetings") && chatBox().value === "half a thought");

    // a new chat has its own box too
    [...doc.querySelectorAll(".asl-action")].find(b => b.textContent === "New chat").click();
    await until(() => chatBox().value === "");
    type(chatBox(), "fresh idea");
    rowButton("Other chat").click();
    await until(() => activeIs("Other chat") && chatBox().value === "something else");

    // coding chats keep theirs, per session, and the plain chat's text survives a trip through them
    rowButton("Plan the work").click();
    await until(() => codeBox() && codeBox().value === "");
    type(codeBox(), "rename the module");
    rowButton("Fix the header").click();
    await until(() => doc.querySelector(".cd-bar-proj") && doc.querySelector(".cd-bar-proj").textContent === "📁 site" && codeBox().value === "");
    rowButton("Plan the work").click();
    await until(() => doc.querySelector(".cd-bar-proj").textContent === "📁 demo" && codeBox().value === "rename the module");
    rowButton("Other chat").click();
    await until(() => chatBox() && chatBox().value === "something else");
    [...doc.querySelectorAll(".asl-action")].find(b => b.textContent === "New chat").click();
    await until(() => chatBox().value === "fresh idea");

    // kept in this browser, under each chat
    const k = kept();
    assert.equal(k["atrium-chat-greeting01"].text, "half a thought");
    assert.equal(k["atrium-chat-otherchat1"].text, "something else");
    assert.equal(k["new"].text, "fresh idea");
    assert.equal(k["code:demo:atrium-chat-codeplan001"].text, "rename the module");

    // sending clears what was kept for that chat
    rowButton("Greetings").click();
    await until(() => activeIs("Greetings") && chatBox().value === "half a thought");
    await until(() => !doc.querySelector('.atc-composer button[aria-label="Send"]').disabled);
    doc.querySelector('.atc-composer button[aria-label="Send"]').click();
    await until(() => sends.length === 1);
    assert.equal(sends[0].message, "half a thought");
    await until(() => !kept()["atrium-chat-greeting01"]);
    assert.equal(kept()["atrium-chat-otherchat1"].text, "something else", "other chats keep theirs");
    root.unmount();
    console.log("Each chat keeps its own unsent text.");
  } finally {
    w.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
