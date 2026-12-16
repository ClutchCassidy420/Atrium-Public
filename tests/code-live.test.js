const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { JSDOM } = require("jsdom");

const SID = "atrium-chat-codesession1";

async function main() {
  const dom = new JSDOM("<main></main>", { url: "https://atrium.test/code", runScripts: "outside-only", pretendToBeVisual: true });
  const w = dom.window;
  const load = file => w.eval(fs.readFileSync(path.join(__dirname, "../app/static", file), "utf8"));
  const messages = [];
  let projects = [{ name: "demo", dirty: 4 }];
  let refresh, stream, delayedSend;
  let sends = 0, lastRequest, steerRequest;
  async function until(check) {
    for (let i = 0; i < 100; i++) {
      if (check()) return;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.fail("Timed out waiting for " + check);
  }
  try {
    load("vendor/react.production.min.js");
    load("vendor/react-dom.production.min.js");
    const h = w.React.createElement;
    const root = w.ReactDOM.createRoot(w.document.querySelector("main"));
    w.__APP_UI__ = { h, config: () => ({}), kit: { Loading: () => null } };
    w.__HERMES_PLUGINS__ = { register() {} };     // Chat hosts the coding view; Host below plays its part
    w.__HERMES_PLUGIN_SDK__ = { hooks: w.React, fetchJSON: async (url, init) => {
      if (url === "/api/code/status") return { configured: true, up: true };
      if (url === "/api/code/projects") return { projects, total: 1 };
      if (url === "/api/code/projects/demo") {
        if (init.method === "PATCH") projects[0].label = JSON.parse(init.body).label;
        else if (init.method === "DELETE") projects = [];
        return { projects: [...projects], total: 1 };
      }
      if (url.startsWith("/api/code/sessions")) return { sessions: [{ id: SID, title: "Saved chat", project: "demo" }] };
      if (url.startsWith("/api/code/messages")) return { messages };
      if (url === "/api/code/send") {
        lastRequest = JSON.parse(init.body);
        if (++sends === 1) return { run_id: "run", session_id: SID };
        return new Promise(resolve => { delayedSend = resolve; });
      }
      if (url.endsWith("/runs/run/steer")) { steerRequest = JSON.parse(init.body); return { ok: true, accepted: true }; }
      if (url.endsWith("/runs/run")) return { status: "completed", output: "First second." };
      return {};
    } };
    w.atriumEvery = callback => { refresh = callback; return () => {}; };
    w.TextDecoder = TextDecoder;
    w.fetch = async () => new Response(new ReadableStream({ start(controller) { stream = controller; } }));
    load("pages/sessionlist.js");
    load("pages/code/compose.js");
    load("pages/code/index.js");
    let pick;
    function Host() {
      const [sid, setSid] = w.React.useState("");
      pick = setSid;
      return h(w.__APP_CODE_CHAT__, { project: "demo", session: sid, onSession: setSid });
    }
    root.render(h(Host));
    const findButton = label => [...w.document.querySelectorAll("button")].find(b => b.textContent.startsWith(label) || b.getAttribute("aria-label") === label);
    const log = () => w.document.querySelector('[role="log"]').textContent;
    await until(() => pick && w.document.querySelector("textarea"));
    pick(SID);                                         // picked from Chat's list
    await until(() => refresh);
    messages.push({ role: "assistant", id: "old", content: "Worker update" });
    refresh();
    await until(() => log().includes("Worker update"));
    const box = w.document.querySelector("textarea");
    Object.getOwnPropertyDescriptor(w.HTMLTextAreaElement.prototype, "value").set.call(box, "Continue");
    box.dispatchEvent(new w.Event("input", { bubbles: true }));
    await until(() => !findButton("Send").disabled);
    findButton("Send").click();
    await until(() => stream);
    for (const part of ['data: {"event":"message.delta","delta":"First"}\r\n\r', '\n']) {
      stream.enqueue(new TextEncoder().encode(part));
    }
    await until(() => log().includes("First"));
    // while it works, Enter adds to the run instead of waiting for it to finish
    Object.getOwnPropertyDescriptor(w.HTMLTextAreaElement.prototype, "value").set.call(box, "Also update the README");
    box.dispatchEvent(new w.Event("input", { bubbles: true }));
    await until(() => !findButton("Send").disabled);
    box.dispatchEvent(new w.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await until(() => steerRequest);
    assert.deepEqual(steerRequest, { text: "Also update the README" });
    assert.equal(sends, 1);
    await until(() => log().includes("Sent while working"));
    assert.equal(box.value, "");
    stream.enqueue(new TextEncoder().encode('data: {"event":"message.delta","delta":" second"}\n\n'));
    await until(() => log().includes("First second"));
    stream.close();
    await until(() => log().includes("First second."));
    messages.push({ role: "assistant", id: "final", content: "First second." });
    refresh();
    await until(() => w.document.querySelectorAll(".cd-msg:not(.cd-steered)").length === 2);
    assert.equal(sends, 1, "a message the run took is not sent again");
    assert.equal(log().split("First second.").length, 2);
    function type(message) {
      Object.getOwnPropertyDescriptor(w.HTMLTextAreaElement.prototype, "value").set.call(box, message);
      box.dispatchEvent(new w.Event("input", { bubbles: true }));
    }
    messages.push({ role: "assistant", id: "decision", content: "Which format? CSV works with your spreadsheet.\nChoices:\n- CSV (Recommended)\n- JSON" });
    refresh();
    await until(() => findButton("CSV (Recommended)"));
    assert.ok(findButton("JSON"));
    assert.equal(sends, 1);
    type("A separate draft");
    findButton("CSV (Recommended)").click();
    await until(() => delayedSend);
    assert.deepEqual(lastRequest, { project: "demo", message: "CSV", session_id: SID });
    assert.equal(box.value, "A separate draft");
    assert.equal(findButton("CSV (Recommended)"), undefined);
    type("Wait for acknowledgement");
    await until(() => box.placeholder.startsWith("Add to what"));
    box.dispatchEvent(new w.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    assert.equal(sends, 2);
    await until(() => w.document.querySelector(".hx-queue") && w.document.querySelector(".hx-queue").textContent.includes("Wait for acknowledgement"));   // the run has no id yet, so it waits in the queue to go as the next message
    pick("");                                          // a new chat in the project, while the old send still waits
    await until(() => log().includes("What are we building"));
    delayedSend({ run_id: "old-run", session_id: SID });   // its late answer must not pull the view back
    await new Promise(resolve => setTimeout(resolve, 80));
    assert.ok(log().includes("What are we building"), "the new chat stays open");
    assert.equal(box.value, "", "the new chat starts empty");
    root.unmount();
    console.log("Coding chat updates in place for saved sessions and streamed replies.");
  } finally {
    w.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
