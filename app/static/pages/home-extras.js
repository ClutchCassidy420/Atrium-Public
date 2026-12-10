/* Home extras moved over from Mission Control: the approvals shortcut with its count, the engine chip (local or cloud), the radar ticker and the
   launcher cards. Exposed as window.__HOME_EXTRAS__ for the Home page. */
(function () {
  "use strict";
  var SDK = window.__HERMES_PLUGIN_SDK__, UI = window.__APP_UI__;
  if (!SDK || !UI) return;
  var h = UI.h, useState = SDK.hooks.useState, useEffect = SDK.hooks.useEffect;
  var ENGINE = "/api/plugins/atrium-mission/engine";

  function ApprovalsLink(props) {
    var n_ = useState(0), n = n_[0], setN = n_[1];
    useEffect(function () {
      var dead = false;
      function load() { SDK.fetchJSON("/api/plugins/atrium-chat/actions").then(function (r) { if (!dead) setN((r.pending || []).length); }).catch(function () { /* approval service not available */ }); }
      load();
      var stop = window.atriumEvery(load, 25000);
      return function () { dead = true; stop(); };
    }, []);
    return h("a", { href: "/chat?approvals=1", className: "hm-style hm-appr", title: n ? n + " waiting for your approval" : "Things " + props.name + " wants your OK on" },
      "✉ Approvals", n ? h("span", { className: "hm-appr-n" }, String(n)) : null);
  }

  var DURATIONS = [[30, "30 minutes"], [60, "1 hour"], [120, "2 hours"], [0, "until I switch back"]];
  var MODELS = "/api/plugins/atrium-mission/models";
  function leftText(sec) {
    if (sec == null) return "until switched back";
    if (sec >= 3600) return Math.floor(sec / 3600) + " h " + Math.round((sec % 3600) / 60) + " min left";
    return Math.max(1, Math.round(sec / 60)) + " min left";
  }
  function errText(x, fallback) { var t = String((x && x.message) || x), i = t.indexOf("{"); try { return JSON.parse(t.slice(i)).detail || fallback; } catch (y) { return fallback; } }
  var SHORT = 6;                // a provider with more models than this shows its short list first
  function short(label) { return String(label || "").replace(/ \(.*\)$/, ""); }

  /* The model picker: one list with the models on this server (free, private) and the paid cloud models. Choosing a paid one needs a yes and
     can be limited in time; choosing another server model may load it, which takes minutes and changes it for everyone, so that asks first too.
     The panel is drawn on the page itself (a portal), fixed to the window: inside the hero card, the card's blur would trap it, clip it and show through it. */
  function portal(node) { return window.ReactDOM && window.ReactDOM.createPortal ? window.ReactDOM.createPortal(node, document.body) : node; }
  function EngineChip() {
    var o = useState(false), open = o[0], setOpen = o[1];
    var d = useState(null), info = d[0], setInfo = d[1];
    var p = useState(null), pick = p[0], setPick = p[1];              // the row waiting for a yes: {kind, provider, id, label, providerLabel}
    var u = useState(60), mins = u[0], setMins = u[1];
    var c = useState(false), sure = c[0], setSure = c[1];
    var b = useState(false), busy = b[0], setBusy = b[1];
    var e = useState(""), err = e[0], setErr = e[1];
    var q = useState(null), pos = q[0], setPos = q[1];
    var x_ = useState({}), expanded = x_[0], setExpanded = x_[1];      // providers whose full list is shown
    var f_ = useState(""), find = f_[0], setFind = f_[1];              // search text for the paid models
    var chipRef = SDK.hooks.useRef(null), popRef = SDK.hooks.useRef(null);
    var loading = !!(info && info.local && info.local.job && info.local.job.state === "starting");
    function load() { return SDK.fetchJSON(MODELS).then(setInfo).catch(function () { /* optional */ }); }
    useEffect(function () { load(); var iv = setInterval(load, loading ? 4000 : 30000); return function () { clearInterval(iv); }; }, [loading]);
    function place() {
      var r = chipRef.current && chipRef.current.getBoundingClientRect();
      if (!r) return;
      var w = Math.min(420, window.innerWidth - 24), below = window.innerHeight - r.bottom - 12, above = r.top - 12, up = below < 380 && above > below;
      setPos({ left: Math.max(12, Math.min(r.left, window.innerWidth - w - 12)), width: w, top: up ? null : r.bottom + 8,
               bottom: up ? window.innerHeight - r.top + 8 : null, maxHeight: Math.max(220, (up ? above : below) - 8) });
    }
    useEffect(function () {
      if (!open) return undefined;
      place();
      function away(ev) { if (popRef.current && !popRef.current.contains(ev.target) && chipRef.current && !chipRef.current.contains(ev.target)) setOpen(false); }
      function key(ev) { if (ev.key === "Escape") { setOpen(false); if (chipRef.current) chipRef.current.focus(); } }
      document.addEventListener("mousedown", away); document.addEventListener("keydown", key);
      window.addEventListener("resize", place); window.addEventListener("scroll", place, true);
      return function () { document.removeEventListener("mousedown", away); document.removeEventListener("keydown", key); window.removeEventListener("resize", place); window.removeEventListener("scroll", place, true); };
    }, [open]);
    if (!info) return null;
    var cur = info.current || {}, local = info.local || { models: [] }, cloud = info.cloud || [], job = local.job;
    var jobName = job ? ((local.models.filter(function (m) { return m.id === job.id; })[0] || {}).label || job.id) : "";

    function choose(body) {
      setBusy(true); setErr("");
      SDK.fetchJSON(MODELS, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })
        .then(function (r) { setInfo(r); setPick(null); setSure(false); })
        .catch(function (x) { setErr(errText(x, "Could not switch.")); })
        .then(function () { setBusy(false); });
    }
    function isCurrent(kind, provider, id) { return cur.kind === kind && cur.id === id && (kind === "cloud" ? cur.provider === provider : (cur.provider || "") === (provider || "")); }
    function select(kind, provider, m) {
      setErr("");
      if (isCurrent(kind, provider, m.id)) { setPick(null); return; }
      if (kind === "local" && (local.source !== "host" || m.id === local.active)) { choose({ kind: "local", provider: provider, id: m.id }); return; }
      setSure(false); setPick({ kind: kind, provider: provider, id: m.id, label: m.label, providerLabel: m.providerLabel });
    }
    function row(kind, provider, m, extra) {
      var on = isCurrent(kind, provider, m.id), picked = !!pick && pick.kind === kind && pick.provider === provider && pick.id === m.id;
      var isLoading = kind === "local" && loading && job.id === m.id;
      return h("div", { key: kind + ":" + provider + ":" + m.id, className: "hm-mp-item" + (on ? " hm-mp-on" : "") + (picked ? " hm-mp-picked" : "") },
        h("button", { type: "button", className: "hm-mp-row", "aria-pressed": on ? "true" : "false", disabled: busy || (loading && kind === "local"), onClick: function () { select(kind, provider, m); } },
          h("span", { className: "hm-mp-mark", "aria-hidden": "true" }),
          h("span", { className: "hm-mp-name" }, m.label),
          isLoading ? h("span", { className: "hm-mp-tag hm-mp-wait" }, "loading…") : on ? h("span", { className: "hm-mp-tag" }, "in use") : m.group === "profile" ? h("span", { className: "hm-mp-tag hm-mp-soft" }, "tuned") : null),
        picked ? extra : null);
    }
    var hostConfirm = pick && pick.kind === "local" ? h("div", { className: "hm-mp-confirm" },
      h("div", { className: "hm-fine" }, "Loading takes a few minutes and changes the model for everyone on this server. Chats wait until it is ready, and voice may be unavailable while it loads. If it fails to start, the previous model comes back."),
      h("div", { className: "hm-eng-row" },
        h("button", { type: "button", className: "hm-btn", disabled: busy, onClick: function () { choose({ kind: "local", provider: "", id: pick.id }); } }, busy ? "Starting…" : "Load " + pick.label),
        h("button", { type: "button", className: "hm-btn hm-btn-ghost", onClick: function () { setPick(null); setErr(""); } }, "Cancel")),
      err ? h("div", { className: "hm-err", role: "alert" }, err) : null) : null;
    var cloudConfirm = pick && pick.kind === "cloud" ? h("div", { className: "hm-mp-confirm" },
      h("div", { className: "hm-fine" }, "Everything in your chats, including anything it reads for you, is sent to " + pick.providerLabel + " and costs money per use."),
      h("label", { className: "hm-mp-field" }, "For how long", h("select", { className: "hm-select", value: mins, onChange: function (ev) { setMins(parseInt(ev.target.value, 10)); } }, DURATIONS.map(function (x) { return h("option", { key: x[0], value: x[0] }, x[1]); }))),
      h("label", { className: "hm-check-row" }, h("input", { type: "checkbox", checked: sure, onChange: function (ev) { setSure(ev.target.checked); } }), " I understand: it is sent to " + pick.providerLabel + " and costs money"),
      h("div", { className: "hm-eng-row" },
        h("button", { type: "button", className: "hm-btn", disabled: busy || !sure, onClick: function () { choose({ kind: "cloud", provider: pick.provider, id: pick.id, minutes: mins, confirm: true }); } }, "Use " + short(pick.label)),
        h("button", { type: "button", className: "hm-btn hm-btn-ghost", onClick: function () { setPick(null); setErr(""); } }, "Cancel")),
      err ? h("div", { className: "hm-err", role: "alert" }, err) : null) : null;

    var total = cloud.reduce(function (n, prov) { return n + prov.models.length; }, 0), many = total > 12;
    var localRows = local.source === "host" ? local.models.map(function (m) { return row("local", "", m, hostConfirm); })
      : [row("local", "", { id: "", label: "Server default" }, null)].concat(local.models.map(function (m) { return row("local", m.provider, m, null); }));
    var chipText = loading && cur.kind === "local" ? "⟳ Loading " + jobName + "…" : cur.kind === "cloud" ? "☁ " + short(cur.label || cur.id) + " · " + leftText(cur.seconds_left) : (cur.label || "Server default");

    return h("span", { className: "hm-eng-wrap" },
      h("button", { type: "button", ref: chipRef, className: "hm-eng-chip" + (cur.kind === "cloud" ? " hm-eng-cloud" : "") + (loading && cur.kind === "local" ? " hm-eng-loading" : ""), title: loading && job.note ? job.note : "Choose the chat model",
        "aria-haspopup": "dialog", "aria-expanded": open ? "true" : "false", onClick: function () { if (!open) load(); setOpen(!open); setPick(null); setErr(""); } },
        chipText, h("span", { className: "hm-eng-caret" }, "▾")),
      open && pos ? portal(h("div", { ref: popRef, className: "hm-mp", role: "dialog", "aria-label": "Chat model",
        style: { left: pos.left + "px", width: pos.width + "px", top: pos.top != null ? pos.top + "px" : "auto", bottom: pos.bottom != null ? pos.bottom + "px" : "auto", maxHeight: pos.maxHeight + "px" } },
        h("div", { className: "hm-mp-head" }, h("div", { className: "hm-eng-title" }, "Chat model"), h("button", { type: "button", className: "hm-x", "aria-label": "Close", onClick: function () { setOpen(false); } }, "×")),
        loading ? h("div", { className: "hm-mp-note", role: "status" }, "Loading " + jobName + " on the server. This takes a few minutes; chats wait until it is ready." + (job.note ? " " + job.note : "")) : null,
        job && job.state === "failed" ? h("div", { className: "hm-err", role: "alert" }, "The last model switch failed" + (job.error ? ": " + job.error : ".")) : null,
        h("div", { className: "hm-mp-sec" }, h("span", null, "On this server"), h("span", { className: "hm-mp-sub" }, "free · private")),
        h("div", { className: "hm-mp-list" }, localRows.length ? localRows : h("div", { className: "hm-fine" }, "No models found on this server.")),
        h("div", { className: "hm-mp-sec" }, h("span", null, "Paid · in the cloud"), h("span", { className: "hm-mp-sub" }, "costs per use")),
        many ? h("input", { type: "search", className: "hm-input hm-mp-find", placeholder: "Search " + total + " paid models", "aria-label": "Search paid models", value: find, onChange: function (ev) { setFind(ev.target.value); } }) : null,
        cloud.length ? cloud.map(function (prov) {
          var needle = find.trim().toLowerCase(), all = prov.models, shown;
          if (needle) shown = all.filter(function (m) { return (m.id + " " + m.label).toLowerCase().indexOf(needle) >= 0; });
          else if (expanded[prov.id] || all.length <= SHORT) shown = all;
          else {
            var keep = (prov.featured && prov.featured.length ? prov.featured : all.slice(0, SHORT).map(function (m) { return m.id; }));
            shown = all.filter(function (m) { return keep.indexOf(m.id) >= 0 || isCurrent("cloud", prov.id, m.id) || (pick && pick.kind === "cloud" && pick.provider === prov.id && pick.id === m.id); });
          }
          if (needle && !shown.length) return null;
          return h("div", { key: prov.id, className: "hm-mp-list", role: "group", "aria-label": prov.label },
            cloud.length > 1 ? h("div", { className: "hm-mp-prov" }, prov.label) : null,
            shown.map(function (m) { return row("cloud", prov.id, { id: m.id, label: m.label, providerLabel: prov.label }, cloudConfirm); }),
            !needle && all.length > SHORT ? h("button", { type: "button", className: "hm-mp-more", onClick: function () { var n = Object.assign({}, expanded); n[prov.id] = !n[prov.id]; setExpanded(n); } },
              expanded[prov.id] ? "Show fewer" : "Show all " + all.length + " " + prov.label + " models") : null);
        }) : h("div", { className: "hm-fine" }, "No paid provider is connected. Connect one in Settings to use it here."),
        err && !pick ? h("div", { className: "hm-err", role: "alert" }, err) : null,
        h("div", { className: "hm-fine hm-mp-foot" }, "Applies to your chats in this app (Chat and the Ask box). Scheduled jobs keep the server's default model."))) : null);
  }

  function Ticker(props) {
    var items = (props.radar && props.radar.items) || [];
    if (!items.length) return null;
    var row = items.concat(items);
    return h("div", { className: "hm-ticker", role: "region", "aria-label": "Radar headlines" },
      h("div", { className: "hm-ticker-track" }, row.map(function (it, i) {
        return h("span", { key: i, className: "hm-ticker-item", "aria-hidden": i >= items.length ? "true" : null },
          h("span", { className: "hm-ticker-n" }, it.rank), it.url ? h("a", { href: it.url, target: "_blank", rel: "noopener noreferrer" }, it.title) : it.title, it.tag ? h("span", { className: "hm-tag" }, it.tag) : null);
      })));
  }

  function Launchers(props) {
    var cfg = UI.config(), have = {};
    (cfg.pages || []).forEach(function (p) { have[p.id] = p; });
    var all = [["chat", "Chat with " + props.name, "A full conversation", "◈"], ["workflows", "Workflows", "Scheduled jobs and runs", "◷"], ["memory", "Memory", "Notes and what " + props.name + " remembers", "✦"], ["avatar", "Avatar", "How " + props.name + " looks", "☺"]];
    var list = all.filter(function (x) { return have[x[0]]; });
    if (!list.length) return null;
    return h("div", { className: "hm-launch" }, list.map(function (x) {
      return h("a", { key: x[0], href: have[x[0]].path, className: "hm-launch-card" },
        h("span", { className: "hm-launch-icon", "aria-hidden": "true" }, x[3]), h("span", { className: "hm-launch-label" }, x[1]), h("span", { className: "hm-fine" }, x[2]));
    }));
  }

  window.__HOME_EXTRAS__ = { ApprovalsLink: ApprovalsLink, EngineChip: EngineChip, Ticker: Ticker, Launchers: Launchers };
})();
