// Agentic coding: a reload reopens the session that was open and follows its turn if it is still working, so Stop and
// messages added mid-turn keep working. usage: node tests/code-reattach.test.js (needs jsdom)
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { JSDOM } = require("jsdom");

const SID = "atrium-chat-codeabc123";

async function page(active) {
  const dom = new JSDOM("<main></main>", { url: "https://atrium.test/code", runScripts: "outside-only", pretendToBeVisual: true });
  const w = dom.window;
  const load = file => w.eval(fs.readFileSync(path.join(__dirname, "../app/static", file), "utf8"));
  const seen = { streams: [], steers: [], stops: 0, sends: 0, runAsked: 0 };
  let status = "running";
  w.localStorage.setItem("atrium.code.project", "demo");
  w.localStorage.setItem("atrium.code.session.demo", SID);
  load("vendor/react.production.min.js");
  load("vendor/react-dom.production.min.js");
  const h = w.React.createElement;
  const root = w.ReactDOM.createRoot(w.document.querySelector("main"));
  w.__APP_UI__ = { h, config: () => ({}), kit: { Loading: () => null } };
  w.__HERMES_PLUGINS__ = { register: (_, Page) => root.render(h(Page)) };
  w.__HERMES_PLUGIN_SDK__ = { hooks: w.React, fetchJSON: async (url, init) => {
    if (url === "/api/code/status") return { configured: true, up: true };
    if (url === "/api/code/projects") return { projects: [{ name: "demo" }], total: 1 };
    if (url.startsWith("/api/code/sessions")) return { sessions: [{ id: SID, title: "Saved chat" }] };
    if (url.startsWith("/api/code/messages")) return { messages: [{ role: "user", id: "u1", content: "Build it" }] };
    if (url === "/api/code/send") { seen.sends++; return { run_id: "other", session_id: SID }; }
    if (url === "/api/plugins/atrium-chat/sessions/" + SID + "/run") { seen.runAsked++; return { run: active ? { run_id: "live-run", status: "running", pending_controls: [] } : null }; }
    if (url === "/api/plugins/atrium-chat/runs/live-run/steer") { seen.steers.push(JSON.parse(init.body)); return { ok: true, accepted: true }; }
    if (url === "/api/plugins/atrium-chat/runs/live-run/stop") { seen.stops++; status = "cancelled"; return { ok: true }; }
    if (url === "/api/plugins/atrium-chat/runs/live-run") return { status, output: status === "running" ? null : "" };
    return {};
  } };
  w.atriumEvery = () => () => {};
  w.TextDecoder = TextDecoder;
  w.fetch = async url => { seen.streams.push(url); return new Response(new ReadableStream({ start() {} })); };
  load("pages/code/compose.js");
  load("pages/sessionlist.js");
  load("pages/code/index.js");
  const findButton = label => [...w.document.querySelectorAll("button")].find(b => b.textContent === label || b.textContent.startsWith(label));
  return { w, root, seen, findButton };
}

async function until(check) {
  for (let i = 0; i < 150; i++) {
    if (check()) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.fail("Timed out waiting for " + check);
}

async function main() {
  // 1. a turn is still working: the reloaded page reopens the session, follows the run, and Stop and mid-turn Send work
  let p = await page(true);
  try {
    await until(() => p.w.document.querySelector('[role="log"]') && p.w.document.querySelector('[role="log"]').textContent.includes("Build it"));
    await until(() => p.findButton("Stop"));
    await until(() => p.w.document.querySelector(".cd-session.cd-on"));
    assert.ok(p.w.document.querySelector(".cd-session.cd-on").textContent.startsWith("Saved chat"), "the session that was open is open again");
    await until(() => p.seen.streams.length);
    assert.equal(p.seen.streams[0], "/api/plugins/atrium-chat/stream/live-run");
    const box = p.w.document.querySelector("textarea");
    assert.ok(box.placeholder.startsWith("Add to what"), "the box adds to the running turn");
    Object.getOwnPropertyDescriptor(p.w.HTMLTextAreaElement.prototype, "value").set.call(box, "Also add tests");
    box.dispatchEvent(new p.w.Event("input", { bubbles: true }));
    await until(() => !p.findButton("Send").disabled);
    p.findButton("Send").click();
    await until(() => p.seen.steers.length);
    assert.deepEqual(p.seen.steers, [{ text: "Also add tests" }]);
    assert.equal(p.seen.sends, 0, "the note went to the running turn, not as a new message");
    p.findButton("Stop").click();
    await until(() => p.seen.stops === 1);
    await until(() => !p.findButton("Stop"));
    p.root.unmount();
  } finally {
    p.w.close();
  }

  // 2. nothing is working: the session reopens idle, with no Stop and no stream
  p = await page(false);
  try {
    await until(() => p.seen.runAsked === 1);
    await until(() => p.w.document.querySelector(".cd-session.cd-on"));
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(p.findButton("Stop"), undefined);
    assert.equal(p.seen.streams.length, 0);
    p.root.unmount();
  } finally {
    p.w.close();
  }
  console.log("Coding view follows a turn that is still working after a reload.");
}

main().catch(error => { console.error(error); process.exitCode = 1; });
