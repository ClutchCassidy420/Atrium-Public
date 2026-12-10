(function () {
  "use strict";
  var SDK = window.__HERMES_PLUGIN_SDK__;
  var h = SDK.React.createElement, useState = SDK.React.useState, useEffect = SDK.React.useEffect;
  var K = window.__APP_UI__.kit;
  var API = "/api/people";

  function request(path, method, body) {
    return SDK.fetchJSON(API + path, {
      method: method, headers: { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body)
    }).catch(function (error) {
      var detail;
      try { detail = JSON.parse(error.message.slice(error.message.indexOf(":") + 1)).detail; } catch (e) { /* use fallback */ }
      throw new Error(typeof detail === "string" ? detail : "The request could not be completed.");
    });
  }

  function People() {
    var dataState = useState(null), data = dataState[0], setData = dataState[1];
    var errorState = useState(""), error = errorState[0], setError = errorState[1];
    var editState = useState(null), edit = editState[0], setEdit = editState[1];
    var removeState = useState(null), remove = removeState[0], setRemove = removeState[1];
    var savingState = useState(false), saving = savingState[0], setSaving = savingState[1];
    var toast = K.useToast();
    var self = (window.__APP_CONFIG__ || {}).user;

    function refresh() {
      setError("");
      return request("", "GET").then(setData, function (e) { setError(e.message); });
    }
    useEffect(function () { refresh(); }, []);

    function save(path, method, body, message) {
      return request(path, method, body).then(function () {
        toast.push(message, { tone: "success" });
        return refresh();
      });
    }

    function field(key, label, attrs) {
      return h(K.Field, { label: label }, function (input) {
        return h("input", Object.assign({}, input, attrs, {
          value: edit[key] || "", onChange: function (event) { change(key, event.target.value); }
        }));
      });
    }
    function change(key, value) {
      setEdit(Object.assign({}, edit, { [key]: value }));
    }
    function roleField() {
      return h(K.Field, { label: "Role" }, function (input) {
        return h("select", Object.assign({}, input, {
          value: edit.role, onChange: function (event) { change("role", event.target.value); }
        }), data.roles.map(function (role) { return h("option", { key: role, value: role }, role); }));
      });
    }
    function submitEdit() {
      var path = "/" + encodeURIComponent(edit.username);
      var action;
      if (edit.mode === "add") {
        action = save("", "POST", { username: edit.username, name: edit.name, role: edit.role, password: edit.password }, "Account added.");
      } else if (edit.mode === "role") {
        action = save(path + "/role", "PUT", { role: edit.role }, "Role saved.");
      } else if (edit.mode === "agent") {
        if (!edit.advanced && !edit.agent_id) return Promise.reject(new Error("Choose a guest agent."));
        if (edit.advanced && (!edit.agent_url || !edit.agent_key)) return Promise.reject(new Error("Enter the agent URL and key."));
        action = save(path + "/agent", "PUT", edit.advanced ? { agent_url: edit.agent_url, agent_key: edit.agent_key } :
          { agent_id: edit.agent_id }, "Agent saved.");
      } else if (edit.mode === "name") {
        action = save(path + "/name", "PUT", { name: edit.name }, "Name saved.");
      } else if (edit.mode === "pages") {
        action = save(path + "/pages", "PUT", { pages: edit.inherit ? null : edit.pages }, "Page access saved.");
      } else {
        action = save(path + "/password", "PUT", { password: edit.password }, "Temporary password set.");
      }
      return action.then(function () { setEdit(null); });
    }
    function savePages(event) {
      event.preventDefault();
      setSaving(true);
      var pages = data.pages.filter(function (page) { return page.enabled; }).map(function (page) { return page.id; });
      save("/pages", "PUT", { pages: pages }, "Page access saved.")
        .catch(function (e) { toast.push(e.message, { tone: "danger" }); })
        .finally(function () { setSaving(false); });
    }

    var columns = [
      { key: "username", label: "Username" },
      { key: "name", label: "Display name", render: function (person) { return person.name || "—"; } },
      { key: "role", label: "Role" },
      { key: "paused", label: "Access", render: function (p) { return p.paused ? "Paused" : "Active"; } },
      { key: "temporary", label: "Password", render: function (person) { return person.temporary ? "Change required" : "Set"; } },
      { key: "actions", label: "Actions", render: function (person) {
        var own = person.username === self;
        var path = "/" + encodeURIComponent(person.username);
        function apply(suffix, method, body, message) {
          save(path + suffix, method, body, message).catch(function (e) { toast.push(e.message, { tone: "danger" }); });
        }
        return h("div", { className: "ats-actions ats-wrap" },
          h(K.Button, { size: "sm", onClick: function () { setEdit({ mode: "name", username: person.username, name: person.name }); } }, "Edit name"),
          h(K.Button, { size: "sm", onClick: function () { setEdit({ mode: "pages", username: person.username, role: person.role,
            inherit: person.pages === null, pages: person.pages || (person.role === "owner" ?
              data.page_catalog.map(function (p) { return p.id; }) : data.pages.filter(function (p) { return p.enabled; }).map(function (p) { return p.id; })) }); } }, "Page access"),
          !own && h(K.Button, { size: "sm", onClick: function () { apply("/status", "PUT", { paused: !person.paused },
            person.paused ? "Account resumed." : "Account paused."); } }, person.paused ? "Resume" : "Pause"),
          h(K.Button, { size: "sm", onClick: function () { apply("/sign-out", "POST", undefined, "Signed out everywhere; fingerprint sign-ins removed."); }, title: "Ends every sign-in and removes their fingerprint sign-ins (for a lost or stolen phone)" }, "Sign out everywhere"),
          h(K.Button, { size: "sm", onClick: function () { setEdit({ mode: "password", username: person.username }); } }, "Reset password"),
          (data.agent_settings_enabled || data.agents.length || person.agent_url || person.agent_id) && h(K.Button, { size: "sm", onClick: function () {
            setEdit({ mode: "agent", username: person.username, agent_url: person.agent_url, agent_id: person.agent_id });
          } }, person.agent_url || person.agent_id ? "Edit agent" : "Connect agent"),
          (person.agent_url || person.agent_id) && h(K.Button, { size: "sm", onClick: function () {
            setRemove({ username: person.username, disconnect: true });
          } }, "Use default agent"),
          !own && h(K.Button, { size: "sm", onClick: function () { setEdit({ mode: "role", username: person.username, role: person.role }); } }, "Change role"),
          !own && h(K.Button, { size: "sm", variant: "danger", onClick: function () { setRemove(person); } }, "Remove"));
      } }
    ];
    var editorFields = edit && [
      edit.mode === "add" && h(SDK.React.Fragment, { key: "person" },
        field("username", "Username", { maxLength: 32, autoComplete: "off", "data-autofocus": "true" }),
        field("name", "Display name", { maxLength: 40, autoComplete: "off" })),
      (edit.mode === "add" || edit.mode === "role") && h(SDK.React.Fragment, { key: "role" }, roleField()),
      edit.mode === "name" && h(SDK.React.Fragment, { key: "name" }, field("name", "Display name", { maxLength: 40 })),
      edit.mode === "pages" && h("div", { key: "pages" },
        h(K.Switch, { label: "Use role defaults", checked: edit.inherit, onChange: function (on) { change("inherit", on); } }),
        edit.role === "user" && data.page_catalog.some(function (p) { return p.shared; }) &&
          h("p", { className: "ats-note" }, "Extra pages are never part of the role defaults: turn off “Use role defaults” to give them to this person."),
        h("div", { className: "ats-switch-list" }, data.page_catalog.filter(function (p) { return edit.role !== "user" || p.user_allowed; }).map(function (p) {
          return h(K.Switch, { key: p.id, label: p.label + (p.owner_only ? " (owner only)" : edit.role === "user" && p.shared ? " (extra, for this person only)" : ""),
            checked: p.owner_only ? edit.role === "owner" : edit.pages.includes(p.id), disabled: edit.inherit || p.owner_only,
            onChange: function (on) { change("pages", on ? edit.pages.concat(p.id) : edit.pages.filter(function (id) { return id !== p.id; })); } });
        }))),
      (edit.mode === "add" || edit.mode === "password") && h(SDK.React.Fragment, { key: "password" },
        field("password", "Temporary password", { type: "password", maxLength: 256, autoComplete: "new-password" }),
        h("p", { className: "ats-note" }, "Use at least 12 characters. The account holder must choose a new password at sign-in.")),
      edit.mode === "agent" && h(SDK.React.Fragment, { key: "agent" },
        h(K.Field, { label: "Configured guest agent" }, function (input) {
          return h("select", Object.assign({}, input, { value: edit.agent_id || "", disabled: edit.advanced,
            onChange: function (e) { change("agent_id", e.target.value); } }),
            h("option", { value: "" }, "Choose an agent"),
            edit.agent_id && !data.agents.some(function (a) { return a.id === edit.agent_id; }) &&
              h("option", { value: edit.agent_id, disabled: true }, "Assigned agent unavailable"),
            data.agents.map(function (a) { return h("option", { key: a.id, value: a.id }, a.label); }));
        }),
        data.agent_settings_enabled && h(K.Switch, { label: "Advanced", checked: !!edit.advanced, onChange: function (on) { change("advanced", on); } }),
        edit.advanced && field("agent_url", "Agent base URL", { type: "url", maxLength: 512, autoComplete: "off" }),
        edit.advanced && field("agent_key", "Agent API key", { type: "password", maxLength: 512, autoComplete: "new-password" }))
    ];
    return h(SDK.React.Fragment, null,
      h("div", { className: "ats-card" },
        data && h("div", { className: "ats-actions" }, h(K.Button, { variant: "primary", onClick: function () {
          setEdit({ mode: "add", role: data.roles.includes("user") ? "user" : data.roles[0] });
        } }, "Add person")),
        data && !data.agent_settings_enabled && h("p", { className: "ats-note" },
          "To connect a separate chat agent, configure MAIL_ACCOUNTS_KEY on the server."),
        h(K.DataTable, { caption: "People", columns: columns, rows: data ? data.users : [], rowKey: "username",
          loading: !data && !error, error: error, onRetry: refresh })),
      data && h("form", { className: "ats-card", onSubmit: savePages },
        h("h3", { className: "ats-h" }, "Pages for the user role"),
        h("div", { className: "ats-actions ats-wrap" }, data.pages.map(function (page) {
          return h(K.Switch, { key: page.id, label: page.label, checked: page.enabled, disabled: saving, onChange: function (enabled) {
            setData(Object.assign({}, data, { pages: data.pages.map(function (p) {
              return p.id === page.id ? Object.assign({}, p, { enabled: enabled }) : p;
            }) }));
          } });
        })),
        h(K.Button, { type: "submit", loading: saving }, "Save page access")),
      edit && h(K.EditorDialog, { open: true, title: { add: "Add person", password: "Reset password", role: "Change role", agent: "Chat agent", name: "Edit display name", pages: "Page access" }[edit.mode],
        fieldsOnly: true, fields: editorFields, onSave: submitEdit, onClose: function () { setEdit(null); } }),
      remove && h(K.ConfirmDialog, { open: true, title: remove.disconnect ? "Use the default agent?" : "Remove " + remove.username + "?",
        danger: true, confirmLabel: remove.disconnect ? "Use default agent" : "Remove",
        onClose: function () { setRemove(null); }, onConfirm: function () {
          if (remove.disconnect) return save("/" + encodeURIComponent(remove.username) + "/agent", "PUT", {}, "Default agent selected.");
          return save("/" + encodeURIComponent(remove.username), "DELETE", undefined, "Account removed.");
        } }, remove.disconnect ? "New chats will use the shared default agent." : "This ends their sessions and removes their access."));
  }

  function Page() {
    return h(K.ToastProvider, null, h(People));
  }
  window.__APP_SUBPAGES__ = Object.assign(window.__APP_SUBPAGES__ || {}, { people: Page });
})();
