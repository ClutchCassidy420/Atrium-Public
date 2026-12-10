/* Personal Nextcloud connection card shared by Files, Calendar and Settings.
 * "Connect with Nextcloud" opens Nextcloud's own sign-in page; after the person signs in and taps "Grant access", Nextcloud gives
 * the server an app password (app/nextcloud_backend.py, Login Flow v2). Typing an app password by hand stays as the other way. */
(function () {
  "use strict";
  var SDK = window.__HERMES_PLUGIN_SDK__, UI = window.__APP_UI__;
  if (!SDK || !UI) return;
  var h = UI.h, K = UI.kit, useState = SDK.hooks.useState, useEffect = SDK.hooks.useEffect;
  var CONNECTION = "/api/nextcloud/connection";

  function message(error) {
    var text = String(error && error.message || "");
    try {
      var body = JSON.parse(text.slice(text.indexOf("{")));
      if (typeof body.detail === "string") return body.detail;
    } catch (_) { /* Keep the generic message. */ }
    return "Could not complete the Nextcloud request. Try again.";
  }

  var POLL_MS = 2500;

  UI.Nextcloud = function (props) {
    var [data, setData] = useState(null), [error, setError] = useState("");
    var [retry, setRetry] = useState(0), [revision, setRevision] = useState(0);
    var [edit, setEdit] = useState(null), [disconnect, setDisconnect] = useState(false);
    var [testing, setTesting] = useState(false), [feedback, setFeedback] = useState(null);
    var [flow, setFlow] = useState(null);       // { id, url, blocked } while waiting for the Nextcloud sign-in

    useEffect(function () {
      if (!flow || !flow.id) return undefined;
      var active = true, busy = false, timer = null;
      function check() {
        if (!active || busy || document.hidden) return;
        busy = true;
        SDK.fetchJSON(CONNECTION + "/flow/" + encodeURIComponent(flow.id), { method: "POST" }).then(function (result) {
          if (!active) return;
          if (result && result.pending) return;
          active = false;
          update(result);
          setFlow(null);
          setFeedback({ tone: "success", text: "Nextcloud is connected." });
        }, function (failure) {
          if (!active) return;
          active = false;
          setFlow(null);
          setFeedback({ tone: "danger", text: message(failure) });
        }).finally(function () { busy = false; });
      }
      timer = setInterval(check, POLL_MS);
      document.addEventListener("visibilitychange", check);
      return function () { active = false; clearInterval(timer); document.removeEventListener("visibilitychange", check); };
    }, [flow && flow.id]);

    function startFlow() {
      setFeedback(null);
      // open the tab right away, inside the tap, so phones and pop-up blockers allow it; it gets its address once the server answers
      var tab = window.open("", "_blank");
      if (tab) { try { tab.opener = null; } catch (_) { /* fine */ } }
      setFlow({ id: "", url: "" });
      SDK.fetchJSON(CONNECTION + "/flow", { method: "POST" }).then(function (result) {
        if (tab && !tab.closed) tab.location.href = result.login_url;
        setFlow({ id: result.id, url: result.login_url, blocked: !tab });
      }, function (failure) {
        if (tab && !tab.closed) tab.close();
        setFlow(null);
        setFeedback({ tone: "danger", text: message(failure) });
      });
    }

    useEffect(function () {
      var active = true;
      setError("");
      SDK.fetchJSON(CONNECTION).then(function (result) { if (active) setData(result); },
        function (failure) { if (active) setError(message(failure)); });
      return function () { active = false; };
    }, [retry]);

    function update(next) {
      setData(next);
      setEdit(null);
      setDisconnect(false);
      setRevision(function (value) { return value + 1; });
    }
    function save() {
      setFeedback(null);
      return SDK.fetchJSON(CONNECTION, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(edit) })
        .then(update, function (failure) { throw new Error(message(failure)); });
    }
    function remove() {
      setFeedback(null);
      return SDK.fetchJSON(CONNECTION, { method: "DELETE" }).then(update,
        function (failure) { throw new Error(message(failure)); });
    }
    function test() {
      setTesting(true);
      setFeedback(null);
      SDK.fetchJSON(CONNECTION + "/test", { method: "POST" }).then(function () {
        setFeedback({ tone: "success", text: "Nextcloud connection works." });
      }, function (failure) {
        setFeedback({ tone: "danger", text: message(failure) });
      }).finally(function () { setTesting(false); });
    }
    function field(name, label, attrs) {
      return h(K.Field, { label: label }, function (input) {
        return h("input", Object.assign({}, input, attrs, { value: edit[name], onChange: function (event) {
          var value = event.target.value;
          setEdit(function (previous) { return Object.assign({}, previous, { [name]: value }); });
        } }));
      });
    }

    var card = h("section", { className: "hm-card ats-card", "aria-label": "Nextcloud" },
      h("h2", null, data && !data.connected ? "Connect your Nextcloud" : "Nextcloud"),
      error ? h(K.Alert, { tone: "danger", action: h(K.Button, { onClick: function () { setRetry(retry + 1); } }, "Try again") }, error) :
        !data ? h(K.Loading, { label: "Checking Nextcloud…" }) : h(SDK.React.Fragment, null,
          data.connected ? h("p", null, data.personal ? "Connected as " + data.username + "." : "Using the server’s Nextcloud account.") :
            h("p", null, data.needs_reconnect ? "Reconnect to restore access to your files and calendar." : "Connect your account to see your own files and calendars."),
          !data.can_connect ? h(K.Alert, { tone: "info" }, "Personal connections are unavailable. Ask an owner to check the server settings.") : null,
          feedback ? h(K.Alert, { tone: feedback.tone }, feedback.text) : null,
          flow ? h(K.Alert, { tone: "info", action: h(K.Button, { onClick: function () { setFlow(null); } }, "Cancel") },
            !flow.id ? "Opening Nextcloud…" :
              h(SDK.React.Fragment, null, "Sign in to Nextcloud in the new tab and tap “Grant access”. This page finishes by itself. ",
                h("a", { href: flow.url, target: "_blank", rel: "noopener noreferrer" }, flow.blocked ? "Open the Nextcloud sign-in" : "Open it again"))) : null,
          h("div", { className: "kit-gap ats-actions" },
            data.can_connect && !flow ? h(K.Button, { variant: "primary", onClick: startFlow },
              data.personal ? "Reconnect with Nextcloud" : "Connect with Nextcloud") : null,
            data.can_connect && !flow ? h(K.Button, { onClick: function () {
              setEdit({ username: data.username || "", password: "" });
            } }, "Use an app password") : null,
            data.connected ? h(K.Button, { loading: testing, onClick: test }, "Test connection") : null,
            data.personal ? h(K.Button, { onClick: function () { setDisconnect(true); } }, "Disconnect") : null)),
      edit ? h(K.EditorDialog, { open: true, fieldsOnly: true, title: "Connect your Nextcloud", saveLabel: "Connect",
        onClose: function () { setEdit(null); }, onSave: save,
        fields: h(SDK.React.Fragment, null,
          h("p", null, "In Nextcloud, open Settings → Security. Create an app password named Atrium, then enter your Nextcloud username and the app password below."),
          field("username", "Nextcloud username", { autoComplete: "username", maxLength: 180, "data-autofocus": "true" }),
          field("password", "App password", { type: "password", autoComplete: "new-password", maxLength: 512 })) }) : null,
      disconnect ? h(K.ConfirmDialog, { open: true, title: "Disconnect Nextcloud?", confirmLabel: "Disconnect",
        onClose: function () { setDisconnect(false); }, onConfirm: remove },
      "This removes the saved login from Atrium. Your files and calendars stay in Nextcloud.") : null);

    if (!props.content) return card;
    if (data && data.connected) return h(props.content, { key: revision, nextcloud: card });
    return h("div", { className: props.className }, h("h1", null, props.title), card);
  };
})();
