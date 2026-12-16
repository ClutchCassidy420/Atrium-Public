/* Settings > Skills: see, read, add, change and remove the agent's skills. Shown inside Settings (window.__APP_SUBPAGES__.skills).
   Talks to /api/plugins/atrium-skills only (see app/skills_backend.py). A skill is a SKILL.md: a header with a name and a description,
   then the instructions the agent follows. It uses a change from its next session. Removing a skill moves it to skills/.trash. */
(function () {
  "use strict";
  var SDK = window.__HERMES_PLUGIN_SDK__, UI = window.__APP_UI__;
  if (!SDK || !UI || !UI.kit) return;
  var K = UI.kit, h = UI.h, useState = SDK.hooks.useState;
  var API = "/api/plugins/atrium-skills", JSONH = { "Content-Type": "application/json" };

  function errText(e) {
    var m = String((e && e.message) || e || "Something went wrong"), i = m.indexOf("{");
    if (i >= 0) { try { var j = JSON.parse(m.slice(i)); if (j && typeof j.detail === "string") return j.detail; } catch (x) { /* plain */ } }
    return m.replace(/^\d+:\s*/, "");
  }
  function fail(e) { throw new Error(errText(e)); }
  var TEMPLATE = "---\nname: my-skill\ndescription: One line that tells the agent when to use this skill\n---\n\n# My skill\n\nWhat to do, step by step.\n";
  function headerName(text) { var m = /^name:\s*["']?([^\s"']+)/m.exec(text.split(/\n---/)[0] || ""); return m ? m[1] : ""; }

  function Editor(props) {
    var tick = useState(0), n = tick[0], setN = tick[1];
    var state = K.useAsync(function () { return SDK.fetchJSON(API + "/list"); }, [n, props.version]);
    var q_ = useState(""), query = q_[0], setQuery = q_[1];
    var ed_ = useState(null), edit = ed_[0], setEdit = ed_[1];          // null, { mode: "edit", skill, body, writable, files } or { mode: "new", category }
    var msg_ = useState(""), msg = msg_[0], setMsg = msg_[1];
    var opening = useState(""), openErr = opening[0], setOpenErr = opening[1];
    function reload() { setN(n + 1); props.changed(); }

    function open(s) {
      setOpenErr("");
      SDK.fetchJSON(API + "/skill?id=" + encodeURIComponent(s.id)).then(function (r) { setEdit({ mode: "edit", skill: s, body: r.body, writable: r.writable, files: r.files || [] }); },
        function (e) { setOpenErr(errText(e)); });
    }
    function save(text) {
      return SDK.fetchJSON(API + "/skill", { method: "POST", headers: JSONH, body: JSON.stringify({ id: edit.skill.id, body: text }) })
        .then(function () { setEdit(null); setMsg("Saved. The agent uses the change from its next session."); reload(); }, fail);
    }
    function remove() {
      return SDK.fetchJSON(API + "/skill?id=" + encodeURIComponent(edit.skill.id), { method: "DELETE" })
        .then(function () { setEdit(null); setMsg("Removed. It was moved to the skills .trash folder on the server."); reload(); }, fail);
    }
    function create(text) {
      var name = headerName(text), cat = edit.category.trim().toLowerCase();
      if (!name) throw new Error("The header needs a name: line, for example name: my-skill.");
      return SDK.fetchJSON(API + "/skill", { method: "POST", headers: JSONH, body: JSON.stringify({ id: (cat ? cat + "/" : "") + name, body: text, create: true }) })
        .then(function () { setEdit(null); setMsg("Added. The agent can use it from its next session."); reload(); }, fail);
    }

    var info = state.data;
    var needle = query.trim().toLowerCase();
    // Match the folder by name and category when names repeat. Keep local-only files editable.
    var files = (info && info.skills || []).slice();
    var rows = props.rows.map(function (row) {
      var matches = files.filter(function (file) { return file.name === row.name; });
      var file = matches.length === 1 ? matches[0] : matches.find(function (f) { return f.category === row.category; });
      if (file) files.splice(files.indexOf(file), 1);
      return Object.assign({}, file, row);
    }).concat(files);
    var skills = rows.filter(function (s) { return !needle || (s.name + " " + s.description + " " + s.category).toLowerCase().indexOf(needle) >= 0; });

    return h("div", { className: "mk-results" },
      h("div", { className: "mk-bar" },
        h("label", { className: "mk-search" }, h("input", { type: "search", placeholder: "Search installed skills", "aria-label": "Search skills", value: query, onChange: function (e) { setQuery(e.target.value); } })),
        h("button", { type: "button", className: "mk-btn", disabled: !info || !info.writable, onClick: function () { setEdit({ mode: "new", category: "" }); } }, "＋ New skill"),
        props.actions),
      msg ? h(K.Alert, { tone: "success", className: "kit-gap", onDismiss: function () { setMsg(""); } }, msg) : null,
      openErr ? h(K.Alert, { tone: "danger", className: "kit-gap", onDismiss: function () { setOpenErr(""); } }, openErr) : null,
      info && info.exists && !info.writable ? h(K.Alert, { tone: "info", className: "kit-gap" }, "Local skill files are read-only on this install. Mount the skills folder writable to edit them.") : null,
      state.error ? h(K.Alert, { tone: "danger" }, "Could not load local skill files.") : null,
      !skills.length && info ? h(K.EmptyState, { title: rows.length ? "No skill matches that search" : info.exists ? "No skills yet" : "No skills folder on this install" }) : null,
      h("div", { className: "mk-muted" }, rows.length + " skills on this server"),
      props.list(skills, open),
      edit && edit.mode === "edit" ? h(K.EditorDialog, { open: true, title: (edit.writable ? "Edit skill: " : "Skill: ") + edit.skill.name, value: edit.body, readOnly: !edit.writable,
        readOnlyNote: "This skill is read-only on this install.", onSave: save, onDelete: edit.skill.origin === "hub" ? undefined : remove, deleteLabel: "Delete skill",
        deleteNote: "Delete this skill? It moves to a .trash folder on the server and the agent stops using it." + (edit.files.length ? " Its other files (" + edit.files.join(", ") + ") move with it." : ""),
        onClose: function () { setEdit(null); } }) : null,
      edit && edit.mode === "new" ? h(K.EditorDialog, { open: true, title: "New skill", value: TEMPLATE, saveLabel: "Add skill", onSave: create, onClose: function () { setEdit(null); },
        fields: h(K.Field, { label: "Category (optional)", hint: "A folder to keep it in, for example research. Lowercase letters, numbers and dashes." }, function (ip) {
          return h("input", Object.assign({}, ip, { type: "text", maxLength: 64, value: edit.category, onChange: function (x) { setEdit(Object.assign({}, edit, { category: x.target.value })); } })); }) }) : null);
  }

  window.AtriumSkillEditor = Editor;
  window.__APP_SUBPAGES__ = Object.assign(window.__APP_SUBPAGES__ || {}, { skills: function Skills() {
    return h("div", { className: "mk mk-settings" },
      h("a", { className: "mk-textbtn", href: "/market#skills" }, "Browse skills in Market →"),
      h(window.AtriumMarketSkills.Installed));
  } });
})();
