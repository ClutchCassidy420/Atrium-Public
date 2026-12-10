const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { JSDOM } = require("jsdom");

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
    w.__HERMES_PLUGINS__ = { register: (_, Page) => root.render(h(Page)) };
    w.__HERMES_PLUGIN_SDK__ = { hooks: w.React, fetchJSON: async (url, init) => {
      if (url === "/api/code/status") return { configured: true, up: true };
      if (url === "/api/code/projects") return { projects, total: 1 };
      if (url === "/api/code/projects/demo") {
        if (init.method === "PATCH") projects[0].label = JSON.parse(init.body).label;
        else if (init.method === "DELETE") projects = [];
        return { projects: [...projects], total: 1 };
      }
      if (url.startsWith("/api/code/sessions")) return { sessions: [{ id: "session", title: "Saved chat" }] };
      if (url.startsWith("/api/code/messages")) return { messages };
      if (url === "/api/code/send") {
        lastRequest = JSON.parse(init.body);
        if (++sends === 1) return { run_id: "run", session_id: "session" };
        return new Promise(resolve => { delayedSend = resolve; });
      }
      if (url.endsWith("/runs/run/steer")) { steerRequest = JSON.parse(init.body); return { ok: true, accepted: true }; }
      if (url.endsWith("/runs/run")) return { status: "completed", output: "First second." };
      return {};
    } };
    w.atriumEvery = callback => { refresh = callback; return () => {}; };
    w.TextDecoder = TextDecoder;
    w.fetch = async () => new Response(new ReadableStream({ start(controller) { stream = controller; } }));
    load("pages/code/compose.js");
    load("pages/sessionlist.js");
    load("pages/code/index.js");
    const findButton = label => [...w.document.querySelectorAll("button")].find(b => b.textContent.startsWith(label));
    const log = () => w.document.querySelector('[role="log"]').textContent;
    await until(() => findButton("Saved chat"));
    findButton("Saved chat").click();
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
    assert.deepEqual(lastRequest, { project: "demo", message: "CSV", session_id: "session" });
    assert.equal(box.value, "A separate draft");
    assert.equal(findButton("CSV (Recommended)"), undefined);
    type("Wait for acknowledgement");
    await until(() => box.placeholder.startsWith("Add to what"));
    box.dispatchEvent(new w.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    assert.equal(sends, 2);
    await until(() => log().includes("Sends when"));     // the run has no id yet, so it waits to go as the next message
    findButton("New session").click();
    delayedSend({ run_id: "old-run", session_id: "session" });
    await until(() => log().includes("What are we building"));
    assert.equal(w.document.querySelector(".cd-session.cd-on"), null);
    // projects are groups in the session list; each has a ⋯ menu to rename it or take it off the list
    const head = () => w.document.querySelector(".asl-group-label").textContent;
    const projectMenu = () => w.document.querySelector('button[aria-label^="Project actions"]');
    const menuItem = label => [...w.document.querySelectorAll('[role="menuitem"]')].find(b => b.textContent === label);
    w.prompt = () => "Renamed project";
    projectMenu().click();
    await until(() => menuItem("Rename project"));
    menuItem("Rename project").click();
    await until(() => !menuItem("Rename project"));
    await until(() => head() === "Renamed project  · 4 changed");
    w.confirm = () => false;
    projectMenu().click();
    await until(() => menuItem("Remove from project list"));
    menuItem("Remove from project list").click();
    await until(() => !menuItem("Remove from project list"));
    assert.equal(projects.length, 1);
    w.confirm = () => true;
    projectMenu().click();
    await until(() => menuItem("Remove from project list"));
    menuItem("Remove from project list").click();
    await until(() => !w.document.querySelector(".asl-group-label"));
    assert.ok(w.document.querySelector(".asl-empty").textContent.startsWith("No projects yet"));
    root.unmount();
    console.log("Coding chat updates in place for saved sessions and streamed replies.");
  } finally {
    w.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
