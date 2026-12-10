(function () {
  "use strict";
  var SDK = window.__HERMES_PLUGIN_SDK__;
  var K = window.__APP_UI__.kit, React = SDK.React, h = React.createElement;
  var url = "/api/site-settings";

  function Site() {
    var [data, setData] = React.useState(null);
    var [draft, setDraft] = React.useState(null);
    var [error, setError] = React.useState("");
    var [busy, setBusy] = React.useState(false);
    var [reset, setReset] = React.useState(false);
    var toast = K.useToast();

    function accept(result) {
      setData(result);
      setDraft(Object.assign({}, result.values, {
        sectionOrder: result.values.nav_groups.join("\n"),
        icons: Object.entries(result.values.nav_icons)
      }));
      setError("");
    }
    function request(method, body) {
      return SDK.fetchJSON(url, { method: method, headers: { "Content-Type": "application/json" },
        body: body && JSON.stringify(body) });
    }
    React.useEffect(function () {
      request("GET").then(accept).catch(function () { setError("Could not load site settings."); });
    }, []);

    function change(key, value) { setDraft(Object.assign({}, draft, { [key]: value })); }
    function save(event) {
      event.preventDefault();
      var { sectionOrder, icons, ...values } = draft;
      values.nav_groups = sectionOrder.split("\n").map(function (s) { return s.trim(); }).filter(Boolean);
      values.nav_icons = Object.fromEntries(icons.filter(function (pair) { return pair[0].trim() && pair[1].trim(); })
        .map(function (pair) { return [pair[0].trim(), pair[1].trim()]; }));
      setBusy(true);
      request("PUT", values).then(function (result) {
        accept(result);
        toast.push("Site settings saved.", { tone: "success" });
      }).catch(function () { setError("Could not save. Check the names, links and numbers."); })
        .finally(function () { setBusy(false); });
    }
    function input(label, value, update, props) {
      return h(K.Field, { label: label }, function (attrs) {
        return h("input", Object.assign({}, attrs, props, { value: value == null ? "" : value,
          onChange: function (e) { update(e.target.value); } }));
      });
    }
    function rowChange(key, index, value) {
      change(key, draft[key].map(function (row, n) { return n === index ? value : row; }));
    }
    function rowRemove(key, index) {
      change(key, draft[key].filter(function (_, n) { return n !== index; }));
    }
    function settingSwitch(key, label) {
      return h(K.Switch, { label: label, checked: draft[key], onChange: function (on) { change(key, on); } });
    }
    if (!draft) return error ? h(K.Alert, { tone: "danger" }, error) : h(K.Loading, { label: "Loading site settings…" });
    return h("form", { onSubmit: save },
      error && h(K.Alert, { tone: "danger" }, error),
      data.pending_restart.length > 0 && h(K.Alert, { tone: "info" }, "Some saved settings take effect after restart."),
      h("section", { className: "ats-card" },
        input("Site name", draft.brand, function (v) { change("brand", v); }, { required: true, maxLength: 80 }),
        input("Agent name", draft.agent_name, function (v) { change("agent_name", v); }, { required: true, maxLength: 40 }),
        input("Wrong sign-in attempts", draft.max_fails, function (v) { change("max_fails", Number(v)); }, { type: "number", min: 1, max: 100, required: true }),
        input("Lockout in minutes", draft.lock_minutes, function (v) { change("lock_minutes", Number(v)); }, { type: "number", min: 1, max: 1440, required: true }),
        h(K.Field, { label: "Sidebar section order", hint: "Enter one section name per line." }, function (attrs) {
          return h("textarea", Object.assign({}, attrs, { value: draft.sectionOrder,
            onChange: function (e) { change("sectionOrder", e.target.value); } }));
        })),
      h("section", { className: "ats-card" }, h("h3", null, "Sidebar icons"),
        draft.icons.map(function (row, i) {
          return h("div", { className: "ats-row", key: i },
            input("Section or folder", row[0], function (v) { rowChange("icons", i, [v, row[1]]); }, { maxLength: 40 }),
            input("Icon", row[1], function (v) { rowChange("icons", i, [row[0], v]); }, { maxLength: 8 }),
            h(K.Button, { onClick: function () { rowRemove("icons", i); } }, "Remove icon"));
        }),
        h(K.Button, { onClick: function () { change("icons", draft.icons.concat([["", ""]])); } }, "Add icon")),
      h("section", { className: "ats-card" }, h("h3", null, "After restart"),
        settingSwitch("mail_user_accounts", "Let people connect their own mailbox"),
        settingSwitch("media_allow_private", "Allow owners to connect local media servers"),
        h("h4", null, "Hide pages for everyone"),
        Object.entries(data.pages).map(function ([id, label]) {
          return h(K.Switch, { key: id, label: label, checked: draft.pages_disabled.includes(id), onChange: function (on) {
            change("pages_disabled", on ? draft.pages_disabled.concat(id) : draft.pages_disabled.filter(function (x) { return x !== id; }));
          } });
        })),
      h("section", { className: "ats-card" }, h("h3", null, "Systems services"),
        draft.services.map(function (service, i) {
          return h("div", { className: "ats-row", key: i },
            input("Service name", service.name, function (v) { rowChange("services", i, Object.assign({}, service, { name: v })); }, { required: true, maxLength: 80 }),
            input("Display link", service.url, function (v) { rowChange("services", i, Object.assign({}, service, { url: v })); }, { type: "url", maxLength: 500 }),
            input("Monitor label", service.monitor, function (v) { rowChange("services", i, Object.assign({}, service, { monitor: v })); }, { maxLength: 100 }),
            h(K.Button, { variant: "danger", onClick: function () { rowRemove("services", i); } }, "Remove service"));
        }),
        h(K.Button, { onClick: function () { change("services", draft.services.concat([{ name: "", url: null, monitor: null }])); } }, "Add service")),
      h("div", { className: "ats-actions" },
        h(K.Button, { type: "submit", variant: "primary", loading: busy }, "Save site settings"),
        h(K.Button, { disabled: busy, onClick: function () { setReset(true); } }, "Restore defaults")),
      reset && h(K.ConfirmDialog, { title: "Restore site defaults?", open: true, confirmLabel: "Restore",
        onClose: function () { setReset(false); }, onConfirm: function () { return request("DELETE").then(accept); } },
        "This removes the settings saved on this screen."));
  }

  window.__APP_SUBPAGES__ = Object.assign(window.__APP_SUBPAGES__ || {}, {
    site: function () { return h(K.ToastProvider, null, h(Site)); }
  });
})();
