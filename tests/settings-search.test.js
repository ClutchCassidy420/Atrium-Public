// Settings > search (Ctrl+K): the box filters the section list, Enter opens the first match, Esc clears it. Synthetic only.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { JSDOM } = require("jsdom");

const ROOT = path.join(__dirname, "../app/static");
const settle = (ms = 120) => new Promise(resolve => setTimeout(resolve, ms));

function page(url) {
  const dom = new JSDOM('<main id="root"></main>', { url, runScripts: "outside-only", pretendToBeVisual: true });
  const w = dom.window, load = f => w.eval(fs.readFileSync(path.join(ROOT, f), "utf8"));
  w.HTMLElement.prototype.scrollIntoView = function () {};
  w.matchMedia = w.matchMedia || (() => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
  load("vendor/react.production.min.js");
  load("vendor/react-dom.production.min.js");
  return { w, load };
}

const type = (w, input, value) => {
  const set = Object.getOwnPropertyDescriptor(w.HTMLInputElement.prototype, "value").set;
  set.call(input, value);
  input.dispatchEvent(new w.Event("input", { bubbles: true }));
};
const key = (w, el, k, mods) => el.dispatchEvent(new w.KeyboardEvent("keydown", Object.assign({ key: k, bubbles: true, cancelable: true }, mods)));

async function search() {
  const { w, load } = page("https://app.test/settings#server");
  let Page;
  w.__HERMES_PLUGINS__ = { register: (_, p) => { Page = p; } };
  w.__HERMES_PLUGIN_SDK__ = { React: w.React, hooks: w.React, fetchJSON: async () => ({}) };
  w.__APP_CONFIG__ = { role: "owner", settingsAdmin: true };
  w.__APP_UI__ = { kit: { Loading: () => null } };
  load("pages/settings/index.js");
  const d = w.document, root = d.getElementById("root");
  w.ReactDOM.createRoot(root).render(w.React.createElement(Page));
  await settle();
  try {
    const box = root.querySelector("#ats-settings-search");
    assert.ok(box, "the search box is on the page");
    const navItems = () => [...root.querySelectorAll(".ats-navitem")];
    const all = navItems().length;
    assert.ok(all >= 10, "every section is listed before searching (" + all + ")");
    assert.equal(root.querySelector(".ats-panel-h").textContent, "Server");

    // Ctrl+K jumps to the box from anywhere on the page.
    key(w, w, "k", { ctrlKey: true });
    await settle();
    assert.equal(d.activeElement, box, "Ctrl+K focuses the search box");

    // A plain synonym finds a section whose name does not contain the word.
    type(w, box, "quiet");
    await settle();
    const names = navItems().map(b => b.textContent);
    assert.equal(names.length, 1, "only the matching section is listed");
    assert.match(names[0], /Notifications/);
    assert.match(root.querySelector(".ats-searchcount").textContent, /1 match/);

    // Esc clears the box and the whole list is back.
    key(w, box, "Escape");
    await settle();
    assert.equal(box.value, "");
    assert.equal(navItems().length, all, "the whole list is back after Esc");

    // Enter opens the first match.
    type(w, box, "avatar");
    await settle();
    assert.equal(navItems().length, 1);
    key(w, box, "Enter");
    await settle();
    assert.equal(root.querySelector(".ats-panel-h").textContent, "Avatar");

    // A term that matches nothing says so and lists nothing.
    type(w, box, "zzzq");
    await settle();
    assert.equal(navItems().length, 0, "nothing is listed for a term that matches no section");
    assert.match(root.querySelector(".ats-searchcount").textContent, /Nothing matches/);
  } finally {
    w.close();
  }
}

(async () => {
  await search();
  console.log("settings-search.test.js: all checks passed");
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
