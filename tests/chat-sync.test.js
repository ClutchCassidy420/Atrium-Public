// Chat, keeping an open chat in step with its saved transcript (messages that land from elsewhere), plain node, no browser.
// usage: node tests/chat-sync.test.js
const assert = require("assert"), path = require("path");
const S = require(path.join(__dirname, "..", "app", "static", "pages", "chat", "chatsync.js"));

const rows = [
  { id: 1, role: "user", content: "hi" },
  { id: 2, role: "tool", tool_call_id: "c1", tool_name: "terminal", content: "{}" },
  { id: 3, role: "assistant", content: "hello" },
  { id: 4, role: "assistant", content: "" },               // an empty assistant row (a tool-call step) is not shown
  { id: 5, role: "system", content: "x" },                 // other roles are not shown
];

// 1. the mapping is the one the page uses when it opens a chat
let m = S.toMessages(rows);
assert.strictEqual(m.length, 2);
assert.deepStrictEqual(m[0], { role: "user", text: "hi" });
assert.strictEqual(m[1].role, "assistant"); assert.strictEqual(m[1].text, "hello");
assert.deepStrictEqual(m[1].tools.map(t => t.name), ["terminal"], "a tool row belongs to the answer after it");
assert.deepStrictEqual(S.toMessages(null), []); assert.deepStrictEqual(S.toMessages([null, { role: "user", content: 5 }]), []);

// 2. a chat opened with two messages: nothing new, nothing appended
let st = { count: 2, rebase: false };
let out = S.step(st, m);
assert.deepStrictEqual(out.append, []); assert.strictEqual(out.state.count, 2);

// 3. a message saved from elsewhere (another device, a background job) is appended once
const more = m.concat(S.toMessages([{ role: "user", content: "from my phone" }, { role: "assistant", content: "got it" }]));
out = S.step(out.state, more);
assert.deepStrictEqual(out.append.map(x => x.text), ["from my phone", "got it"]);
out = S.step(out.state, more);
assert.deepStrictEqual(out.append, [], "the same messages are never appended twice");

// 4. after a turn this window followed (already on screen from its stream), only the count is taken
out = S.step({ count: out.state.count, rebase: true }, more.concat([{ role: "user", text: "mine" }, { role: "assistant", text: "streamed" }]));
assert.deepStrictEqual(out.append, []); assert.strictEqual(out.state.count, 6); assert.strictEqual(out.state.rebase, false);

// 5. no state yet (a brand-new chat): a baseline, not a flood of old messages
out = S.step(null, more);
assert.deepStrictEqual(out.append, []); assert.strictEqual(out.state.count, 4);

// 6. a shorter transcript (compressed) resets the baseline instead of appending
out = S.step({ count: 10, rebase: false }, m);
assert.deepStrictEqual(out.append, []); assert.strictEqual(out.state.count, 2);

assert.ok(S.EVERY_MS >= 2000 && S.EVERY_MS <= 15000, "a few seconds, not a busy loop");
console.log("chat sync OK: mapping, out-of-band append, no duplicates, followed turns, new chats, compression");
