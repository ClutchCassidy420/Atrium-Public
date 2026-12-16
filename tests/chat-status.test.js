const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { JSDOM } = require("jsdom");

/* Status marks on the chat list: a turn working or waiting for approval shows a dot on its row (also when it was started
   somewhere else), a closed parent shows the strongest mark beneath it, and a chat with activity newer than when it was
   last open here shows a "New reply" mark until it is opened. When a turn stops, the lists are read again. Synthetic data only. */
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
    // "Greetings" had a reply after it was last open here; "Old talk" is from before the first visit; "Seen talk" was read
    w.localStorage.setItem("atc.seen", JSON.stringify({ since: (now - 3600) * 1000, ids: { "atrium-chat-abcdef123": (now - 600) * 1000, "atrium-chat-seentalk1": now * 1000, "atrium-chat-codeparent1": now * 1000, "atrium-chat-codechild01": now * 1000 } }));
    const plain = [
      { id: "atrium-chat-abcdef123", title: "Greetings", message_count: 2, last_active: now - 60, source: "atrium" },
      { id: "atrium-chat-oldtalk01", title: "Old talk", message_count: 2, last_active: now - 86400 * 3, source: "atrium" },
      { id: "atrium-chat-seentalk1", title: "Seen talk", message_count: 2, last_active: now - 120, source: "atrium" },
      { id: "atrium-chat-waiting01", title: "Needs a yes", message_count: 2, last_active: now - 30, source: "atrium" }];
    const coding = [
      { id: "atrium-chat-codeparent1", title: "Plan the work", project: "demo", last_active: now - 300 },
      { id: "atrium-chat-codechild01", title: "Build step one", project: "demo", last_active: now - 200, parent_session: "atrium-chat-codeparent1" }];
    let active = { "atrium-chat-codechild01": "working", "atrium-chat-waiting01": "approval" };
    let listReads = 0;
    const pages = {};
    w.__HERMES_PLUGINS__ = { register: (n, c) => { pages[n] = c; }, registerSlot() {} };
    w.__HERMES_PLUGIN_SDK__ = { React: w.React, hooks: w.React, fetchJSON: async (url, init) => {
      if (url === "/api/code/send") return { run_id: "run", session_id: JSON.parse(init.body).session_id };
      if (url === "/api/plugins/atrium-chat/runs/run") return { status: "running", pending_controls: [] };
      if (url.startsWith("/api/sessions?")) { listReads++; return { sessions: plain.concat(coding.map(s => ({ id: s.id, title: s.title, message_count: 2, last_active: s.last_active, source: "atrium" }))), total: 6 }; }
      if (url === "/api/plugins/atrium-chat/sessions/active") return { sessions: { ...active } };
      if (url === "/api/code/status") return { configured: true, up: true };
      if (url === "/api/code/projects") return { projects: [{ name: "demo" }], total: 1 };
      if (url.startsWith("/api/code/sessions")) return { sessions: coding, related: [] };
      if (url.startsWith("/api/code/messages")) return { messages: [] };
      if (url === "/api/auth/me") return { user: "bob", display_name: "Bob", role: "admin" };
      if (url.includes("/messages")) return { messages: [] };
      return {};
    } };
    w.__APP_CONFIG__ = { brand: "", agentName: "Robo", name: "", user: "bob", role: "admin" };
    const polls = [];
    w.atriumEvery = (fn) => { polls.push(fn); return () => {}; };
    w.TextDecoder = TextDecoder;
    w.fetch = async () => new Response(new ReadableStream({ start() {} }));
    const scripts = JSON.parse(fs.readFileSync(path.join(__dirname, "../app/pages.json"), "utf8")).filter(p => p.id === "chat")[0].scripts;
    scripts.filter(s => !/react(-dom)?\.production|sessionlist\.js/.test(s)).forEach(s => load(s.replace(/^\/static\//, "")));
    const root = w.ReactDOM.createRoot(w.document.getElementById("root"));
    root.render(w.React.createElement(pages["atrium-chat"]));

    const doc = w.document;
    const rowButton = title => [...doc.querySelectorAll(".asl-open")].find(b => b.textContent.startsWith(title));
    const mark = title => { const b = rowButton(title); const d = b && b.querySelector(".asl-dot"); return d ? d.getAttribute("aria-label") : ""; };

    await until(() => rowButton("Build step one") && rowButton("Greetings"));
    await until(() => mark("Needs a yes") === "Waiting for your approval");
    assert.equal(mark("Build step one"), "Working", "a coding chat working elsewhere shows it");
    assert.equal(mark("Greetings"), "New reply", "activity since it was last open shows as new");
    assert.ok(rowButton("Greetings").querySelector(".asl-title-new"), "an unread chat's title stands out");
    assert.equal(mark("Old talk"), "", "chats from before the first visit are not marked");
    assert.equal(mark("Seen talk"), "", "a chat read since its last reply is not marked");
    assert.equal(mark("Plan the work"), "", "an open parent shows only its own mark");

    // a closed parent carries the strongest mark of the sessions under it
    rowButton("Plan the work").closest(".asl-node").querySelector(".asl-chev").click();
    await until(() => !rowButton("Build step one"));
    assert.equal(mark("Plan the work"), "Working");
    rowButton("Plan the work").closest(".asl-node").querySelector(".asl-chev").click();
    await until(() => rowButton("Build step one"));

    // opening a chat marks it seen, and that lasts after it is left
    rowButton("Greetings").click();
    await until(() => mark("Greetings") === "");
    assert.ok(JSON.parse(w.localStorage.getItem("atc.seen")).ids["atrium-chat-abcdef123"] >= (now - 60) * 1000, "kept in this browser");
    rowButton("Seen talk").click();
    await until(() => doc.querySelector(".atc-chatitem-active .asl-open") && doc.querySelector(".atc-chatitem-active .asl-open").textContent.startsWith("Seen talk"));
    assert.equal(mark("Greetings"), "");

    // a turn elsewhere ends: its dot goes, the list is read again, and its fresh reply shows as new
    const before = listReads;
    plain[3].last_active = now + 5;
    active = { "atrium-chat-codechild01": "working" };
    polls.forEach(fn => fn());
    await until(() => listReads > before);
    await until(() => mark("Needs a yes") === "New reply");
    assert.equal(mark("Build step one"), "Working");

    // the open coding chat tells the list about its own turn at once, before the server's list catches up
    rowButton("Plan the work").click();
    await until(() => doc.querySelector(".cd-emb textarea"));
    const box = doc.querySelector(".cd-emb textarea");
    Object.getOwnPropertyDescriptor(w.HTMLTextAreaElement.prototype, "value").set.call(box, "Start");
    box.dispatchEvent(new w.Event("input", { bubbles: true }));
    await until(() => !doc.querySelector('.cd-emb button[aria-label="Send"]').disabled);
    doc.querySelector('.cd-emb button[aria-label="Send"]').click();
    await until(() => mark("Plan the work") === "Working");
    root.unmount();
    console.log("Chat list rows show working, approval and new-reply marks.");
  } finally {
    w.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
