/* The Market's Skills tab (app/market_skills.py): Hermes's official skill catalog by category, featured skills from its index, a search
   of every skill hub Hermes knows, each skill's own page (its SKILL.md and files, read before installing), and the skills on this server.
   Everyone signed in may browse. Owners scan and install skills, turn them on and off, update them all and remove hub skills; Hermes
   runs installs and updates as background jobs, followed here until they finish. */
(function () {
  "use strict";
  var SDK = window.__HERMES_PLUGIN_SDK__, UI = window.__APP_UI__;
  if (!SDK || !UI) return;
  var h = UI.h, useState = SDK.hooks.useState, useEffect = SDK.hooks.useEffect, useRef = SDK.hooks.useRef;
  var fetchJSON = SDK.fetchJSON;
  var API = "/api/plugins/atrium-market";
  var enc = encodeURIComponent;
  var TRUST = { builtin: ["Official", "official", "Made by Nous Research and shipped with Hermes."],
                trusted: ["Trusted", "verified", "From a source Hermes trusts."],
                community: ["Community", "community", "Not reviewed by Nous Research. Hermes scans it before installing."] };
  var ORIGIN = { hub: "From a hub", bundled: "Comes with Hermes", external: "From a shared folder", agent: "Made here" };
  var PAGE = 30, POLL = 1500, POLL_LIMIT = 400;

  function errText(e) {
    var m = String((e && e.message) || e || "Something went wrong."), i = m.indexOf("{");
    if (i >= 0) { try { var j = JSON.parse(m.slice(i)); if (j && typeof j.detail === "string") return j.detail; } catch (x) { /* plain */ } }
    return m.replace(/^\d+:\s*/, "").slice(0, 200);
  }
  function canManage() { return (window.__APP_CONFIG__ || {}).settingsAdmin === true; }
  function send(method, url, body) {
    var o = { method: method };
    if (body !== undefined) { o.headers = { "Content-Type": "application/json" }; o.body = JSON.stringify(body); }
    return fetchJSON(url, o);
  }
  function repoUrl(repo) { return /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo || "") ? "https://github.com/" + repo : ""; }

  function Trust(props) {
    var t = TRUST[props.trust] || TRUST.community;
    return h("span", { className: "mk-badge mk-tier-" + t[1], title: t[2] }, t[0]);
  }

  function SkillCard(props) {
    var s = props.skill;
    return h("button", { type: "button", className: "mk-card", onClick: function () { props.open(s.identifier); }, "aria-label": s.name + ", " + (TRUST[s.trust] || TRUST.community)[0] },
      h("div", { className: "mk-card-body" },
        h("div", { className: "mk-card-top" }, h("span", { className: "mk-card-title" }, s.name), h(Trust, { trust: s.trust })),
        h("div", { className: "mk-card-desc" }, s.description || "No description."),
        h("div", { className: "mk-card-foot" }, h("span", { className: "mk-muted" }, props.label(s.category)),
          s.installed ? h("span", { className: "mk-pill mk-pill-on" }, "Installed") : h("span", { className: "mk-muted" }, "Not installed"))));
  }

  function Grid(props) {
    return h("div", { className: "mk-grid" }, props.items.map(function (s) { return h(SkillCard, { key: s.identifier, skill: s, open: props.open, label: props.label }); }));
  }

  /* a background job in Hermes (install, remove, update all), followed until it ends */
  function useJob(done) {
    var s_ = useState(null), st = s_[0], set = s_[1];
    var live = useRef(true);
    useEffect(function () { live.current = true; return function () { live.current = false; }; }, []);
    function follow(name, n) {
      if (!live.current) return;
      fetchJSON(API + "/skills/job/" + enc(name)).then(function (r) {
        if (!live.current) return;
        if (r.running && n < POLL_LIMIT) { set({ running: true, lines: r.lines }); setTimeout(function () { follow(name, n + 1); }, POLL); return; }
        var ok = !r.running && r.exit_code === 0;
        set({ running: false, ok: ok, lines: r.lines, slow: r.running });
        if (done) done(ok);
      }, function (e) { if (live.current) set({ running: false, ok: false, lines: [errText(e)] }); });
    }
    function start(promise) {
      set({ running: true, lines: [] });
      return promise.then(function (r) { follow(r.job, 0); }, function (e) { set({ running: false, ok: false, lines: [errText(e)] }); });
    }
    return [st, start];
  }

  function JobLog(props) {
    var j = props.job;
    if (!j) return null;
    return h("div", { className: "mk-review" },
      j.running ? h("div", { className: "mk-muted", role: "status" }, props.running) : j.slow ? h("div", { className: "mk-warn", role: "status" }, "Still running in Hermes. Look again in a few minutes.")
        : h("div", { className: j.ok ? "mk-ok" : "mk-error", role: j.ok ? "status" : "alert" }, j.ok ? props.ok : props.failed),
      j.lines && j.lines.length ? h("pre", { className: "mk-log" }, j.lines.join("\n")) : null);
  }

  /* ---------- one skill's page ---------- */

  function Install(props) {
    var s = props.skill;
    var c_ = useState({ step: "idle" }), st = c_[0], set = c_[1];
    var j = useJob(function (ok) { if (ok) props.changed(); });
    function scan() {
      set({ step: "scanning" });
      send("POST", API + "/skills/scan", { identifier: s.identifier }).then(function (r) { set({ step: "review", scan: r }); }, function (e) { set({ step: "error", error: errText(e) }); });
    }
    function install() { set({ step: "installing", scan: st.scan }); j[1](send("POST", API + "/skills/install", { identifier: s.identifier })); }
    if (st.step === "idle") return h("div", { className: "mk-manage" }, h("button", { type: "button", className: "mk-btn mk-btn-primary", onClick: scan }, "Install"));
    var r = st.scan;
    return h("div", { className: "mk-manage mk-install", role: "region", "aria-label": "Install " + s.name },
      h("ol", { className: "mk-steps" }, [["scanning", "Security scan"], ["review", "Review"], ["installing", "Install"]].map(function (x, i) {
        var at = ["scanning", "review", "installing"].indexOf(st.step);
        return h("li", { key: x[0], className: "mk-step" + (i < at ? " mk-step-done" : i === at ? " mk-step-now" : "") }, x[1]);
      })),
      st.step === "scanning" ? h("div", { className: "mk-muted", role: "status" }, "Hermes is scanning the skill in quarantine. Nothing is installed yet.") : null,
      st.step === "review" ? h("div", { className: "mk-review" },
        h("div", { className: r.policy === "allow" ? "mk-ok" : r.policy === "ask" ? "mk-warn" : "mk-error" },
          r.policy === "allow" ? "The scan found nothing that stops this install." : r.policy === "ask" ? "The scan asks for care: " + (r.reason || r.summary) : "Hermes will not install this skill: " + (r.reason || r.summary)),
        r.findings.length ? h("ul", { className: "mk-changes" }, r.findings.map(function (f, i) { return h("li", { key: i }, [f.severity, f.file && f.file + (f.line ? ":" + f.line : ""), f.description].filter(Boolean).join(" · ")); })) : null,
        s.trust === "community" ? h("div", { className: "mk-warn" }, "A community skill: Nous Research has not reviewed it. Your agent will follow its instructions, so install it only if you trust where it comes from.") : null,
        h("div", { className: "mk-actions" },
          r.policy !== "block" ? h("button", { type: "button", className: "mk-btn " + (r.policy === "ask" ? "mk-btn-danger" : "mk-btn-primary"), onClick: install }, r.policy === "ask" ? "Install anyway" : "Install " + s.name) : null,
          h("button", { type: "button", className: "mk-btn", onClick: function () { set({ step: "idle" }); } }, "Cancel"))) : null,
      st.step === "installing" ? h(JobLog, { job: j[0], running: "Installing. Hermes fetches the skill, scans it again and puts it in place.", ok: "Installed. Your agent can use it from its next conversation.", failed: "The install did not finish." }) : null,
      st.step === "error" ? h("div", { className: "mk-review" }, h("div", { className: "mk-error", role: "alert" }, st.error),
        h("div", { className: "mk-actions" }, h("button", { type: "button", className: "mk-btn", onClick: scan }, "Try again"))) : null);
  }

  function SkillPage(props) {
    var s_ = useState({ status: "loading" }), st = s_[0], set = s_[1];
    useEffect(function () {
      var gone = false;
      set({ status: "loading" });
      fetchJSON(API + "/skills/item?identifier=" + enc(props.identifier)).then(function (r) { if (!gone) set({ status: "ok", skill: r }); },
        function (e) { if (!gone) set({ status: "error", error: errText(e) }); });
      return function () { gone = true; };
    }, [props.identifier]);
    var back = h("button", { type: "button", className: "mk-back", onClick: props.back }, "← Skills");
    if (st.status === "loading") return h("div", { className: "mk-detail" }, back, h("div", { className: "mk-muted" }, "Reading the skill…"));
    if (st.status === "error") return h("div", { className: "mk-detail" }, back, h("div", { className: "mk-error", role: "alert" }, st.error));
    var s = st.skill, MD = window.AtriumMarkdown, link = repoUrl(s.repo);
    return h("div", { className: "mk-detail" }, back,
      h("div", { className: "mk-detail-head mk-detail-head-plain" },
        h("div", { className: "mk-detail-title" },
          h("h1", { className: "mk-h1" }, s.name),
          h("div", { className: "mk-detail-by" }, h(Trust, { trust: s.trust }), h("span", null, [props.label(s.category), s.source].filter(Boolean).join(" · ")),
            s.installed ? h("span", { className: "mk-pill mk-pill-on" }, "Installed") : null),
          h("p", { className: "mk-detail-desc" }, s.description),
          link ? h("div", { className: "mk-actions" }, h("a", { className: "mk-btn", href: link, target: "_blank", rel: "noopener noreferrer" }, "Source")) : null,
          s.installed ? h("div", { className: "mk-note" }, "On this server. Turn it on or off under Installed.")
            : canManage() ? h(Install, { skill: s, changed: props.changed })
            : h("div", { className: "mk-note" }, "Only an owner can install skills. Ask one if you would like this."))),
      h("div", { className: "mk-detail-body" },
        h("div", { className: "mk-detail-main" },
          s.skill_md ? h("div", { className: "mk-readme atc-md" }, MD ? MD.render(s.skill_md) : h("pre", null, s.skill_md)) : h("div", { className: "mk-muted" }, "This skill has no SKILL.md to show.")),
        h("aside", { className: "mk-detail-side" },
          s.tags.length ? h("div", null, h("div", { className: "mk-caps-h" }, "Tags"), h("div", { className: "mk-chips" }, s.tags.map(function (t) { return h("span", { key: t, className: "mk-chip" }, t); }))) : null,
          s.files.length ? h("div", null, h("div", { className: "mk-caps-h" }, "Files (" + s.files.length + ")"),
            h("ul", { className: "mk-files" }, s.files.slice(0, 40).map(function (f) { return h("li", { key: f }, f); }))) : null)));
  }

  /* ---------- the skills on this server ---------- */

  function Installed(props) {
    var s_ = useState(null), data = s_[0], set = s_[1];
    var e_ = useState(""), err = e_[0], setErr = e_[1];
    var c_ = useState(""), confirm = c_[0], setConfirm = c_[1];
    var b_ = useState(""), busy = b_[0], setBusy = b_[1];
    var version = useState(0);
    function load() {
      return fetchJSON(API + "/skills/installed").then(function (r) { set(r); setErr(""); }, function (e) { setErr(errText(e)); });
    }
    var j = useJob(function () { version[1](function (n) { return n + 1; }); load(); if (props.changed) props.changed(); });
    useEffect(function () { load(); }, []);
    var manage = canManage(), pending = !!busy || !!(j[0] && j[0].running);
    function toggle(sk, lock) {
      setBusy(sk.name);
      var body = lock ? { name: sk.name, locked: !sk.locked } : { name: sk.name, enabled: !sk.enabled };
      send("PUT", API + (lock ? "/skills/lock" : "/skills/enabled"), body).then(load, function (e) { setErr(errText(e)); }).then(function () { setBusy(""); });
    }
    function remove(name) { setConfirm(""); j[1](send("POST", API + "/skills/uninstall", { name: name })); }
    function list(rows, open) {
      return h("div", { className: "mk-list", "aria-label": "Skills" }, rows.map(function (sk) {
        var remote = typeof sk.enabled === "boolean";
        var label = props.label || function (id) { return id || "General"; };
        return h("div", { key: sk.id || sk.name, className: "mk-row mk-row-static" },
          h("div", { className: "mk-row-main" },
            h("div", { className: "mk-row-title" }, sk.name, sk.update ? h("span", { className: "mk-pill mk-pill-update" }, "Update available") : null),
            h("div", { className: "mk-row-desc" }, sk.description || "No description."),
            h("div", { className: "mk-muted" }, [ORIGIN[sk.origin] || "Local file", label(sk.category), remote ? sk.used + (sk.used === 1 ? " use" : " uses") : "", sk.locked ? "Locked against agent edits" : ""].filter(Boolean).join(" · "))),
          h("div", { className: "mk-row-end" },
            open && sk.id ? h("button", { type: "button", className: "mk-btn", onClick: function () { open(sk); }, "aria-label": (sk.writable ? "Edit " : "View ") + sk.name }, sk.writable ? "Edit" : "View") : null,
            manage && remote ? h("button", { type: "button", className: "mk-btn", disabled: pending, "aria-pressed": sk.locked,
              title: "Lock prevents the agent from editing this skill. Owners can still edit it.", onClick: function () { toggle(sk, true); } }, sk.locked ? "Unlock" : "Lock") : null,
            !remote ? null : manage ? h("button", { type: "button", role: "switch", "aria-checked": sk.enabled ? "true" : "false", "aria-label": "Turn " + sk.name + (sk.enabled ? " off" : " on"),
              disabled: pending, className: "mk-switch" + (sk.enabled ? " mk-switch-on" : ""), onClick: function () { toggle(sk, false); } }, h("span", null))
              : h("span", { className: "mk-muted" }, sk.enabled ? "On" : "Off"),
            manage && sk.origin === "hub" ? (confirm === sk.name
              ? [h("button", { key: "y", type: "button", className: "mk-btn mk-btn-danger", disabled: pending, onClick: function () { remove(sk.name); } }, "Remove"),
                 h("button", { key: "n", type: "button", className: "mk-btn", onClick: function () { setConfirm(""); } }, "Keep")]
              : h("button", { type: "button", className: "mk-btn", disabled: pending, onClick: function () { setConfirm(sk.name); } }, "Uninstall")) : null));
      }));
    }
    var rows = data ? data.skills : [];
    var update = data && data.updates ? h("button", { type: "button", className: "mk-btn mk-btn-primary", disabled: pending,
      onClick: function () { j[1](send("POST", API + "/skills/update-all")); } }, "Update skills (" + data.updates + ")") : null;
    return h("div", { className: "mk-results" },
      !data && !err ? h("div", { className: "mk-muted" }, "Loading installed skills…") : null,
      data && data.checked === false ? h("div", { className: "mk-warn" }, "Could not check for skill updates.") : null,
      h(JobLog, { job: j[0], running: "Working in Hermes…", ok: "Done.", failed: "It did not finish." }),
      err ? h("div", { className: "mk-error", role: "alert" }, err) : null,
      manage ? h(window.AtriumSkillEditor, { rows: rows, actions: update, version: version[0], list: list, changed: load })
        : h("div", null, h("div", { className: "mk-note" }, "Only an owner can turn skills on or off and add or remove them."), list(rows)));
  }

  /* ---------- the tab ---------- */

  function Tab(props) {
    var d_ = useState(null), disc = d_[0], setDisc = d_[1];
    var e_ = useState(""), err = e_[0], setErr = e_[1];
    var q_ = useState(""), q = q_[0], setQ = q_[1];
    var c_ = useState(""), cat = c_[0], setCat = c_[1];
    var h_ = useState(false), hubs = h_[0], setHubs = h_[1];
    var v_ = useState("browse"), view = v_[0], setView = v_[1];
    var r_ = useState(null), res = r_[0], setRes = r_[1];
    var b_ = useState(false), busy = b_[0], setBusy = b_[1];
    var seq = useRef(0);
    function refresh() { fetchJSON(API + "/skills/discover").then(function (r) { setDisc(r); setErr(""); }, function (e) { setErr(errText(e)); }); }
    useEffect(refresh, []);
    var filtering = !!(q.trim() || cat);
    function query(offset) {
      var p = ["limit=" + PAGE, "offset=" + offset, "source=" + (hubs ? "hub" : "official")];
      if (q.trim()) p.push("q=" + enc(q.trim()));
      if (cat && !hubs) p.push("category=" + enc(cat));
      return API + "/skills?" + p.join("&");
    }
    useEffect(function () {
      if (!filtering || (hubs && q.trim().length < 2)) { setRes(null); return undefined; }
      var n = ++seq.current;
      var t = setTimeout(function () {
        setBusy(true);
        fetchJSON(query(0)).then(function (r) { if (n === seq.current) { setRes(r); setErr(""); } }, function (e) { if (n === seq.current) { setRes({ total: 0, items: [] }); setErr(errText(e)); } })
          .then(function () { if (n === seq.current) setBusy(false); });
      }, q ? (hubs ? 600 : 250) : 0);
      return function () { clearTimeout(t); };
    }, [q, cat, hubs, disc]);
    function more() {
      var n = seq.current;
      setBusy(true);
      fetchJSON(query(res.items.length)).then(function (r) { if (n === seq.current) setRes({ total: r.total, items: res.items.concat(r.items) }); }, function (e) { setErr(errText(e)); })
        .then(function () { setBusy(false); });
    }
    var cats = disc ? disc.categories : [];
    function label(id) { var c = cats.filter(function (x) { return x.id === id; })[0]; return c ? c.label : (id || "General").replace(/-/g, " ").replace(/^./, function (x) { return x.toUpperCase(); }); }
    if (props.opened) return h(SkillPage, { identifier: props.opened, back: props.back, label: label, changed: refresh });

    var bar = h("div", { className: "mk-bar" },
      h("div", { className: "mk-chipset", role: "group", "aria-label": "Show" },
        [["browse", "Browse"], ["installed", "Installed"]].map(function (x) {
          return h("button", { key: x[0], type: "button", className: "mk-fchip" + (view === x[0] ? " mk-fchip-on" : ""), "aria-pressed": view === x[0] ? "true" : "false", onClick: function () { setView(x[0]); } }, x[1]);
        })),
      view === "browse" ? [
        h("label", { key: "s", className: "mk-search" }, h("span", { "aria-hidden": "true" }, "⌕"),
          h("input", { type: "search", value: q, placeholder: hubs ? "Search every skill hub" : "Search skills", "aria-label": "Search skills", maxLength: 200, onChange: function (e) { setQ(e.target.value); } })),
        h("button", { key: "h", type: "button", className: "mk-fchip" + (hubs ? " mk-fchip-on" : ""), "aria-pressed": hubs ? "true" : "false", title: "Search the other skill hubs Hermes knows, not just its official catalog",
          onClick: function () { setHubs(!hubs); } }, "All hubs"),
        hubs ? null : h("select", { key: "c", className: "mk-select", "aria-label": "Category", value: cat, onChange: function (e) { setCat(e.target.value); } },
          [h("option", { key: "", value: "" }, "All categories")].concat(cats.map(function (c) { return h("option", { key: c.id, value: c.id }, c.label + " (" + c.count + ")"); })))] : null);

    var body;
    if (view === "installed") body = h(Installed, { label: label, changed: refresh });
    else if (err && !disc && !res) body = h("div", { className: "mk-error", role: "alert" }, err);
    else if (hubs && q.trim().length < 2) body = h("div", { className: "mk-muted" }, "Type what you are looking for to search every skill hub Hermes knows.");
    else if (filtering) {
      body = !res ? h("div", { className: "mk-muted" }, hubs ? "Searching the hubs… this can take a few seconds." : "Searching…") : h("div", { className: "mk-results" },
        h("div", { className: "mk-results-head" }, h("span", null, res.total === 1 ? "1 skill" : res.total + " skills"),
          h("button", { type: "button", className: "mk-textbtn", onClick: function () { setQ(""); setCat(""); } }, "Clear filters")),
        err ? h("div", { className: "mk-error", role: "alert" }, err) : null,
        res.items.length ? h(Grid, { items: res.items, open: props.open, label: label }) : err ? null : h("div", { className: "mk-empty" }, "No skill matches. Try other words" + (hubs ? "." : ", or search all hubs.")),
        res.items.length < res.total ? h("button", { type: "button", className: "mk-more", disabled: busy, onClick: more }, busy ? "Loading…" : "Show more") : null);
    } else if (!disc) body = h("div", { className: "mk-muted" }, "Loading the skills…");
    else {
      body = h("div", { className: "mk-discover" },
        disc.featured.length ? h("section", { className: "mk-section" }, h("header", { className: "mk-shelf-head" }, h("div", null, h("h2", { className: "mk-h2" }, "Featured"),
            h("p", { className: "mk-blurb" }, "Popular picks from Hermes's skill index."))),
          h(Grid, { items: disc.featured, open: props.open, label: label })) : null,
        disc.shelves.map(function (sh) {
          return h("section", { key: sh.id, className: "mk-section" },
            h("header", { className: "mk-shelf-head" }, h("div", null, h("h2", { className: "mk-h2" }, sh.label)),
              sh.count > sh.items.length ? h("button", { type: "button", className: "mk-textbtn", onClick: function () { setCat(sh.id); try { window.scrollTo(0, 0); } catch (x) { /* jsdom */ } } }, "See all " + sh.count + " →") : null),
            h(Grid, { items: sh.items, open: props.open, label: label }));
        }));
    }
    return h("div", null, bar, body);
  }

  window.AtriumMarketSkills = { Tab: Tab, Installed: Installed };
})();
