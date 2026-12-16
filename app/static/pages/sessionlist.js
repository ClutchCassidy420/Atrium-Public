/* Session list: the compact sidebar list the Chat and Agentic coding pages share.
   A quiet action list at the top, then collapsible groups (a project, a channel or a day) of one-line rows. A session that was
   started from another one (a hand-off) sits indented under it, behind a chevron. Each row has a ⋯ menu.
   Exported as window.__APP_SESSIONS__ = { tree, Icon, ActionList, SessionList }. Styles: sessionlist.css (classes start asl-). */
(function () {
  "use strict";
  var R = window.React, h = R.createElement, useState = R.useState;

  function load(key) { try { return JSON.parse(localStorage.getItem(key) || "{}") || {}; } catch (x) { return {}; } }
  function save(key, v) { try { localStorage.setItem(key, JSON.stringify(v)); } catch (x) { /* optional */ } }

  function parentOf(row) { var p = row && (row.parent_session || row.parent_session_id); return typeof p === "string" && p ? p : ""; }

  /* rows -> roots, each { row, kids: [...], latest, count }. A row whose parent is not in the list is a root. Newest first. */
  function tree(rows, timeOf) {
    var byId = {}, kids = {};
    rows.forEach(function (r) { byId[r.id] = r; });
    function linked(r) {                                   // the parent is listed and following parents never loops back
      var up = parentOf(r), seen = {};
      if (!byId[up]) return false;
      seen[r.id] = true;
      while (up && byId[up]) {
        if (seen[up]) return false;
        seen[up] = true;
        up = parentOf(byId[up]);
      }
      return true;
    }
    var roots = [];
    rows.forEach(function (r) {
      if (linked(r)) (kids[parentOf(r)] = kids[parentOf(r)] || []).push(r);
      else roots.push(r);
    });
    function node(r) {
      var k = (kids[r.id] || []).map(node), latest = timeOf(r), count = k.length;
      k.forEach(function (c) { latest = Math.max(latest, c.latest); count += c.count; });
      k.sort(function (a, b) { return b.latest - a.latest; });
      return { row: r, kids: k, latest: latest, count: count };
    }
    return roots.map(node).sort(function (a, b) { return b.latest - a.latest; });
  }

  var PATHS = {
    plus: "M8 3v10M3 8h10",
    search: "M7 12.2A5.2 5.2 0 1 0 7 1.8a5.2 5.2 0 0 0 0 10.4zM10.8 10.8 14 14",
    filter: "M2 4h12M4.5 8h7M7 12h2",
    chevron: "M4.5 6.5 8 10l3.5-3.5",
    more: "M3.5 8h.01M8 8h.01M12.5 8h.01",
    branch: "M5 2.5v8M5 10.5a2 2 0 1 0 0 .01M11 5.5a2 2 0 1 0 0-.01M11 7.5c0 2.2-2.5 2.5-6 3",
    folder: "M2 4.5c0-.6.4-1 1-1h3l1.5 1.5H13c.6 0 1 .4 1 1V12c0 .6-.4 1-1 1H3c-.6 0-1-.4-1-1z",
    check: "M3.5 8.5 6.5 11.5 12.5 4.5",
    close: "M4 4l8 8M12 4l-8 8"
  };
  function Icon(name, cls) {
    return h("svg", { className: "asl-svg" + (cls ? " " + cls : ""), viewBox: "0 0 16 16", width: 16, height: 16, "aria-hidden": "true", focusable: "false" },
      h("path", { d: PATHS[name] || "", fill: "none", stroke: "currentColor", strokeWidth: name === "more" ? 2.6 : 1.5, strokeLinecap: "round", strokeLinejoin: "round" }));
  }

  /* items: [{ key, icon, label, onClick, on, badge, disabled, title }] */
  function ActionList(props) {
    return h("nav", { className: "asl-actions", "aria-label": props.label || "Actions" }, props.items.filter(Boolean).map(function (it) {
      return h("button", { key: it.key || it.label, type: "button", className: "asl-action" + (it.on ? " asl-action-on" : ""), disabled: it.disabled, title: it.title,
        "aria-pressed": it.toggle ? (it.on ? "true" : "false") : undefined, onClick: it.onClick },
        Icon(it.icon), h("span", { className: "asl-action-label" }, it.label), it.badge ? h("span", { className: "asl-badge" }, it.badge) : null);
    }));
  }

  /* props: groups [{ key, label, nodes, on, empty, heading: { label, add: { label, onClick } } (a section title above this group), add: { label, onClick } (a + button), menu: [{ label, onClick, danger }] (a ⋯ menu), menuLabel }], activeId, onOpen(row), meta(row) -> text,
     menu(row) -> [{ label, onClick, danger, rename: true, confirm: "question?" }], onRename(row, title), titleOf(row),
     selecting, selected {id: true}, onToggle(id), storeKey, rowClass, activeClass, empty (text when there are no groups),
     dot(row) -> "working" | "approval" | "unread" | "" (a mark before the title; a closed parent shows the strongest of its own) */
  var DOTS = { approval: { rank: 3, label: "Waiting for your approval" }, working: { rank: 2, label: "Working" }, unread: { rank: 1, label: "New reply" } };
  function strongest(nd, dot) {                          // the mark a closed parent shows: its own or the strongest beneath it
    var best = dot(nd.row) || "";
    nd.kids.forEach(function (k) { var d = strongest(k, dot); if (DOTS[d] && (!DOTS[best] || DOTS[d].rank > DOTS[best].rank)) best = d; });
    return best;
  }
  function SessionList(props) {
    var cs = useState(function () { return load(props.storeKey + ".closed"); }), closed = cs[0], setClosed = cs[1];
    var mn = useState(""), menuFor = mn[0], setMenuFor = mn[1];
    var rn = useState(""), renaming = rn[0], setRenaming = rn[1];
    var rv = useState(""), renameVal = rv[0], setRenameVal = rv[1];
    var cf = useState(null), confirm = cf[0], setConfirm = cf[1];          // { id, item }
    var titleOf = props.titleOf || function (r) { return r.title || "Untitled"; };
    var listRef = R.useRef(null);
    R.useEffect(function () {                                   // a click elsewhere or Esc closes an open ⋯ menu
      if (!menuFor) return undefined;
      function away(e) { var el = listRef.current; if (el && !(e.target.closest && e.target.closest(".asl-menu, .asl-more"))) setMenuFor(""); }
      function key(e) { if (e.key === "Escape") setMenuFor(""); }
      document.addEventListener("mousedown", away); document.addEventListener("keydown", key);
      return function () { document.removeEventListener("mousedown", away); document.removeEventListener("keydown", key); };
    }, [menuFor]);

    function toggle(key) {
      setClosed(function (prev) { var n = {}; Object.keys(prev).forEach(function (k) { if (prev[k]) n[k] = true; }); if (n[key]) delete n[key]; else n[key] = true; save(props.storeKey + ".closed", n); return n; });
    }
    function commitRename(row) {
      var t = renameVal.trim();
      setRenaming("");
      if (t && t !== titleOf(row) && props.onRename) props.onRename(row, t);
    }

    function nodeView(nd, depth) {
      var r = nd.row, id = r.id, open = !closed["s:" + id], hasKids = nd.kids.length > 0;
      var active = id === props.activeId, menuOpen = menuFor === id, items = props.menu ? props.menu(r) : [];
      var pad = { paddingLeft: (0.35 + depth * 1.1) + "rem" };
      var body;
      if (renaming === id) {
        body = h("div", { className: "asl-row asl-row-edit", style: pad }, h("input", { className: "asl-rename", type: "text", value: renameVal, maxLength: 80, autoFocus: true, "aria-label": "New name",
          onChange: function (e) { setRenameVal(e.target.value); }, onBlur: function () { commitRename(r); },
          onKeyDown: function (e) { if (e.key === "Enter") { e.preventDefault(); commitRename(r); } else if (e.key === "Escape") setRenaming(""); } }));
      } else if (confirm && confirm.id === id) {
        body = h("div", { className: "asl-row asl-confirm", style: pad, role: "alert" }, h("span", null, confirm.item.confirm),
          h("span", { className: "asl-confirm-btns" },
            h("button", { type: "button", className: "asl-mini asl-danger", onClick: function () { var it = confirm.item; setConfirm(null); it.onClick(); } }, confirm.item.label),
            h("button", { type: "button", className: "asl-mini", onClick: function () { setConfirm(null); } }, "Keep")));
      } else {
        var sel = props.selecting && props.selected && props.selected[id];
        var dk = props.dot ? (hasKids && !open ? strongest(nd, props.dot) : props.dot(r) || "") : "", dt = DOTS[dk];
        body = h("div", { className: "asl-row " + (props.rowClass || "") + (active ? " asl-on " + (props.activeClass || "") : "") + (sel ? " asl-sel" : "") + (menuOpen ? " asl-row-menu" : ""), style: pad },
          props.selecting ? h("button", { type: "button", className: "asl-check" + (sel ? " asl-check-on" : ""), "aria-label": "Select " + titleOf(r), "aria-pressed": sel ? "true" : "false", onClick: function () { props.onToggle(id); } }, sel ? Icon("check") : null) : null,
          h("button", { type: "button", className: "asl-open", title: titleOf(r), "aria-current": active ? "true" : undefined, onClick: function () { if (props.selecting) props.onToggle(id); else { setMenuFor(""); props.onOpen(r); } } },
            dt ? h("span", { className: "asl-dot asl-dot-" + dk, role: "img", "aria-label": dt.label, title: dt.label }) : null,
            h("span", { className: "asl-title" + (dk === "unread" ? " asl-title-new" : "") }, (r.pinned ? "📌 " : "") + titleOf(r))),
          hasKids ? h("button", { type: "button", className: "asl-chev" + (open ? " asl-chev-open" : ""), "aria-expanded": open ? "true" : "false", "aria-label": (open ? "Hide" : "Show") + " the sessions started from " + titleOf(r), onClick: function () { toggle("s:" + id); } }, Icon("chevron")) : null,
          hasKids || depth ? h("span", { className: "asl-link", title: hasKids ? nd.count + " session" + (nd.count === 1 ? "" : "s") + " started from this one" : "Started from the session above" }, Icon("branch"), hasKids && !open ? h("span", null, nd.count) : null) : null,
          props.meta ? h("span", { className: "asl-meta" }, props.meta(r)) : null,
          items.length && !props.selecting ? h("button", { type: "button", className: "asl-more", "aria-label": (props.menuLabel || "Session actions") + ": " + titleOf(r), "aria-expanded": menuOpen ? "true" : "false", onClick: function () { setMenuFor(menuOpen ? "" : id); } }, Icon("more")) : null);
      }
      return h("div", { key: id, className: "asl-node" }, body,
        menuOpen ? h("div", { className: "asl-menu", role: "menu", style: { marginLeft: (0.6 + depth * 1.1) + "rem" } }, items.map(function (it) {
          return h("button", { key: it.label, type: "button", role: "menuitem", className: "asl-menu-item" + (it.danger ? " asl-danger" : ""), onClick: function () {
            setMenuFor("");
            if (it.rename) { setRenameVal(titleOf(r)); setRenaming(id); } else if (it.confirm) setConfirm({ id: id, item: it }); else it.onClick();
          } }, it.label);
        })) : null,
        hasKids && open ? nd.kids.map(function (k) { return nodeView(k, depth + 1); }) : null);
    }

    if (!props.groups.length) return h("div", { className: "asl-list" }, h("p", { className: "asl-empty" }, props.empty || "Nothing here yet."));
    return h("div", { className: "asl-list", ref: listRef }, props.groups.map(function (g) {
      var open = !closed["g:" + g.key];
      return h("section", { key: g.key, className: "asl-group" + (g.on ? " asl-group-on" : ""), "aria-label": g.label },
        g.heading ? h("div", { className: "asl-heading" }, h("span", null, g.heading.label),
          g.heading.add ? h("button", { type: "button", className: "asl-icon-btn", "aria-label": g.heading.add.label, title: g.heading.add.label, onClick: g.heading.add.onClick }, Icon("plus")) : null) : null,
        g.label ? h("div", { className: "asl-group-head" },
          h("button", { type: "button", className: "asl-group-btn", "aria-expanded": open ? "true" : "false", onClick: function () { toggle("g:" + g.key); } },
            h("span", { className: "asl-group-label" }, g.label), h("span", { className: "asl-group-chev" + (open ? " asl-chev-open" : "") }, Icon("chevron"))),
          g.add ? h("button", { type: "button", className: "asl-icon-btn", "aria-label": g.add.label, title: g.add.label, onClick: g.add.onClick }, Icon("plus")) : null,
          g.menu && g.menu.length ? h("button", { type: "button", className: "asl-more", "aria-label": (g.menuLabel || "Group actions") + ": " + g.label, "aria-expanded": menuFor === "g:" + g.key ? "true" : "false",
            onClick: function () { setMenuFor(menuFor === "g:" + g.key ? "" : "g:" + g.key); } }, Icon("more")) : null) : null,
        menuFor === "g:" + g.key ? h("div", { className: "asl-menu", role: "menu" }, g.menu.map(function (it) {
          return h("button", { key: it.label, type: "button", role: "menuitem", className: "asl-menu-item" + (it.danger ? " asl-danger" : ""), onClick: function () { setMenuFor(""); it.onClick(); } }, it.label);
        })) : null,
        open ? (g.nodes.length ? g.nodes.map(function (nd) { return nodeView(nd, 0); }) : g.empty ? h("p", { className: "asl-empty" }, g.empty) : null) : null);
    }));
  }

  /* Unsent text per chat, kept in this browser so switching chats (or reloading) keeps what was typed.
     drafts.get(key) -> text, drafts.set(key, text) ("" forgets it). Keys: a chat's id, "new", or "code:<project>:<id or new>". */
  var DRAFTS_KEY = "atc.drafts", DRAFTS_MAX = 200, DRAFT_CHARS = 20000;
  var drafts = {
    get: function (key) { var e = key ? load(DRAFTS_KEY)[key] : null; return e && typeof e.text === "string" ? e.text : ""; },
    set: function (key, text) {
      if (!key) return;
      var all = load(DRAFTS_KEY), t = String(text || "").slice(0, DRAFT_CHARS);
      if (!t.trim()) { if (!all[key]) return; delete all[key]; }
      else {
        if (all[key] && all[key].text === t) return;
        all[key] = { text: t, at: Date.now() };
        var keys = Object.keys(all);
        if (keys.length > DRAFTS_MAX) keys.sort(function (a, b) { return (all[a].at || 0) - (all[b].at || 0); }).slice(0, keys.length - DRAFTS_MAX).forEach(function (k) { delete all[k]; });
      }
      save(DRAFTS_KEY, all);
    }
  };

  /* The queue above a message box: messages waiting to go to the agent when its turn ends, each one editable or removable.
     props: items [{ id, text }], agent (name), onSave(id, text) (empty text removes it), onRemove(id), onHold(bool) (true while
     one is being edited, so the queue waits for the edit before it is sent). Styles: chat/style.css (classes start hx-queue). */
  function QueuePanel(props) {
    var ed = useState(""), editing = ed[0], setEditing = ed[1];
    var ev = useState(""), value = ev[0], setValue = ev[1];
    var items = props.items || [];
    var onHold = props.onHold;
    R.useEffect(function () { if (onHold) onHold(!!editing); }, [editing]);
    R.useEffect(function () { return function () { if (onHold) onHold(false); }; }, []);
    if (editing && !items.some(function (it) { return it.id === editing; })) { setEditing(""); }   // it was sent or removed meanwhile
    if (!items.length) return null;
    function commit(it) { var t = value.trim(); setEditing(""); if (t !== it.text) props.onSave(it.id, t); }
    return h("div", { className: "hx-queue", role: "region", "aria-label": "Waiting to send" },
      h("div", { className: "hx-queue-head" }, h("span", { className: "hx-queue-title" }, "Waiting to send · " + items.length),
        h("span", { className: "hx-queue-hint" }, "Goes to " + (props.agent || "the agent") + " when this turn ends")),
      items.map(function (it, i) {
        var n = i + 1;
        if (editing === it.id) return h("div", { key: it.id, className: "hx-queue-item hx-queue-editing" },
          h("textarea", { className: "hx-queue-input", rows: 2, autoFocus: true, value: value, maxLength: 20000, "aria-label": "Edit waiting message " + n,
            onChange: function (e) { setValue(e.target.value); },
            onKeyDown: function (e) { if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); commit(it); } else if (e.key === "Escape") { e.preventDefault(); setEditing(""); } } }),
          h("div", { className: "hx-queue-btns" },
            h("button", { type: "button", className: "asl-mini", onClick: function () { commit(it); } }, "Save"),
            h("button", { type: "button", className: "asl-mini", onClick: function () { setEditing(""); } }, "Cancel")));
        return h("div", { key: it.id, className: "hx-queue-item" },
          h("span", { className: "hx-queue-n", "aria-hidden": "true" }, n),
          h("div", { className: "hx-queue-text", title: it.text }, it.text),
          h("div", { className: "hx-queue-btns" },
            h("button", { type: "button", className: "asl-mini", "aria-label": "Edit waiting message " + n, onClick: function () { setValue(it.text); setEditing(it.id); } }, "Edit"),
            h("button", { type: "button", className: "asl-icon-btn", "aria-label": "Remove waiting message " + n, title: "Remove", onClick: function () { props.onRemove(it.id); } }, Icon("close"))));
      }));
  }

  window.__APP_SESSIONS__ = { tree: tree, Icon: Icon, ActionList: ActionList, SessionList: SessionList, QueuePanel: QueuePanel, parentOf: parentOf, drafts: drafts };
})();
