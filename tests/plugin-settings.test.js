// Settings sections from the installed inventory, with synthetic owner and member sessions.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { JSDOM } = require("jsdom");
const root = path.join(__dirname, "../app");
const tick = () => new Promise(resolve => setTimeout(resolve, 120));

function mock(w, role) {
  const api = "/api/plugins/atrium-settings/plugin-settings";
  const id = "a".repeat(24), second = "b".repeat(24);
  const calls = [], posts = [];
  const fields = [
    { key: "sync", type: "boolean", label: "Sync notes", value: false, description: "Sync new notes after each conversation." },
    { key: "format", type: "enum", label: "Format", value: "short", choices: ["short", "long"] },
    { key: "limit", type: "number", label: "Note limit", value: 0 },
    { key: "title", type: "string", label: "Notebook", value: "Inbox" },
    { key: "key", type: "secret", label: "Access key", has_value: true, required: true },
    { key: "rules", type: "json", label: "Rules", value: { tags: [] } }
  ];
  let Page;
  w.__HERMES_PLUGINS__ = { register: (name, p) => { if (name === "atrium-settings") Page = p; }, registerSlot() {} };
  w.__APP_CONFIG__ = { role, settingsAdmin: role === "owner" };
  w.sessionStorage.setItem("atrium.agent", "Assistant");
  w.__HERMES_PLUGIN_SDK__ = { React: w.React, hooks: w.React, fetchJSON: async (url, o) => {
    calls.push(url);
    if (url === api) return { plugins: [{ id, title: "Notes" }, { id: second, title: "Task board" }] };
    if (url === api + "/" + id) {
      if (o && o.method === "POST") {
        const body = JSON.parse(o.body);
        posts.push(body);
        if (posts.length === 2) throw new Error("synthetic-upstream-message");
        fields.forEach(f => { if (Object.hasOwn(body.values, f.key)) f.value = body.values[f.key]; });
        return { ok: true };
      }
      return { fields: JSON.parse(JSON.stringify(fields)) };
    }
    if (url === api + "/" + second) return { fields: fields.slice(0, 1) };
    return {};
  } };
  return { calls, posts, api, page: () => Page };
}

async function check(role) {
  const dom = new JSDOM('<main id="root"></main>', { runScripts: "outside-only", pretendToBeVisual: true,
    url: "https://app.test/settings#plugin-" + "a".repeat(24) });
  const w = dom.window, d = w.document, q = s => d.querySelector(s);
  const load = file => w.eval(fs.readFileSync(path.join(root, file), "utf8"));
  load("static/vendor/react.production.min.js"); load("static/vendor/react-dom.production.min.js");
  const server = mock(w, role);
  const page = JSON.parse(fs.readFileSync(path.join(root, "pages.json"), "utf8")).find(x => x.id === "settings");
  page.scripts.forEach(load);
  function enter(el, value) {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value").set.call(el, value);
    el.dispatchEvent(new w.Event(el.tagName === "SELECT" ? "change" : "input", { bubbles: true }));
  }
  try {
    w.ReactDOM.createRoot(q("main")).render(w.React.createElement(server.page()));
    await tick();
    if (role !== "owner") {
      assert.ok(!q(".ats-plugin") && !server.calls.some(u => u.startsWith(server.api)));
      return;
    }
    assert.equal(q("h2").textContent, "Notes");
    assert.equal(q("input[type=number]").value, "0");
    assert.equal(q("input[type=password]").value, "");
    assert.ok(q("button[type=submit]").disabled);
    q('[role=switch]').click(); await tick();
    enter(q("select"), "long"); await tick();
    enter(q("input[type=number]"), "8"); await tick();
    enter(q("input[type=password]"), "synthetic-test-key"); await tick();
    enter(q("textarea"), "{"); await tick();
    q("button[type=submit]").click(); await tick();
    assert.equal(server.posts.length, 0);
    assert.match(q("[role=alert]").textContent, /JSON/);
    enter(q("textarea"), "[1]"); await tick();
    q("button[type=submit]").click(); await tick();
    assert.deepEqual(server.posts, [{ values: { sync: true, format: "long", limit: 8, rules: [1] }, secrets: { key: "synthetic-test-key" } }]);
    assert.equal(q("input[type=password]").value, "");
    assert.equal(q("[role=switch]").getAttribute("aria-checked"), "true");
    enter(q("input[type=password]"), "another-test-key"); await tick();
    q("button[type=submit]").click(); await tick();
    assert.equal(q("input[type=password]").value, "");
    assert.ok(!d.body.textContent.includes("synthetic-upstream-message"));
    assert.match(q("[role=alert]").textContent, /Reload/);
    [...d.querySelectorAll(".ats-navitem")].find(b => b.textContent.endsWith("Task board")).click(); await tick();
    assert.equal(q("h2").textContent, "Task board");
    assert.equal(q("input[type=password]"), null);
  } finally { w.close(); }
}

(async () => {
  await check("owner");
  await check("user");
  console.log("plugin-settings tests passed");
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
