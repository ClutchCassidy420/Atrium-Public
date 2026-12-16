/**
 * Settings > Server: one page, in the order things happen.
 *
 *   check  ->  what is waiting  ->  update (confirm, progress and result right in the row)  ->  recently updated, with Roll back  ->  restart if needed
 *
 * Package updates, container updates, model files, reboot and shutdown all go through the host helper (owners only; shown only when the
 * install has one). Model files and apps (tools the container check cannot see) appear only when the helper offers them
 * (GET /models/updates and /apps/updates answer "supported").
 * Shown inside the Settings page as window.__APP_SUBPAGES__.server. Plain IIFE, no build.
 */
(function () {
  "use strict";

  var SDK = window.__HERMES_PLUGIN_SDK__;
  if (!SDK) return;
  var h = SDK.React.createElement;
  var useState = SDK.hooks.useState;
  var useEffect = SDK.hooks.useEffect;
  var fetchJSON = SDK.fetchJSON;
  var API = "/api/host";
  var expecting = false, downSeen = false, expectingSince = 0;      // after a reboot or shutdown countdown ends: wait until the server has gone away and come back

  function errText(e) {
    var m = String((e && e.message) || e || "");
    var i = m.indexOf("{");
    if (i >= 0) { try { var j = JSON.parse(m.slice(i)); if (j && typeof j.detail === "string") return j.detail; } catch (x) { /* fall through */ } }
    return m.replace(/^\d+:\s*/, "").slice(0, 200) || "Something went wrong.";
  }
  function post(url, body) {
    return fetchJSON(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body || {}) });
  }
  function ago(ts) {
    var s = Math.max(0, Math.round(Date.now() / 1000 - ts));
    if (s < 90) return "just now";
    if (s < 5400) return Math.round(s / 60) + " min ago";
    if (s < 172800) return Math.round(s / 3600) + " h ago";
    return Math.round(s / 86400) + " days ago";
  }
  function uptime(sec) {
    if (sec == null) return "";
    var d = Math.floor(sec / 86400), hrs = Math.floor((sec % 86400) / 3600);
    return d ? d + " d " + hrs + " h" : hrs + " h " + Math.floor((sec % 3600) / 60) + " min";
  }
  function plural(n, w) { return n + " " + w + (n === 1 ? "" : "s"); }
  function gb(n) { return (n / 1e9).toFixed(1) + " GB"; }
  var MODEL_BUSY = { starting: 1, downloading: 1, verifying: 1, installing: 1 };

  function ServerConnections() {
    var K = window.__APP_UI__.kit;
    var [rows, setRows] = useState(null);
    var [error, setError] = useState(false);
    var labels = { connected: "Connected", not_set: "Not set", not_reachable: "Not reachable" };
    function load() {
      setError(false);
      fetchJSON("/api/server-connections").then(function (r) { setRows(r.connections); },
        function () { setError(true); });
    }
    useEffect(load, []);
    return h("section", { className: "ats-card" },
      h("h3", { className: "ats-h" }, "Server connections"),
      h(K.DataTable, { rowKey: "label", rows: rows || [], loading: !rows && !error, onRetry: load,
        error: error ? "Could not check the server connections." : "",
        columns: [{ key: "label", label: "Connection" }, { key: "status", label: "Status",
          render: function (row) { return labels[row.status]; } }] }),
      h(K.Button, { onClick: load }, "Check again"));
  }

  function describe(p) {
    // what is available, and for which part of the group: "nextcloud, cron to 35.0.3; redis to 7.4.12; db to 17.12"
    var groups = {}, order = [], one = (p.services || []).filter(function (s) { return s.update; });
    one.forEach(function (s) {
      var tag = s.newer && s.newer !== "new build" ? s.newer : "";
      var label = s.service === p.project ? p.project : s.service.indexOf(p.project + "-") === 0 ? s.service.slice(p.project.length + 1) : s.service;
      if (!(tag in groups)) { groups[tag] = []; order.push(tag); }
      if (groups[tag].indexOf(label) < 0) groups[tag].push(label);
    });
    if (!order.length) return "";
    if (one.length === 1 && one[0].service === p.project) return (order[0] ? "version " + order[0] : "new build") + " available";
    return order.map(function (t) { return groups[t].join(", ") + (t ? " to " + t : ": new build"); }).join("; ") + " available";
  }

  var RISK = { low: "Low", medium: "Medium", high: "High", care: "Care" };

  function Row(p) {
    var r = p.row, live = p.running, open = p.open;
    return h("div", { className: "sv-row" },
      h("div", { className: "sv-main" }, h("div", { className: "sv-name" }, r.name), h("div", { className: "sv-sub" }, r.sub)),
      h("div", { className: "sv-chips" }, h("span", { className: "sv-chip" }, r.type), r.risk ? h("span", { className: "sv-chip sv-risk-" + r.risk }, RISK[r.risk] || r.risk) : null),
      h("div", { className: "sv-act" }, live ? null : r.button ? h("button", { type: "button", className: "ats-btn" + (r.primary ? " ats-btn-primary" : ""), disabled: p.locked, onClick: p.onOpen }, r.button)
        : r.note ? h("span", { className: "sv-note" }, r.note) : null),
      live ? h("div", { className: "sv-x" }, h("div", { className: "sv-step" }, live), h("div", { className: "sv-bar" }, h("i", null))) : null,
      open && !live ? h("div", { className: "sv-x" },
        h("div", null, open.text),
        open.warn ? h("div", { className: "sv-warn" }, open.warn) : null,
        open.lines && open.lines.length ? h("ul", { className: "sv-lines" }, open.lines.map(function (l) { return h("li", { key: l }, l); })) : null,
        h("div", { className: "sv-btns" },
          h("button", { type: "button", className: "ats-btn" + (open.danger ? " ats-btn-danger" : " ats-btn-primary"), disabled: p.busy, onClick: p.onGo }, open.go),
          h("button", { type: "button", className: "ats-btn", disabled: p.busy, onClick: p.onCancel }, "Cancel"))) : null);
  }

  function Server() {
    var d_ = useState(null), data = d_[0], setData = d_[1];
    var c_ = useState(null), cdata = c_[0], setCdata = c_[1];
    var md_ = useState(null), mdata = md_[0], setMdata = md_[1];
    var ap_ = useState(null), adata = ap_[0], setAdata = ap_[1];
    var e_ = useState(""), err = e_[0], setErr = e_[1];
    var o_ = useState(""), openKey = o_[0], setOpenKey = o_[1];
    var b_ = useState(false), busy = b_[0], setBusy = b_[1];
    var m_ = useState(""), msg = m_[0], setMsg = m_[1];
    var n_ = useState(0), tick = n_[0], setTick = n_[1];
    var w_ = useState(null), went = w_[0], setWent = w_[1];      // a power action ran out its countdown: waiting for the server to come back

    function load() {
      var a = fetchJSON(API + "/status").then(function (j) {
        setData(j); setErr("");
        if (expecting && j && !j.reachable) downSeen = true;
        if (expecting && downSeen && j && j.reachable) { expecting = false; downSeen = false; setWent(null); setMsg("The server is back."); }
        else if (expecting && !downSeen && j && j.reachable && Date.now() - expectingSince > 60000) { expecting = false; setWent(null); setMsg("The server never went down (is the helper in test mode?)."); }
      }).catch(function (e) { if (expecting) { downSeen = true; return; } setErr(errText(e)); });
      var b = fetchJSON(API + "/containers").then(setCdata).catch(function () { setCdata(function (x) { return x || { off: true }; }); });
      var c = fetchJSON(API + "/models/updates").then(setMdata).catch(function () { setMdata(function (x) { return x || { supported: false }; }); });
      var e = fetchJSON(API + "/apps/updates").then(setAdata).catch(function () { setAdata(function (x) { return x || { supported: false }; }); });
      return Promise.all([a, b, c, e]);
    }
    useEffect(function () { load(); }, []);
    useEffect(function () {      // a notice fades after a few seconds
      if (!msg) return undefined;
      var id = setTimeout(function () { setMsg(""); }, 6000);
      return function () { clearTimeout(id); };
    }, [msg]);
    var mjob = mdata && mdata.supported && mdata.job && MODEL_BUSY[mdata.job.state] ? mdata.job : null;
    var ajob = adata && adata.supported && adata.job && adata.job.state === "running" ? adata.job : null;
    var live = !!((data && ((data.update && data.update.running) || data.scheduled)) || (cdata && (cdata.op || cdata.checking)) || mjob || (mdata && mdata.checking) || ajob || (adata && adata.checking) || went);
    useEffect(function () {
      return window.atriumEvery(function () { load(); setTick(function (n) { return n + 1; }); }, live ? 2500 : 20000);
    }, [live]);
    useEffect(function () {      // a half second beat for the countdown text
      if (!(data && data.scheduled)) return undefined;
      var id = setInterval(function () { setTick(function (n) { return n + 1; }); }, 500);
      return function () { clearInterval(id); };
    }, [!!(data && data.scheduled)]);

    if (!data) return err ? h(window.__APP_UI__.kit.Alert, { tone: "danger" }, err) : h(window.__APP_UI__.kit.Loading, { label: "Loading…" });
    if (!data.enabled) return h("div", { className: "ats-note" }, "Server actions are not set up on this install.");
    if (!data.reachable && !went) return h("div", { className: "ats-err" }, "The host helper is not answering, so server actions are unavailable.");

    var pk = data.packages || { safe: [], care: [] };
    var up = data.update || {};
    var sched = data.scheduled;
    var cd = cdata && !cdata.off ? cdata : null;
    var warnings = [];
    if (data.busy && data.busy.runs) warnings.push("The agent is in the middle of a chat run.");
    if (data.busy && data.busy.cards) warnings.push("A board card is running.");
    if (data.backup_running) warnings.push("A backup is running.");

    /* ---- the rows: what can be updated ---- */
    var rows = [];
    if (pk.safe.length) rows.push({ key: "sys:safe", name: "System packages", sub: plural(pk.safe.length, "small package") + " · no restarts expected", type: "System", risk: "low", button: "Update", primary: true, kind: "action", action: "update_safe", text: "Installs the small system packages that are waiting. No restarts are expected.", go: "Update now", rank: 0 });
    if (pk.care.length) rows.push({ key: "sys:care", name: "Docker, GPU tools and the network tunnel", sub: plural(pk.care.length, "package") + " · can briefly drop containers and remote access", type: "System", risk: "care", button: "Update", primary: false, kind: "action", action: "update_care", text: "Services restart for a moment and remote access can drop. The update runs as its own job on the server, so this page can reconnect and show the result.", go: "Update now", rank: 1 });
    ((cd && cd.projects) || []).forEach(function (p) {
      if (!p.update) return;
      var names = (p.services || []).filter(function (s) { return s.update; }).map(function (s) { return s.service; });
      rows.push({ key: "ct:" + p.project, name: p.project, sub: describe(p), type: "Container", risk: p.tier, button: "Update", primary: false, kind: "container", project: p.project,
        text: "The group is updated together (" + names.join(", ") + "). The current build is kept for " + cd.keep_days + " days, and if the new one is not healthy it rolls back by itself.",
        warn: p.tier === "high" ? "High risk: this update could stop working properly, for example if the new version changes its data files. Your current build is saved and Roll back puts it back, but a rollback restores the program, not its data. If the data matters, back it up first." : "",
        go: "Update now", rank: p.tier === "low" ? 2 : p.tier === "medium" ? 3 : 4 });
    });
    var md = mdata && mdata.supported ? mdata : null;
    var modelById = {};
    ((md && md.models) || []).forEach(function (m) {
      modelById[m.id] = m;
      if (m.state !== "update") return;
      rows.push({ key: "md:" + m.id, name: m.label, sub: "New version" + (m.published ? " published " + m.published : "") + " · " + gb(m.download_bytes) + " to download" + (m.loaded ? " · in use now" : ""),
        type: "Model", risk: m.loaded ? "medium" : "low", button: "Update", primary: false, kind: "model", id: m.id,
        text: "Only the files that changed are downloaded (" + gb(m.download_bytes) + "), and each is checked against the checksum its publisher lists. The current files are kept, so Roll back can put them back." +
          (m.loaded ? " This model is in use: once the files are in place it restarts, and the agent cannot answer for about 3 minutes. If it does not come back healthy, the old files go back by themselves." : " It is not loaded right now, so nothing restarts."),
        go: "Update now", rank: 3 });
    });
    var ad = adata && adata.supported ? adata : null;
    var appById = {};
    function partsText(parts) {
      return (parts || []).filter(function (x) { return !x.note; }).map(function (x) { return x.name + " " + x.have + " → " + x.new; }).join(", ");
    }
    ((ad && ad.apps) || []).forEach(function (a) {
      appById[a.id] = a;
      if (a.state !== "update") return;
      var skipped = (a.parts || []).filter(function (x) { return x.note; });
      rows.push({ key: "ap:" + a.id, name: a.label, sub: partsText(a.parts), type: "App", risk: a.risk, button: "Update", primary: false, kind: "app", id: a.id,
        text: "Installs the newer versions listed above. The current version is kept, so Roll back can put it back, and if the new one does not start properly the old one goes back by itself." +
          (["hermes", "hermes-agent"].indexOf(a.id) >= 0 ? " After success, Hermes checks plugins, applies automatic plugin updates if enabled and scans skill updates before installing them." : "") +
          (skipped.length ? " Not included: " + skipped.map(function (x) { return x.name + " (" + x.note + ")"; }).join(", ") + "." : ""),
        warn: a.risk === "high" ? "High risk: this restarts the web server in front of every site, so every page (this one too) drops for a few seconds. If the sites do not answer afterwards, the old version goes back by itself." : "",
        go: "Update now", rank: a.risk === "low" ? 2 : a.risk === "medium" ? 3 : 4 });
    });
    rows.sort(function (a, b) { return a.rank - b.rank; });

    /* ---- what is running right now (shown inside its row) ---- */
    var liveText = {};
    if (up.running) liveText[(up.progress && up.progress.kind) === "update_care" ? "sys:care" : "sys:safe"] = ((up.progress && up.progress.step) || "working") + (up.progress && up.progress.total ? " (" + plural(up.progress.total, "package") + ")" : "") + ". It runs on the server, so you can leave this page.";
    if (cd && cd.op) liveText["ct:" + cd.op.project] = (cd.op.op === "container_rollback" ? "Rolling back: " : "Updating: ") + cd.op.step + ". It runs on the server, so you can leave this page.";
    if (mjob) {
      var mm = modelById[mjob.id] || {};
      liveText["md:" + mjob.id] = (mjob.op === "rollback" ? "Rolling back: " : "Updating: ") +
        (mjob.state === "downloading" ? "downloading, " + gb(mjob.done_bytes || 0) + " of " + gb(mjob.total_bytes || 0)
          : mjob.state === "verifying" ? "checking the download"
          : mjob.state === "installing" ? "putting the files in place" + (mm.loaded ? " and restarting the model" : "")
          : "starting") + ". It runs on the server, so you can leave this page.";
    }
    if (ajob) liveText["ap:" + ajob.id] = (ajob.op === "rollback" ? "Rolling back: " : "Updating: ") + (ajob.step || "starting") + ". It runs on the server, so you can leave this page.";
    var locked = !!(up.running || sched || (cd && cd.op) || mjob || ajob);

    /* ---- recently updated (with Roll back) ---- */
    var recent = [];
    if (cd) Object.keys(cd.restore_points || {}).forEach(function (proj) {
      recent.push({ key: "rb:" + proj, project: proj, created: cd.restore_points[proj].created });
    });
    recent.sort(function (a, b) { return b.created - a.created; });
    var recentModels = ((md && md.models) || []).filter(function (m) { return m.can_rollback && m.state !== "update"; });
    var recentApps = ((ad && ad.apps) || []).filter(function (a) { return a.can_rollback && a.state !== "update"; });

    /* ---- the panel that opens under a row ---- */
    function openFor(key) {
      if (openKey !== key) return null;
      var row = rows.filter(function (r) { return r.key === key; })[0];
      var notes = warnings.map(function (w) { return "⚠ " + w; });
      if (row) return { text: row.text, warn: row.warn, go: row.go, lines: notes, danger: false };
      if (key.indexOf("mrb:") === 0) {
        var rm = modelById[key.slice(4)] || {};
        return { text: "Puts back the model files you had before the last update (the newer ones are kept, so you can update again)." + (rm.loaded ? " The model is in use, so it restarts and the agent cannot answer for about 3 minutes." : ""), go: "Roll back", lines: [], danger: false };
      }
      if (key.indexOf("arb:") === 0) return { text: "Puts back the version you had before the last update of " + ((appById[key.slice(4)] || {}).label || "this app") + ". If it does not start properly, the current version stays.", go: "Roll back", lines: [], danger: false };
      if (key.indexOf("rb:") === 0) return { text: "Puts back the build you had before the last update and recreates the containers. Your data stays as it is now: if the newer version changed its data files, the program rolls back but the data does not.", go: "Roll back", lines: [], danger: false };
      if (key === "power:reboot") return { text: "Everything stops and then starts again by itself, usually within three minutes. You get " + (data.countdown || 30) + " seconds to cancel.", go: "Reboot", lines: notes, danger: false };
      if (key === "power:shutdown") return { text: "Everything stops and the server stays off until someone presses its power button. You cannot start it again from this app. You get " + (data.countdown || 30) + " seconds to cancel.", go: "Shut down", lines: notes, danger: true };
      return null;
    }
    function go() {
      setBusy(true);
      var key = openKey, p;
      var row = rows.filter(function (r) { return r.key === key; })[0];
      if (row && row.kind === "action") p = post(API + "/action", { action: row.action, force: true });
      else if (row && row.kind === "container") p = post(API + "/containers/update", { project: row.project, force: true });
      else if (row && row.kind === "model") p = post(API + "/models/update", { id: row.id, force: true });
      else if (key.indexOf("mrb:") === 0) p = post(API + "/models/rollback", { id: key.slice(4) });
      else if (row && row.kind === "app") p = post(API + "/apps/update", { id: row.id, force: true });
      else if (key.indexOf("arb:") === 0) p = post(API + "/apps/rollback", { id: key.slice(4) });
      else if (key.indexOf("rb:") === 0) p = post(API + "/containers/rollback", { project: key.slice(3) });
      else p = post(API + "/action", { action: key === "power:reboot" ? "reboot" : "shutdown", force: true });
      p.then(function () { setOpenKey(""); setMsg(key.indexOf("power:") === 0 ? "Scheduled." : "Started."); return load(); })
        .catch(function (e) { setErr(errText(e)); }).then(function () { setBusy(false); });
    }
    function cancelPower() {
      setBusy(true);
      post(API + "/cancel", {}).then(function () { setMsg("Cancelled. Nothing changed."); return load(); })
        .catch(function (e) { setErr(errText(e)); }).then(function () { setBusy(false); });
    }
    function check() {
      setBusy(true);
      var models = md ? post(API + "/models/check", {}).catch(function () { return null; }) : Promise.resolve(null);
      var apps = ad ? post(API + "/apps/check", {}).catch(function () { return null; }) : Promise.resolve(null);
      Promise.all([post(API + "/containers/check", {}), models, apps]).then(function () { setMsg(md || ad ? "Checking for newer images, models and apps…" : "Checking for newer images…"); return load(); })
        .catch(function (e) { setErr(errText(e)); }).then(function () { setBusy(false); });
    }

    var left = sched ? Math.max(0, Math.round(sched.at - Date.now() / 1000)) : 0;
    if (sched && left <= 0 && !went) { expecting = true; downSeen = false; expectingSince = Date.now(); setTimeout(function () { setWent({ action: sched.action }); }, 0); }

    /* ---- header ---- */
    var times = [];
    if (cd && cd.checked_at) times.push("Checked " + ago(cd.checked_at));
    if (data.uptime_seconds != null) times.push("Up for " + uptime(data.uptime_seconds));
    var headLine = rows.length ? plural(rows.length, "update") + " waiting" : "Everything is up to date";

    /* ---- banners ---- */
    var banner = null;
    if (went) banner = h("div", { className: "sv-banner sv-banner-danger" }, h("div", null, h("b", null, went.action === "shutdown" ? "Shutting down." : "Rebooting."), " ", went.action === "shutdown" ? "This page will not be reachable until someone turns the server back on." : "This page reconnects when the server is back, usually within three minutes."));
    else if (sched) banner = h("div", { className: "sv-banner sv-banner-danger" }, h("div", null, h("b", null, (sched.action === "shutdown" ? "Shutting down" : "Rebooting") + " in " + left + " s."), " Requested by " + (sched.user || "an owner") + "."),
      h("button", { type: "button", className: "ats-btn ats-btn-primary", disabled: busy, onClick: cancelPower }, "Cancel"));
    else if (data.reboot_required) banner = h("div", { className: "sv-banner" }, h("div", null, "A restart is needed to finish the system updates."),
      h("button", { type: "button", className: "ats-btn", disabled: locked, onClick: function () { setOpenKey("power:reboot"); } }, "Restart…"));

    /* ---- results of the last run: a line, not a card ---- */
    var results = [];
    var lc = cd && cd.last && Date.now() / 1000 - cd.last.finished < 900 ? cd.last : null;
    var lm = md && md.job && md.job.finished && Date.now() / 1000 - md.job.finished < 900 ? md.job : null;
    if (lm) results.push({ ok: lm.state === "done", text: (lm.op === "rollback" ? "Rolled back " : "Updated ") + ((modelById[lm.id] || {}).label || lm.id) + (lm.state === "done" ? (lm.op === "rollback" ? ": the previous files are back." : ": the new files are in place and checked.") : " did not succeed: " + (lm.error || "see the activity log") + ".") });
    var la = ad && ad.job && ad.job.finished && Date.now() / 1000 - ad.job.finished < 900 ? ad.job : null;
    if (la) results.push({ ok: la.state === "done", text: (la.op === "rollback" ? "Rolled back " : "Updated ") + ((appById[la.id] || {}).label || la.id) + (la.state === "done" ? (la.note ? ": " + la.note + "." : ".") : " did not succeed: " + (la.error || "see the activity log") + ". The previous version is still in place.") });
    if (lc) results.push({ ok: lc.ok, text: (lc.op === "container_rollback" ? "Rolled back " : "Updated ") + lc.project + (lc.ok ? ": " : " did not succeed: ") + lc.note + (lc.auto_rolled_back ? ". The previous build is running again." : "") });
    var lu = up.last && Date.now() / 1000 - up.last.finished < 900 && !up.running ? up.last : null;
    if (lu) results.push({ ok: lu.ok, text: (lu.kind === "update_care" ? "Docker, GPU tools and the network tunnel" : "System packages") + (lu.ok ? ": " + plural((lu.packages || []).length, "package") + " installed" + ((lu.containers_missing || []).length ? ", missing containers: " + lu.containers_missing.join(", ") : ", all " + lu.containers_after + " containers running") + (lu.reboot_required ? ". A restart is needed to finish." : ".") : " failed. See the activity log.") });

    /* ---- the quiet part: up to date, built here, couldn't check ---- */
    var current = [], built = [], unknown = [], manual = [];
    ((cd && cd.projects) || []).forEach(function (p) {
      var kinds = (p.services || []).map(function (s) { return s.kind; });
      if (p.manual) { manual.push(p.project); return; }                                         // updated by hand: never offered here
      if (p.update || recent.some(function (r) { return r.project === p.project; })) return;       // already shown above
      if (kinds.length && kinds.every(function (k) { return k === "built"; })) built.push(p.project);
      else if (p.unknown) unknown.push(p.project);
      else current.push(p.project);
    });

    function modelLines(m) {
      var ok = m.models.filter(function (x) { return x.state === "current"; }).map(function (x) { return x.label; });
      var wait = m.models.filter(function (x) { return x.state === "checking" || x.state === "unknown"; }).map(function (x) { return x.label; });
      var bad = m.models.filter(function (x) { return x.state === "error"; });
      return [ok.length ? h("div", { key: "ok", className: "sv-quiet" }, "Models: " + ok.join(", ") + ". Same files as their publisher's." + (m.checked ? " Checked " + ago(m.checked) + "." : "")) : null,
        wait.length ? h("div", { key: "wait", className: "sv-quiet" }, "Models not compared yet: " + wait.join(", ") + (m.hashing ? ". Reading " + m.hashing + " (the first look at a big file takes a minute or two)." : ". Use Check now.")) : null,
        bad.map(function (x) { return h("div", { key: "bad" + x.id, className: "sv-quiet" }, "Couldn't check " + x.label + ": " + x.note + "."); })];
    }
    function appLines(a) {
      var ok = a.apps.filter(function (x) { return x.state === "current"; }).map(function (x) { return x.label; });
      var wait = a.apps.filter(function (x) { return x.state === "checking" || x.state === "unknown"; }).map(function (x) { return x.label; });
      var bad = a.apps.filter(function (x) { return x.state === "error"; });
      return [ok.length ? h("div", { key: "aok", className: "sv-quiet" }, "Apps: " + ok.join(", ") + ". Newest versions." + (a.checked ? " Checked " + ago(a.checked) + "." : "")) : null,
        wait.length ? h("div", { key: "await", className: "sv-quiet" }, "Apps not checked yet: " + wait.join(", ") + ". Use Check now.") : null,
        bad.map(function (x) { return h("div", { key: "abad" + x.id, className: "sv-quiet" }, "Couldn't check " + x.label + ": " + x.note + "."); })];
    }
    function rowFor(r, extra) {
      return h(Row, { key: r.key, row: r, locked: locked, busy: busy, running: liveText[extra || r.key] || "", open: openFor(r.key),
        onOpen: function () { setOpenKey(r.key); setErr(""); }, onGo: go, onCancel: function () { setOpenKey(""); setErr(""); } });
    }
    var powerOpen = openKey.indexOf("power:") === 0 && !locked ? openFor(openKey) : null;

    return h("div", { className: "sv" },
      h("div", { className: "sv-top" },
        h("div", null, h("div", { className: "sv-head" }, headLine), h("div", { className: "sv-sub" }, times.join(" · "))),
        cd ? h("button", { type: "button", className: "ats-btn", disabled: busy || locked, onClick: check }, cd.checking ? "Checking…" : "Check now") : null),
      banner,
      msg ? h("div", { className: "ats-msg" }, msg) : null,
      err ? h("div", { className: "ats-err" }, err) : null,
      data.dry_run ? h("div", { className: "sv-sub" }, "Test mode: updates are simulated and reboot and shutdown do nothing.") : null,
      results.map(function (x, i) { return h("div", { key: i, className: "sv-result " + (x.ok ? "sv-ok" : "sv-bad") }, (x.ok ? "✓ " : "✗ ") + x.text); }),

      rows.length ? h("div", { className: "sv-sec" }, "What can be updated") : null,
      rows.map(function (r) { return rowFor(r); }),

      recent.length ? h("div", { className: "sv-sec" }, "Updated recently") : null,
      recent.map(function (r) {
        return rowFor({ key: r.key, name: r.project, sub: "Updated " + ago(r.created) + " · the previous build is kept for " + cd.keep_days + " days", type: "Container", risk: "", button: "Roll back" }, "ct:" + r.project);
      }),

      (recentModels.length || recentApps.length) && !recent.length ? h("div", { className: "sv-sec" }, "Updated recently") : null,
      recentApps.map(function (a) {
        return rowFor({ key: "arb:" + a.id, name: a.label, sub: "Updated " + (a.updated ? ago(a.updated) : "recently") + " · the previous version is kept until the next update", type: "App", risk: "", button: "Roll back" }, "ap:" + a.id);
      }),
      recentModels.map(function (m) {
        return rowFor({ key: "mrb:" + m.id, name: m.label, sub: "Model files updated · the previous files are kept until the next update", type: "Model", risk: "", button: "Roll back" }, "md:" + m.id);
      }),

      (current.length || built.length || unknown.length || manual.length || (md && md.models.length) || (ad && ad.apps.length)) ? h("div", { className: "sv-sec" }, "Up to date") : null,
      current.length ? h("div", { className: "sv-quiet" }, current.join(", ") + ". Nothing to do.") : null,
      unknown.length ? h("div", { className: "sv-quiet" }, "Couldn't check right now: " + unknown.join(", ") + ". The registry may be limiting requests; try again later.") : null,
      built.length ? h("div", { className: "sv-quiet" }, "Built on this server, so the container check cannot compare them: " + built.join(", ") + ".") : null,
      manual.length ? h("div", { className: "sv-quiet" }, "Updated by hand, not from this page: " + manual.join(", ") + ".") : null,
      md ? modelLines(md) : null,
      ad ? appLines(ad) : null,

      h("div", { className: "sv-sec" }, "Power"),
      h("div", { className: "sv-power" },
        h("button", { type: "button", className: "ats-btn", disabled: locked, onClick: function () { setOpenKey("power:reboot"); } }, "Reboot"),
        h("button", { type: "button", className: "ats-btn ats-btn-danger", disabled: locked, onClick: function () { setOpenKey("power:shutdown"); } }, "Shut down")),
      powerOpen ? h("div", { className: "sv-x sv-x-block" }, h("div", null, powerOpen.text),
        powerOpen.lines.length ? h("ul", { className: "sv-lines" }, powerOpen.lines.map(function (l) { return h("li", { key: l }, l); })) : null,
        h("div", { className: "sv-btns" },
          h("button", { type: "button", className: "ats-btn" + (powerOpen.danger ? " ats-btn-danger" : " ats-btn-primary"), disabled: busy, onClick: go }, powerOpen.go),
          h("button", { type: "button", className: "ats-btn", disabled: busy, onClick: function () { setOpenKey(""); } }, "Cancel"))) : null,

      (data.log && data.log.length) ? h("details", { className: "sv-log" },
        h("summary", null, "Recent activity"),
        h("ul", null, data.log.map(function (x, i) { return h("li", { key: i }, h("span", { className: "sv-sub" }, ago(x.ts)), " · ", x.user || "?", " · ", x.action, " · ", x.result); }))) : null);
  }

  window.__APP_SUBPAGES__ = Object.assign(window.__APP_SUBPAGES__ || {}, {
    server: function () { return h(SDK.React.Fragment, null, h(ServerConnections), h(Server)); }
  });
})();
