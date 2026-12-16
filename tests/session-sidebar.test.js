const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { JSDOM } = require("jsdom");

/* The shared session list, as Chat uses it: plain chats first, then a Projects section with one group per project.
   Coding chats sit only under their project, a session started from another nests under it behind a chevron, picking
   one opens the coding view in place of the chat, and "New chat from here" sends the link with the first message.
   Synthetic data only. */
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

    const now = Date.now() / 1000;
    const coding = [
      { id: "atrium-chat-codeparent1", title: "Plan the work", project: "demo", last_active: now - 300 },
      { id: "atrium-chat-codechild01", title: "Build step one", project: "demo", last_active: now - 200, parent_session: "atrium-chat-codeparent1" },
      { id: "atrium-chat-codesite001", title: "Fix the header", project: "site", last_active: now - 400 }];
    let projects = [{ name: "demo", dirty: 2 }, { name: "site", label: "Web site" }];
    const sends = [], pages = {};
    w.__HERMES_PLUGINS__ = { register: (n, c) => { pages[n] = c; }, registerSlot() {} };
    w.__HERMES_PLUGIN_SDK__ = { React: w.React, hooks: w.React, fetchJSON: async (url, init) => {
      init = init || {};
      // the general list holds every session the person owns, coding chats included
      if (url.startsWith("/api/sessions?")) return { sessions: [{ id: "atrium-chat-abcdef123", title: "Greetings", message_count: 2, last_active: now, source: "atrium" }]
        .concat(coding.map(s => ({ id: s.id, title: s.title, message_count: 2, last_active: s.last_active, source: "atrium" }))), total: 4 };
      if (url === "/api/code/status") return { configured: true, up: true };
      if (url === "/api/code/projects") return { projects: projects.map(p => ({ ...p })), total: projects.length };
      if (url.startsWith("/api/code/projects/")) {
        const name = decodeURIComponent(url.split("/").pop());
        if (init.method === "PATCH") projects = projects.map(p => p.name === name ? { ...p, label: JSON.parse(init.body).label } : p);
        else if (init.method === "DELETE") projects = projects.filter(p => p.name !== name);
        return { projects };
      }
      if (url.startsWith("/api/code/sessions")) { assert.match(url, /all=1/); return { sessions: coding, related: [] }; }
      if (url.startsWith("/api/code/messages")) return { messages: [] };
      if (url === "/api/code/send") { sends.push(JSON.parse(init.body)); return { run_id: "run", session_id: "atrium-chat-codenew0001" }; }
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
    const groups = () => [...doc.querySelectorAll(".asl-group-label")].map(e => e.textContent);
    const rowButton = title => [...doc.querySelectorAll(".asl-open")].find(b => b.textContent.startsWith(title));
    const rows = title => [...doc.querySelectorAll(".asl-open")].filter(b => b.textContent.startsWith(title)).length;
    const menuItem = label => [...doc.querySelectorAll('[role="menuitem"]')].find(b => b.textContent === label);
    const barProject = () => doc.querySelector(".cd-bar-proj") && doc.querySelector(".cd-bar-proj").textContent;

    await until(() => rowButton("Build step one") && rowButton("Greetings"));
    const g = groups();
    assert.ok(g.includes("📁 demo  · 2 changed") && g.includes("📁 Web site"), "one group per project: " + g.join(" | "));
    assert.ok(g.indexOf("📁 demo  · 2 changed") > g.findIndex(x => !x.startsWith("📁")), "plain chats come first, projects after");
    assert.equal(doc.querySelector(".asl-heading").textContent, "Projects", "the Projects section has its own heading");
    assert.equal(rows("Plan the work"), 1, "a coding chat is listed once, under its project, not among the plain chats");
    assert.ok(doc.querySelector(".atc-composer"), "a plain chat shows the chat composer");

    // nesting: the child sits inside its parent behind a chevron
    const parentNode = rowButton("Plan the work").closest(".asl-node");
    assert.ok(parentNode.querySelector(":scope > .asl-node .asl-open").textContent.startsWith("Build step one"), "the child sits inside its parent");
    const chev = parentNode.querySelector(".asl-chev");
    assert.equal(chev.getAttribute("aria-expanded"), "true");
    chev.click();
    await until(() => !rowButton("Build step one"));
    assert.equal(parentNode.querySelector(".asl-link").textContent, "1", "a closed parent shows how many sessions came from it");
    chev.click();
    await until(() => rowButton("Build step one"));

    // search narrows chats and projects alike
    doc.querySelector('button[aria-label="Search"]') ? doc.querySelector('button[aria-label="Search"]').click()
      : [...doc.querySelectorAll(".asl-action")].find(b => b.textContent === "Search").click();
    await until(() => doc.querySelector(".asl-search"));
    const search = doc.querySelector(".asl-search");
    Object.getOwnPropertyDescriptor(w.HTMLInputElement.prototype, "value").set.call(search, "header");
    search.dispatchEvent(new w.Event("input", { bubbles: true }));
    await until(() => !rowButton("Plan the work"));
    assert.ok(rowButton("Fix the header"));
    Object.getOwnPropertyDescriptor(w.HTMLInputElement.prototype, "value").set.call(search, "");
    search.dispatchEvent(new w.Event("input", { bubbles: true }));
    await until(() => rowButton("Plan the work"));

    // picking a coding chat swaps the chat for the coding view, in the same page
    rowButton("Plan the work").click();
    await until(() => doc.querySelector(".cd-emb") && barProject() === "📁 demo");
    assert.equal(doc.querySelector(".atc-composer"), null, "the coding view brings its own composer");
    await until(() => doc.querySelector(".atc-chatitem-active .asl-open") && doc.querySelector(".atc-chatitem-active .asl-open").textContent.startsWith("Plan the work"));

    // New chat from here: the first message carries the link to the session it continues
    doc.querySelector('button[aria-label="Conversation actions: Plan the work"]').click();
    await until(() => menuItem("New chat from here"));
    menuItem("New chat from here").click();
    await until(() => doc.body.textContent.includes("Continues from “Plan the work”"));
    const box = doc.querySelector(".cd-emb textarea");
    Object.getOwnPropertyDescriptor(w.HTMLTextAreaElement.prototype, "value").set.call(box, "Do step two");
    box.dispatchEvent(new w.Event("input", { bubbles: true }));
    const send = () => doc.querySelector('.cd-emb button[aria-label="Send"]');
    await until(() => send() && !send().disabled);
    send().click();
    await until(() => sends.length);
    assert.deepEqual({ ...sends[0] }, { project: "demo", message: "Do step two", parent_session: "atrium-chat-codeparent1" });

    // a session in another project opens that project
    rowButton("Fix the header").click();
    await until(() => barProject() === "📁 Web site");

    // each project has a ⋯ menu to rename it or take it off the list
    const projectMenu = label => doc.querySelector('button[aria-label="Project actions: ' + label + '"]');
    w.prompt = () => "Renamed project";
    projectMenu("📁 demo  · 2 changed").click();
    await until(() => menuItem("Rename project"));
    menuItem("Rename project").click();
    await until(() => groups().includes("📁 Renamed project  · 2 changed"));
    w.confirm = () => false;
    projectMenu("📁 Web site").click();
    await until(() => menuItem("Remove from project list"));
    menuItem("Remove from project list").click();
    await new Promise(resolve => setTimeout(resolve, 60));
    assert.equal(projects.length, 2, "nothing is removed without a yes");
    w.confirm = () => true;
    projectMenu("📁 Web site").click();
    await until(() => menuItem("Remove from project list"));
    menuItem("Remove from project list").click();
    await until(() => !groups().includes("📁 Web site"));
    await until(() => !doc.querySelector(".cd-emb") && doc.querySelector(".atc-composer"));   // its chat was open: back to a plain chat
    root.unmount();
    console.log("Chat lists chats and projects together and opens coding chats in place.");
  } finally {
    w.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
