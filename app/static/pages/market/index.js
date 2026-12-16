/* Market: Hermes's plugin catalog, laid out like the Hermes Desktop catalog. A featured slider, the Official and Verified shelves,
   one shelf per category with "See all", search with tier and category filters and a sort, card and list views, and a page for
   each plugin (what it adds, its pinned commit, known issues, screenshots and its readme). Everyone signed in may browse. Owners
   install (check the source at its pin, review, install and scan, then paste the keys it needs), turn plugins on and off, update,
   update all, switch automatic updates and uninstall (app/market_manage.py). The Skills tab is skills.js.
   Talks to the app only through /api/plugins/atrium-market (app/market_backend.py); pictures come through it too. Plain IIFE, no build. */
(function () {
  "use strict";
  var SDK = window.__HERMES_PLUGIN_SDK__, REG = window.__HERMES_PLUGINS__, UI = window.__APP_UI__;
  if (!SDK || !REG || !UI) return;
  var h = UI.h, useState = SDK.hooks.useState, useEffect = SDK.hooks.useEffect, useRef = SDK.hooks.useRef;
  var fetchJSON = SDK.fetchJSON;
  var API = "/api/plugins/atrium-market";
  var enc = encodeURIComponent;
  var VIEW_KEY = "atrium.market.view";
  var TIERS = [
    { id: "official", label: "Official", blurb: "Built and maintained by Nous Research." },
    { id: "verified", label: "Verified", blurb: "From the company behind the integration, checked by Nous Research." },
    { id: "community", label: "Community", blurb: "Made by the community. Read what a plugin does before you install it." }
  ];
  var SORTS = [["stars", "Most stars"], ["newest", "Newest"], ["updated", "Recently updated"], ["name", "Name"]];
  var PAGE = 30;

  function errText(e) {
    var m = String((e && e.message) || e || "Something went wrong."), i = m.indexOf("{");
    if (i >= 0) { try { var j = JSON.parse(m.slice(i)); if (j && typeof j.detail === "string") return j.detail; } catch (x) { /* plain */ } }
    return m.replace(/^\d+:\s*/, "").slice(0, 200);
  }
  function tierOf(id) {
    if (id === "bundled") return { id: id, label: "Bundled", blurb: "Included with Hermes." };
    if (id === "local") return { id: id, label: "Local", blurb: "Installed outside this catalog." };
    return TIERS.filter(function (t) { return t.id === id; })[0] || TIERS[2];
  }
  function stars(n) { return n == null ? "" : n >= 1000 ? (n / 1000).toFixed(n >= 10000 ? 0 : 1).replace(/\.0$/, "") + "k" : String(n); }
  function day(s) { var t = Date.parse(s || ""); return isFinite(t) ? new Date(t).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" }) : ""; }
  function isOwner() { return (window.__APP_CONFIG__ || {}).role === "owner"; }
  function canManage() { return (window.__APP_CONFIG__ || {}).settingsAdmin === true; }      // the people the app lets change installs
  function send(method, url, body) {
    var o = { method: method };
    if (body !== undefined) { o.headers = { "Content-Type": "application/json" }; o.body = JSON.stringify(body); }
    return fetchJSON(url, o);
  }
  function img(name, slot) { return API + "/plugins/image/" + enc(name) + "/" + slot; }
  function readView() { try { return window.localStorage.getItem(VIEW_KEY) === "list" ? "list" : "cards"; } catch (x) { return "cards"; } }
  function hashPart(re) {
    var m = re.exec(window.location.hash || "");
    if (!m) return null;
    try { return decodeURIComponent(m[1]); } catch (x) { return null; }
  }
  function parseHash() { return hashPart(/^#plugin\/(.+)$/); }
  function parseSkill() { return hashPart(/^#skill\/(.+)$/); }
  function tabOf() { return /^#skills?(\/|$)/.test(window.location.hash || "") ? "skills" : "plugins"; }

  /* ---------- small parts ---------- */

  function TierBadge(props) {
    var t = tierOf(props.tier);
    return h("span", { className: "mk-badge mk-tier-" + t.id, title: t.blurb }, t.label);
  }

  function isOff(r) { return ["disabled", "inactive", "not enabled"].indexOf(r.status) >= 0; }

  function Status(props) {
    var r = props.row;
    if (r.update_available) return h("span", { className: "mk-pill mk-pill-update" }, "Update available");
    if (r.installed) return h("span", { className: "mk-pill mk-pill-on" }, isOff(r) ? "Installed · off" : "Installed");
    return null;
  }

  function Art(props) {      // the banner through this server; a plugin without one, or whose picture fails, gets its initial
    var f = useState(false), failed = f[0], setFailed = f[1];
    var r = props.row;
    if (!r.image || failed) return h("div", { className: "mk-art mk-art-none", "aria-hidden": "true" }, h("span", null, (r.title || r.name).charAt(0).toUpperCase()));
    return h("div", { className: "mk-art" }, h("img", { src: img(r.name, "banner"), alt: "", loading: "lazy", onError: function () { setFailed(true); } }));
  }

  function Card(props) {
    var r = props.row;
    return h("button", { type: "button", className: "mk-card", onClick: function () { props.open(r.name); }, "aria-label": r.title + ", " + tierOf(r.tier).label },
      h(Art, { row: r }),
      h("div", { className: "mk-card-body" },
        h("div", { className: "mk-card-top" }, h("span", { className: "mk-card-title" }, r.title), h(TierBadge, { tier: r.tier })),
        r.maintainer ? h("div", { className: "mk-card-by" }, r.maintainer) : null,
        h("div", { className: "mk-card-desc" }, r.description),
        h("div", { className: "mk-card-foot" },
          r.stars != null ? h("span", { className: "mk-stars", title: r.stars + " stars on GitHub" }, "★ " + stars(r.stars)) : null,
          h(Status, { row: r }))));
  }

  function Row(props) {
    var r = props.row;
    return h("button", { type: "button", className: "mk-row", onClick: function () { props.open(r.name); } },
      h("span", { className: "mk-row-main" },
        h("span", { className: "mk-row-title" }, r.title), h(TierBadge, { tier: r.tier }),
        r.maintainer ? h("span", { className: "mk-row-by" }, r.maintainer) : null),
      h("span", { className: "mk-row-desc" }, r.description),
      h("span", { className: "mk-row-end" }, h(Status, { row: r }), r.stars != null ? h("span", { className: "mk-stars" }, "★ " + stars(r.stars)) : null));
  }

  function Items(props) {
    if (props.view === "list") return h("div", { className: "mk-list" }, props.items.map(function (r) { return h(Row, { key: r.name, row: r, open: props.open }); }));
    return h("div", { className: "mk-grid" }, props.items.map(function (r) { return h(Card, { key: r.name, row: r, open: props.open }); }));
  }

  function Featured(props) {
    var s = useState(0), at = s[0], setAt = s[1];
    var slides = props.items;
    useEffect(function () {
      if (slides.length < 2) return undefined;
      var t = setInterval(function () { setAt(function (i) { return (i + 1) % slides.length; }); }, 8000);
      return function () { clearInterval(t); };
    }, [slides.length]);
    if (!slides.length) return null;
    var r = slides[at % slides.length];
    return h("section", { className: "mk-section mk-featured", "aria-label": "Featured" },
      h("button", { type: "button", className: "mk-hero", onClick: function () { props.open(r.name); } },
        h(Art, { row: r, key: r.name }),
        h("div", { className: "mk-hero-text" },
          h("div", { className: "mk-hero-kicker" }, "Featured"),
          h("div", { className: "mk-hero-title" }, r.title),
          h("div", { className: "mk-hero-desc" }, r.description),
          h("div", { className: "mk-hero-meta" }, h(TierBadge, { tier: r.tier }), r.maintainer ? h("span", null, r.maintainer) : null, h(Status, { row: r })))),
      slides.length > 1 ? h("div", { className: "mk-dots", role: "tablist", "aria-label": "Featured plugins" }, slides.map(function (x, i) {
        return h("button", { key: x.name, type: "button", role: "tab", "aria-selected": i === at ? "true" : "false", "aria-label": x.title,
          className: "mk-dot" + (i === at ? " mk-dot-on" : ""), onClick: function () { setAt(i); } });
      })) : null);
  }

  function Shelf(props) {
    return h("section", { className: "mk-section" },
      h("header", { className: "mk-shelf-head" },
        h("div", null, h("h2", { className: "mk-h2" }, props.title), props.blurb ? h("p", { className: "mk-blurb" }, props.blurb) : null),
        props.count > props.items.length && props.onAll ? h("button", { type: "button", className: "mk-textbtn", onClick: props.onAll }, "See all " + props.count + " →") : null),
      h(Items, { items: props.items, view: props.view, open: props.open }));
  }

  /* ---------- installing and managing (owners) ---------- */

  function Keys(props) {        // the keys a plugin needs: saved in Hermes's own key store, never shown again
    var v_ = useState({}), vals = v_[0], setVals = v_[1];
    var m_ = useState({}), msgs = m_[0], setMsgs = m_[1];
    if (!props.keys.length) return null;
    function put(setter, k, v) { setter(function (old) { var o = Object.assign({}, old); o[k] = v; return o; }); }
    function save(k) {
      put(setMsgs, k, "Saving…");
      send("POST", API + "/plugins/item/" + enc(props.name) + "/key", { key: k, value: vals[k] || "" }).then(function () {
        put(setVals, k, ""); put(setMsgs, k, "Saved.");
      }, function (e) { put(setMsgs, k, errText(e)); });
    }
    return h("div", { className: "mk-keys" },
      h("div", { className: "mk-caps-h" }, props.title || "Keys"),
      props.note ? h("div", { className: "mk-muted" }, props.note) : null,
      props.keys.map(function (k) {
        return h("form", { key: k, className: "mk-key", onSubmit: function (e) { e.preventDefault(); if ((vals[k] || "").trim()) save(k); } },
          h("label", { className: "mk-key-name", htmlFor: "mk-key-" + k }, k),
          h("input", { id: "mk-key-" + k, type: "password", autoComplete: "off", className: "mk-input", value: vals[k] || "", placeholder: "Paste the key",
            onChange: function (e) { put(setVals, k, e.target.value); } }),
          h("button", { type: "submit", className: "mk-btn", disabled: !(vals[k] || "").trim() }, "Save"),
          msgs[k] ? h("span", { className: /^Saved/.test(msgs[k]) ? "mk-ok" : msgs[k] === "Saving…" ? "mk-muted" : "mk-error", role: "status" }, msgs[k]) : null);
      }));
  }

  function Install(props) {     // check the source at its pin, then install; then the keys it still needs
    var r = props.item;
    var s_ = useState({ step: "idle" }), st = s_[0], set = s_[1];
    function check() {
      set({ step: "checking" });
      send("POST", API + "/plugins/item/" + enc(r.name) + "/check").then(function (c) {
        set(c.ok ? { step: "review", check: c } : { step: "error", error: c.error || "Hermes could not read this plugin's source." });
      }, function (e) { set({ step: "error", error: errText(e) }); });
    }
    function install() {
      var c = st.check;
      set({ step: "installing", check: c });
      send("POST", API + "/plugins/item/" + enc(r.name) + "/install", { inspected_sha: c.sha }).then(function (done) {
        props.done(done);                        // Manage keeps the result on screen while the page reloads the plugin
      }, function (e) { set({ step: "error", error: errText(e) }); });
    }
    if (st.step === "idle") return h("div", { className: "mk-manage" }, h("button", { type: "button", className: "mk-btn mk-btn-primary", onClick: check }, "Install"));
    var steps = [["checking", "Check the source"], ["review", "Review"], ["installing", "Install and scan"]];
    var at = ["checking", "review", "installing"].indexOf(st.step);
    return h("div", { className: "mk-manage mk-install", role: "region", "aria-label": "Install " + r.title },
      h("ol", { className: "mk-steps" }, steps.map(function (x, i) {
        return h("li", { key: x[0], className: "mk-step" + (i < at ? " mk-step-done" : i === at ? " mk-step-now" : "") }, x[1]);
      })),
      st.step === "checking" ? h("div", { className: "mk-muted" }, "Hermes is reading the plugin at its pinned commit. Nothing is installed or run yet.") : null,
      st.step === "review" ? h("div", { className: "mk-review" },
        h("dl", { className: "mk-meta" },
          h("dt", null, "Commit"), h("dd", null, st.check.sha.slice(0, 12)),
          h("dt", null, "It ships"), h("dd", null, [st.check.agent ? "an agent plugin" : "", st.check.desktop ? "a desktop page" : ""].filter(Boolean).join(" and ") || "nothing Hermes recognises")),
        r.tier === "community" ? h("div", { className: "mk-warn" }, "A community plugin: Nous Research has not reviewed it. It runs with your agent's access, so install it only if you trust its maker.") : null,
        st.check.warnings.map(function (w, i) { return h("div", { key: i, className: "mk-warn" }, w); }),
        r.requires_env.length ? h("div", { className: "mk-muted" }, "It needs " + r.requires_env.join(", ") + ". You can paste them after installing.") : null,
        h("div", { className: "mk-actions" },
          h("button", { type: "button", className: "mk-btn mk-btn-primary", onClick: install }, "Install " + r.title),
          h("button", { type: "button", className: "mk-btn", onClick: function () { set({ step: "idle" }); } }, "Cancel"))) : null,
      st.step === "installing" ? h("div", { className: "mk-muted", role: "status" }, "Installing. Hermes scans the code, installs what it needs and turns it on. This can take a few minutes.") : null,
      st.step === "error" ? h("div", { className: "mk-review" }, h("div", { className: "mk-error", role: "alert" }, st.error),
        h("div", { className: "mk-actions" }, h("button", { type: "button", className: "mk-btn", onClick: check }, "Try again"))) : null);
  }

  function Manage(props) {
    var r = props.item;
    var s_ = useState({}), st = s_[0], set = s_[1];
    var b_ = useState(false), busy = b_[0], setBusy = b_[1];
    var j_ = useState(null), fresh = j_[0], setFresh = j_[1];      // what the install just reported
    var installed = fresh ? h("div", { className: "mk-review" },
      h("div", { className: "mk-ok", role: "status" }, fresh.enabled ? "Installed and turned on." : "Installed."),
      fresh.restart_required ? h("div", { className: "mk-warn" }, "Some of it starts working after Hermes restarts.") : null,
      fresh.warnings.map(function (w, i) { return h("div", { key: i, className: "mk-warn" }, w); }),
      h(Keys, { name: r.name, keys: fresh.missing_env, title: "Keys it still needs", note: "Paste each one so the plugin can work." })) : null;
    if (!r.installed) return fresh ? h("div", { className: "mk-manage" }, installed)
      : h(Install, { item: r, done: function (d) { setFresh(d); props.changed(); } });
    var url = API + "/plugins/item/" + enc(r.name);
    function run(promise, after) {
      setBusy(true); set({});
      return promise.then(function (x) { if (after) after(x); else props.changed(); }, function (e) { set({ error: errText(e) }); }).then(function () { setBusy(false); });
    }
    function toggle(on) { run(send("POST", url + "/enabled", { enabled: on })); }
    function update(extra) {
      run(send("POST", url + "/update", Object.assign({ accept_capabilities: false, force: false }, extra || {})), function (x) {
        if (x.consent_required) set({ consent: x.changes, extra: Object.assign({}, extra || {}, { accept_capabilities: true }) });
        else if (x.scan_blocked) set({ scan: x, extra: Object.assign({}, extra || {}, { force: true }) });
        else { set({ msg: x.unchanged ? "Already up to date." : "Updated." + (x.restart_required ? " Some of it starts working after Hermes restarts." : "") }); props.changed(); }
      });
    }
    function remove() { run(send("DELETE", url), function () { set({ msg: "Removed." }); props.changed(); }); }
    var on = !isOff(r);
    return h("div", { className: "mk-manage" },
      h("div", { className: "mk-manage-row" },
        h("span", { className: "mk-muted" }, on ? "On" : "Off"),
        h("button", { type: "button", role: "switch", "aria-checked": on ? "true" : "false", "aria-label": "Turn " + r.title + (on ? " off" : " on"), disabled: busy,
          className: "mk-switch" + (on ? " mk-switch-on" : ""), onClick: function () { toggle(!on); } }, h("span", null)),
        r.update_available ? h("button", { type: "button", className: "mk-btn mk-btn-primary", disabled: busy, onClick: function () { update(); } }, busy ? "Working…" : "Update") : null,
        st.confirm ? [h("span", { key: "q", className: "mk-muted" }, "Remove it from this server?"),
          h("button", { key: "y", type: "button", className: "mk-btn mk-btn-danger", disabled: busy, onClick: remove }, "Remove"),
          h("button", { key: "n", type: "button", className: "mk-btn", onClick: function () { set({}); } }, "Keep")]
          : h("button", { type: "button", className: "mk-btn", disabled: busy, onClick: function () { set({ confirm: true }); } }, "Uninstall")),
      st.consent ? h("div", { className: "mk-review" },
        h("div", { className: "mk-warn" }, "This update gives the plugin more than it has now. Nothing has changed yet."),
        h("ul", { className: "mk-changes" }, st.consent.map(function (x, i) { return h("li", { key: i }, x); })),
        h("div", { className: "mk-actions" }, h("button", { type: "button", className: "mk-btn mk-btn-primary", disabled: busy, onClick: function () { update(st.extra); } }, "Accept and update"),
          h("button", { type: "button", className: "mk-btn", onClick: function () { set({}); } }, "Not now"))) : null,
      st.scan ? h("div", { className: "mk-review" },
        h("div", { className: st.scan.verdict === "caution" ? "mk-warn" : "mk-error" }, st.scan.verdict === "caution"
          ? "Hermes's security scan asks for care with this update. Nothing has changed yet." : "Hermes's security scan blocked this update. Nothing has changed."),
        h("ul", { className: "mk-changes" }, st.scan.findings.map(function (f, i) { return h("li", { key: i }, [f.severity, f.file && f.file + (f.line ? ":" + f.line : ""), f.description].filter(Boolean).join(" · ")); })),
        st.scan.verdict === "caution" ? h("div", { className: "mk-actions" }, h("button", { type: "button", className: "mk-btn mk-btn-danger", disabled: busy, onClick: function () { update(st.extra); } }, "Update anyway"),
          h("button", { type: "button", className: "mk-btn", onClick: function () { set({}); } }, "Not now")) : null) : null,
      st.msg ? h("div", { className: "mk-ok", role: "status" }, st.msg) : null,
      st.error ? h("div", { className: "mk-error", role: "alert" }, st.error) : null,
      installed || h(Keys, { name: r.name, keys: r.requires_env, title: "Keys", note: "Paste a key to set or replace it. Saved keys are never shown." }));
  }

  function UpdateAll(props) {   // the header's Update all and the automatic-updates switch (owners)
    var a_ = useState(null), auto = a_[0], setAuto = a_[1];
    var s_ = useState(""), msg = s_[0], setMsg = s_[1];
    var b_ = useState(false), busy = b_[0], setBusy = b_[1];
    useEffect(function () { send("GET", API + "/plugins/auto-update").then(function (r) { setAuto(r.enabled); }, function () { setAuto(null); }); }, []);
    function all() {
      setBusy(true); setMsg("Updating…");
      send("POST", API + "/plugins/update-all").then(function (r) {
        var done = r.results.filter(function (x) { return x.status === "updated"; }).length;
        var review = r.results.filter(function (x) { return x.status === "needs_review"; }).map(function (x) { return x.name; });
        var failed = r.results.filter(function (x) { return x.status === "failed"; }).map(function (x) { return x.name; });
        setMsg((done ? done + " updated." : "Nothing to update.") + (review.length ? " Open " + review.join(", ") + " to review." : "") + (failed.length ? " Failed: " + failed.join(", ") + "." : ""));
        props.changed();
      }, function (e) { setMsg(errText(e)); }).then(function () { setBusy(false); });
    }
    function flip() {
      var next = !auto;
      send("PUT", API + "/plugins/auto-update", { enabled: next }).then(function (r) { setAuto(r.enabled); }, function (e) { setMsg(errText(e)); });
    }
    return h("div", { className: "mk-updates" },
      props.updates ? h("button", { type: "button", className: "mk-btn mk-btn-primary", disabled: busy, onClick: all }, "Update all (" + props.updates + ")") : null,
      auto === null ? null : h("label", { className: "mk-auto" }, h("button", { type: "button", role: "switch", "aria-checked": auto ? "true" : "false", "aria-label": "Automatic updates",
        className: "mk-switch" + (auto ? " mk-switch-on" : ""), onClick: flip }, h("span", null)), "Automatic updates"),
      msg ? h("span", { className: "mk-muted", role: "status" }, msg) : null);
  }

  /* ---------- the plugin's own page ---------- */

  function Readme(props) {
    var s = useState({ status: "loading", text: "" }), st = s[0], set = s[1];
    useEffect(function () {
      var gone = false;
      fetchJSON(API + "/plugins/item/" + enc(props.name) + "/readme").then(function (r) { if (!gone) set({ status: "ok", text: r.text || "" }); },
        function (e) { if (!gone) set({ status: "error", text: errText(e) }); });
      return function () { gone = true; };
    }, [props.name]);
    var MD = window.AtriumMarkdown;
    if (st.status === "loading") return h("div", { className: "mk-muted" }, "Loading the readme…");
    if (st.status === "error") return h("div", { className: "mk-muted" }, st.text);
    return h("div", { className: "mk-readme atc-md" }, MD ? MD.render(st.text) : h("pre", null, st.text));
  }

  function Detail(props) {
    var s = useState({ status: "loading" }), st = s[0], set = s[1];
    var n_ = useState(0), tick = n_[0], setTick = n_[1];
    function reload() { setTick(function (n) { return n + 1; }); }
    useEffect(function () {
      var gone = false;
      if (!tick) set({ status: "loading" });
      fetchJSON(API + "/plugins/item/" + enc(props.name)).then(function (r) { if (!gone) set({ status: "ok", item: r }); },
        function (e) { if (!gone) set({ status: "error", error: errText(e) }); });
      return function () { gone = true; };
    }, [props.name, tick]);
    var back = h("button", { type: "button", className: "mk-back", onClick: props.back }, "← Market");
    if (st.status === "loading") return h("div", { className: "mk-detail" }, back, h("div", { className: "mk-muted" }, "Loading…"));
    if (st.status === "error") return h("div", { className: "mk-detail" }, back, h("div", { className: "mk-error", role: "alert" }, st.error));
    var r = st.item;
    var settings = r.settings_id && canManage() && isOwner()
      ? h("a", { className: "mk-btn mk-btn-primary", href: "/settings#plugin-" + r.settings_id }, "Plugin settings") : null;
    if (r.inventory_only) {
      return h("div", { className: "mk-detail" }, back,
        h("div", { className: "mk-detail-body" },
          h("div", { className: "mk-detail-title" },
            h("h1", { className: "mk-h1" }, r.title),
            h("div", { className: "mk-detail-by" }, h(TierBadge, { tier: r.tier }), h(Status, { row: r })),
            h("p", { className: "mk-detail-desc" }, r.description),
            settings && h("div", { className: "mk-actions" }, settings),
            h("div", { className: "mk-note" }, r.tier === "bundled" ? "Included with Hermes. Updates come with Hermes." : "This plugin has no matching catalog entry.")),
          h("dl", { className: "mk-meta" },
            h("dt", null, "Plugin key"), h("dd", null, r.maintainer),
            h("dt", null, "Version"), h("dd", null, r.version || "Unknown"))));
    }
    var meta = [
      ["Version", r.version], ["Pinned commit", r.sha_short], ["Category", props.categoryLabel(r.category)], ["Needs Hermes", r.requires_hermes],
      ["Works on", r.platforms.join(", ")], ["Stars", r.stars != null ? stars(r.stars) : ""], ["Added", day(r.added_at)], ["Updated", day(r.updated_at)],
      ["Installed commit", r.installed ? r.installed_sha : ""]
    ].filter(function (m) { return m[1]; });
    function list(title, items, note) {
      return items && items.length ? h("div", { className: "mk-caps-group" }, h("div", { className: "mk-caps-h" }, title), note ? h("div", { className: "mk-muted" }, note) : null,
        h("div", { className: "mk-chips" }, items.map(function (x) { return h("code", { key: x, className: "mk-chip" }, x); }))) : null;
    }
    var shots = [];
    for (var i = 0; i < r.screenshots; i++) shots.push(i);
    return h("div", { className: "mk-detail" },
      back,
      h("div", { className: "mk-detail-head" },
        h(Art, { row: r }),
        h("div", { className: "mk-detail-title" },
          h("h1", { className: "mk-h1" }, r.title),
          h("div", { className: "mk-detail-by" }, h(TierBadge, { tier: r.tier }), r.maintainer ? h("span", null, "by " + r.maintainer) : null, h(Status, { row: r })),
          h("p", { className: "mk-detail-desc" }, r.description),
          h("div", { className: "mk-actions" },
            settings,
            r.repo ? h("a", { className: "mk-btn", href: r.repo, target: "_blank", rel: "noopener noreferrer" }, "Source") : null,
            r.docs_url ? h("a", { className: "mk-btn", href: r.docs_url, target: "_blank", rel: "noopener noreferrer" }, "Docs") : null),
          canManage() ? h(Manage, { item: r, changed: function () { reload(); props.changed(); } })
            : h("div", { className: "mk-note" }, r.installed ? "Installed on this server by an owner." : "Only an owner can install plugins. Ask one if you would like this."))),
      h("div", { className: "mk-detail-body" },
        h("div", { className: "mk-detail-main" },
          r.known_issues.length ? h("div", { className: "mk-issues", role: "note" }, h("div", { className: "mk-caps-h" }, "Known issues"),
            h("ul", null, r.known_issues.map(function (x, n) { return h("li", { key: n }, x); }))) : null,
          shots.length ? h("div", { className: "mk-shots" }, shots.map(function (n) {
            return h("img", { key: n, src: img(r.name, String(n)), alt: "Screenshot " + (n + 1), loading: "lazy", onError: function (e) { e.target.style.display = "none"; } });
          })) : null,
          r.readme ? h(Readme, { name: r.name }) : h("div", { className: "mk-muted" }, "This plugin has no readme in the catalog.")),
        h("aside", { className: "mk-detail-side" },
          h("dl", { className: "mk-meta" }, meta.map(function (m) { return [h("dt", { key: m[0] + "t" }, m[0]), h("dd", { key: m[0] + "d" }, m[1])]; })),
          h("div", { className: "mk-caps" },
            list("Tools it adds", r.tools), list("Hooks", r.hooks), list("Middleware", r.middleware),
            list("Keys it needs", r.requires_env, "Set these on the server before turning it on.")))));
  }

  /* ---------- the page ---------- */

  function LastChecked(props) {
    var a = props.status || {};
    var notes = [];
    if (a.running) notes.push("Checking add-ons…");
    else if (a.interrupted) notes.push("Last check interrupted");
    else {
      if (a.plugins === "manual") notes.push("Automatic plugin updates off");
      if (a.plugins === "review") notes.push("Some plugins need review");
      if (a.skills === "review") notes.push("Skill updates held for review");
      if (a.plugins === "failed") notes.push("Plugin check or update failed");
      if (a.skills === "failed") notes.push("Skill check or update failed");
    }
    return h("div", { className: "mk-muted", role: "status" },
      ["Last checked after a Hermes update", a.checked ? new Date(a.checked * 1000).toLocaleString() : "Never"].concat(notes).join(" · "));
  }

  function Page() {
    var d_ = useState(null), disc = d_[0], setDisc = d_[1];
    var e_ = useState(""), err = e_[0], setErr = e_[1];
    var o_ = useState(parseHash()), opened = o_[0], setOpened = o_[1];
    var k_ = useState(tabOf()), tab = k_[0], setTab = k_[1];
    var sk_ = useState(parseSkill()), skill = sk_[0], setSkill = sk_[1];
    var Skills = window.AtriumMarketSkills;
    var q_ = useState(""), q = q_[0], setQ = q_[1];
    var t_ = useState([]), tiers = t_[0], setTiers = t_[1];
    var c_ = useState(""), cat = c_[0], setCat = c_[1];
    var i_ = useState(false), onlyInstalled = i_[0], setOnlyInstalled = i_[1];
    var u_ = useState(false), onlyUpdates = u_[0], setOnlyUpdates = u_[1];
    var s_ = useState(""), sort = s_[0], setSort = s_[1];
    var v_ = useState(readView()), view = v_[0], setView = v_[1];
    var r_ = useState(null), res = r_[0], setRes = r_[1];
    var b_ = useState(false), busy = b_[0], setBusy = b_[1];
    var seq = useRef(0);
    var filtering = !!(q.trim() || tiers.length || cat || onlyInstalled || onlyUpdates || sort);

    function refresh() { fetchJSON(API + "/plugins/discover").then(setDisc, function (e) { setErr(errText(e)); }); }
    useEffect(function () {
      refresh();
      function onHash() { setOpened(parseHash()); setSkill(parseSkill()); setTab(tabOf()); }
      window.addEventListener("hashchange", onHash);
      return function () { window.removeEventListener("hashchange", onHash); };
    }, []);

    useEffect(function () {
      if (!disc || !disc.addons || !disc.addons.running) return;
      var timer = setTimeout(refresh, 5000);
      return function () { clearTimeout(timer); };
    }, [disc]);

    function query(offset) {
      var p = ["limit=" + PAGE, "offset=" + offset];
      if (q.trim()) p.push("q=" + enc(q.trim()));
      if (tiers.length) p.push("tier=" + tiers.join(","));
      if (cat) p.push("category=" + enc(cat));
      if (onlyInstalled) p.push("installed=true");
      if (onlyUpdates) p.push("updates=true");
      if (sort) p.push("sort=" + sort);
      return API + "/plugins?" + p.join("&");
    }
    useEffect(function () {
      var n = ++seq.current;
      if (!filtering) { setRes(null); setBusy(false); return undefined; }
      var t = setTimeout(function () {
        setBusy(true);
        fetchJSON(query(0)).then(function (r) { if (n === seq.current) { setRes(r); setErr(""); } }, function (e) { if (n === seq.current) { setRes({ total: 0, items: [] }); setErr(errText(e)); } })
          .then(function () { if (n === seq.current) setBusy(false); });
      }, q ? 250 : 0);
      return function () { clearTimeout(t); };
    }, [q, tiers.join(","), cat, onlyInstalled, onlyUpdates, sort, disc]);

    function more() {
      var n = seq.current;
      setBusy(true);
      fetchJSON(query(res.items.length)).then(function (r) { if (n === seq.current) setRes({ total: r.total, items: res.items.concat(r.items) }); }, function (e) { setErr(errText(e)); })
        .then(function () { setBusy(false); });
    }
    function open(name) { window.location.hash = "plugin/" + enc(name); }
    function back() { try { window.history.pushState(null, "", window.location.pathname + window.location.search); } catch (x) { window.location.hash = ""; } setOpened(null); }
    function openSkill(id) { window.location.hash = "skill/" + enc(id); }
    function skillsBack() { window.location.hash = "skills"; setSkill(null); }
    function pickTab(t) { if (t === tab && !opened && !skill) return; window.location.hash = t === "skills" ? "skills" : ""; setTab(t); setOpened(null); setSkill(null); }
    function pickView(v) { setView(v); try { window.localStorage.setItem(VIEW_KEY, v); } catch (x) { /* storage blocked */ } }
    function toggleTier(id) { setTiers(tiers.indexOf(id) >= 0 ? tiers.filter(function (x) { return x !== id; }) : tiers.concat([id])); }
    function clear() { setQ(""); setTiers([]); setCat(""); setOnlyInstalled(false); setOnlyUpdates(false); setSort(""); }
    function seeAll(patch) { clear(); if (patch.tier) setTiers([patch.tier]); if (patch.category) setCat(patch.category); try { window.scrollTo(0, 0); } catch (x) { /* jsdom */ } }
    var categories = disc ? disc.categories : [];
    function categoryLabel(id) { var c = categories.filter(function (x) { return x.id === id; })[0]; return c ? c.label : id; }

    var head = h("div", { className: "mk-top" },
      h("div", { className: "mk-title-row" },
        h("h1", { className: "mk-title" }, "Market"),
        h("div", { className: "mk-tabs", role: "tablist" },
          [["plugins", "Plugins"], ["skills", "Skills"]].map(function (x) {
            return h("button", { key: x[0], type: "button", role: "tab", "aria-selected": tab === x[0] ? "true" : "false", className: "mk-tab" + (tab === x[0] ? " mk-tab-on" : ""),
              disabled: x[0] === "skills" && !Skills, onClick: function () { pickTab(x[0]); } }, x[1]);
          })),
        tab === "plugins" && disc && canManage() ? h(UpdateAll, { updates: disc.updates || 0, changed: refresh }) : null,
        tab === "plugins" && disc ? h("span", { className: "mk-count" }, disc.total.toLocaleString() + " plugins" + (disc.installed ? " · " + disc.installed + " installed" : "")) : null),
      disc && disc.addons ? h(LastChecked, { status: disc.addons }) : null,
      tab === "plugins" && disc && disc.inventory_available === false ? h("div", { className: "mk-warn", role: "status" }, "Hermes inventory unavailable. Only catalog matches are shown.") : null,
      opened || tab === "skills" ? null : h("div", { className: "mk-bar" },
        h("label", { className: "mk-search" }, h("span", { "aria-hidden": "true" }, "⌕"),
          h("input", { type: "search", value: q, placeholder: "Search plugins", "aria-label": "Search plugins", maxLength: 200, onChange: function (e) { setQ(e.target.value); } })),
        h("div", { className: "mk-chipset", role: "group", "aria-label": "Tier" }, TIERS.map(function (t) {
          var on = tiers.indexOf(t.id) >= 0;
          return h("button", { key: t.id, type: "button", className: "mk-fchip" + (on ? " mk-fchip-on" : ""), "aria-pressed": on ? "true" : "false", title: t.blurb, onClick: function () { toggleTier(t.id); } }, t.label);
        })),
        h("select", { className: "mk-select", "aria-label": "Category", value: cat, onChange: function (e) { setCat(e.target.value); } },
          [h("option", { key: "", value: "" }, "All categories")].concat(categories.map(function (c) { return h("option", { key: c.id, value: c.id }, c.label); }))),
        h("button", { type: "button", className: "mk-fchip" + (onlyInstalled ? " mk-fchip-on" : ""), "aria-pressed": onlyInstalled ? "true" : "false", onClick: function () { if (!onlyInstalled) { setTiers([]); setCat(""); setOnlyUpdates(false); } setOnlyInstalled(!onlyInstalled); } }, "Installed"),
        h("button", { type: "button", className: "mk-fchip" + (onlyUpdates ? " mk-fchip-on" : ""), "aria-pressed": onlyUpdates ? "true" : "false", onClick: function () { setOnlyUpdates(!onlyUpdates); } }, "Updates"),
        h("select", { className: "mk-select", "aria-label": "Sort", value: sort, onChange: function (e) { setSort(e.target.value); } },
          [h("option", { key: "", value: "" }, q.trim() ? "Best match" : "Most stars")].concat(SORTS.filter(function (x) { return q.trim() || x[0] !== "stars"; }).map(function (x) { return h("option", { key: x[0], value: x[0] }, x[1]); }))),
        h("div", { className: "mk-viewset", role: "group", "aria-label": "View" },
          h("button", { type: "button", className: "mk-vbtn" + (view === "cards" ? " mk-vbtn-on" : ""), "aria-pressed": view === "cards" ? "true" : "false", "aria-label": "Cards", title: "Cards", onClick: function () { pickView("cards"); } }, "▦"),
          h("button", { type: "button", className: "mk-vbtn" + (view === "list" ? " mk-vbtn-on" : ""), "aria-pressed": view === "list" ? "true" : "false", "aria-label": "List", title: "List", onClick: function () { pickView("list"); } }, "☰"))));

    var body;
    if (tab === "skills" && Skills) body = h(Skills.Tab, { opened: skill, open: openSkill, back: skillsBack });
    else if (opened) body = h(Detail, { name: opened, back: back, categoryLabel: categoryLabel, changed: refresh });
    else if (err && !disc && !res && !onlyInstalled) body = h("div", { className: "mk-error", role: "alert" }, err);
    else if (filtering) {
      body = !res ? h("div", { className: "mk-muted" }, "Searching…") : h("div", { className: "mk-results" },
        h("div", { className: "mk-results-head" }, h("span", null, res.total === 1 ? "1 plugin" : res.total.toLocaleString() + " plugins"),
          h("button", { type: "button", className: "mk-textbtn", onClick: clear }, "Clear filters")),
        res.items.length ? h(Items, { items: res.items, view: view, open: open }) : h("div", { className: "mk-empty" }, "No plugin matches. Try fewer words or another filter."),
        res.items.length < res.total ? h("button", { type: "button", className: "mk-more", disabled: busy, onClick: more }, busy ? "Loading…" : "Show more") : null);
    } else if (!disc) body = h("div", { className: "mk-muted" }, "Loading the catalog…");
    else {
      body = h("div", { className: "mk-discover" },
        h(Featured, { items: disc.featured, open: open }),
        disc.tiers.map(function (t) {
          var info = tierOf(t.tier);
          return h(Shelf, { key: t.tier, title: info.label, blurb: info.blurb, items: t.items, count: t.count, view: view, open: open, onAll: function () { seeAll({ tier: t.tier }); } });
        }),
        disc.shelves.map(function (s) {
          return h(Shelf, { key: s.category, title: s.label, blurb: s.blurb, items: s.items, count: s.count, view: view, open: open, onAll: function () { seeAll({ category: s.category }); } });
        }),
        disc.more.length ? h(Shelf, { title: "More to explore", blurb: "Smaller corners of the catalog.", items: disc.more, count: disc.more_count, view: view, open: open }) : null,
        disc.feed ? null : h("div", { className: "mk-muted mk-foot" }, "Stars and the featured picks are missing: the public catalog feed could not be reached."));
    }
    return h("div", { className: "mk" }, head, body);
  }

  REG.register("market-page", Page);
})();
