/* Chat: keep an open chat in step with its saved transcript (messages that arrive from outside this window).
   Kept apart from the page so it can be tested without a browser. It only works on data.
   The open window follows the turn it started or attached through that turn's stream. Anything else that lands in the
   chat (a turn started from another device, a background job reporting back, a message sent elsewhere) only reached
   the window after it was closed and opened again. While the chat is idle the page now reads the saved transcript every
   few seconds and hands the rows to step(), which says what to append.
   - toMessages(rows) turns saved rows into the page's messages (the same mapping the page uses when it opens a chat).
   - step(state, msgs) compares the saved messages with the count already on screen. state is {count, rebase}:
     count is how many saved messages the window already shows; rebase is set after a turn this window followed, whose
     own messages are already on screen in their streamed form, so the next read only takes the new count and appends
     nothing. It returns {append, state}. */
(function (root) {
  "use strict";

  function toMessages(rows) {
    var msgs = [], tools = [];
    (rows || []).forEach(function (x) {
      if (!x) return;
      var content = typeof x.content === "string" ? x.content : "";
      if (x.role === "tool") { tools.push({ id: x.tool_call_id || String(tools.length), name: String(x.tool_name || "tool"), preview: "", status: "done" }); }
      else if (x.role === "user" && content) { msgs.push({ role: "user", text: content }); tools = []; }
      else if (x.role === "assistant" && content) { msgs.push({ role: "assistant", text: content, tools: tools, streaming: false, error: null }); tools = []; }
    });
    return msgs;
  }

  function step(state, msgs) {
    state = state || { count: 0, rebase: true };
    msgs = msgs || [];
    if (state.rebase || msgs.length < state.count) {   // after a followed turn, or the transcript got shorter (compressed): take it as the new baseline
      return { append: [], state: { count: msgs.length, rebase: false } };
    }
    return { append: msgs.slice(state.count), state: { count: msgs.length, rebase: false } };
  }

  var api = { toMessages: toMessages, step: step, EVERY_MS: 5000 };
  root.__APP_CHAT_SYNC__ = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof window !== "undefined" ? window : globalThis);
