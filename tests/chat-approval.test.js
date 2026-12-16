// Chat, the approval card: what it shows and what a click does (jsdom with the real React build).
// usage: NODE_PATH=<folder with node_modules for jsdom> node tests/chat-approval.test.js
const fs = require("fs"), path = require("path"), assert = require("assert");
const { JSDOM } = require("jsdom");
const S = path.join(__dirname, "..", "app", "static");
const read = (f) => fs.readFileSync(path.join(S, f), "utf8");

const dom = new JSDOM("<!doctype html><body><div id='root'></div></body>", { url: "https://app.test/chat", runScripts: "outside-only", pretendToBeVisual: true });
const w = dom.window;
w.eval(read("vendor/react.production.min.js"));
w.eval(read("vendor/react-dom.production.min.js"));
w.eval(read("pages/chat/approval.js"));
const R = w.React, A = w.__APP_CHAT_APPROVAL__;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const click = (el) => el.dispatchEvent(new w.MouseEvent("click", { bubbles: true }));
// type into a React-controlled input: set the value the way React tracks it, then fire the input event
const type = (el, value) => {
  const setter = Object.getOwnPropertyDescriptor(w.HTMLInputElement.prototype, "value").set;
  setter.call(el, value);
  el.dispatchEvent(new w.Event("input", { bubbles: true }));
};

// ---- 1. describe(): what a request allows, from plain data -------------------------------------------------------
const cmd = { prompt_id: "p1", command: "rm -rf build && make", description: "Clean and rebuild", choices: ["once", "deny"] };
let d = A.describe(cmd);
assert.ok(d.answerable && d.canApprove && d.canDeny && d.approval && d.rid === "p1");
assert.ok(!d.canSession && !d.canAlways, "a request that offers only once and deny offers no session or always");
assert.strictEqual(d.command, "rm -rf build && make");
assert.strictEqual(A.describe({ prompt_id: "a", request_id: "b", id: "c" }).rid, "a", "prompt_id wins, then request_id, then id");
assert.strictEqual(A.describe({ request_id: "b", id: "c" }).rid, "b");
assert.strictEqual(A.describe({ id: "c" }).rid, "c");
d = A.describe({ id: "x", choices: ["deny"], command: "ls" });
assert.ok(!d.canApprove && !d.canSession && !d.canAlways && d.canDeny, "a request that does not offer 'once' cannot be approved once");
d = A.describe({ id: "x", choices: ["once", "session", "always", "deny"], command: "ls" });
assert.ok(d.canApprove && d.canSession && d.canAlways && d.canDeny, "all four answers offered");
d = A.describe({ id: "x", choices: ["once", "session", "deny"], command: "ls" });
assert.ok(d.canSession && !d.canAlways, "a request that does not offer 'always' has no Always allow");
d = A.describe({ id: "x", command: "ls" });
assert.ok(d.canApprove && d.canDeny && !d.canSession && !d.canAlways, "no choices listed: once and deny");
d = A.describe({ id: "x", command: "   " });
assert.ok(!d.canApprove && !d.canSession && !d.canAlways && d.canDeny, "an empty command is nothing to approve");
d = A.describe({ id: "x", title: "Use the browser?" });
assert.ok(!d.canApprove && !d.canSession && !d.canAlways && d.canDeny && d.label === "Use the browser?", "no command: it can be denied but not approved");
d = A.describe({ command: "ls" });
assert.ok(!d.answerable && !d.canApprove && !d.canSession && !d.canAlways && !d.canDeny, "no id: nothing to answer");
d = A.describe({ id: "q", kind: "question", question: "Which branch?" });
assert.ok(!d.approval && !d.answerable && !d.canApprove && !d.canDeny && d.label === "Which branch?", "a question is not an approval");
assert.deepStrictEqual(A.describe(null).rid, "");
assert.ok(A.describe({ id: "x", command: "ls" }).label.includes("run this command"));

// ---- 2. allowAlways(): the allowlist is read, the command added, the whole list saved ----------------------------
(async () => {
  const steps = [];
  let saved;
  await A.allowAlways({ command: "  make test  " }, {
    loadAgentConfig: () => { steps.push("load"); return Promise.resolve({ command_allowlist: ["ls"] }); },
    saveAgentConfig: (list) => { steps.push("save"); saved = list; return Promise.resolve(); },
  });
  assert.deepStrictEqual(steps, ["load", "save"], "the list is read first, then saved");
  assert.deepStrictEqual(saved, ["ls", "make test"], "the trimmed command is added to the whole list");
  steps.length = 0;
  await A.allowAlways({ command: "ls" }, {
    loadAgentConfig: () => Promise.resolve({ command_allowlist: ["ls"] }),
    saveAgentConfig: (list) => { steps.push(list); return Promise.resolve(); },
  });
  assert.deepStrictEqual(steps, [["ls"]], "a command already on the list is not added twice");
  steps.length = 0;
  await A.allowAlways({ command: "ls" }, {
    loadAgentConfig: () => Promise.reject(new Error("settings unavailable")),
    saveAgentConfig: () => { steps.push("save"); return Promise.resolve(); },
  }).catch((e) => assert.ok(/unavailable/.test(e.message), "the failure is passed on"));
  assert.deepStrictEqual(steps, [], "nothing is saved when the list cannot be read");
  await A.allowAlways({ command: "   " }, { loadAgentConfig: () => Promise.reject(new Error("must not be read")), saveAgentConfig: () => Promise.reject(new Error("must not be saved")) })
    .then(() => assert.fail("should have refused"), (e) => assert.ok(/no command/.test(e.message), "no command: nothing to allow"));

  // ---- 3. the card ----------------------------------------------------------------------------------------------------
  function mount(props) {
    const el = w.document.createElement("div");
    w.document.body.appendChild(el);
    const Card = A.makeCard({ h: R.createElement, useState: R.useState, useRef: R.useRef, errText: (e) => String((e && e.message) || e) });
    const root = w.ReactDOM.createRoot(el);
    root.render(R.createElement(Card, props));
    return { el, root };
  }
  const buttons = (el) => [...el.querySelectorAll("button")];
  const names = (el) => buttons(el).map((b) => b.textContent);

  // the full command is shown, however long
  const long = "echo " + "x".repeat(2500);
  let m = mount({ control: { id: "r1", command: long }, runId: "run-1", onChoose: () => Promise.resolve() });
  await sleep(50);
  assert.strictEqual(m.el.querySelector("pre").textContent, long, "never cut: a person approving a command must see all of it");
  assert.strictEqual(m.el.querySelector("pre").getAttribute("aria-label"), "Full command");
  assert.deepStrictEqual(names(m.el), ["Allow once", "Deny"]);
  assert.strictEqual(m.el.querySelector("section").getAttribute("aria-label"), "Approval required");
  m.root.unmount();

  // which buttons appear
  m = mount({ control: { id: "r2", command: "ls", choices: ["once", "session", "always", "deny"] }, runId: "run-1", onChoose: () => Promise.resolve() });
  await sleep(50);
  assert.deepStrictEqual(names(m.el), ["Allow once", "Allow this session", "Always allow", "Deny"], "every answer the request offers");
  m.root.unmount();
  m = mount({ control: { id: "r3", title: "Open the browser?" }, runId: "run-1", onChoose: () => Promise.resolve() });
  await sleep(50);
  assert.deepStrictEqual(names(m.el), ["Deny"], "nothing to approve, so no Approve button");
  m.root.unmount();
  m = mount({ control: { command: "ls" }, runId: "run-1", onChoose: () => Promise.resolve() });
  await sleep(50);
  assert.deepStrictEqual(names(m.el), [], "no id, no buttons");
  assert.ok(/no approval ID/.test(m.el.textContent));
  m.root.unmount();
  m = mount({ control: { id: "q", kind: "question", question: "Which branch?" }, runId: "run-1", onChoose: () => Promise.resolve() });
  await sleep(50);
  assert.deepStrictEqual(names(m.el), []);
  assert.ok(/Answer this in the chat/.test(m.el.textContent) && /waiting for an answer/.test(m.el.textContent));
  m.root.unmount();

  // one click sends one answer, for the run the card was shown for, and the buttons lock while it is sent
  const calls = []; let release;
  m = mount({ control: cmd, runId: "run-7", onChoose: (c, rid, choice, runId) => { calls.push([c.prompt_id, rid, choice, runId]); return new Promise((res) => { release = res; }); } });
  await sleep(50);
  const [approve, deny] = buttons(m.el);
  click(approve); click(approve); click(deny);                   // an impatient double click, then Deny opens its box
  await sleep(50);
  assert.deepStrictEqual(calls, [["p1", "p1", "once", "run-7"]], "one answer only, carrying the run id the card was shown for");
  assert.deepStrictEqual(names(m.el), ["Send denial", "Cancel"], "Deny opened the reason box without answering anything");
  assert.ok(buttons(m.el).every((b) => b.disabled), "locked while sending");
  assert.ok(/Sending approval/.test(m.el.querySelector("[role=status]").textContent));
  release(); await sleep(50);
  assert.ok(/Allowed once/.test(m.el.querySelector("[role=status]").textContent) && buttons(m.el).every((b) => b.disabled), "stays answered");
  m.root.unmount();

  // Deny opens a box where a reason can be typed; Send denial carries it on
  const sent = [];
  m = mount({ control: cmd, runId: "run-8", onChoose: (c, rid, choice, runId, reason) => { sent.push([choice, reason]); return Promise.resolve(); } });
  await sleep(50);
  click(buttons(m.el)[1]); await sleep(50);                       // Deny
  assert.deepStrictEqual(sent, [], "opening the box does not answer anything");
  const box = m.el.querySelector("input");
  assert.ok(box && box.getAttribute("aria-label") === "Reason for the denial");
  type(box, "  we already did this  ");
  click(buttons(m.el)[0]); await sleep(50);                       // Send denial
  assert.deepStrictEqual(sent, [["deny", "  we already did this  "]], "the reason rides with the denial");
  assert.ok(/Denied/.test(m.el.textContent));
  m.root.unmount();

  // the box can be backed out of, and a denial without a reason sends none
  m = mount({ control: cmd, runId: "run-8b", onChoose: (c, rid, choice, runId, reason) => { sent.push([choice, reason]); return Promise.resolve(); } });
  await sleep(50);
  click(buttons(m.el)[1]); await sleep(50);
  click(buttons(m.el)[1]); await sleep(50);                       // Cancel
  assert.deepStrictEqual(names(m.el), ["Allow once", "Deny"], "Cancel brings the answers back");
  click(buttons(m.el)[1]); await sleep(50);
  click(buttons(m.el)[0]); await sleep(50);                       // Send denial with nothing typed
  assert.deepStrictEqual(sent.slice(-1), [["deny", ""]], "a denial without a reason sends none");
  m.root.unmount();

  // a failure says why and lets the person try again (for example the run has moved on)
  let attempt = 0;
  m = mount({ control: cmd, runId: "run-9", onChoose: () => (++attempt === 1 ? Promise.reject(new Error("This approval is no longer pending.")) : Promise.resolve()) });
  await sleep(50);
  click(buttons(m.el)[0]); await sleep(50);
  assert.ok(/no longer pending/.test(m.el.querySelector("[role=alert]").textContent), "the reason is shown");
  assert.ok(buttons(m.el).every((b) => !b.disabled), "and the buttons work again");
  click(buttons(m.el)[0]); await sleep(50);
  assert.strictEqual(attempt, 2);
  assert.ok(/Allowed once/.test(m.el.textContent) && !m.el.querySelector("[role=alert]"), "a later success clears the error");
  m.root.unmount();

  console.log("chat approval OK: the four answers, the deny reason box, allowAlways, one answer per click, errors and retry");
  w.close();
})().catch((e) => { console.error("FAIL:", e.stack || e.message); process.exit(1); });
