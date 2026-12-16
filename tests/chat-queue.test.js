const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { JSDOM } = require("jsdom");

/* The queue above the message box: while the agent works, Alt+Enter or the queue button puts a message there instead of
   adding it to the turn, a message the turn could not take lands there too (not in the thread), each can be edited or
   removed, an edit in progress holds the queue, and when the turn ends what is left goes as one next message. The coding
   view has the same queue. Synthetic data only. */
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
    const coding = [{ id: "atrium-chat-codeplan001", title: "Plan the work", project: "demo", last_active: now - 300 }];
    const sends = [], codeSends = [], steers = [];
    const pages = {};
    w.__HERMES_PLUGINS__ = { register: (n, c) => { pages[n] = c; }, registerSlot() {} };
    w.__HERMES_PLUGIN_SDK__ = { React: w.React, hooks: w.React, fetchJSON: async (url, init) => {
      if (url.startsWith("/api/sessions?")) return { sessions: [{ id: "atrium-chat-greeting01", title: "Greetings", message_count: 2, last_active: now - 60, source: "atrium" },
        { id: coding[0].id, title: coding[0].title, message_count: 2, last_active: coding[0].last_active, source: "atrium" }], total: 2 };
      if (url === "/api/plugins/atrium-chat/status") return { ready: true };
      if (url === "/api/plugins/atrium-chat/send") { sends.push(JSON.parse(init.body)); return { run_id: "run" + sends.length }; }
      if (/\/runs\/[^/]+\/steer$/.test(url)) { steers.push(JSON.parse(init.body)); throw new Error('409: {"detail": "The run is no longer taking messages."}'); }
      if (/\/api\/plugins\/atrium-chat\/runs\/[^/]+$/.test(url)) return { status: "running", pending_controls: [] };
      if (url === "/api/code/status") return { configured: true, up: true };
      if (url === "/api/code/projects") return { projects: [{ name: "demo" }], total: 1 };
      if (url.startsWith("/api/code/sessions")) return { sessions: coding, related: [] };
      if (url.startsWith("/api/code/messages")) return { messages: [] };
      if (url === "/api/code/send") { codeSends.push(JSON.parse(init.body)); return { run_id: "crun", session_id: coding[0].id }; }
      if (url === "/api/auth/me") return { user: "bob", display_name: "Bob", role: "admin" };
      if (url.includes("/messages")) return { messages: [] };
      return {};
    } };
    w.__APP_CONFIG__ = { brand: "", agentName: "Robo", name: "", user: "bob", role: "admin" };
    w.atriumEvery = () => () => {};
    w.TextDecoder = TextDecoder;
    const streams = {};
    w.fetch = async (url) => new Response(new ReadableStream({ start(c) { streams[String(url).split("/").pop()] = c; } }));
    const scripts = JSON.parse(fs.readFileSync(path.join(__dirname, "../app/pages.json"), "utf8")).filter(p => p.id === "chat")[0].scripts;
    scripts.filter(s => !/react(-dom)?\.production|sessionlist\.js/.test(s)).forEach(s => load(s.replace(/^\/static\//, "")));
    const root = w.ReactDOM.createRoot(w.document.getElementById("root"));
    root.render(w.React.createElement(pages["atrium-chat"]));

    const doc = w.document;
    const rowButton = title => [...doc.querySelectorAll(".asl-open")].find(b => b.textContent.startsWith(title));
    const chatBox = () => doc.querySelector("textarea.atc-textarea");
    const items = () => [...doc.querySelectorAll(".hx-queue-item:not(.hx-queue-editing) .hx-queue-text")].map(e => e.textContent);
    const byLabel = label => doc.querySelector('[aria-label="' + label + '"]');
    function type(box, text) {
      Object.getOwnPropertyDescriptor(w.HTMLTextAreaElement.prototype, "value").set.call(box, text);
      box.dispatchEvent(new w.Event("input", { bubbles: true }));
    }
    const key = (box, opts) => box.dispatchEvent(new w.KeyboardEvent("keydown", Object.assign({ key: "Enter", bubbles: true }, opts)));

    await until(() => rowButton("Greetings") && chatBox());
    rowButton("Greetings").click();
    type(chatBox(), "Write the report");
    await until(() => !byLabel("Send").disabled);
    // Narrow composers move options onto a separate line from all send actions.
    assert.ok(doc.querySelector(".hx-options .hx-model"));
    assert.ok(doc.querySelector(".hx-tools > .hx-send"));
    byLabel("Send").click();
    await until(() => sends.length === 1 && streams.run1);
    assert.equal(doc.querySelector(".hx-queue"), null, "no queue while nothing waits");

    // Alt+Enter and the queue button put it in the queue, not into the turn
    type(chatBox(), "after one");
    await until(() => doc.querySelector(".hx-tools > .hx-steer"));
    assert.ok(doc.querySelector(".hx-tools > .hx-queue-btn"));
    assert.ok(doc.querySelector(".hx-tools > .hx-stop"));
    key(chatBox(), { altKey: true });
    await until(() => items().length === 1);
    type(chatBox(), "after two");
    byLabel("Queue for after this turn").click();
    await until(() => items().length === 2);
    assert.deepEqual(items(), ["after one", "after two"]);
    assert.equal(steers.length, 0, "queued messages are not added to the turn");
    assert.equal(chatBox().value, "");
    assert.ok(doc.querySelector(".hx-queue-title").textContent.includes("2"));

    // edit one, remove the other
    byLabel("Edit waiting message 1").click();
    await until(() => byLabel("Edit waiting message 1") && byLabel("Edit waiting message 1").tagName === "TEXTAREA");
    type(byLabel("Edit waiting message 1"), "after one, changed");
    key(byLabel("Edit waiting message 1"), {});
    await until(() => items()[0] === "after one, changed");
    byLabel("Remove waiting message 2").click();
    await until(() => items().length === 1);

    // a message the turn could not take lands in the queue, not in the thread
    type(chatBox(), "steer me");
    key(chatBox(), {});
    await until(() => steers.length === 1 && items().length === 2);
    assert.equal(items()[1], "steer me");
    assert.ok(![...doc.querySelectorAll(".atc-msgs")].some(e => e.textContent.includes("steer me")), "not shown in the thread as well");

    // an edit in progress holds the queue when the turn ends; saving it lets it go, as one message
    byLabel("Edit waiting message 2").click();
    await until(() => byLabel("Edit waiting message 2").tagName === "TEXTAREA");
    streams.run1.enqueue(new TextEncoder().encode('data: {"event":"run.completed","output":"Done."}\n\n'));
    await until(() => doc.body.textContent.includes("Done."));
    await new Promise(resolve => setTimeout(resolve, 80));
    assert.equal(sends.length, 1, "nothing goes while a waiting message is being edited");
    type(byLabel("Edit waiting message 2"), "steer me, please");
    [...doc.querySelectorAll(".hx-queue-editing button")].find(b => b.textContent === "Save").click();
    await until(() => sends.length === 2);
    assert.equal(sends[1].message, "after one, changed\n\nsteer me, please");
    await until(() => !doc.querySelector(".hx-queue") && streams.run2);
    streams.run2.enqueue(new TextEncoder().encode('data: {"event":"run.completed","output":"All done."}\n\n'));
    await until(() => doc.body.textContent.includes("All done."));

    // the coding view has the same queue
    rowButton("Plan the work").click();
    await until(() => doc.querySelector(".cd-emb textarea"));
    const codeBox = () => doc.querySelector(".cd-emb textarea");
    type(codeBox(), "Build it");
    await until(() => !doc.querySelector('.cd-emb button[aria-label="Send"]').disabled);
    doc.querySelector('.cd-emb button[aria-label="Send"]').click();
    await until(() => codeSends.length === 1 && byLabel("Queue for after this turn"));
    type(codeBox(), "then test it");
    key(codeBox(), { altKey: true });
    await until(() => items().length === 1 && items()[0] === "then test it");
    assert.ok(!doc.querySelector('[role="log"]').textContent.includes("then test it"), "waiting messages sit in the queue, not the log");
    byLabel("Edit waiting message 1").click();
    await until(() => byLabel("Edit waiting message 1").tagName === "TEXTAREA");
    type(byLabel("Edit waiting message 1"), "then run the tests");
    key(byLabel("Edit waiting message 1"), {});
    await until(() => items()[0] === "then run the tests");
    byLabel("Remove waiting message 1").click();
    await until(() => !doc.querySelector(".hx-queue"));
    root.unmount();
    console.log("Waiting messages sit in an editable queue above the box and go when the turn ends.");
  } finally {
    w.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
