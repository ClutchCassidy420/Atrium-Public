/* Installed plugin sections are loaded for owners. Only open a schema when its section is selected. */
(function () {
  "use strict";
  var sdk = window.__HERMES_PLUGIN_SDK__;
  if (!sdk) return;
  var h = sdk.React.createElement, useState = sdk.hooks.useState, useEffect = sdk.hooks.useEffect;
  var API = "/api/plugins/atrium-settings/plugin-settings";

  function display(field) {
    if (field.type === "secret") return "";
    if (field.type === "boolean") return field.value === true;
    if (field.value == null) return "";
    return field.type === "json" ? JSON.stringify(field.value, null, 2) : String(field.value);
  }

  function control(field, value, change, busy, id) {
    var attrs = { id: id, disabled: busy, className: "ats-input", value: value,
      onChange: function (e) { change(e.target.value); } };
    if (field.type === "boolean") return h("button", { id: id, type: "button", role: "switch", "aria-checked": value,
      "aria-label": field.label, className: "ats-switch" + (value ? " ats-on" : ""), disabled: busy,
      onClick: function () { change(!value); } }, h("span"));
    if (field.type === "enum") return h("select", attrs,
      field.choices.includes(value) ? null : h("option", { value: value, disabled: true }, value || "Choose…"),
      field.choices.map(function (c) { return h("option", { key: c, value: c }, c); }));
    if (field.type === "json") return h("textarea", Object.assign(attrs, { rows: 6, spellCheck: false }));
    if (field.type === "secret") return h("input", Object.assign(attrs, { type: "password", autoComplete: "new-password",
      placeholder: field.has_value ? "Leave blank to keep saved key" : "Enter key" }));
    return h("input", Object.assign(attrs, field.type === "number" ? { type: "number", step: "any" } : { type: "text" }));
  }

  function Form(props) {
    var state = useState(null), fields = state[0], setFields = state[1];
    var edits = useState([]), draft = edits[0], setDraft = edits[1];
    var pending = useState(false), busy = pending[0], setBusy = pending[1];
    var message = useState(""), error = message[0], setError = message[1];
    var saved = useState(false);
    var url = API + "/" + props.id;
    function load() {
      setBusy(true);
      setError("");
      return sdk.fetchJSON(url).then(function (data) {
        setFields(data.fields);
        setDraft(data.fields.map(display));
      }, function () { setError("Could not load settings. Reload to try again."); }).finally(function () { setBusy(false); });
    }
    useEffect(function () { load(); }, []);
    function change(i, value) {
      var next = draft.slice();
      next[i] = value;
      setDraft(next);
      saved[1](false);
      setError("");
    }
    function changed(field, i) { return draft[i] !== display(field); }
    function save(e) {
      e.preventDefault();
      if (busy) return;
      var values = Object.create(null), secrets = Object.create(null);
      for (var i = 0; i < fields.length; i++) {
        var f = fields[i], v = draft[i];
        if (f.required && typeof v === "string" && !v.trim() && !(f.type === "secret" && f.has_value))
          return setError("Enter a value for " + f.label + ".");
        if (!changed(f, i)) continue;
        if (f.type === "secret") { secrets[f.key] = v; continue; }
        if (f.type === "number") {
          if (!v.trim() || !Number.isFinite(Number(v))) return setError("Enter a number for " + f.label + ".");
          v = Number(v);
        }
        if (f.type === "json") {
          try { v = JSON.parse(v); } catch (_) { v = null; }
          if (!v || typeof v !== "object") return setError("Enter a JSON object or list for " + f.label + ".");
        }
        values[f.key] = v;
      }
      setBusy(true);
      setError("");
      setDraft(draft.map(function (v, i) { return fields[i].type === "secret" ? "" : v; }));
      sdk.fetchJSON(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ values: values, secrets: secrets }) })
        .then(function () { saved[1](true); return load(); }, function () {
          setBusy(false);
          setError("Could not finish saving. Reload to check which changes were applied.");
        });
    }
    return h("form", { className: "ats-plugin", onSubmit: save },
      fields && fields.map(function (f, i) {
        var id = "ats-plugin-" + i;
        return h("div", { key: f.key, className: "ats-plugin-field" + (f.type === "json" ? " ats-plugin-json" : "") },
          h("div", null, h("label", { htmlFor: id, className: "ats-row-t" }, f.label, f.required ? " *" : ""),
            f.description && h("div", { className: "ats-note" }, f.description),
            f.type === "secret" && h("div", { className: "ats-note" }, f.has_value ? "Key saved in Hermes" : "No key saved")),
          control(f, draft[i], function (v) { change(i, v); }, busy, id));
      }),
      error && h("div", { role: "alert", className: "ats-err" }, error),
      fields && !fields.length && h("div", { className: "ats-note" }, "This schema has no supported fields."),
      h("div", { className: "ats-actions" },
        fields && h("button", { type: "submit", className: "ats-btn ats-btn-primary", disabled: busy || !fields.some(changed) }, "Save changes"),
        h("button", { type: "button", className: "ats-btn", disabled: busy, onClick: function () { saved[1](false); load(); } }, "Reload"),
        h("span", { role: "status", className: "ats-note" }, busy ? "Working…" : saved[0] && !error ? "Saved" : "")));
  }

  window.AtriumPluginSections = function usePluginSections(enabled) {
    var state = useState(null), sections = state[0], set = state[1];
    useEffect(function () {
      if (!enabled) return;
      var gone = false;
      sdk.fetchJSON(API).then(function (r) {
        if (!gone) set((r.plugins || []).map(function (p) {
          return { id: "plugin-" + p.id, label: p.title, icon: "🧩", plugin: true, parts: [
            function PluginForm() { return h(Form, { id: p.id }); }
          ] };
        }));
      }, function () { if (!gone) set(false); });
      return function () { gone = true; };
    }, [enabled]);
    return sections;
  };
})();
