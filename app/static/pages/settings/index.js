/**
 * Atrium Loom: Settings (dashboard tab plugin)
 *
 * One page for the things you would otherwise ask for: which events ping you and quiet hours, when each of the agent's jobs
 * runs, which devices get pings, which model answers your chats, and shortcuts to the persona and look. Plain IIFE, no build.
 */
(function () {
  "use strict";

  var SDK = window.__HERMES_PLUGIN_SDK__;
  var REG = window.__HERMES_PLUGINS__;
  if (!SDK || !REG) return;

  /* The agent's name. Text in this file says {{agent}} wherever it means the name; h() fills it in. The name is
     read once from the Chat plugin (set in the Settings tab). A synchronous request keeps this simple: it is one tiny
     local call, cached for the browser session, and falls back to "Assistant". */
  var AGENT = (function () {
    try { var cached = window.sessionStorage.getItem("atrium.agent"); if (cached) return cached; } catch (x) { /* storage blocked */ }
    var name = "Assistant";
    try {
      var xhr = new XMLHttpRequest();
      xhr.open("GET", "/api/plugins/atrium-chat/agent", false);
      xhr.withCredentials = true;
      xhr.send(null);
      if (xhr.status === 200) { var j = JSON.parse(xhr.responseText); if (j && typeof j.name === "string" && j.name) name = j.name; }
    } catch (x) { /* keep the default */ }
    try { window.sessionStorage.setItem("atrium.agent", name); } catch (x) { /* ignore */ }
    return name;
  })();
  function R(v) { return typeof v === "string" && v.indexOf("{{agent}}") >= 0 ? v.split("{{agent}}").join(AGENT) : v; }
  var h = function (type, props) {
    var a = Array.prototype.slice.call(arguments);
    if (props && typeof props === "object" && !Array.isArray(props)) {
      var p = {};
      for (var k in props) if (Object.prototype.hasOwnProperty.call(props, k)) p[k] = R(props[k]);
      a[1] = p;
    }
    for (var i = 2; i < a.length; i++) a[i] = Array.isArray(a[i]) ? a[i].map(R) : R(a[i]);
    return SDK.React.createElement.apply(null, a);
  };
  var useState = SDK.hooks.useState;
  var useEffect = SDK.hooks.useEffect;
  var useRef = SDK.hooks.useRef;
  var fetchJSON = SDK.fetchJSON;
  var API = "/api/plugins/atrium-settings";
  var CHAT = "/api/plugins/atrium-chat";

  function post(url, body) {
    return fetchJSON(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body || {}) });
  }
  function errText(e) {
    var m = String((e && e.message) || e || "");
    var i = m.indexOf("{");
    if (i >= 0) { try { var j = JSON.parse(m.slice(i)); if (j && typeof j.detail === "string") return j.detail; } catch (x) { /* fall through */ } }
    return m.replace(/^\d+:\s*/, "").slice(0, 160) || "Something went wrong.";
  }
  function pad(n) { return (n < 10 ? "0" : "") + n; }
  function hourLabel(hh) { return ((hh % 12) || 12) + (hh < 12 ? " AM" : " PM"); }
  function fire(name) { try { window.dispatchEvent(new CustomEvent(name)); } catch (x) { /* old browser */ } }

  function Switch(props) {
    return h("button", { type: "button", role: "switch", "aria-label": props.label, "aria-checked": props.on ? "true" : "false", disabled: props.disabled, className: "ats-switch" + (props.on ? " ats-on" : ""), onClick: function () { props.onChange(!props.on); } }, h("span", null));
  }

  /* ---------- notifications ---------- */

  function Notifications() {
    var d_ = useState(null), data = d_[0], setData = d_[1];
    var m_ = useState(""), msg = m_[0], setMsg = m_[1];

    function load() { return fetchJSON(CHAT + "/settings/notify").then(setData).catch(function (e) { setMsg(errText(e)); }); }
    useEffect(function () { load(); }, []);
    if (!data) return h("div", { className: "ats-card" }, h("div", { className: "ats-h" }, "Pings"), h("div", { className: "ats-note" }, msg || "Loading…"));

    var prefs = data.prefs;
    function save(patch) {
      post(CHAT + "/settings/notify", patch).then(function (r) { setData(Object.assign({}, data, { prefs: r.prefs, quiet_now: r.quiet_now })); setMsg("Saved."); }).catch(function (e) { setMsg(errText(e)); });
    }
    function test() {
      setMsg("");
      post(CHAT + "/push/test").then(function (r) { setMsg(r && r.ok ? "Test sent." : "No device received it. Turn notifications on from the bell in Chat."); }).catch(function (e) { setMsg(errText(e)); });
    }
    var q = prefs.quiet;
    return h("div", { className: "ats-card" },
      h("div", { className: "ats-h" }, "Pings"),
      h("div", { className: "ats-note" }, "Choose what is allowed to buzz your phone."),
      data.groups.map(function (g) {
        return h("div", { key: g.id, className: "ats-row" },
          h("div", { className: "ats-row-text" }, h("div", { className: "ats-row-t" }, g.label), h("div", { className: "ats-note" }, g.note)),
          h(Switch, { on: !!prefs.groups[g.id], disabled: !!g.locked, onChange: function (v) { var gs = {}; gs[g.id] = v; save({ groups: gs }); } }));
      }),
      h("div", { className: "ats-sep" }),
      h("div", { className: "ats-row" },
        h("div", { className: "ats-row-text" }, h("div", { className: "ats-row-t" }, "Quiet hours"), h("div", { className: "ats-note" }, "Hold pings at night and send them as one summary when it ends." + (q.enabled ? (data.quiet_now ? " Quiet right now." : " Not quiet right now.") : ""))),
        h(Switch, { on: q.enabled, onChange: function (v) { save({ quiet: { enabled: v } }); } })),
      q.enabled ? h("div", { className: "ats-inline" },
        h("label", null, "From ", h("input", { type: "time", className: "ats-input", value: q.start, onChange: function (e) { if (e.target.value) save({ quiet: { start: e.target.value } }); } })),
        h("label", null, "to ", h("input", { type: "time", className: "ats-input", value: q.end, onChange: function (e) { if (e.target.value) save({ quiet: { end: e.target.value } }); } }))) : null,
      q.enabled ? h("div", { className: "ats-row" },
        h("div", { className: "ats-row-text" }, h("div", { className: "ats-row-t" }, "Let urgent things through"), h("div", { className: "ats-note" }, "Outages, failures and approvals can still buzz you at night.")),
        h(Switch, { on: q.allow_urgent, onChange: function (v) { save({ quiet: { allow_urgent: v } }); } })) : null,
      data.held ? h("div", { className: "ats-note" }, data.held + " ping" + (data.held === 1 ? " is" : "s are") + " being held for the summary.") : null,
      h("div", { className: "ats-actions" }, h("button", { type: "button", className: "ats-btn", onClick: test }, "Send a test ping")),
      msg ? h("div", { className: "ats-msg" }, msg) : null);
  }

  /* ---------- when jobs run ---------- */

  function Hours(props) {
    return h("select", { className: "ats-input", value: props.value, onChange: function (e) { props.onChange(parseInt(e.target.value, 10)); } }, Array.from({ length: 24 }, function (_x, i) { return h("option", { key: i, value: i }, hourLabel(i)); }));
  }

  function JobRow(props) {
    var j = props.job, v0 = j.values;
    var s_ = useState(v0), v = s_[0], setV = s_[1];
    var m_ = useState(""), msg = m_[0], setMsg = m_[1];
    var b_ = useState(false), busy = b_[0], setBusy = b_[1];
    useEffect(function () { setV(j.values); }, [JSON.stringify(j.values)]);
    var dirty = JSON.stringify(v) !== JSON.stringify(v0);
    function set(patch) { setV(Object.assign({}, v, patch)); setMsg(""); }
    function timeVal() { return pad(v.hour) + ":" + pad(v.minute); }
    function setTime(t) { var m = /^(\d\d):(\d\d)$/.exec(t); if (m) set({ hour: parseInt(m[1], 10), minute: parseInt(m[2], 10) }); }
    function save() {
      setBusy(true); setMsg("");
      post(API + "/schedule/" + j.id, v).then(function (r) { setMsg("Saved: " + r.when + ". Applies from the next run."); props.onSaved(); }).catch(function (e) { setMsg(errText(e)); }).then(function () { setBusy(false); });
    }
    var editor = null;
    if (v) {
      if (v.kind === "daily") editor = h("div", { className: "ats-inline" }, h("label", null, "Every day at ", h("input", { type: "time", className: "ats-input", value: timeVal(), onChange: function (e) { setTime(e.target.value); } })));
      else if (v.kind === "weekly") editor = h("div", { className: "ats-inline" }, h("select", { className: "ats-input", value: v.day, onChange: function (e) { set({ day: parseInt(e.target.value, 10) }); } }, props.days.map(function (d, i) { return h("option", { key: i, value: i }, d + "s"); })), h("label", null, "at ", h("input", { type: "time", className: "ats-input", value: timeVal(), onChange: function (e) { setTime(e.target.value); } })));
      else if (v.kind === "times") editor = h("div", { className: "ats-inline" },
        v.hours.map(function (hh) { return h("span", { key: hh, className: "ats-chip" }, pad(hh) + ":" + pad(v.minute), h("button", { type: "button", "aria-label": "Remove", disabled: v.hours.length <= 2, onClick: function () { set({ hours: v.hours.filter(function (x) { return x !== hh; }) }); } }, "✕")); }),
        v.hours.length < 8 ? h("select", { className: "ats-input", value: "", onChange: function (e) { if (e.target.value !== "") set({ hours: v.hours.concat([parseInt(e.target.value, 10)]).filter(function (x, i, a) { return a.indexOf(x) === i; }).sort(function (a, b) { return a - b; }) }); } }, [h("option", { key: "p", value: "" }, "+ add a time")].concat(Array.from({ length: 24 }, function (_x, i) { return v.hours.indexOf(i) >= 0 ? null : h("option", { key: i, value: i }, hourLabel(i)); }))) : null,
        h("label", null, "at minute ", h("input", { type: "number", min: 0, max: 59, className: "ats-input ats-num", value: v.minute, onChange: function (e) { var n = parseInt(e.target.value, 10); if (!isNaN(n)) set({ minute: Math.max(0, Math.min(59, n)) }); } })));
      else if (v.kind === "window") editor = h("div", { className: "ats-inline" },
        h("label", null, "Every ", h("select", { className: "ats-input", value: v.interval, onChange: function (e) { set({ interval: parseInt(e.target.value, 10) }); } }, props.intervals.map(function (n) { return h("option", { key: n, value: n }, n + " minutes"); }))),
        h("label", null, "from ", h(Hours, { value: v.start, onChange: function (n) { set({ start: n }); } })),
        h("label", null, "to ", h(Hours, { value: v.end, onChange: function (n) { set({ end: n }); } })));
    }
    return h("div", { className: "ats-job" },
      h("div", { className: "ats-row-t" }, j.name, !j.enabled ? h("span", { className: "ats-paused" }, "paused") : null),
      j.editable ? editor : h("div", { className: "ats-note" }, "Runs " + j.when + " (a custom schedule; change it with me)."),
      j.editable ? h("div", { className: "ats-actions" }, h("button", { type: "button", className: "ats-btn ats-btn-primary", disabled: !dirty || busy, onClick: save }, "Save"), msg ? h("span", { className: "ats-msg" }, msg) : null) : null);
  }

  function Schedule() {
    var d_ = useState(null), data = d_[0], setData = d_[1];
    var e_ = useState(""), err = e_[0], setErr = e_[1];
    function load() { fetchJSON(API + "/schedule").then(setData).catch(function (e) { setErr(errText(e)); }); }
    useEffect(function () { load(); }, []);
    return h("div", { className: "ats-card" },
      h("div", { className: "ats-h" }, "When things run"),
      h("div", { className: "ats-note" }, "Times are your local time. To pause a job or run it now, use the Workflows tab."),
      err ? h("div", { className: "ats-err" }, err) : null,
      !data ? h(window.__APP_UI__.kit.Loading, { label: "Loading…" }) : data.jobs.map(function (j) { return h(JobRow, { key: j.id, job: j, days: data.days, intervals: data.intervals, onSaved: load }); }));
  }

  /* ---------- devices ---------- */

  function Devices() {
    var d_ = useState(null), list = d_[0], setList = d_[1];
    var m_ = useState(""), msg = m_[0], setMsg = m_[1];
    function load() { fetchJSON(CHAT + "/push/devices").then(function (r) { setList(r.devices || []); }).catch(function (e) { setMsg(errText(e)); }); }
    useEffect(function () { load(); }, []);
    function remove(d) {
      post(CHAT + "/push/devices/remove", { id: d.id }).then(function () { setMsg("Removed. It stops receiving pings."); load(); }).catch(function (e) { setMsg(errText(e)); });
    }
    return h("div", { className: "ats-card" },
      h("div", { className: "ats-h" }, "Your devices"),
      h("div", { className: "ats-note" }, "Devices that receive pings. Add one from the bell in Chat."),
      !list ? h(window.__APP_UI__.kit.Loading, { label: "Loading…" }) : !list.length ? h("div", { className: "ats-note" }, "None yet.") : list.map(function (d) {
        return h("div", { key: d.id, className: "ats-row" },
          h("div", { className: "ats-row-text" }, h("div", { className: "ats-row-t" }, d.label), h("div", { className: "ats-note" }, (d.service || "") + (d.added ? " · added " + new Date(d.added * 1000).toLocaleDateString() : ""))),
          h("button", { type: "button", className: "ats-btn", onClick: function () { remove(d); } }, "Remove"));
      }),
      msg ? h("div", { className: "ats-msg" }, msg) : null);
  }

  /* ---------- the agent's own settings (app/agent_config.py; Hermes's config is the only copy) ---------- */

  var EFFORT_LABELS = { "": "Model default", none: "None", minimal: "Minimal", low: "Low", medium: "Medium", high: "High", xhigh: "Extra high" };
  var MODE_LABELS = { manual: "Manual: ask every time", smart: "Smart: ask only for risky commands", off: "Off: never ask" };
  function cap(s) { return s ? s.charAt(0).toUpperCase() + s.slice(1) : s; }

  function useAgentConfig() {
    var d_ = useState(null), data = d_[0], setData = d_[1];
    var m_ = useState(""), msg = m_[0], setMsg = m_[1];
    var b_ = useState(false), busy = b_[0], setBusy = b_[1];
    useEffect(function () { fetchJSON(API + "/agent-config").then(setData).catch(function (e) { setMsg(errText(e)); }); }, []);
    function save(patch) {
      setBusy(true); setMsg("");
      return post(API + "/agent-config", patch).then(function (r) { setData(r); setMsg("Saved."); fire("atrium:agent-config"); })
        .catch(function (e) { setMsg(errText(e)); }).then(function () { setBusy(false); });
    }
    return { data: data, msg: msg, busy: busy, save: save, fail: setMsg };
  }

  function SetRow(props) {      // one flat row: name and note at the left, the control at the right
    return h("div", { className: "ats-set" },
      h("div", { className: "ats-set-text" }, h("div", { className: "ats-set-t" }, props.title), props.note ? h("div", { className: "ats-note" }, props.note) : null),
      h("div", { className: "ats-set-ctl" }, props.children));
  }

  function Choice(props) {
    return h("select", { className: "ats-input", "aria-label": props.label, value: props.value, disabled: props.disabled, onChange: function (e) { props.onChange(e.target.value); } },
      props.options.map(function (o) { return h("option", { key: o, value: o }, props.labels ? props.labels(o) : o); }));
  }

  function NumberBox(props) {   // saves on Enter or when the field loses focus; an empty box means "no limit" where allowed
    var v_ = useState(props.value == null ? "" : String(props.value)), val = v_[0], setVal = v_[1];
    useEffect(function () { setVal(props.value == null ? "" : String(props.value)); }, [props.value]);
    function commit() {
      var t = val.trim();
      if (t === (props.value == null ? "" : String(props.value))) return;
      if (t === "" && props.empty) return props.onChange(null);
      var n = Number(t);
      if (!/^\d+$/.test(t) || n < props.min || n > props.max) { setVal(props.value == null ? "" : String(props.value)); return props.onError("Enter a whole number from " + props.min + " to " + props.max + "."); }
      props.onChange(n);
    }
    return h("input", { type: "text", inputMode: "numeric", className: "ats-input ats-num", "aria-label": props.label, placeholder: props.empty || "", value: val, disabled: props.disabled,
      onChange: function (e) { setVal(e.target.value); }, onBlur: commit, onKeyDown: function (e) { if (e.key === "Enter") commit(); } });
  }

  function Usage() {
    var [days, setDays] = useState("30"), [data, setData] = useState(null), [error, setError] = useState("");
    useEffect(function () {
      var live = true;
      setError(""); setData(null);
      fetchJSON(API + "/usage?days=" + days).then(function (r) { if (live) setData(r); })
        .catch(function (e) { if (live) setError(errText(e)); });
      return function () { live = false; };
    }, [days]);
    function table(label, rows) {
      var cols = ["sessions", "api_calls", "input_tokens", "output_tokens"];
      return h("div", { className: "ats-card" }, h("div", { className: "ats-set-sec" }, "By " + label.toLowerCase()),
        !rows.length ? "No usage recorded." : h("div", { style: { overflowX: "auto" } },
          h("table", { "aria-label": "By " + label, style: { width: "100%", fontVariantNumeric: "tabular-nums", textAlign: "right" } },
            h("thead", null, h("tr", null, [label, "Sessions", "Calls", "Input tokens", "Output tokens"].map(function (name, i) {
              return h("th", { key: name, scope: "col", style: { textAlign: i ? "right" : "left", padding: "6px" } }, name);
            }))),
            h("tbody", null, rows.map(function (row, i) {
              return h("tr", { key: i }, h("th", { scope: "row", style: { textAlign: "left", padding: "6px" } }, row.label),
                cols.map(function (k) { return h("td", { key: k, style: { padding: "6px" } }, row[k].toLocaleString()); }));
            })))));
    }
    return h("div", { className: "ats-card" },
      h(SetRow, { title: "Period" }, h(Choice, { label: "Period", options: ["7", "30", "90"], value: days,
        labels: function (n) { return "Last " + n + " days"; }, onChange: setDays })),
      error ? h("div", { role: "alert", className: "ats-err" }, error) : !data ? "Loading…" : null,
      data && table("Model", data.by_model), data && table("Day", data.daily.slice().sort(function (a, b) { return b.label.localeCompare(a.label); })));
  }

  function Toolsets() {
    var [rows, setRows] = useState(null), [busy, setBusy] = useState(false), [error, setError] = useState("");
    var [note, setNote] = useState(""), [query, setQuery] = useState("");
    function load(change) {
      setBusy(true); setError(""); setNote("");
      var path = API + "/toolsets";
      (change ? post(path, change) : fetchJSON(path)).then(function (data) {
        setRows(data.groups);
        if (change) setNote(data.setup ? "Saved. Hermes started setup." : "Saved.");
      }).catch(function (e) { setError(errText(e)); }).finally(function () { setBusy(false); });
    }
    useEffect(function () { load(); }, []);
    var filtered = (rows || []).filter(function (g) {
      return [g.name, g.label, g.description].join(" ").toLowerCase().includes(query.trim().toLowerCase());
    });
    return h("div", { className: "ats-card" },
      h("div", { className: "ats-note" }, "Turning on a group may start setup or install required software. Start a new chat after making changes."),
      h("input", { className: "ats-input", type: "search", placeholder: "Filter tool groups", "aria-label": "Filter tool groups",
        value: query, onChange: function (e) { setQuery(e.target.value); } }),
      error && h("div", { className: "ats-err", role: "alert" }, error, " ",
        h("button", { type: "button", onClick: function () { load(); } }, "Reload")),
      h("div", { className: "ats-note", role: "status" }, busy ? (rows ? "Saving…" : "Loading…") : note),
      rows && !filtered.length && h("div", { className: "ats-note" }, "No matching tool groups."),
      filtered.map(function (g) {
        var title = g.label || g.name;
        return h("div", { key: g.name, className: "ats-row" },
          h("div", { className: "ats-row-text" }, h("div", { className: "ats-row-t" }, title),
            h("div", { className: "ats-note" }, [g.platform_label, g.description, g.configured === false && "Setup required"].filter(Boolean).join(" · "))),
          h(Switch, { label: title, on: g.enabled, disabled: busy || !!error,
            onChange: function (enabled) { load({ name: g.name, enabled: enabled }); } }));
      }));
  }

  function Archive() {
    var c = useAgentConfig(), v = c.data && c.data.values;
    return h("div", null,
      h("div", { className: "ats-card ats-sets" },
        v && h(SetRow, { title: "Auto-archive chats", note: "Hermes hides idle chats across the server during cleanup. Pinned chats stay visible. Nothing is deleted." },
          h(Switch, { label: "Auto-archive chats", on: v.auto_archive, disabled: c.busy, onChange: function (x) { c.save({ auto_archive: x }); } })),
        v && h(SetRow, { title: "Days without activity", note: "Set this before turning on auto-archive." },
          h(NumberBox, { label: "Days without activity", value: v.auto_archive_days, min: 1, max: 3650,
            disabled: c.busy, onError: c.fail, onChange: function (x) { c.save({ auto_archive_days: x }); } })),
        h("div", { role: "status", className: "ats-note" }, c.msg || (!v ? "Loading…" : ""))),
      h(ArchivedList));
  }

  function ArchivedList() {
    var [data, setData] = useState(null), [busy, setBusy] = useState(false), [error, setError] = useState("");
    function load(offset) {
      setBusy(true); setError("");
      return fetchJSON("/api/sessions?archived=only&limit=25&offset=" + offset).then(function (result) {
        if (offset && !result.sessions.length) return load(offset - 25);
        setData({ rows: result.sessions, offset: offset, total: result.total });
      }).catch(function (e) { setError(errText(e)); }).finally(function () { setBusy(false); });
    }
    useEffect(function () { load(0); }, []);
    function restore(id) {
      var url = "/api/sessions/" + encodeURIComponent(id);
      setBusy(true); setError("");
      fetchJSON(url).then(function (result) {
        var chat = result.session || result;
        var body = { archived: false, request_id: "restore-" + Date.now() + "-" + Math.random().toString(36).slice(2),
          expected_revision: chat.runtime_revision, expected_generation: chat.runtime_generation };
        return fetchJSON(url, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      }).then(function () { return load(data.offset); }).catch(function (e) { setError(errText(e)); setBusy(false); });
    }
    function button(title, action) {
      return h("button", { type: "button", className: "ats-btn", disabled: busy, onClick: action }, title);
    }
    return h("div", { className: "ats-card" },
      error && h("div", { role: "alert", className: "ats-err" }, error, button("Reload", function () { load(0); })),
      busy && h("div", { role: "status" }, "Loading…"),
      data && !data.rows.length && "No archived chats.",
      data && data.rows.map(function (chat) {
        return h(SetRow, { key: chat.id, title: chat.title || "Untitled chat", note: chat.preview && chat.preview.slice(0, 100) },
          button("Restore", function () { restore(chat.id); }));
      }),
      data && data.offset > 0 && button("Previous", function () { load(data.offset - 25); }),
      data && data.offset + 25 < data.total && button("Next", function () { load(data.offset + 25); }));
  }

  function MemoryControls() {
    var c = useAgentConfig();
    if (!c.data) return h("div", { className: "ats-note" }, c.msg || "Loading…");
    function row(key, title, note, numeric) {
      var props = { label: title, disabled: c.busy, onChange: function (value) { c.save({ [key]: value }); } };
      return h(SetRow, { title: title, note: note }, numeric
        ? h(NumberBox, Object.assign(props, { value: c.data.values[key], min: 1, max: 1000000, onError: c.fail }))
        : h(Switch, Object.assign(props, { on: c.data.values[key] })));
    }
    return h("div", { className: "ats-card ats-sets" },
      h("div", { className: "ats-set-sec" }, "Built-in memory"),
      row("memory_enabled", "Agent memory", "Keep notes across chats."),
      row("memory_char_limit", "Memory characters", "Space for agent notes.", true),
      row("user_profile_enabled", "User profile", "Remember preferences across chats."),
      row("user_char_limit", "Profile characters", "Space for preferences.", true),
      row("auto_compression", "Automatic compression", "Summarize older messages as the context fills up."),
      h("div", { className: "ats-note", role: "status" }, c.msg || "These settings apply across the server."));
  }

  function AgentSettings() {
    var c = useAgentConfig(), d = c.data;
    if (!d) return h("div", { className: "ats-card" }, h("div", { className: "ats-note" }, c.msg || "Loading…"));
    var v = d.values, o = d.options;
    var people = o.personality.indexOf(v.personality) < 0 && v.personality ? o.personality.concat([v.personality]) : o.personality;
    return h("div", { className: "ats-card ats-sets" },
      h("div", { className: "ats-set-sec" }, "Thinking"),
      h(SetRow, { title: "Reasoning effort", note: "How hard the agent thinks before it answers. Each chat can still pick its own level from the message bar; \"Default\" there means this." },
        h(Choice, { label: "Reasoning effort", value: v.reasoning_effort, options: o.reasoning_effort, labels: function (x) { return EFFORT_LABELS[x] || x; }, disabled: c.busy, onChange: function (x) { c.save({ reasoning_effort: x }); } })),
      h(SetRow, { title: "Show reasoning", note: "Show the agent's thinking above its replies where the model shares it." },
        h(Switch, { on: v.show_reasoning, disabled: c.busy, onChange: function (x) { c.save({ show_reasoning: x }); } })),
      h(SetRow, { title: "Max agent steps", note: "How many tool steps one request may take before the agent stops. Leave it empty for no limit." },
        h(NumberBox, { label: "Max agent steps", value: v.max_turns, min: 1, max: 10000, empty: "No limit", disabled: c.busy, onError: c.fail, onChange: function (x) { c.save({ max_turns: x }); } })),
      h("div", { className: "ats-set-sec" }, "Style"),
      h(SetRow, { title: "Personality", note: "A tone on top of the persona. None keeps the persona's own voice." },
        h(Choice, { label: "Personality", value: v.personality, options: [""].concat(people), labels: function (x) { return x ? cap(x) : "None"; }, disabled: c.busy, onChange: function (x) { c.save({ personality: x }); } })),
      h(SetRow, { title: "Time zone", note: "The agent's clock for dates, reminders and scheduled jobs." },
        h(Choice, { label: "Time zone", value: v.timezone, options: [""].concat(o.timezone), labels: function (x) { return x || "The server's time zone"; }, disabled: c.busy, onChange: function (x) { c.save({ timezone: x }); } })),
      c.msg ? h("div", { className: /^Saved/.test(c.msg) ? "ats-msg" : "ats-err", role: "status" }, c.msg) : null);
  }

  function Diagnostics() {
    var [busy, setBusy] = useState(false), [output, setOutput] = useState(""), [status, setStatus] = useState("");
    var timer = useRef(null);
    useEffect(function () { return function () { clearTimeout(timer.current); timer.current = -1; }; }, []);
    function run(action) {
      var path = API + "/diagnostics/" + action, attempts = 0;
      setBusy(true); setOutput(""); setStatus(action === "logs" ? "Loading…" : "Starting…");
      function fail(e) { setBusy(false); setStatus(errText(e)); }
      function read() {
        if (timer.current === -1) return;
        fetchJSON(path).then(function (data) {
          if (timer.current === -1) return;
          setOutput(data.lines.join("\n") || "No output yet.");
          if (data.running && ++attempts < 120) {
            setStatus("Running…"); timer.current = setTimeout(read, 1500); return;
          }
          setBusy(false);
          setStatus(action === "logs" ? "Recent agent logs" : data.running ? "Still running. Check back later." :
            data.exit_code === 0 ? "Check completed." : data.exit_code == null ? "No exit status." : "Review output (exit " + data.exit_code + ").");
        }).catch(fail);
      }
      if (action === "logs") read(); else post(path, {}).then(read).catch(fail);
    }
    return h("div", { className: "ats-card" },
      h("div", { className: "ats-set-sec" }, "Hermes system checks"),
      h("div", { className: "ats-note" }, "Output may include private details. Review it before sharing."),
      h("div", { style: { display: "flex", flexWrap: "wrap", gap: "8px" } },
        [["doctor", "Run doctor"], ["security-audit", "Security audit"], ["logs", "Recent logs"]].map(function (pair) {
          return h("button", { key: pair[0], className: "ats-btn", type: "button", disabled: busy,
            onClick: function () { run(pair[0]); } }, pair[1]);
        })),
      h("div", { role: "status" }, status),
      output && h("pre", { style: { whiteSpace: "pre-wrap", overflowWrap: "anywhere", maxHeight: "22rem", overflow: "auto" } }, output));
  }

  function SafetySettings() {
    var c = useAgentConfig(), d = c.data;
    var a_ = useState(null), allow = a_[0], setAllow = a_[1];
    var e_ = useState(""), err = e_[0], setErr = e_[1];
    useEffect(function () { if (d) setAllow(d.values.command_allowlist.join("\n")); }, [d]);
    if (!d) return h("div", { className: "ats-card" }, h("div", { className: "ats-note" }, c.msg || "Loading…"));
    var v = d.values;
    var list = (allow || "").split("\n").map(function (x) { return x.trim(); }).filter(Boolean);
    var changed = list.join("\n") !== v.command_allowlist.join("\n");
    return h("div", { className: "ats-card ats-sets" },
      h("div", { className: "ats-set-sec" }, "Approvals"),
      h(SetRow, { title: "When to ask first", note: "Before a risky command runs, the agent can stop and ask you in Chat. The same switch is in the Chat message bar." },
        h(Choice, { label: "When to ask first", value: v.approval_mode, options: d.options.approval_mode, labels: function (x) { return MODE_LABELS[x] || x; }, disabled: c.busy, onChange: function (x) { c.save({ approval_mode: x }); } })),
      v.approval_mode === "off" ? h("div", { className: "ats-warn", role: "note" }, "Off lets the agent run any command without asking, including ones that delete files. Use it only on a machine you can rebuild.") : null,
      h(SetRow, { title: "How long to wait", note: "Seconds to wait for your answer before the command is refused." },
        h(NumberBox, { label: "Approval wait in seconds", value: v.approval_timeout, min: 30, max: 3600, disabled: c.busy, onError: setErr, onChange: function (x) { setErr(""); c.save({ approval_timeout: x }); } })),
      h("div", { className: "ats-set ats-set-col" },
        h("div", { className: "ats-set-text" }, h("div", { className: "ats-set-t" }, "Always allowed"),
          h("div", { className: "ats-note" }, "Commands that never need your yes, one per line.")),
        h("textarea", { className: "ats-input ats-area", "aria-label": "Always allowed commands", rows: Math.min(8, Math.max(3, list.length + 1)), value: allow || "", disabled: c.busy, onChange: function (e) { setAllow(e.target.value); } }),
        h("div", { className: "ats-actions" }, h("button", { type: "button", className: "ats-btn", disabled: c.busy || !changed, onClick: function () { c.save({ command_allowlist: list }); } }, "Save list"))),
      h("div", { className: "ats-set-sec" }, "Protection"),
      h(SetRow, { title: "Hide secrets", note: "Keys and passwords are blanked out of tool output before the model sees them." },
        h(Switch, { on: v.redact_secrets, disabled: c.busy, onChange: function (x) { c.save({ redact_secrets: x }); } })),
      h(SetRow, { title: "File checkpoints", note: "Keep a snapshot before the agent changes files, so a change can be rolled back." },
        h(Switch, { on: v.checkpoints, disabled: c.busy, onChange: function (x) { c.save({ checkpoints: x }); } })),
      v.checkpoints ? h(SetRow, { title: "Snapshots to keep", note: "Older ones are removed first." },
        h(NumberBox, { label: "Snapshots to keep", value: v.checkpoint_limit, min: 1, max: 500, disabled: c.busy, onError: setErr, onChange: function (x) { setErr(""); c.save({ checkpoint_limit: x }); } })) : null,
      err ? h("div", { className: "ats-err", role: "status" }, err) : c.msg ? h("div", { className: /^Saved/.test(c.msg) ? "ats-msg" : "ats-err", role: "status" }, c.msg) : null);
  }

  /* ---------- voice ---------- */

  /* ---------- the agent's name ---------- */

  function AgentCard() {
    var d_ = useState(null), data = d_[0], setData = d_[1];
    var v_ = useState(""), val = v_[0], setVal = v_[1];
    var m_ = useState(""), msg = m_[0], setMsg = m_[1];
    useEffect(function () { fetchJSON(CHAT + "/agent").then(function (r) { setData(r); setVal(r.name); }).catch(function (e) { setMsg(errText(e)); }); }, []);
    function save() {
      setMsg("");
      post(CHAT + "/agent", { name: val }).then(function (r) {
        try { window.sessionStorage.setItem("atrium.agent", r.name); } catch (x) { /* ignore */ }
        setMsg("Saved. Reloading so every page uses it…");
        setTimeout(function () { window.location.reload(); }, 700);
      }).catch(function (e) { setMsg(errText(e)); });
    }
    return h("div", { className: "ats-card" },
      h("div", { className: "ats-h" }, "Your agent's name"),
      h("div", { className: "ats-note" }, "What you call your agent. It appears on every page, in notifications. Letters, numbers, spaces, dots, apostrophes and hyphens; up to 40 characters."),
      !data ? h(window.__APP_UI__.kit.Loading, { label: "Loading…" }) : data.site ? h("div", { className: "ats-inline" },
        h("span", { className: "ats-row-t" }, data.name),
        (window.__APP_CONFIG__ || {}).role === "owner" ? h("a", { className: "ats-btn", href: "#site" }, "Change in Site") : h("span", { className: "ats-note" }, "An owner sets it in Settings > Site.")) : h("div", { className: "ats-inline" },
        h("input", { type: "text", className: "ats-input", value: val, maxLength: 40, onChange: function (e) { setVal(e.target.value); } }),
        h("button", { type: "button", className: "ats-btn", disabled: !val.trim() || val.trim() === data.name, onClick: save }, "Save")),
      msg ? h("div", { className: "ats-msg" }, msg) : null);
  }

  function VoiceCard() {
    var d_ = useState(null), data = d_[0], setData = d_[1];
    var m_ = useState(""), msg = m_[0], setMsg = m_[1];
    var b_ = useState(false), busy = b_[0], setBusy = b_[1];
    useEffect(function () { fetchJSON(CHAT + "/voice").then(setData).catch(function (e) { setMsg(errText(e)); }); }, []);
    function choose(id) {
      post(CHAT + "/voice", { voice: id }).then(function (r) { setData(Object.assign({}, data, { voice: r.voice })); setMsg("Saved. {{agent}} will use this voice from now on."); }).catch(function (e) { setMsg(errText(e)); });
    }
    function preview() {
      if (!data) return;
      setBusy(true); setMsg("");
      var tok = typeof window.__HERMES_SESSION_TOKEN__ === "string" ? window.__HERMES_SESSION_TOKEN__ : "";
      fetch(CHAT + "/speak", { method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json", "X-Hermes-Session-Token": tok }, body: JSON.stringify({ text: "Hi. This is how I sound when I read my answers to you.", voice: data.voice }) })
        .then(function (r) { if (!r.ok) throw new Error("The voice is not available right now."); return r.blob(); })
        .then(function (b) { var u = URL.createObjectURL(b); var a = new Audio(u); a.onended = function () { URL.revokeObjectURL(u); }; return a.play(); })
        .catch(function (e) { setMsg(errText(e)); })
        .then(function () { setBusy(false); });
    }
    return h("div", { className: "ats-card" },
      h("div", { className: "ats-h" }, "Voice"),
      h("div", { className: "ats-note" }, "Used when {{agent}}\u2019s replies are read aloud in Chat. The voice runs on your own server."),
      !data ? h(window.__APP_UI__.kit.Loading, { label: "Loading…" }) : h("div", { className: "ats-inline" },
        h("select", { className: "ats-input", value: data.voice, onChange: function (e) { choose(e.target.value); } }, data.choices.map(function (c) { return h("option", { key: c.id, value: c.id }, c.label); })),
        h("button", { type: "button", className: "ats-btn", disabled: busy, onClick: preview }, busy ? "Playing…" : "▶ Preview")),
      msg ? h("div", { className: "ats-msg" }, msg) : null);
  }

  /* ---------- shortcuts ---------- */

  /* ---------- fingerprint sign-in (passkeys, app/passkeys.py) ---------- */

  function b64ToBuf(text) {
    var s = text.replace(/-/g, "+").replace(/_/g, "/");
    while (s.length % 4) s += "=";
    var raw = atob(s), out = new Uint8Array(raw.length);
    for (var i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
    return out.buffer;
  }
  function bufToB64(buffer) {
    var bytes = new Uint8Array(buffer), s = "";
    for (var i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
    return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  }
  function guessDevice() {
    var ua = navigator.userAgent || "";
    if (/Android/i.test(ua)) return "Android phone";
    if (/iPhone/i.test(ua)) return "iPhone";
    if (/iPad/i.test(ua)) return "iPad";
    if (/Windows/i.test(ua)) return "Windows PC";
    if (/Mac/i.test(ua)) return "Mac";
    return "This device";
  }

  function Passkeys() {
    var l_ = useState(null), list = l_[0], setList = l_[1];
    var m_ = useState(""), msg = m_[0], setMsg = m_[1];
    var b_ = useState(false), busy = b_[0], setBusy = b_[1];
    var c_ = useState(null), can = c_[0], setCan = c_[1];
    function load() { fetchJSON("/api/passkeys").then(function (r) { setList(r.passkeys || []); }).catch(function (e) { setMsg(errText(e)); }); }
    useEffect(function () {
      load();
      var P = window.PublicKeyCredential;
      if (!P || !navigator.credentials || !P.isUserVerifyingPlatformAuthenticatorAvailable) { setCan(false); return; }
      P.isUserVerifyingPlatformAuthenticatorAvailable().then(function (ok) { setCan(!!ok); }).catch(function () { setCan(false); });
    }, []);
    function add() {
      setBusy(true); setMsg("");
      post("/api/passkeys/options").then(function (opts) {
        var pk = opts.publicKey;
        pk.challenge = b64ToBuf(pk.challenge);
        pk.user.id = b64ToBuf(pk.user.id);
        pk.excludeCredentials = (pk.excludeCredentials || []).map(function (c) { return { type: c.type, id: b64ToBuf(c.id) }; });
        return navigator.credentials.create({ publicKey: pk }).then(function (cred) {
          if (!cred) throw new Error("Nothing was added.");
          return post("/api/passkeys", { token: opts.token, name: guessDevice(), response: {
            clientDataJSON: bufToB64(cred.response.clientDataJSON), attestationObject: bufToB64(cred.response.attestationObject) } });
        });
      }).then(function () {
        setMsg("Added. Next time, tap \"Sign in with fingerprint\" on the sign-in page.");
        load();
      }).catch(function (e) {
        var name = e && e.name;
        setMsg(name === "InvalidStateError" ? "This device already has a fingerprint sign-in here." :
               name === "NotAllowedError" || name === "AbortError" ? "Cancelled. Nothing was added." : errText(e));
      }).then(function () { setBusy(false); });
    }
    function remove(k) {
      post("/api/passkeys/remove", { id: k.id }).then(function () { setMsg("Removed. That device now needs the password."); load(); })
        .catch(function (e) { setMsg(errText(e)); });
    }
    return h("div", { className: "ats-card" },
      h("div", { className: "ats-h" }, "Fingerprint sign-in"),
      h("div", { className: "ats-note" }, "Sign in with this device's fingerprint instead of typing your password. Your fingerprint never leaves the device: it only unlocks a key the device keeps, and this site stores just the matching public half. Your phone decides which unlock it offers; if you only want fingerprint, leave face unlock off in the phone's settings. Your password keeps working everywhere."),
      !list ? h(window.__APP_UI__.kit.Loading, { label: "Loading…" }) : !list.length ? h("div", { className: "ats-note" }, "None yet.") : list.map(function (k) {
        return h("div", { key: k.id, className: "ats-row" },
          h("div", { className: "ats-row-text" }, h("div", { className: "ats-row-t" }, k.name),
            h("div", { className: "ats-note" }, (k.created ? "added " + new Date(k.created * 1000).toLocaleDateString() : "") + (k.used ? " · last used " + new Date(k.used * 1000).toLocaleDateString() : " · not used yet"))),
          h("button", { type: "button", className: "ats-btn", onClick: function () { remove(k); } }, "Remove"));
      }),
      can === false ? h("div", { className: "ats-note" }, "This device or browser cannot do fingerprint sign-in. Open this page on your phone to add it there.") :
        h("div", { className: "ats-actions" }, h("button", { type: "button", className: "ats-btn", disabled: busy || can !== true, onClick: add }, busy ? "Waiting for your fingerprint…" : "Add fingerprint sign-in on this device")),
      msg ? h("div", { className: "ats-msg" }, msg) : null);
  }

  function Account() {
    var who = (window.__APP_CONFIG__ && window.__APP_CONFIG__.user) || "you";
    return h("div", { className: "ats-card" },
      h("div", { className: "ats-h" }, "Account"),
      h("div", { className: "ats-note" }, "Signed in as " + who + ". Signing out ends this session on this device only."),
      h("form", { method: "post", action: "/logout", className: "ats-actions" }, h("button", { type: "submit", className: "ats-btn" }, "Sign out")));
  }

  function Shortcuts() {
    return h("div", { className: "ats-card" },
      h("div", { className: "ats-h" }, "Shortcuts"),
      h("div", { className: "ats-actions ats-wrap" },
        h("a", { className: "ats-btn", href: "#persona", title: "The persona text and the engine switch" }, "✦ Persona"),
        h("a", { className: "ats-btn", href: "#avatar", title: "How the agent looks" }, "◐ Avatar"),
        h("a", { className: "ats-btn", href: "/agent-chat?approvals=1" }, "✉ Approvals"),
        h("a", { className: "ats-btn", href: "/agent-workflows" }, "Workflows")));
  }

  /* ---------- appearance: the color theme (saved per person, applied at once) ---------- */

  function ChatDisplay() {
    var [, refresh] = useState(0), [error, setError] = useState("");
    function option(key, label, note, defaultOn) {
      var on = defaultOn;
      try { var saved = localStorage.getItem("atc." + key); if (saved !== null) on = saved === "1"; } catch (e) {}
      return h(SetRow, { title: label, note: note }, h(Switch, { label: label, on: on, onChange: function (value) {
        try { localStorage.setItem("atc." + key, value ? "1" : "0"); setError(""); refresh(function (n) { return n + 1; }); }
        catch (e) { setError("Allow browser storage to save chat preferences."); }
      } }));
    }
    return h("div", { className: "ats-card ats-sets" },
      h("div", { className: "ats-set-sec" }, "Chat display on this device"),
      option("collapse", "Collapse thinking", "Fold thinking sections included in replies.", true),
      option("detail", "Detailed tool calls", "Show available tool arguments and previews.", false),
      option("diff", "Hide diffs", "Fold diff and patch blocks in replies. Click to reveal.", false),
      option("resume", "Reopen last chat", "Return to the previous conversation when you open Chat.", true),
      option("links", "Link previews", "Show destination cards without contacting external sites.", false),
      error && h("div", { role: "alert" }, error));
  }

  function Reading() {
    var prefs = window.AtriumReading;
    var [error, setError] = useState(""), [, redraw] = useState(0);
    if (!prefs) return null;
    function choice(key, title, fallback, labels) {
      return h(SetRow, { title: title },
        h(Choice, { label: title, value: prefs.get(key, fallback), options: Object.keys(labels),
          labels: function (id) { return labels[id]; }, onChange: function (value) {
            try { prefs.save(key, value); redraw(function (n) { return n + 1; }); setError(""); }
            catch (e) { setError("Allow browser storage to save display preferences."); }
          } }));
    }
    return h("div", { className: "ats-card ats-sets" },
      h("div", { className: "ats-set-sec" }, "On this device"),
      choice("mode", "Mode", "dark", { auto: "Automatic", light: "Light", dark: "Dark" }),
      choice("size", "Text size", "100", { 90: "Small", 100: "Default", 110: "Large", 125: "Extra large" }),
      h("div", { className: "ats-note" }, error || "Automatic follows your device. Your color theme applies in dark mode."));
  }

  function Appearance() {
    var t_ = useState(null), data = t_[0], setData = t_[1];
    var m_ = useState(""), msg = m_[0], setMsg = m_[1];
    useEffect(function () { fetchJSON("/api/themes").then(setData).catch(function (e) { setMsg(errText(e)); }); }, []);
    function apply(id, dflt) {
      var root = document.documentElement;
      if (!id || id === dflt) root.removeAttribute("data-theme"); else root.setAttribute("data-theme", id);
    }
    function pick(id) {
      if (!data || id === data.current) return;
      var before = data.current;
      apply(id, data.default); setData(Object.assign({}, data, { current: id })); setMsg("");
      fetchJSON("/api/theme", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ theme: id }) })
        .then(function () { setMsg("Saved. This is your theme on every device you sign in on."); })
        .catch(function (e) { apply(before, data.default); setData(Object.assign({}, data, { current: before })); setMsg(errText(e)); });
    }
    if (!data) return h("div", { className: "ats-card" }, msg ? h("div", { className: "ats-err" }, msg) : h("div", { className: "ats-note" }, "Loading themes…"));
    return h("div", { className: "ats-card" },
      h("div", { className: "ats-h" }, "Color theme"),
      h("div", { className: "ats-note" }, "Pick the colors you like. It changes how everything looks for you and for nobody else."),
      h("div", { className: "ats-themes", role: "radiogroup", "aria-label": "Color theme" }, data.themes.map(function (th) {
        var on = th.id === data.current;
        return h("button", { key: th.id, type: "button", role: "radio", "aria-checked": on ? "true" : "false", className: "ats-theme" + (on ? " ats-theme-on" : ""), onClick: function () { pick(th.id); } },
          h("span", { className: "ats-swatch", "aria-hidden": "true" }, th.swatch.map(function (c, i) { return h("i", { key: i, style: { background: c } }); })),
          h("span", { className: "ats-theme-name" }, th.label, on ? h("em", null, "In use") : null),
          h("span", { className: "ats-theme-note" }, th.note));
      })),
      msg ? h("div", { className: /^Saved/.test(msg) ? "ats-msg" : "ats-err", role: "status" }, msg) : null);
  }

  function embed(key, missing) {      // another framework page shown inside a Settings section
    return function Embedded() {
      var C = window.__APP_SUBPAGES__ && window.__APP_SUBPAGES__[key];
      return C ? h(C, null) : h("p", { className: "ats-note" }, missing);
    };
  }

  function ConnectCard(props) {
    var entry = props.entry;
    function submit(event) {
      event.preventDefault();
      var form = event.currentTarget;
      var env = {};
      new FormData(form).forEach(function (value, key) {
        if (value) env[key] = value;
      });
      form.reset();
      props.connect(entry.name, env);
    }
    return h("div", { className: "ats-row ats-connection" },
      h("h4", { className: "ats-row-t" }, entry.name),
      entry.description && h("p", { className: "ats-note" }, entry.description),
      entry.host && h("p", { className: "ats-note" }, entry.host),
      entry.installed || props.installed ? h("div", { className: "ats-actions ats-wrap" }, h("span", { className: "ats-note" }, "Installed"),
        entry.oauth && h("button", { type: "button", className: "ats-btn", disabled: props.disabled, onClick: function () { props.signIn(entry.name); } }, "Sign in again")) :
        entry.blocked ? h("div", { className: "ats-note" }, entry.blocked) :
          entry.oauth ? h("div", null,
            h("p", { className: "ats-note" }, "You sign in on " + entry.name + "'s own page, in a new tab. Atrium never sees your password or token."),
            h("button", { type: "button", className: "ats-btn", disabled: props.disabled, onClick: function () { props.signIn(entry.name); } }, "Sign in")) :
          h("form", { onSubmit: submit },
            entry.fields.map(function (field) {
              return h("label", { key: field.name, className: "ats-connection-field" }, field.label,
                h("input", { name: field.name, type: "password", autoComplete: "off",
                  required: field.required, maxLength: 8192, disabled: props.disabled, className: "ats-input" }));
            }),
            h("button", { type: "submit", className: "ats-btn", disabled: props.disabled }, "Connect")));
  }

  /* Add a connection by its address. Hermes no longer ships an MCP catalog, so this is the way in (as in Hermes's own apps). */
  function AddConnection(props) {
    var a_ = useState("none"), auth = a_[0], setAuth = a_[1];
    function submit(event) {
      event.preventDefault();
      var form = event.currentTarget;
      var body = { name: form.elements.name.value.trim(), url: form.elements.url.value.trim(), auth: auth };
      if (auth === "key") body.key = form.elements.key.value;
      props.add(body).then(function (ok) { if (ok) { form.reset(); setAuth("none"); } });
    }
    return h("form", { className: "ats-card ats-add-connection", onSubmit: submit, "aria-label": "Add a connection" },
      h("h3", { className: "ats-h" }, "Add a connection"),
      h("p", { className: "ats-note" }, "Connect a remote MCP server by its https address. Servers that run a program on this machine are set up in Hermes itself."),
      h("label", { className: "ats-connection-field" }, "Name",
        h("input", { name: "name", className: "ats-input", required: true, maxLength: 128, pattern: "[A-Za-z0-9_-]+", placeholder: "for example github", autoComplete: "off", disabled: props.disabled })),
      h("label", { className: "ats-connection-field" }, "Server address",
        h("input", { name: "url", type: "url", className: "ats-input", required: true, maxLength: 2048, placeholder: "https://example.com/mcp", autoComplete: "off", disabled: props.disabled })),
      h("label", { className: "ats-connection-field" }, "Sign-in",
        h("select", { name: "auth", className: "ats-input", value: auth, disabled: props.disabled, onChange: function (e) { setAuth(e.target.value); } },
          h("option", { value: "none" }, "None"),
          h("option", { value: "key" }, "Access key"),
          h("option", { value: "oauth" }, "Sign in on the provider's page"))),
      auth === "key" && h("label", { className: "ats-connection-field" }, "Access key",
        h("input", { name: "key", type: "password", className: "ats-input", required: true, maxLength: 8192, autoComplete: "off", disabled: props.disabled })),
      auth === "oauth" && h("p", { className: "ats-note" }, "After adding, the provider's sign-in page opens in a new tab. Atrium never sees your password or token."),
      h("button", { type: "submit", className: "ats-btn", disabled: props.disabled }, "Add connection"));
  }

  function Connections() {
    var catalogState = useState(null), catalog = catalogState[0], setCatalog = catalogState[1];
    var installedState = useState(null), installed = installedState[0], setInstalled = installedState[1];
    var filterState = useState(""), filter = filterState[0], setFilter = filterState[1];
    var busyState = useState(false), busy = busyState[0], setBusy = busyState[1];
    var resultState = useState(null), result = resultState[0], setResult = resultState[1];
    var messageState = useState(""), message = messageState[0], setMessage = messageState[1];
    var base = API + "/connections";

    function read(path, key, set) {
      return fetchJSON(base + path).then(function (data) { set({ rows: data[key] }); },
        function (error) { set({ error: errText(error) }); });
    }
    function refresh() {
      return Promise.all([read("/catalog", "entries", setCatalog), read("/installed", "servers", setInstalled)]);
    }
    useEffect(function () { refresh(); }, []);
    function run(name, suffix, method, body, success) {
      setMessage("");
      setResult(null);
      setBusy(true);
      var options = { method: method };
      if (body) {
        options.headers = { "Content-Type": "application/json" };
        options.body = JSON.stringify(body);
      }
      return fetchJSON(base + "/" + encodeURIComponent(name) + suffix, options).then(function (data) {
        if (suffix === "/test") {
          setResult({ name: name, tools: data.tools });
          return;
        }
        setMessage(success);
        return refresh();
      }).catch(function (error) {
        setMessage(errText(error));
        if (suffix !== "/test") return refresh();
      }).finally(function () { setBusy(false); });
    }
    function connect(name, env) {
      return run(name, "/connect", "POST", { env: env }, name + " connected. Test it, then start a fresh chat to use its tools.");
    }

    // Signing in with OAuth: Hermes runs the exchange; Atrium opens the provider's page and watches the flow until it ends.
    var flowState = useState(null), flow = flowState[0], setFlow = flowState[1];
    var flowId = flow && flow.flow_id, flowStatus = flow && flow.status;
    useEffect(function () {
      if (!flowId || (flowStatus !== "authorization_required" && flowStatus !== "starting")) return undefined;
      var ticks = 0, name = flow.name, timer = setInterval(function () {
        ticks += 1;
        if (ticks > 480) { clearInterval(timer); setFlow({ name: name, status: "expired", error: "That sign-in took too long. Start it again." }); return; }
        fetchJSON(base + "/oauth/flows/" + encodeURIComponent(flowId)).then(function (data) {
          if (data.status === "approved") {
            setFlow(null);
            setMessage(name + " connected. Start a fresh chat to use its tools.");
            setResult({ name: name, tools: data.tools || [] });
            refresh();
          } else if (data.status !== flowStatus || data.status === "error") {
            setFlow(Object.assign({ name: name }, data));
          }
        }, function (error) { clearInterval(timer); setFlow({ name: name, status: "error", error: errText(error) }); });
      }, 2000);
      return function () { clearInterval(timer); };
    }, [flowId, flowStatus]);
    function signIn(name) {
      setMessage("");
      setResult(null);
      setFlow({ name: name, status: "starting" });
      fetchJSON(base + "/" + encodeURIComponent(name) + "/oauth/start", { method: "POST" }).then(function (data) {
        showFlow(name, data);
        refresh();
      }, function (error) { setFlow({ name: name, status: "error", error: errText(error) }); });
    }
    function showFlow(name, data) {
      setFlow(Object.assign({ name: name }, data));
      if (data.authorization_url) { try { window.open(data.authorization_url, "_blank", "noopener,noreferrer"); } catch (x) { /* the link below still works */ } }
    }
    function add(body) {
      setMessage("");
      setResult(null);
      setBusy(true);
      return fetchJSON(base + "/add", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }).then(function (data) {
        if (data.flow) showFlow(body.name, data.flow);
        else setMessage(body.name + " added. Test it, then start a fresh chat to use its tools.");
        refresh();
        return true;
      }, function (error) { setMessage(errText(error)); return false; }).finally(function () { setBusy(false); });
    }
    function cancelSignIn() {
      var id = flow && flow.flow_id;
      setFlow(null);
      if (id) fetchJSON(base + "/oauth/flows/" + encodeURIComponent(id), { method: "DELETE" }).catch(function () { /* it expires by itself */ });
    }
    var installedNames = new Set(installed && installed.rows ? installed.rows.map(function (server) { return server.name; }) : []);
    var matching = catalog && catalog.rows && catalog.rows.filter(function (entry) {
      return (entry.name + " " + entry.description).toLowerCase().includes(filter.trim().toLowerCase());
    });

    return h(SDK.React.Fragment, null,
      h("div", { role: "status", className: "ats-note" }, busy ? "Working…" : message),
      flow && h("div", { className: "ats-card", role: "status" },
        h("h3", { className: "ats-h" }, "Signing in to " + flow.name),
        flow.status === "starting" && h(window.__APP_UI__.kit.Loading, { label: "Asking Hermes to start the sign-in…" }),
        flow.status === "authorization_required" && h(SDK.React.Fragment, null,
          h("p", { className: "ats-note" }, "Approve the access on " + flow.name + "'s page. It should have opened in a new tab; if it did not, use the link."),
          flow.authorization_url && h("p", null, h("a", { href: flow.authorization_url, target: "_blank", rel: "noopener noreferrer", className: "ats-btn" }, "Open the sign-in page")),
          h(window.__APP_UI__.kit.Loading, { label: "Waiting for you to approve…" })),
        (flow.status === "error" || flow.status === "expired" || flow.status === "cancelled") &&
          h("p", { role: "alert", className: "ats-note" }, flow.error || (flow.status === "cancelled" ? "The sign-in was cancelled." : "The sign-in did not finish. Try again.")),
        h("button", { type: "button", className: "ats-btn", onClick: cancelSignIn },
          flow.status === "starting" || flow.status === "authorization_required" ? "Cancel" : "Close")),
      h("div", { className: "ats-card" },
        h("h3", { className: "ats-h" }, "Installed connections"),
        h("p", { className: "ats-note" }, "Test a connection to see which tools its server offers."),
        h("button", { type: "button", className: "ats-btn", disabled: busy, onClick: function () {
          setBusy(true);
          setMessage("");
          setResult(null);
          refresh().finally(function () { setBusy(false); });
        } }, "Refresh"),
        !installed ? h(window.__APP_UI__.kit.Loading, { label: "Loading…" }) :
          installed.error ? h("p", { role: "alert", className: "ats-note" }, installed.error) :
            !installed.rows.length ? h("p", { className: "ats-note" }, "No installed connections.") :
              installed.rows.map(function (server) {
                return h("div", { key: server.name, className: "ats-row ats-connection" },
                  h("h4", { className: "ats-row-t" }, server.name),
                  h("p", { className: "ats-note" }, (server.enabled ? "Enabled" : "Disabled") +
                    (server.host ? " · " + server.host : "") +
                    (server.managed ? " · Managed by " + (server.plugin ? "the " + server.plugin + " plugin" : "a Hermes plugin") : "")),
                  h("div", { className: "ats-actions ats-wrap" },
                    h("button", { type: "button", className: "ats-btn", disabled: busy, onClick: function () {
                      run(server.name, "/test", "POST");
                    } }, "Test"),
                    server.oauth && !server.managed && h("button", { type: "button", className: "ats-btn", disabled: busy || !!flow, onClick: function () {
                      signIn(server.name);
                    } }, "Sign in again"),
                    !server.managed && h("button", { type: "button", className: "ats-btn", disabled: busy, onClick: function () {
                      run(server.name, "/enabled", "PUT", { enabled: !server.enabled },
                        server.name + (server.enabled ? " disabled." : " enabled."));
                    } }, server.enabled ? "Disable" : "Enable"),
                    !server.managed && h("button", { type: "button", className: "ats-btn", disabled: busy, onClick: function () {
                      if (window.confirm("Remove " + server.name + "? Hermes may retain saved credentials.")) run(server.name, "", "DELETE", null, server.name + " removed.");
                    } }, "Remove")),
                  result && result.name === server.name && h("div", { role: "status" },
                    h("p", { className: "ats-note" }, result.tools.length ? "Tools discovered. If a new chat cannot find one yet, wait about a minute and start another chat." : "Connection succeeded. Hermes discovered no tools."),
                    result.tools.length > 0 && h("ul", null, result.tools.map(function (tool, index) {
                      return h("li", { key: index }, tool);
                    }))));
              })),
      h(AddConnection, { add: add, disabled: busy || !!flow || !installed || !!installed.error }),
      // Older Hermes versions still ship an MCP catalog; newer ones answer an empty list, and then this card is left out.
      catalog && (catalog.error || (catalog.rows && catalog.rows.length)) ? h("div", { className: "ats-card" },
        h("h3", { className: "ats-h" }, "Hermes MCP catalog"),
          catalog.error ? h("p", { role: "alert", className: "ats-note" }, catalog.error) :
            h(SDK.React.Fragment, null,
              h("label", { className: "ats-connection-field" }, "Find a connection",
                h("input", { type: "search", className: "ats-input", value: filter,
                  onChange: function (event) { setFilter(event.target.value); } })),
              !matching.length && h("p", { className: "ats-note" }, "No matching connections."),
              matching.map(function (entry) {
                return h(ConnectCard, { key: entry.name, entry: entry, installed: installedNames.has(entry.name),
                  disabled: busy || !installed || !!installed.error, connect: connect, signIn: signIn });
              }))) : null);
  }

  var MISSION = "/api/plugins/atrium-mission";
  var DURATIONS = [[15, "15 minutes"], [60, "1 hour"], [240, "4 hours"], [0, "until I switch back"]];

  /* The install's default model: where it lives and which one it is. "Test endpoint" asks the endpoint which models it
     serves, so a model can be picked from the list instead of typed; the key stays on the server. */
  function ChatModel() {
    var status = useState(""), busy = useState(false);
    var f_ = useState(null), found = f_[0], setFound = f_[1];
    var t_ = useState(false), testing = t_[0], setTesting = t_[1];
    useEffect(function () {
      fetchJSON(API + "/model").then(function (r) {
        status[1](r.model ? "Current model: " + r.model : "Choose your first model.");
      }).catch(function (e) { status[1](errText(e)); });
    }, []);
    function save(event) {
      event.preventDefault();
      var form = event.currentTarget;
      var body = Object.fromEntries(new FormData(form));
      form.elements.api_key.value = "";
      busy[1](true);
      post(API + "/model", body).then(function (r) {
        if (!r.confirm_required) return r;
        if (!window.confirm("The runtime flagged this model as potentially expensive. Use it for new chats?")) return {};
        body.confirm = true;
        return post(API + "/model", body);
      }).then(function (r) {
        status[1](r.ok ? "Saved " + body.model + ". Start a new chat to use it." : "Model selection cancelled.");
      }).catch(function (e) { status[1](errText(e)); }).finally(function () { busy[1](false); });
    }
    function testEndpoint(event) {
      var form = event.currentTarget.form;
      setTesting(true); setFound(null);
      status[1]("Testing the endpoint…");
      post(API + "/model/test", { base_url: form.elements.base_url.value, api_key: form.elements.api_key.value })
        .then(function (r) {
          if (r && r.ok) {
            setFound(r.models || []);
            status[1](r.models && r.models.length ? "The endpoint answers: " + r.models.length + " model" + (r.models.length === 1 ? "" : "s") + " found. Pick one, or type a name." : "The endpoint answers, but lists no models.");
          } else {
            status[1]((r && r.error) || "The endpoint did not answer.");
          }
        })
        .catch(function (e) { status[1](errText(e)); })
        .finally(function () { setTesting(false); });
    }
    function field(name, label, type, required) {
      return h("label", { className: "ats-connection-field" }, label,
        h("input", { className: "ats-input", name: name, type: type, required: required, autoComplete: "off" }));
    }
    return h("form", { className: "ats-card", onSubmit: save },
      h("div", { className: "ats-h" }, "Install's default model"),
      h("p", { className: "ats-note" }, "The model that answers when someone has not picked one of their own."),
      field("base_url", "API base URL (include /v1 if required)", "url", true),
      field("model", "Model ID", "text", true),
      field("api_key", "API key (if required)", "password", false),
      found ? h("label", { className: "ats-connection-field" }, "Models the endpoint serves",
        h("select", { className: "ats-input", value: "", onChange: function (e) {
          if (!e.target.value) return;
          var form = e.target.form;
          if (form) form.elements.model.value = e.target.value;
        } },
          h("option", { value: "" }, "Pick one to fill the model ID"),
          found.map(function (id) { return h("option", { key: id, value: id }, id); }))) : null,
      h("div", { className: "ats-actions" },
        h("button", { className: "ats-btn", type: "button", disabled: busy[0] || testing, onClick: testEndpoint }, testing ? "Testing…" : "Test endpoint"),
        h("button", { className: "ats-btn", disabled: busy[0], type: "submit" }, busy[0] ? "Saving…" : "Use model")),
      h("p", { role: "status", className: "ats-note" }, status[0]));
  }

  /* ---------- your own model: the install's default, a model on this server, or a connected cloud provider ---------- */

  function YourModel() {
    var d_ = useState(null), data = d_[0], setData = d_[1];
    var p_ = useState(""), pick = p_[0], setPick = p_[1];
    var m_ = useState(""), msg = m_[0], setMsg = m_[1];
    var b_ = useState(false), busy = b_[0], setBusy = b_[1];
    var n_ = useState(60), mins = n_[0], setMins = n_[1];
    var k_ = useState([]), backups = k_[0], setBackups = k_[1];
    var a_ = useState(""), adding = a_[0], setAdding = a_[1];
    var h_ = useState(""), hiding = h_[0], setHiding = h_[1];
    function refresh() {
      return fetchJSON(MISSION + "/models").then(function (r) {
        setData(r); setBackups(r.backups || []);
      }).catch(function (e) { setMsg(errText(e)); });
    }
    useEffect(function () { refresh(); }, []);
    if (!data) return h("div", { className: "ats-card", role: "status" }, msg || "Loading models…");
    var cur = data.current || {}, hidden = data.hidden || [];
    var localModels = (data.local || {}).models || [];
    var cloudProviders = data.cloud || [];
    var note = cur.kind === "cloud"
      ? "Your chats use " + cur.id + " from " + cur.provider + (cur.seconds_left == null ? "" : " · about " + Math.max(1, Math.round(cur.seconds_left / 60)) + " minutes left") + "."
      : cur.id ? "Your chats use " + cur.id + " on this server." : "Your chats use this install's default model.";
    function useModel() {
      var body;
      if (pick === "") body = { kind: "local", id: "", confirm: false };
      else if (pick.indexOf("local:") === 0) body = { kind: "local", id: pick.slice(6), confirm: false };
      else if (pick.indexOf("cloud:") === 0) {
        var rest = pick.slice(6), cut = rest.indexOf("::");
        if (!window.confirm("Use this cloud model? What you type in chat is sent to " + rest.slice(0, cut) + " and costs money.")) return;
        body = { kind: "cloud", provider: rest.slice(0, cut), id: rest.slice(cut + 2), minutes: mins, confirm: true };
      } else return;
      setBusy(true); setMsg("");
      post(MISSION + "/models", body).then(function () { setMsg("Saved."); setPick(""); refresh(); })
        .catch(function (e) { setMsg(errText(e)); }).finally(function () { setBusy(false); });
    }
    function saveBackups(next) {
      setBusy(true); setMsg("");
      post(MISSION + "/models/backups", { backups: next }).then(function (r) {
        setData(r); setBackups(r.backups || []); setMsg("Backups saved.");
      }).catch(function (e) { setMsg(errText(e)); }).finally(function () { setBusy(false); });
    }
    function addBackup() {
      var opt = (data.backupable || []).filter(function (x) { return x.provider + "::" + x.id === adding; })[0];
      if (!opt) return;
      saveBackups(backups.concat([{ provider: opt.provider, model: opt.id }]));
      setAdding("");
    }
    function move(i, dir) {
      var j = i + dir;
      if (j < 0 || j >= backups.length) return;
      var next = backups.slice();
      var swap = next[i];
      next[i] = next[j];
      next[j] = swap;
      saveBackups(next);
    }
    function dropBackup(i) { saveBackups(backups.filter(function (x, k) { return k !== i; })); }
    function saveHidden(next) {
      setBusy(true); setMsg("");
      post(MISSION + "/models/hidden", { hidden: next }).then(function (r) {
        setData(Object.assign({}, data, { hidden: r.hidden })); setMsg(r.hidden.length ? "Saved." : "Nothing hidden.");
      }).catch(function (e) { setMsg(errText(e)); }).finally(function () { setBusy(false); });
    }
    function hideModel() {
      var id = hiding.trim();
      if (!id) return;
      var next = hidden.concat([id]).filter(function (x, i, arr) { return arr.indexOf(x) === i; });
      saveHidden(next);
      setHiding("");
    }
    var localOptions = localModels.map(function (model) {
      return h("option", { key: "local::" + model.id, value: "local:" + model.id }, model.label || model.id);
    });
    var cloudGroups = cloudProviders.map(function (provider) {
      return h("optgroup", { key: provider.id, label: provider.label }, provider.models.map(function (model) {
        return h("option", { key: provider.id + "::" + model.id, value: "cloud:" + provider.id + "::" + model.id }, model.label || model.id);
      }));
    });
    var backupOptions = (data.backupable || []).filter(function (x) {
      if (cur.id && x.id === cur.id && x.provider === (cur.provider || "")) return false;
      return !backups.some(function (b) { return b.provider === x.provider && b.model === x.id; });
    }).map(function (x) {
      return h("option", { key: x.provider + "::" + x.id, value: x.provider + "::" + x.id }, x.label);
    });
    return h("div", { className: "ats-card" },
      h("div", { className: "ats-h" }, "Your model"),
      h("div", { className: "ats-note" }, note + " It applies to you only; everyone else keeps the install's default."),
      h("div", { className: "ats-row" },
        h("select", { value: pick, className: "ats-input", "aria-label": "Your model", disabled: busy, onChange: function (event) { setPick(event.target.value); } },
          h("option", { value: "" }, "The install's default model"),
          localOptions.length ? h("optgroup", { label: "On this server" }, localOptions) : null,
          cloudGroups.length ? h("optgroup", { label: "Cloud providers" }, cloudGroups) : null),
        pick.indexOf("cloud:") === 0 ? h("select", { className: "ats-input", "aria-label": "For how long", value: mins, disabled: busy, onChange: function (event) { setMins(parseInt(event.target.value, 10)); } },
          DURATIONS.map(function (d) { return h("option", { key: d[0], value: d[0] }, d[1]); })) : null,
        h("button", { type: "button", className: "ats-btn", disabled: busy, onClick: useModel }, "Use model")),
      h("div", { className: "ats-sep" }),
      h("div", { className: "ats-row-t" }, "Backup models"),
      h("div", { className: "ats-note" }, backups.length ? "If your model refuses a run, these answer in order." : "No backups: if your model refuses a run, you see the error. Up to five, in order."),
      backups.map(function (b, i) {
        return h("div", { key: b.provider + "::" + b.model, className: "ats-row" },
          h("div", { className: "ats-row-text" }, b.provider + ": " + b.model),
          h("div", { className: "ats-actions" },
            h("button", { type: "button", className: "ats-btn", "aria-label": "Move up", disabled: busy || i === 0, onClick: function () { move(i, -1); } }, "↑"),
            h("button", { type: "button", className: "ats-btn", "aria-label": "Move down", disabled: busy || i === backups.length - 1, onClick: function () { move(i, 1); } }, "↓"),
            h("button", { type: "button", className: "ats-btn", "aria-label": "Remove", disabled: busy, onClick: function () { dropBackup(i); } }, "✕")));
      }),
      backups.length < 5 ? h("div", { className: "ats-row" },
        h("select", { className: "ats-input", "aria-label": "Add a backup model", value: adding, disabled: busy, onChange: function (event) { setAdding(event.target.value); } },
          h("option", { value: "" }, "+ add a backup model"), backupOptions),
        h("button", { type: "button", className: "ats-btn", disabled: busy || !adding, onClick: addBackup }, "Add")) : null,
      h("div", { className: "ats-sep" }),
      h("div", { className: "ats-row-t" }, "Hidden models"),
      h("div", { className: "ats-note" }, "Kept out of the lists above. Hiding a model does not change what someone already chose."),
      hidden.length ? hidden.map(function (id) {
        return h("div", { key: id, className: "ats-row" },
          h("div", { className: "ats-row-text" }, id),
          h("button", { type: "button", className: "ats-btn", disabled: busy, onClick: function () { saveHidden(hidden.filter(function (x) { return x !== id; })); } }, "Show"));
      }) : h("div", { className: "ats-note" }, "Nothing hidden."),
      h("div", { className: "ats-row" },
        h("input", { className: "ats-input", "aria-label": "Model id to hide", placeholder: "model id to hide", value: hiding, disabled: busy, onChange: function (event) { setHiding(event.target.value); } }),
        h("button", { type: "button", className: "ats-btn", disabled: busy || !hiding.trim(), onClick: hideModel }, "Hide")),
      msg ? h("div", { className: /^Saved/.test(msg) || /^Backups/.test(msg) || /^Nothing/.test(msg) ? "ats-msg" : "ats-err", role: "status" }, msg) : null);
  }

  function NextcloudCard() {
    var config = window.__APP_CONFIG__ || {}, UI = window.__APP_UI__;
    return config.nextcloudConfigured && UI.Nextcloud ? h(UI.Nextcloud, null) : null;
  }

  // Plain synonyms the Ctrl+K search also looks for, by section id. The embedded sections are
  // iframes, so their own words cannot be read from here; these fill the gaps.
  var SEARCH_WORDS = {
    general: "passkey fingerprint sign-in account nextcloud shortcuts name voice",
    toolsets: "toolsets tools on off capabilities",
    agent: "hermes own settings thinking reasoning effort turns",
    safety: "approvals allow always deny reason keys secrets files protection stop and ask",
    appearance: "theme colors dark light automatic text size chat display tool calls thinking link previews diffs reopen background wallpaper look feel",
    notifications: "quiet hours do not disturb pings buzz phone devices push urgent held",
    schedule: "jobs cron when each runs hours minutes",
    persona: "persona rules character identity earlier versions",
    avatar: "avatar look customise moving background picture",
    memory: "notes graph dots links edit forget",
    skills: "lock prevent agent edits",
    model: "default backup backups hidden endpoint test answers chat",
    connections: "connect external tools integrations",
    site: "site settings",
    people: "users accounts access",
    server: "health containers docker updates restart",
  };
  function sectionMatches(x, q) {
    if (!q) return true;
    var hay = (x.label + " " + (x.note || "") + " " + (SEARCH_WORDS[x.id] || "") + " " + x.id).toLowerCase();
    return hay.indexOf(q) >= 0;
  }

  var SECTIONS = [
    { id: "general", label: "General", icon: "🛠️", note: "Your agent's name and voice, and shortcuts to the other pages.", parts: [AgentCard, VoiceCard, Shortcuts, Passkeys, Account, NextcloudCard] },
    { id: "agent", label: "Agent", icon: "🤖", note: "How the agent thinks and works, for every chat. These are Hermes's own settings.", parts: [AgentSettings] },
    { id: "toolsets", label: "Tool groups", icon: "🧰", note: "Choose which groups of tools Hermes can use on this server.", parts: [Toolsets] },
    { id: "safety", label: "Safety", icon: "🛡️", note: "When the agent stops to ask you first, and what protects your files and keys.", parts: [SafetySettings] },
    { id: "appearance", label: "Appearance", icon: "🌈", note: "Chat display, reading size and mode on this device. Your color theme follows you between devices.", parts: [Reading, ChatDisplay, Appearance] },
    { id: "notifications", label: "Notifications", icon: "🔔", note: "What is allowed to buzz your phone, and which devices get it.", parts: [Notifications, Devices] },
    { id: "schedule", label: "Schedule", icon: "⏰", note: "When each of the agent's jobs runs.", parts: [Schedule] },
    { id: "persona", label: "Persona", icon: "🎭", note: "Who the agent is and the rules it works by, with every earlier version kept.", parts: [embed("persona", "The persona editor did not load.")] },
    { id: "avatar", label: "Avatar", icon: "🎨", note: "Pick and customise how the agent looks.", parts: [embed("avatar", "The avatar editor did not load.")] },
    { id: "archive", label: "Archived chats", icon: "🗃️", note: "Automatically archive idle conversations and restore chats.", parts: [Archive] },
    { id: "memory", label: "Memory", icon: "🧠", note: "The agent's notes as a graph: every note a dot, every link a line. Open a note to read it; add, edit or delete notes where the server allows it.", parts: [MemoryControls, embed("memory", "The memory view did not load.")] },
    { id: "skills", label: "Skills", icon: "🧩", note: "Lock a skill to prevent agent edits. You can still edit it yourself. Changes apply from the next session.", parts: [embed("skills", "The skills editor did not load.")] },
    { id: "usage", label: "Usage", icon: "📊", note: "Tokens, calls and sessions by model and day across this server.", parts: [Usage], ownerOnly: true },
    { id: "model", label: "Model", icon: "🧠", note: "The model that answers your chats: the install's default, and your own choice.", parts: [ChatModel, YourModel] },
    { id: "connections", label: "Connections", icon: "🔌", note: "Connect external tools to Hermes.", parts: [Connections] },
    { id: "site", label: "Site", icon: "⚙️", parts: [embed("site", "Site settings did not load.")], ownerOnly: true },
    { id: "people", label: "People", icon: "👥", parts: [embed("people", "People settings did not load.")], ownerOnly: true },
    { id: "server", label: "Server", icon: "🖥️", parts: [Diagnostics, embed("server", "The server settings did not load.")], ownerOnly: true }
  ];

  function allSections() {      // an install can add sections: window.__APP_SETTINGS_SECTIONS__.push({ id, label, icon, note, parts: [Component], replaces: "model" })
    var extra = (Array.isArray(window.__APP_SETTINGS_SECTIONS__) ? window.__APP_SETTINGS_SECTIONS__ : []).filter(function (x) {
      return x && typeof x.id === "string" && typeof x.label === "string" && Array.isArray(x.parts);
    });
    var taken = SECTIONS.map(function (x) { return x.id; });
    var added = extra.filter(function (x) { return taken.indexOf(x.id) < 0; });
    var replaced = added.map(function (x) { return x.replaces; });
    return SECTIONS.filter(function (x) { return replaced.indexOf(x.id) < 0; }).concat(added);
  }

  function startSection() {
    var id = (window.location.hash || "").replace(/^#/, "");
    if (/^plugin-[a-f0-9]{24}$/.test(id)) return id;
    return allSections().some(function (x) { return x.id === id; }) ? id : SECTIONS[0].id;
  }

  function Page() {
    var s_ = useState(startSection()), cur = s_[0], setCur = s_[1];
    var q_ = useState(""), query = q_[0], setQuery = q_[1];
    var searchRef = useRef(null);
    var config = window.__APP_CONFIG__ || {};
    var basic = config.settingsAdmin === false;
    var owner = !basic && config.role === "owner";
    var plugins = window.AtriumPluginSections ? window.AtriumPluginSections(owner) : [];
    useEffect(function () {
      function onHash() { setCur(startSection()); }
      window.addEventListener("hashchange", onHash);
      return function () { window.removeEventListener("hashchange", onHash); };
    }, []);
    // Ctrl+K (Cmd+K on a Mac) jumps to the search box from anywhere on this page.
    useEffect(function () {
      function onKey(e) {
        if ((e.ctrlKey || e.metaKey) && String(e.key).toLowerCase() === "k") {
          e.preventDefault();
          var el = searchRef.current;
          if (el) { el.focus(); el.select(); }
        }
      }
      window.addEventListener("keydown", onKey);
      return function () { window.removeEventListener("keydown", onKey); };
    }, []);
    var visible = basic ? [
      { id: "general", label: "General", icon: "🛠️", parts: [Passkeys, Account, NextcloudCard] },
      SECTIONS.find(function (x) { return x.id === "appearance"; }),
      { id: "archive", label: "Archived chats", icon: "🗃️", parts: [ArchivedList] },
      { id: "avatar", label: "Avatar", icon: "🎨", note: "Pick how your agent looks and the moving background behind it. Only you see your choice.", parts: [embed("avatar", "The avatar editor did not load.")] }
    ] : allSections().filter(function (x) {
      return !x.ownerOnly || config.role === "owner";
    });
    if (basic && config.role === "owner") visible.push(SECTIONS.find(function (x) { return x.id === "people"; }));
    if (owner && plugins) visible = visible.concat(plugins);
    function pick(id) { setCur(id); try { window.history.replaceState(null, "", "#" + id); } catch (x) { /* ignore */ } }
    var q = query.trim().toLowerCase();
    var hits = visible.filter(function (x) { return sectionMatches(x, q); });
    var navList = q ? hits : visible;
    var sec = visible.filter(function (x) { return x.id === cur; })[0] || visible[0];
    useEffect(function () {
      if (!sec.plugin) return;
      var active = document.querySelector(".ats-navitem.ats-current");
      if (active && active.scrollIntoView) active.scrollIntoView({ block: "nearest", inline: "nearest" });
    }, [sec.id]);
    var missing = owner && cur !== sec.id && /^plugin-[a-f0-9]{24}$/.test(cur);
    return h("div", { className: "ats-page" },
      h("div", { className: "ats-title" }, "Settings"),
      h("div", { className: "ats-searchrow" },
        h("input", {
          ref: searchRef, id: "ats-settings-search", type: "search", className: "ats-input ats-searchbox",
          value: query, placeholder: "Search settings…", "aria-label": "Search settings", autoComplete: "off",
          onChange: function (e) { setQuery(e.target.value); },
          onKeyDown: function (e) {
            if (e.key === "Escape") { setQuery(""); }
            else if (e.key === "Enter") { var first = hits[0]; if (first) pick(first.id); }
          },
        }),
        q ? h("button", { type: "button", className: "ats-btn ats-searchclear", "aria-label": "Clear search", onClick: function () { setQuery(""); } }, "×") : null,
        h("span", { className: "ats-note ats-searchhint", "aria-hidden": "true" }, "Ctrl K"),
        q ? h("span", { className: "ats-note ats-searchcount", role: "status" },
          hits.length ? hits.length + (hits.length === 1 ? " match — press Enter to open it." : " matches — press Enter to open the first.")
            : "Nothing matches — press Esc to clear.") : null),
      h("div", { className: "ats-layout" },
        h("nav", { className: "ats-nav", "aria-label": "Settings sections" }, navList.map(function (x) {
          return h("button", { key: x.id, type: "button", className: "ats-navitem" + (plugins && x === plugins[0] ? " ats-first-plugin" : "") + (!missing && x.id === sec.id ? " ats-current" : ""), "aria-current": !missing && x.id === sec.id ? "page" : null, onClick: function () { pick(x.id); } },
            h("span", { className: "ats-navicon", "aria-hidden": "true", style: { "--h": ({ general: 215, appearance: 300, notifications: 40, schedule: 150, persona: 320, avatar: 275, memory: 185, skills: 95, server: 25 })[x.id] || 260 } }, x.icon), x.label);
        }), owner && plugins === false && h("div", { className: "ats-note", role: "alert" }, "Plugin settings unavailable. Reload to retry.")),
        missing ? h("section", { className: "ats-panel", role: "status" }, plugins === null ? "Loading plugin settings…" : "These plugin settings are unavailable.") :
        h("section", { className: "ats-panel", key: sec.id },
          sec.plugin && h("div", { className: "ats-note" }, "Plugin settings"),
          h("h2", { className: "ats-panel-h" }, sec.label),
          sec.note && h("div", { className: "ats-sub" }, sec.note),
          sec.parts.map(function (P, n) { return h(P, { key: n }); }))));
  }

  REG.register("atrium-settings", Page);
})();
