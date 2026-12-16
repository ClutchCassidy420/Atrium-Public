const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { JSDOM } = require("jsdom");

/* The coding view shows a turn in the order it happened: a remark, the tools it led to, the next remark.
   Checked while the run streams, after its messages are stored, and for a saved session opened later. */
const SAVED = "atrium-chat-codesaved001";

async function main() {
  const dom = new JSDOM("<main></main>", { url: "https://atrium.test/code", runScripts: "outside-only", pretendToBeVisual: true });
  const w = dom.window;
  const load = file => w.eval(fs.readFileSync(path.join(__dirname, "../app/static", file), "utf8"));
  let messages = [];
  let refresh, stream, runStatus = { status: "running" };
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
    w.__APP_UI__ = { h, config: () => ({ agentName: "Agent" }), kit: { Loading: () => null } };
    w.__HERMES_PLUGINS__ = { register() {} };     // Chat hosts the coding view; Host below plays its part
    w.__HERMES_PLUGIN_SDK__ = { hooks: w.React, fetchJSON: async url => {
      if (url === "/api/code/status") return { configured: true, up: true };
      if (url === "/api/code/projects") return { projects: [{ name: "demo" }], total: 1 };
      if (url.startsWith("/api/code/sessions")) return { sessions: [{ id: SAVED, title: "Saved work", project: "demo" }] };
      if (url.startsWith("/api/code/messages")) return { messages };
      if (url === "/api/code/send") return { run_id: "run", session_id: "atrium-chat-codesession1" };
      if (url.endsWith("/runs/run/steer")) return { ok: true, accepted: true };
      if (url.endsWith("/runs/run")) return runStatus;
      return {};
    } };
    w.atriumEvery = callback => { refresh = callback; return () => {}; };
    w.TextDecoder = TextDecoder;
    w.fetch = async () => new Response(new ReadableStream({ start(controller) { stream = controller; } }));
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
    const box = () => w.document.querySelector("textarea");
    function type(message) {
      Object.getOwnPropertyDescriptor(w.HTMLTextAreaElement.prototype, "value").set.call(box(), message);
      box().dispatchEvent(new w.Event("input", { bubbles: true }));
    }
    // what the log shows, one short line per row, top to bottom
    const rows = () => [...w.document.querySelector('[role="log"]').children].map(el => {
      if (el.classList.contains("cd-tool")) return "tool " + el.querySelector(".cd-tool-name").textContent + ": " + el.querySelector(".cd-tool-sum").textContent;
      if (el.classList.contains("cd-steered")) return "steer " + el.querySelector(".cd-text").textContent;
      if (el.classList.contains("cd-user")) return "user " + el.querySelector(".cd-text").textContent;
      if (el.classList.contains("cd-assistant")) return "agent " + el.querySelector(".cd-text").textContent;
      return null;
    }).filter(Boolean);
    const send = event => stream.enqueue(new TextEncoder().encode("data: " + JSON.stringify(event) + "\n\n"));

    await until(() => pick && w.document.querySelector(".cd-empty") && box());
    messages = [{ role: "user", id: "u1", content: "Add a README" }];    // stored as the run starts
    type("Add a README");
    await until(() => !findButton("Send").disabled);
    findButton("Send").click();
    await until(() => stream);

    // live: each remark lands between the steps it explains
    send({ event: "message.delta", delta: "Let me look " });
    send({ event: "message.delta", delta: "at the files." });
    send({ event: "tool.started", tool_call_id: "c1", tool: "terminal", preview: "ls -la" });
    await until(() => rows().some(r => r.startsWith("tool terminal")));
    assert.ok(w.document.querySelector(".cd-working"), "the agent shows as working while a tool runs");
    send({ event: "tool.completed", tool_call_id: "c1" });
    send({ event: "message.delta", delta: "\n\nNow I'll write it." });
    send({ event: "tool.started", tool_call_id: "c2", tool: "write_file", preview: "README.md" });
    send({ event: "tool.completed", tool_call_id: "c2" });
    await until(() => rows().length === 5);
    // a message said now sits after the step that was on screen
    type("Mention the licence too");
    box().dispatchEvent(new w.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await until(() => rows().some(r => r.startsWith("steer")));
    send({ event: "message.delta", delta: "Done: README.md is written." });
    const live = [
      "user Add a README",
      "agent Let me look at the files.",
      "tool terminal: ls -la",
      "agent Now I'll write it.",
      "tool write_file: README.md",
      "steer Mention the licence too",
      "agent Done: README.md is written.",
    ];
    await until(() => rows().length === live.length);
    assert.deepEqual(rows(), live);
    assert.equal(w.document.querySelectorAll(".cd-who").length, 1, "the agent's name heads the turn once");
    assert.equal(w.document.querySelectorAll(".cd-tool-body").length, 0, "tool output stays folded");

    // the stored messages arrive: tool input and results fill in, nothing is shown twice, the order stays
    messages = [
      { role: "user", id: "u1", content: "Add a README" },
      { role: "assistant", id: "a1", content: "Let me look at the files.", tool_calls: [{ id: "c1", name: "terminal", arguments: '{"command":"ls -la"}' }] },
      { role: "tool", id: "r1", tool_call_id: "c1", content: "app\ntests" },
      { role: "assistant", id: "a2", content: "Now I'll write it.", tool_calls: [{ id: "c2", name: "write_file", arguments: '{"path":"README.md","content":"# Demo"}' }] },
      { role: "tool", id: "r2", tool_call_id: "c2", content: "wrote 6 bytes" },
      { role: "assistant", id: "a3", content: "Done: README.md is written." },
    ];
    runStatus = { status: "completed", output: "Done: README.md is written." };
    refresh();
    await until(() => !w.document.querySelector(".cd-working") && !findButton("Stop"));
    refresh();
    await new Promise(resolve => setTimeout(resolve, 60));
    assert.deepEqual(rows(), live);
    const first = w.document.querySelector(".cd-tool-head");
    first.click();
    await until(() => w.document.querySelector(".cd-tool-body"));
    assert.match(w.document.querySelector(".cd-tool-body").textContent, /command: ls -la[\s\S]*app\ntests/);
    first.click();

    // a saved session opened later keeps the same order from its stored messages alone
    pick(SAVED);                                       // picked from Chat's list
    await until(() => rows().length === 6);
    assert.deepEqual(rows(), [
      "user Add a README",
      "agent Let me look at the files.",
      "tool terminal: ls -la",
      "agent Now I'll write it.",
      "tool write_file: README.md",
      "agent Done: README.md is written.",
    ]);
    root.unmount();
    console.log("Coding view shows the agent's remarks in order between its tool steps.");
  } finally {
    w.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
