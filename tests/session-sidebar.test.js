const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { JSDOM } = require("jsdom");

/* The shared session list: sessions grouped by project, a session started from another nested under it behind a chevron,
   and "New session from here" sending the link with the first message. */
async function main() {
  const dom = new JSDOM("<main></main>", { url: "https://atrium.test/code", runScripts: "outside-only", pretendToBeVisual: true });
  const w = dom.window;
  const load = file => w.eval(fs.readFileSync(path.join(__dirname, "../app/static", file), "utf8"));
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
    load("pages/sessionlist.js");
    const S = w.__APP_SESSIONS__;

    // the tree: children under parents, newest first, a missing parent or a loop leaves a session at the top
    const t = S.tree([
      { id: "a", t: 1 }, { id: "b", t: 5, parent_session: "a" }, { id: "c", t: 3, parent_session_id: "b" },
      { id: "d", t: 2, parent_session: "gone" }, { id: "x", t: 4, parent_session: "y" }, { id: "y", t: 4, parent_session: "x" }
    ], r => r.t);
    assert.deepEqual(Array.from(t, n => n.row.id).sort(), ["a", "d", "x", "y"]);
    const a = t.find(n => n.row.id === "a");
    assert.equal(a.count, 2); assert.equal(a.latest, 5);
    assert.equal(a.kids[0].row.id, "b"); assert.equal(a.kids[0].kids[0].row.id, "c");
    assert.equal(t[0].row.id, "a", "a parent with recent work sorts by its newest descendant");

    const h = w.React.createElement;
    const root = w.ReactDOM.createRoot(w.document.querySelector("main"));
    const sends = [];
    w.__APP_UI__ = { h, config: () => ({}), kit: { Loading: () => null } };
    w.__HERMES_PLUGINS__ = { register: (_, Page) => root.render(h(Page)) };
    w.__HERMES_PLUGIN_SDK__ = { hooks: w.React, fetchJSON: async (url, init) => {
      if (url === "/api/code/status") return { configured: true, up: true };
      if (url === "/api/code/projects") return { projects: [{ name: "demo" }, { name: "site", label: "Web site" }], total: 2 };
      if (url.startsWith("/api/code/sessions")) {
        assert.match(url, /all=1/);
        return { sessions: [
          { id: "atrium-chat-codeparent1", title: "Plan the work", project: "demo", last_active: 100 },
          { id: "atrium-chat-codechild01", title: "Build step one", project: "demo", last_active: 200, parent_session: "atrium-chat-codeparent1" },
          { id: "atrium-chat-codesite001", title: "Fix the header", project: "site", last_active: 50 }] };
      }
      if (url.startsWith("/api/code/messages")) return { messages: [] };
      if (url === "/api/code/send") { sends.push(JSON.parse(init.body)); return { run_id: "run", session_id: "atrium-chat-codenew0001" }; }
      return {};
    } };
    w.atriumEvery = () => () => {};
    w.fetch = async () => new Response(new ReadableStream({ start() {} }));
    load("pages/code/compose.js");
    load("pages/code/index.js");
    const doc = w.document;
    const groups = () => [...doc.querySelectorAll(".asl-group-label")].map(e => e.textContent);
    const rowButton = title => [...doc.querySelectorAll(".asl-open")].find(b => b.textContent === title);

    await until(() => rowButton("Build step one"));
    assert.deepEqual(Array.from(groups()), ["demo", "Web site"], "one group per project, the open one first");
    const parentNode = rowButton("Plan the work").closest(".asl-node");
    assert.ok(parentNode.querySelector(":scope > .asl-node .asl-open").textContent === "Build step one", "the child sits inside its parent");
    const chev = parentNode.querySelector(".asl-chev");
    assert.equal(chev.getAttribute("aria-expanded"), "true");
    chev.click();
    await until(() => !rowButton("Build step one"));
    assert.equal(parentNode.querySelector(".asl-link").textContent, "1", "a closed parent shows how many sessions came from it");
    chev.click();
    await until(() => rowButton("Build step one"));

    // search narrows every group
    [...doc.querySelectorAll(".asl-action")].find(b => b.textContent === "Search").click();
    await until(() => doc.querySelector(".asl-search"));
    const search = doc.querySelector(".asl-search");
    Object.getOwnPropertyDescriptor(w.HTMLInputElement.prototype, "value").set.call(search, "header");
    search.dispatchEvent(new w.Event("input", { bubbles: true }));
    await until(() => !rowButton("Plan the work"));
    assert.ok(rowButton("Fix the header"));
    Object.getOwnPropertyDescriptor(w.HTMLInputElement.prototype, "value").set.call(search, "");
    search.dispatchEvent(new w.Event("input", { bubbles: true }));
    await until(() => rowButton("Plan the work"));

    // New session from here: the first message carries the link to the session it continues
    doc.querySelector('button[aria-label="Session actions: Plan the work"]').click();
    await until(() => [...doc.querySelectorAll('[role="menuitem"]')].some(b => b.textContent === "New session from here"));
    [...doc.querySelectorAll('[role="menuitem"]')].find(b => b.textContent === "New session from here").click();
    await until(() => doc.body.textContent.includes("Continues from “Plan the work”"));
    const box = doc.querySelector("textarea");
    Object.getOwnPropertyDescriptor(w.HTMLTextAreaElement.prototype, "value").set.call(box, "Do step two");
    box.dispatchEvent(new w.Event("input", { bubbles: true }));
    const send = () => [...doc.querySelectorAll("button")].find(b => b.textContent === "Send");
    await until(() => !send().disabled);
    send().click();
    await until(() => sends.length);
    assert.deepEqual({ ...sends[0] }, { project: "demo", message: "Do step two", parent_session: "atrium-chat-codeparent1" });

    // a session in another project opens that project
    rowButton("Fix the header").click();
    await until(() => groups()[0] === "Web site");
    assert.equal(w.localStorage.getItem("atrium.code.project"), "site");
    await until(() => doc.querySelector(".asl-row.asl-on .asl-open") && doc.querySelector(".asl-row.asl-on .asl-open").textContent === "Fix the header");
    root.unmount();
    console.log("Session list groups by project, nests started sessions and sends the link.");
  } finally {
    w.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
