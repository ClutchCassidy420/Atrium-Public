/* Chat: the approval card, kept apart from the page so it can be tested without the whole page.
   When the agent wants to run something that needs a yes, the page shows one card per request:
   - the FULL command is shown (never cut), because a person approving a command must see all of it;
   - "Allow once" is offered only when there is a command to approve; "Allow this session" and "Always allow"
     only when the request offers them; "Deny" whenever the request can be answered;
   - Deny opens a small box where a reason can be typed (optional). The agent API's approval call has no field
     for a reason, so the page hands it on afterwards as a steer, and the agent hears why;
   - allowAlways() adds a command to the install's allowlist (read it, add it, save the whole list) before the
     page approves the run once, so the command is allowed from now on;
   - a request with no id, or one that is a question and not an approval, is shown but cannot be answered with a button;
   - one click sends one answer (no double submit); a failure re-enables the buttons and says why;
   - the answer is sent for the run the card was shown for, and refused if that run is no longer the current one.
   describe() works on plain data; makeCard() builds the React component from the page's own helpers. */
(function (root) {
  "use strict";

  function describe(control) {
    control = control || {};
    var rid = control.prompt_id || control.request_id || control.id || "";
    var command = typeof control.command === "string" ? control.command : "";
    var choices = Array.isArray(control.choices) ? control.choices : ["once", "deny"];
    var approval = !control.kind || control.kind === "approval";
    var answerable = !!(approval && rid);
    var hasCommand = answerable && command.trim() !== "";
    return {
      rid: rid,
      approval: approval,
      command: command,
      reason: control.description || control.detail || "",
      label: command ? "The agent wants to run this command" : (control.title || control.label || control.question || "Review the agent’s request"),
      answerable: answerable,
      canApprove: hasCommand && choices.indexOf("once") >= 0,
      canSession: hasCommand && choices.indexOf("session") >= 0,
      canAlways: hasCommand && choices.indexOf("always") >= 0,
      canDeny: answerable && choices.indexOf("deny") >= 0
    };
  }

  /* "Always allow": the command is added to the install's allowlist first, then the page approves this run
     once. deps: { loadAgentConfig() -> values, saveAgentConfig(list) -> promise }. The list is replaced
     wholesale: it is read, the command is added (once), and the whole list is saved. */
  function allowAlways(control, deps) {
    var command = (control && typeof control.command === "string") ? control.command.trim() : "";
    if (!command) return Promise.reject(new Error("There is no command to allow."));
    return deps.loadAgentConfig().then(function (values) {
      var list = (values && Array.isArray(values.command_allowlist)) ? values.command_allowlist.slice() : [];
      if (list.indexOf(command) < 0) list.push(command);
      return deps.saveAgentConfig(list);
    });
  }

  /* deps: h, useState, useRef, errText (the page's own helpers). props: control, runId, onChoose(control, rid, choice, runId, reason) -> Promise */
  function makeCard(deps) {
    var h = deps.h, useState = deps.useState, useRef = deps.useRef, errText = deps.errText;
    var SENDING = { once: "Sending approval…", session: "Sending approval…", always: "Adding to the allowlist…", deny: "Sending denial…" };
    var DONE = { once: "Allowed once", session: "Allowed for this session", always: "Always allowed", deny: "Denied" };
    return function ApprovalCard(props) {
      var d = describe(props.control);
      var a = useState(""), decision = a[0], setDecision = a[1];
      var b = useState(""), error = b[0], setError = b[1];
      var c = useState(""), why = c[0], setWhy = c[1];
      var e = useState(false), denying = e[0], setDenying = e[1];
      var submitted = useRef(false);

      function respond(choice, reason) {
        if (submitted.current) return;
        submitted.current = true;
        setError("");
        setDecision(SENDING[choice] || "Sending…");
        props.onChoose(props.control, d.rid, choice, props.runId, reason || "").then(function () {
          setDecision(DONE[choice] || "Answered");
        }, function (failure) {
          submitted.current = false;
          setDecision("");
          setError(errText(failure));
        });
      }

      var actions = d.answerable
        ? (denying
          ? h("div", { className: "atc-approval-actions" },
              h("input", { type: "text", className: "atc-approval-why", value: why, maxLength: 280, placeholder: "Why? (optional)", "aria-label": "Reason for the denial", onChange: function (ev) { setWhy(ev.target.value); } }),
              h("button", { type: "button", className: "atc-btn atc-btn-primary", disabled: !!decision, onClick: function () { respond("deny", why); } }, "Send denial"),
              h("button", { type: "button", className: "atc-btn", disabled: !!decision, onClick: function () { setDenying(false); setWhy(""); } }, "Cancel"))
          : h("div", { className: "atc-approval-actions" },
              d.canApprove ? h("button", { type: "button", className: "atc-btn atc-btn-primary", disabled: !!decision, onClick: function () { respond("once", ""); } }, "Allow once") : null,
              d.canSession ? h("button", { type: "button", className: "atc-btn", disabled: !!decision, onClick: function () { respond("session", ""); } }, "Allow this session") : null,
              d.canAlways ? h("button", { type: "button", className: "atc-btn", disabled: !!decision, onClick: function () { respond("always", ""); } }, "Always allow") : null,
              d.canDeny ? h("button", { type: "button", className: "atc-btn", disabled: !!decision, onClick: function () { setDenying(true); } }, "Deny") : null))
        : h("p", { className: "atc-muted" }, d.approval
          ? "This request can’t be answered here because it has no approval ID."
          : "Answer this in the chat where the agent asked the question.");

      return h("section", { className: "atc-approval", "aria-label": "Approval required" },
        h("div", { className: "atc-approval-title" }, d.approval ? "Approval required" : "The agent is waiting for an answer"),
        h("div", { className: "atc-approval-label" }, d.label),
        d.reason ? h("p", { className: "atc-approval-reason" }, d.reason) : null,
        d.command ? h("pre", { className: "atc-approval-detail", tabIndex: 0, "aria-label": "Full command" }, d.command) : null,
        actions,
        decision ? h("p", { role: "status", className: "atc-muted" }, decision) : null,
        error ? h("p", { role: "alert", className: "atc-approval-reason" }, error) : null);
    };
  }

  var api = { describe: describe, allowAlways: allowAlways, makeCard: makeCard };
  root.__APP_CHAT_APPROVAL__ = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof window !== "undefined" ? window : globalThis);
