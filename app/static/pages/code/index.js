/* Coding chats: a coding workspace with the agent, drawn inside Chat (window.__APP_CODE_CHAT__); /code itself is the idea pipeline.
   Left: projects and past sessions. Middle: the conversation, with every tool the agent uses shown as its own block, and approvals when she
   asks. Right: the project's files, the changes she made (diffs against restore points), and a shared terminal. A restore point of the
   project is saved before every message, so any change can be rewound.
   The agent works through the same API as Chat; the files, git and terminal live in the coding workspace service (see code-sidecar/). */
(function () {
  "use strict";
  var SDK = window.__HERMES_PLUGIN_SDK__, REG = window.__HERMES_PLUGINS__, UI = window.__APP_UI__;
  if (!SDK || !REG || !UI || !window.__APP_CODE_COMPOSE__) return;
  var h = UI.h, useState = SDK.hooks.useState, useEffect = SDK.hooks.useEffect, useRef = SDK.hooks.useRef;
  var fetchJSON = SDK.fetchJSON;
  var CODE = "/api/code", CHAT = "/api/plugins/atrium-chat", C = window.__APP_CODE_COMPOSE__;
  var TERMINAL = { completed: 1, failed: 1, cancelled: 1, interrupted: 1 };

  function errText(e) { var m = String((e && e.message) || e || "Something went wrong"), i = m.indexOf("{"); if (i >= 0) { try { var j = JSON.parse(m.slice(i)); if (j && typeof j.detail === "string") return j.detail; } catch (x) { /* fall through */ } } return m.replace(/^\d+:\s*/, "").slice(0, 240); }
  function post(url, body) { return fetchJSON(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body || {}) }); }
  function q(o) { return Object.keys(o).map(function (k) { return encodeURIComponent(k) + "=" + encodeURIComponent(o[k]); }).join("&"); }
  function ago(t) { var s = Math.max(0, Date.now() / 1000 - t); return s < 90 ? "just now" : s < 5400 ? Math.round(s / 60) + " min ago" : s < 129600 ? Math.round(s / 3600) + " h ago" : Math.round(s / 86400) + " d ago"; }
  function pref(k, d) { try { var v = localStorage.getItem("atrium.code." + k); return v === null ? d : v; } catch (x) { return d; } }
  function setPref(k, v) { try { localStorage.setItem("atrium.code." + k, v); } catch (x) { /* optional */ } }

  /* ---------- a tool call as a block ---------- */
  var ICON = { terminal: "▸", shell: "▸", bash: "▸", read_file: "▤", write_file: "✎", patch: "✎", edit: "✎", search_files: "⌕", web_search: "⌕", browser: "◍", todo: "☑", delegate_task: "⇉" };
  function parseArgs(s) { try { var o = JSON.parse(s); return o && typeof o === "object" ? o : {}; } catch (x) { return {}; } }
  function summary(name, args) {
    var v = args.command || args.cmd || args.path || args.file_path || args.file || args.query || args.pattern || args.url || args.goal || args.task || "";
    if (!v) { var k = Object.keys(args)[0]; v = k ? String(args[k]) : ""; }
    return String(v).replace(/\s+/g, " ").slice(0, 140);
  }
  function ToolBlock(p) {
    var o = useState(function () { try { return localStorage.getItem("atc.detail") === "1"; } catch (e) { return false; } }), open = o[0], setOpen = o[1];
    var t = p.tool, args = parseArgs(t.arguments), finished = t.result !== undefined || t.status === "done" || t.status === "failed";
    var state = finished ? "done" : (p.live ? "running" : "…");
    var failed = t.status === "failed" || (/\b(error|failed|traceback|no such file|permission denied)\b/i.test(String(t.result || "").slice(0, 300)) && /^\s*(\[?error|traceback|bash:|.*: command not found)/i.test(String(t.result || "")));
    return h("div", { className: "cd-tool" + (failed ? " cd-failed" : "") },
      h("button", { type: "button", className: "cd-tool-head", "aria-expanded": open ? "true" : "false", onClick: function () { setOpen(!open); } },
        h("span", { className: "cd-tool-icon", "aria-hidden": "true" }, ICON[t.name] || "◇"), h("span", { className: "cd-tool-name" }, t.name || "tool"),
        h("span", { className: "cd-tool-sum" }, Object.keys(args).length ? summary(t.name, args) : String(t.preview || "").replace(/\s+/g, " ").slice(0, 140)), h("span", { className: "cd-tool-state" }, state === "running" ? "running…" : failed ? "failed" : state === "done" ? "✓" : "")),
      open ? h("div", { className: "cd-tool-body" },
        h("div", { className: "cd-label" }, "Input"), h("pre", { className: "cd-pre" }, Object.keys(args).length ? Object.keys(args).map(function (k) { return k + ": " + (typeof args[k] === "string" ? args[k] : JSON.stringify(args[k])); }).join("\n").slice(0, 4000) : String(t.arguments || t.preview || "")),
        t.result !== undefined ? [h("div", { key: "l", className: "cd-label" }, "Result"), h("pre", { key: "r", className: "cd-pre" }, String(t.result).slice(0, 6000))] : null) : null);
  }

  /* messages from the session -> blocks: user text, assistant text, and tool calls paired with their results */
  function build(messages) {
    var out = [], results = {};
    messages.forEach(function (m) { if (m.role === "tool" && m.tool_call_id) results[m.tool_call_id] = m.content; });
    messages.forEach(function (m) {
      if (m.role === "user") { if (m.content && !/^\[CONTEXT COMPACTION/.test(m.content)) out.push({ kind: "user", text: m.content, id: m.id }); }
      else if (m.role === "assistant") {
        if (m.content) out.push({ kind: "assistant", text: m.content, id: m.id });
        (m.tool_calls || []).forEach(function (c) { out.push({ kind: "tool", id: c.id || m.id + c.name, tool: { name: c.name, arguments: c.arguments, result: results[c.id] } }); });
      }
    });
    return out;
  }

  /* the live stream -> parts in the order they happened: text the agent wrote, then the tools it called, then more text */
  function addEvent(run, ev) {
    var parts = (run.parts || []).slice(), end = parts[parts.length - 1];
    if (ev.event === "message.delta" && typeof ev.delta === "string") {
      if (end && end.kind === "text") parts[parts.length - 1] = Object.assign({}, end, { text: end.text + ev.delta });
      else parts.push({ kind: "text", id: (run.id || "run") + ":t" + parts.length, text: ev.delta });
    } else if (ev.event === "tool.started") {
      parts.push({ kind: "tool", id: String(ev.tool_call_id || (run.id || "run") + ":k" + parts.length), named: !ev.tool_call_id, name: String(ev.tool || "tool"), preview: String(ev.preview || ""), status: "running" });
    } else if (ev.event === "tool.completed") {
      parts = parts.map(function (x) { return x.kind === "tool" && x.id === String(ev.tool_call_id) ? Object.assign({}, x, { status: ev.error ? "failed" : "done" }) : x; });
    } else return run;
    return Object.assign({}, run, { parts: parts });
  }
  /* the finished answer, for when the stream missed some or all of it */
  function addOutput(parts, output) {
    var out = String(output || "").trim(), end = parts[parts.length - 1];
    if (!out) return parts;
    if (end && end.kind === "text" && out.indexOf(end.text.trim()) === 0) return parts.slice(0, -1).concat([Object.assign({}, end, { text: out })]);
    if (parts.some(function (x) { return x.kind === "text" && x.text.indexOf(out) >= 0; })) return parts;
    return parts.concat([{ kind: "text", id: "out:" + parts.length, text: out }]);
  }
  /* One list in the order things happened. Stored messages give the turns before this run and each tool's input and
     result; the live parts give this run's order, so the agent's remarks sit between the steps they explain. */
  function timeline(items, run) {
    var parts = run && run.parts || [];
    if (!parts.length) return items;
    // this run's turn starts at the message that began it (or, until that is stored, the last message from you)
    function from(same) { var i = items.length - 1; while (i >= 0 && !(items[i].kind === "user" && same(items[i]))) i--; return i; }
    var start = typeof run.asked === "string" ? from(function (m) { return String(m.text).trim() === run.asked; }) : -1;
    if (start < 0) start = from(function () { return true; });
    var turn = items.slice(start + 1), used = {}, liveText = parts.filter(function (x) { return x.kind === "text"; }).map(function (x) { return x.text; }).join("\n");
    var steps = [], cursor = 0, first = -1;
    parts.forEach(function (x) {
      if (x.kind === "text") { if (x.text.trim()) steps.push({ kind: "assistant", id: x.id, text: x.text.replace(/^\s+/, ""), live: true }); return; }
      var at = -1, i;
      for (i = 0; i < turn.length && at < 0; i++) if (turn[i].kind === "tool" && !used[i] && turn[i].id === x.id) at = i;
      // a stream without call ids is matched by tool name, in order
      for (i = cursor; x.named && i < turn.length && at < 0; i++) if (turn[i].kind === "tool" && !used[i] && turn[i].tool.name === x.name) at = i;
      if (at >= 0) { used[at] = true; cursor = at + 1; if (first < 0 || at < first) first = at; }
      var tool = at >= 0 ? Object.assign({}, turn[at].tool, { status: x.status }) : { name: x.name, preview: x.preview, status: x.status };
      steps.push({ kind: "tool", id: at >= 0 ? turn[at].id : x.id, tool: tool, live: true });
    });
    // stored text the stream already showed is not repeated; anything else keeps its place before or after this run's steps
    turn.forEach(function (m, i) { if (m.kind === "assistant" && m.text.trim() && liveText.indexOf(m.text.trim()) >= 0) { used[i] = true; if (first < 0 || i < first) first = i; } });
    var head = [], tail = [];
    turn.forEach(function (m, i) { if (!used[i]) (first < 0 || i < first ? head : tail).push(m); });
    return items.slice(0, start + 1).concat(head, steps, tail);
  }

  /* ---------- diff display ---------- */
  function Diff(p) {
    if (!p.text) return h("p", { className: "cd-muted" }, "No changes.");
    var files = [], cur = null;
    p.text.split("\n").forEach(function (l) {
      if (l.indexOf("diff --git ") === 0) { cur = { name: l.split(" b/").pop(), lines: [] }; files.push(cur); }
      else if (cur) cur.lines.push(l);
    });
    return h("div", null, files.map(function (f, i) {
      return h("details", { key: i, className: "cd-diff", open: files.length < 6 }, h("summary", null, f.name),
        h("pre", { className: "cd-pre cd-diffpre" }, f.lines.filter(function (l) { return !/^(index |--- |\+\+\+ |new file|deleted file)/.test(l); }).map(function (l, j) {
          return h("div", { key: j, className: l.charAt(0) === "+" ? "cd-add" : l.charAt(0) === "-" ? "cd-del" : l.charAt(0) === "@" ? "cd-hunk" : "" }, l || " ");
        })));
    }));
  }

  /* ---------- the files pane ---------- */
  function Tree(p) {
    var o = useState({}), open = o[0], setOpen = o[1], k = useState({}), kids = k[0], setKids = k[1];
    function load(path) { fetchJSON(CODE + "/tree?" + q({ project: p.project, path: path })).then(function (r) { setKids(function (c) { var n = Object.assign({}, c); n[path] = r.items; return n; }); }, function () { /* ignore */ }); }
    useEffect(function () { setOpen({}); setKids({}); load(""); }, [p.project, p.stamp]);
    function row(path, depth) {
      return (kids[path] || []).map(function (e) {
        var full = path ? path + "/" + e.name : e.name;
        return h("div", { key: full },
          h("button", { type: "button", className: "cd-node" + (p.current === full ? " cd-on" : ""), style: { paddingLeft: (8 + depth * 12) + "px" }, onClick: function () {
            if (e.dir) { var n = Object.assign({}, open); n[full] = !open[full]; setOpen(n); if (!kids[full]) load(full); } else p.onOpen(full); } },
            h("span", { "aria-hidden": "true" }, e.dir ? (open[full] ? "▾ " : "▸ ") : "  "), e.name),
          e.dir && open[full] ? row(full, depth + 1) : null);
      });
    }
    return h("div", { className: "cd-tree" }, (kids[""] || []).length ? row("", 0) : h("p", { className: "cd-muted" }, "This project is empty. Ask the agent to start something."));
  }
  function FileView(p) {
    var s = useState(null), data = s[0], setData = s[1], t = useState(""), text = t[0], setText = t[1], m = useState(""), msg = m[0], setMsg = m[1];
    useEffect(function () { setData(null); setMsg(""); if (!p.path) return; fetchJSON(CODE + "/file?" + q({ project: p.project, path: p.path })).then(function (r) { setData(r); setText(r.text || ""); }, function (e) { setMsg(errText(e)); }); }, [p.project, p.path, p.stamp]);
    if (!p.path) return h("p", { className: "cd-muted" }, "Pick a file to see it.");
    function save() { fetchJSON(CODE + "/file", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ project: p.project, path: p.path, text: text }) }).then(function () { setMsg("Saved."); p.onSaved(); }, function (e) { setMsg(errText(e)); }); }
    return h("div", { className: "cd-fileview" },
      h("div", { className: "cd-fileview-head" }, h("strong", null, p.path), data && data.text !== null ? h("button", { type: "button", className: "cd-btn", disabled: text === data.text, onClick: save }, "Save") : null, msg ? h("span", { className: "cd-muted" }, msg) : null),
      !data ? (msg ? h("p", { className: "cd-muted" }, msg) : h(window.__APP_UI__.kit.Loading, { label: "Loading…" })) : data.text === null ? h("p", { className: "cd-muted" }, data.note) :
        h("textarea", { className: "cd-editor", spellCheck: false, value: text, "aria-label": "File contents", onChange: function (e) { setText(e.target.value); } }));
  }

  /* ---------- the terminal ---------- */
  function Term(p) {
    var host = useRef(null), st = useState("connecting"), state = st[0], setState = st[1];
    useEffect(function () {
      if (!window.Terminal || !p.project) { setState("The terminal could not load."); return undefined; }
      var term = new window.Terminal({ cursorBlink: true, fontSize: 13, fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace", theme: { background: "#05070f" }, scrollback: 5000 });
      var fit = window.FitAddon ? new window.FitAddon.FitAddon() : null;
      if (fit) term.loadAddon(fit);
      term.open(host.current);
      try { if (fit) fit.fit(); } catch (x) { /* not visible yet */ }
      var ws = null, dead = false;
      function connect() {
        var proto = location.protocol === "https:" ? "wss:" : "ws:";
        ws = new WebSocket(proto + "//" + location.host + CODE + "/pty?" + q({ project: p.project, cols: term.cols, rows: term.rows }));
        ws.binaryType = "arraybuffer";
        ws.onopen = function () { setState("connected"); };
        ws.onmessage = function (ev) { term.write(typeof ev.data === "string" ? ev.data : new Uint8Array(ev.data)); };
        ws.onclose = function () { if (!dead) setState("disconnected"); };
      }
      connect();
      var d1 = term.onData(function (d) { if (ws && ws.readyState === 1) ws.send(d); });
      var d2 = term.onResize(function (s) { if (ws && ws.readyState === 1) ws.send(JSON.stringify({ type: "resize", cols: s.cols, rows: s.rows })); });
      function onSize() { try { if (fit && host.current && host.current.offsetWidth) fit.fit(); } catch (x) { /* hidden */ } }
      var ro = window.ResizeObserver ? new ResizeObserver(onSize) : null; if (ro) ro.observe(host.current);
      window.addEventListener("resize", onSize);
      return function () { dead = true; window.removeEventListener("resize", onSize); if (ro) ro.disconnect(); d1.dispose(); d2.dispose(); try { if (ws) ws.close(); } catch (x) { /* closed */ } term.dispose(); };
    }, [p.project, p.nonce]);
    return h("div", { className: "cd-term-wrap" },
      h("div", { className: "cd-term-bar" }, h("span", { className: "cd-muted" }, state === "connected" ? "Terminal in " + p.project + " (stays running if you close the page)" : state), state === "disconnected" ? h("button", { type: "button", className: "cd-btn", onClick: p.onReconnect }, "Reconnect") : null),
      h("div", { className: "cd-term", ref: host }));
  }

  /* ---------- the shared browser: a live picture of one tab; your mouse and keyboard go to it, and the agent drives the same browser ---------- */
  var VW = 1280, VH = 800;
  function mods(ev) { return (ev.altKey ? 1 : 0) | (ev.ctrlKey ? 2 : 0) | (ev.metaKey ? 4 : 0) | (ev.shiftKey ? 8 : 0); }
  function Browser(p) {
    var ts = useState([]), targets = ts[0], setTargets = ts[1], sel = useState(""), target = sel[0], setTarget = sel[1];
    var fo = useState(true), follow = fo[0], setFollow = fo[1], ur = useState(""), url = ur[0], setUrl = ur[1], ed = useState(false), editing = ed[0], setEditing = ed[1];
    var st = useState("connecting"), state = st[0], setState = st[1];
    var fu = useState(false), full = fu[0], setFull = fu[1];
    var cv = useRef(null), wsRef = useRef(null), known = useRef({}), editRef = useRef(false), moveAt = useRef(0), buttons = useRef(0);
    editRef.current = editing;

    function refresh() {
      fetchJSON(CODE + "/browser/targets").then(function (r) {
        var list = r.targets || [];
        setTargets(list);
        // a tab the agent opens is shown at once (when following); the tab you picked stays until it closes
        var fresh = list.filter(function (t) { return !known.current[t.id]; });
        list.forEach(function (t) { known.current[t.id] = true; });
        setTarget(function (cur) {
          if (cur && list.some(function (t) { return t.id === cur; })) return (follow && fresh.length && Object.keys(known.current).length > 1) ? fresh[fresh.length - 1].id : cur;
          return list.length ? list[list.length - 1].id : "";
        });
        if (!r.up) setState("The browser is not running.");
      }, function (e) { setState(errText(e)); });
    }
    useEffect(function () { refresh(); return window.atriumEvery(refresh, 2500); }, [follow]);

    useEffect(function () {
      if (!target) return undefined;
      var dead = false, ws = new WebSocket((location.protocol === "https:" ? "wss:" : "ws:") + "//" + location.host + CODE + "/browser?" + q({ target: target }));
      ws.binaryType = "arraybuffer"; wsRef.current = ws; setState("connecting");
      ws.onopen = function () { setState("live"); };
      ws.onclose = function () { if (!dead) setState("The picture stopped. Pick the tab again or reload."); };
      ws.onmessage = function (ev) {
        if (typeof ev.data === "string") { try { var m = JSON.parse(ev.data); if (m.type === "url" && !editRef.current) setUrl(m.url); } catch (x) { /* ignore */ } return; }
        var c = cv.current; if (!c || !window.createImageBitmap) return;
        createImageBitmap(new Blob([ev.data], { type: "image/jpeg" })).then(function (bmp) { if (c.width !== bmp.width || c.height !== bmp.height) { c.width = bmp.width; c.height = bmp.height; c.style.aspectRatio = bmp.width + " / " + bmp.height; } c.getContext("2d").drawImage(bmp, 0, 0); if (bmp.close) bmp.close(); }, function () { /* a damaged frame */ });
      };
      return function () { dead = true; wsRef.current = null; try { ws.close(); } catch (x) { /* closed */ } };
    }, [target]);
    useEffect(function () { var t = targets.filter(function (x) { return x.id === target; })[0]; if (t && !editRef.current) setUrl(t.url === "about:blank" ? "" : t.url); }, [target]);

    function send(o) { var ws = wsRef.current; if (ws && ws.readyState === 1) ws.send(JSON.stringify(o)); }
    function pos(ev) { var r = cv.current.getBoundingClientRect(); return { x: Math.max(0, Math.min(cv.current.width, (ev.clientX - r.left) * (cv.current.width / r.width))), y: Math.max(0, Math.min(cv.current.height, (ev.clientY - r.top) * (cv.current.height / r.height))) }; }
    var BTN = ["left", "middle", "right"];
    function mouse(type) {
      return function (ev) {
        if (type === "mouseMoved") { var now = Date.now(); if (now - moveAt.current < 40) return; moveAt.current = now; }
        var o = pos(ev), btn = type === "mouseMoved" ? "none" : BTN[ev.button] || "left";
        if (type === "mousePressed") { buttons.current |= (1 << ev.button); cv.current.focus(); } if (type === "mouseReleased") buttons.current &= ~(1 << ev.button);
        send({ t: "mouse", type: type, x: o.x, y: o.y, button: btn, buttons: buttons.current, clickCount: type === "mouseMoved" ? 0 : Math.max(1, ev.detail || 1), modifiers: mods(ev) });
      };
    }
    function wheel(ev) { ev.preventDefault(); var o = pos(ev); send({ t: "wheel", x: o.x, y: o.y, dx: ev.deltaX, dy: ev.deltaY }); }
    function key(type) {
      return function (ev) {
        if ((ev.ctrlKey || ev.metaKey) && (ev.key === "v" || ev.key === "V")) return;      // pasting is handled by the paste event
        ev.preventDefault();
        var text = (type === "keyDown" && ev.key.length === 1 && !ev.ctrlKey && !ev.metaKey) ? ev.key : (type === "keyDown" && ev.key === "Enter") ? "\r" : "";
        send({ t: "key", type: type, key: ev.key, code: ev.code, vk: ev.keyCode, text: text, modifiers: mods(ev) });
      };
    }
    function paste(ev) { var t = ev.clipboardData && ev.clipboardData.getData("text"); if (t) { ev.preventDefault(); send({ t: "insert", text: t }); } }
    function go(ev) { ev.preventDefault(); if (url.trim()) send({ t: "nav", url: url.trim() }); setEditing(false); if (cv.current) cv.current.focus(); }
    /* the picture is readable in the panel at native size (scroll to pan); full view enlarges it to the whole
       window and asks the sidecar for a sharper cast while it is big */
    function toggleFull() { var next = !full; setFull(next); send({ t: "quality", value: next ? 80 : 62 }); }
    useEffect(function () {
      if (!full) return undefined;
      function onKey(ev) { if (ev.key === "Escape") toggleFull(); }
      window.addEventListener("keydown", onKey, true);
      return function () { window.removeEventListener("keydown", onKey, true); };
    }, [full]);
    function openTab() { post(CODE + "/browser/new", { url: "about:blank" }).then(function (r) { known.current[r.id] = true; refresh(); setTimeout(function () { setTarget(r.id); }, 300); }, function (e) { setState(errText(e)); }); }
    function closeTab(id) { post(CODE + "/browser/close", { id: id }).then(function () { refresh(); }, function () { /* gone */ }); }

    return h("div", { className: "cd-browser" },
      h("div", { className: "cd-btabs" }, targets.map(function (t) {
        return h("span", { key: t.id, className: "cd-btab" + (t.id === target ? " cd-on" : "") },
          h("button", { type: "button", className: "cd-btab-main", title: t.url, onClick: function () { setTarget(t.id); } }, (t.title || t.url || "New tab").slice(0, 22)),
          targets.length > 1 ? h("button", { type: "button", className: "cd-btab-x", "aria-label": "Close tab", onClick: function () { closeTab(t.id); } }, "×") : null);
      }), h("button", { type: "button", className: "cd-btn", "aria-label": "New tab", onClick: openTab }, "+")),
      h("form", { className: "cd-urlbar", onSubmit: go },
        h("button", { type: "button", className: "cd-btn", "aria-label": "Back", onClick: function () { send({ t: "history", dir: "back" }); } }, "←"),
        h("button", { type: "button", className: "cd-btn", "aria-label": "Forward", onClick: function () { send({ t: "history", dir: "forward" }); } }, "→"),
        h("button", { type: "button", className: "cd-btn", "aria-label": "Reload", onClick: function () { send({ t: "reload" }); } }, "⟳"),
        h("input", { className: "cd-input cd-url", "aria-label": "Address", placeholder: "Type an address and press Enter", value: url, onFocus: function () { setEditing(true); }, onBlur: function () { setEditing(false); }, onChange: function (e) { setUrl(e.target.value); } })),
      h("div", { className: "cd-bstate" }, h("label", { className: "cd-check" }, h("input", { type: "checkbox", checked: follow, onChange: function (e) { setFollow(e.target.checked); } }), " Show new tabs the agent opens"),
        h("span", { className: "cd-muted" }, state === "live" ? "live" : state),
        target ? h("button", { type: "button", className: "cd-btn", title: full ? "Return the picture to the panel (Esc)" : "Enlarge the picture to the full window", "aria-label": full ? "Back to panel" : "Full view", onClick: toggleFull }, full ? "⛶ Back" : "⛶ Full view") : null),
      target ? h("div", { className: full ? "cd-bfull" : "cd-bview-wrap" },
        full ? h("div", { className: "cd-bfull-bar" }, h("span", {}, url || "Full view"), h("button", { type: "button", className: "cd-btn", onClick: toggleFull }, "⛶ Back to panel (Esc)")) : null,
        h("canvas", { className: "cd-bview", ref: cv, width: VW, height: VH, tabIndex: 0, "aria-label": "Browser view. Click it to use your keyboard in the page.",
          onMouseMove: mouse("mouseMoved"), onMouseDown: mouse("mousePressed"), onMouseUp: mouse("mouseReleased"), onWheel: wheel, onContextMenu: function (e) { e.preventDefault(); },
          onKeyDown: key("keyDown"), onKeyUp: key("keyUp"), onPaste: paste }))
        : h("p", { className: "cd-muted" }, state === "connecting" ? "Starting the browser…" : state));
  }

  /* ---------- the page ---------- */
  /* p.embedded: drawn inside Chat, which owns the list of projects and sessions. Chat passes the project and the session to show
     (p.project, p.session: "" for a new one), hears about a session this page starts or leaves (p.onSession) and about lists that
     changed (p.onChanged) and about whether the open session is working (p.onStatus(id, "working" | "approval" | "")). Without it this is the /code page, which now shows the idea pipeline. */
  var SESSION_RE = /^atrium-chat-code[a-z0-9]{6,30}$/;
  function Page(p) {
    p = p || {};
    var emb = !!p.embedded;
    var cfg = UI.config(), agent = cfg.agentName || "Assistant";
    var sc = useState(null), setup = sc[0], setSetup = sc[1];
    var pr = useState([]), projects = pr[0], setProjects = pr[1];
    var cur = useState(emb ? (p.project || "") : pref("project", "")), project = cur[0], setProject = cur[1];
    var pn = useState(pref("panel", (window.innerWidth || 1200) >= 1100 ? "1" : "0") === "1"), panel = pn[0], setPanel = pn[1];   // the right-hand panel
    function togglePanel() { var n = !panel; setPanel(n); setPref("panel", n ? "1" : "0"); }
    if (emb && (p.project || "") !== project) setProject(p.project || "");
    var ss = useState([]), sessions = ss[0], setSessions = ss[1];
    var rl = useState([]), related = rl[0], setRelated = rl[1], ro_ = useState(false), readOnly = ro_[0], setReadOnly = ro_[1];   // a linked card's worker runs, shown read-only
    var sid = useState(""), session = sid[0], setSession = sid[1];
    var it = useState([]), items = it[0], setItems = it[1];
    var tx = useState(""), text = tx[0], setText = tx[1];
    var lv = useState(null), live = lv[0], setLive = lv[1];                       // { id, status, parts, controls, gen }
    var md = useState(pref("mode", "ask")), mode = md[0], setMode = md[1];
    var tb = useState("files"), tab = tb[0], setTab = tb[1];
    var fp = useState(""), file = fp[0], setFile = fp[1];
    var gs = useState(null), gstat = gs[0], setGstat = gs[1];
    var df = useState(null), diff = df[0], setDiff = df[1];
    var cps = useState([]), checkpoints = cps[0], setCheckpoints = cps[1];
    var base = useState(""), compare = base[0], setCompare = base[1];
    var stp = useState(0), stamp = stp[0], setStamp = stp[1];
    var tn = useState(0), termNonce = tn[0], setTermNonce = tn[1];
    var er = useState(""), err = er[0], setErr = er[1];
    var at_ = useState([]), atts = at_[0], setAtts = at_[1], dr_ = useState(false), dragging = dr_[0], setDragging = dr_[1], fileIn = useRef(null);   // files attached to the next message
    var fl = useState([]), files = fl[0], setFiles = fl[1];                       // every file in the project, for @mentions
    var ca = useState(0), caret = ca[0], setCaret = ca[1];
    var mi = useState(0), menuAt = mi[0], setMenuAt = mi[1];
    var mo = useState(false), menuOff = mo[0], setMenuOff = mo[1];                // Esc hides the menu until the text changes
    var nt = useState(""), note = nt[0], setNote = nt[1];                         // what a command printed (help, status)
    var boxRef = useRef(null);
    /* what is typed stays with its session (kept in this browser by the shared list's draft store): switching sessions brings it back */
    var DR = (window.__APP_SESSIONS__ && window.__APP_SESSIONS__.drafts) || { get: function () { return ""; }, set: function () {} };
    var textKey = useRef(""), textRef = useRef(text); textRef.current = text;
    function draftKey(id) { return projectRef.current ? "code:" + projectRef.current + ":" + (id || "new") : ""; }
    function switchText(key) { textKey.current = key; setText(DR.get(key)); }
    useEffect(function () { DR.set(textKey.current, text); }, [text]);
    var logRef = useRef(null), modeRef = useRef(mode), pendingSend = useRef(null), projectRef = useRef(project), sessionRef = useRef(session);
    modeRef.current = mode; projectRef.current = project; sessionRef.current = session;
    var running = !!(live && !TERMINAL[live.status]);
    var entries = timeline(items, live), tail = entries[entries.length - 1];
    var sq = useState([]), steers = sq[0], setSteers = sq[1];
    var qh = useState(false), queueHold = qh[0], setQueueHold = qh[1];          // a waiting message is being edited: the queue waits for it
    // inside Chat: tell the chat list whether this session is working or waiting for an approval (its status dot)
    var liveKind = running ? (live.controls && live.controls.length ? "approval" : "working") : "";
    useEffect(function () { if (emb && p.onStatus) p.onStatus(session, liveKind); }, [session, liveKind]);
    var parentRef = useRef(null), pendingFrom = useRef(null);   // the shared session list; the session a new one continues
    var ft = useState(""), fromTitle = ft[0], setFromTitle = ft[1];                    // said while a run worked: { text, state: sent | queued, run, after }

    useEffect(function () { fetchJSON(CODE + "/status").then(setSetup, function (e) { setSetup({ configured: false, up: false, error: errText(e) }); }); }, []);
    var listVersion = useRef(0);
    function loadProjects(firstVisit) {
      var version = ++listVersion.current;
      return fetchJSON(CODE + "/projects").then(function (r) {
        if (version !== listVersion.current) return;
        var rows = r.projects || [];
        setProjects(rows);
        if (!firstVisit || emb) return;                                          // inside Chat the project is Chat's choice
        if (!rows.length && !r.total) {
          return post(CODE + "/projects", { name: "scratch" }).then(function () { return loadProjects(); }).then(function () { setProject("scratch"); });
        }
        if (!rows.some(function (row) { return row.name === projectRef.current; })) setProject(rows.length ? rows[0].name : "");
      }).catch(function (e) { setErr(errText(e)); });
    }
    function loadSessions(p) { fetchJSON(CODE + "/sessions?" + q(p ? { project: p, all: "1" } : { all: "1" })).then(function (r) { if (p !== projectRef.current) return; setSessions(r.sessions || []); setRelated(r.related || []); }, function () { /* optional */ }); }
    useEffect(function () {
      if (!(setup && setup.configured && setup.up)) return;
      loadProjects(true);
    }, [setup]);
    useEffect(function () { if (!project) { setSessions([]); setRelated([]); } else if (setup && setup.configured && setup.up) loadSessions(project); }, [project, setup]);
    useEffect(function () { setPref("project", project); }, [project]);

    function loadGit() {
      if (!project) return;
      fetchJSON(CODE + "/git/status?" + q({ project: project })).then(setGstat, function () { setGstat(null); });
      fetchJSON(CODE + "/git/checkpoints?" + q({ project: project })).then(function (r) { setCheckpoints(r.checkpoints || []); }, function () { /* optional */ });
      var params = { project: project }; if (compare) params.base = compare;
      fetchJSON(CODE + "/git/diff?" + q(params)).then(setDiff, function (e) { setDiff({ diff: "", error: errText(e) }); });
    }
    useEffect(function () { loadGit(); }, [project, compare, stamp]);
    useEffect(function () { setAtts([]); }, [project]);
    useEffect(function () { setFiles([]); if (project) fetchJSON(CODE + "/files?" + q({ project: project })).then(function (r) { setFiles(r.files || []); }, function () { /* mentions are optional */ }); }, [project, stamp]);
    // a reload (or coming back to a project) reopens the session that was open there, and follows its turn if one is still working
    useEffect(function () { if (emb) return; var last = project ? pref("session." + project, "") : ""; if (SESSION_RE.test(last)) resume(last); else newSession(pendingFrom.current); pendingFrom.current = null; setFile(""); setCompare(""); }, [project]);
    // inside Chat: open the session Chat picked ("" = a new one), unless it is the one already open
    var wanted = emb ? (p.session || "") : "";
    useEffect(function () {
      if (!emb) return;
      if (wanted && wanted === sessionRef.current) return;
      if (p.readOnly && wanted) resume(wanted, true);                           // a linked card's worker run
      else if (SESSION_RE.test(wanted)) resume(wanted); else newSession(p.from || null);
      setFile(""); setCompare("");
    }, [project, wanted]);
    useEffect(function () { if (emb && p.draft) setText(String(p.draft)); }, [emb && p.draft]);       // text handed over to start with (never sent by itself)
    useEffect(function () { var el = logRef.current; if (el) el.scrollTop = el.scrollHeight; }, [entries.length, tail && tail.text && tail.text.length, live && live.controls && live.controls.length]);

    // Stored messages also change when a worker or another window owns the run.
    useEffect(function () {
      if (!session || !emb) return;
      var active = true, pending = false;
      function refresh() {
        if (pending) return;
        pending = true;
        fetchJSON(CODE + "/messages?" + q({ session_id: session })).then(function (r) {
          if (!active) return;
          setItems(build(r.messages || []));
        }, function () { /* the first message may not be stored yet */ }).finally(function () { pending = false; });
      }
      refresh();
      var stop = window.atriumEvery(refresh, 1500);
      return function () { active = false; stop(); };
    }, [session]);

    function openSession(id, ro) {
      if (id === session) return;
      resume(id, ro);
    }
    function resume(id, ro) {
      detachRun(); setItems([]); setSteers([]); setSession(id); sessionRef.current = id; setLive(null); setReadOnly(!!ro);
      switchText(ro ? "" : draftKey(id));
      if (ro) return;
      remember(id);
      reattach(id);
    }
    function remember(id) {
      if (projectRef.current) setPref("session." + projectRef.current, id || "");
      if (emb && p.onSession) p.onSession(id || "");
    }
    /* A turn may still be working in a session that is opened again (after a reload, or from the list): follow it, so its
       text, tool activity, Stop and messages added mid-turn all work as if the page had never left. */
    function reattach(id) {
      fetchJSON(CHAT + "/sessions/" + encodeURIComponent(id) + "/run").then(function (r) {
        var run = r && r.run;
        if (!run || !run.run_id || TERMINAL[run.status] || sessionRef.current !== id || pendingSend.current || stopFollow.current) return;
        setLive({ id: run.run_id, status: run.status || "running", parts: [], controls: [], gen: run.execution_generation });
        stopFollow.current = follow(run.run_id);
      }, function () { /* no way to tell: the session opens idle, as before */ });
    }
    /* follow a run: stream the answer text, poll the stored messages (tool calls and results) and the approvals */
    function follow(runId) {
      var alive = true, ctl = window.AbortController ? new AbortController() : null;
      fetch(CHAT + "/stream/" + encodeURIComponent(runId), { credentials: "same-origin", signal: ctl ? ctl.signal : undefined }).then(function (resp) {
        if (!resp.ok || !resp.body) return;
        var reader = resp.body.getReader(), dec = new TextDecoder(), buf = "";
        function pump() {
          return reader.read().then(function (r) {
            if (r.done || !alive) return;
            buf += dec.decode(r.value, { stream: true });
            var parts = buf.split(/\r?\n\r?\n/); buf = parts.pop();
            parts.forEach(function (chunk) {
              var line = chunk.split("\n").filter(function (l) { return l.indexOf("data:") === 0; }).map(function (l) { return l.slice(5).trim(); }).join("");
              if (!line) return;
              try { var ev = JSON.parse(line); setLive(function (c) { return c && c.id === runId ? addEvent(c, ev) : c; }); } catch (x) { /* ignore */ }
            });
            return pump();
          });
        }
        return pump();
      }).catch(function () { /* the polling below still finishes the run */ });
      var timer;
      function tick() {
        if (!alive) return;
        fetchJSON(CHAT + "/runs/" + runId).then(function (r) {
          if (!alive) return;
          var controls = r.pending_controls || [];
          if (modeRef.current === "auto" && controls.length) controls.forEach(function (c) { post(CHAT + "/runs/" + runId + "/approval", { request_id: c.request_id || c.prompt_id || c.id, execution_generation: r.execution_generation, choice: "once" }).catch(function () { /* decided already */ }); });
          setLive(function (c) { return c && c.id === runId ? Object.assign({}, c, { status: r.status, parts: TERMINAL[r.status] ? addOutput(c.parts || [], r.output) : c.parts, controls: modeRef.current === "auto" ? [] : controls, gen: r.execution_generation, error: r.error }) : c; });
          if (TERMINAL[r.status]) {
            alive = false; if (ctl) ctl.abort();
            // what the run accepted but ended before reading goes as the next message
            var left = typeof r.pending_steer === "string" ? r.pending_steer : "";
            if (left) setSteers(function (c) { return c.map(function (x) { return x.run === runId && x.state === "sent" && left.indexOf(x.text) >= 0 ? Object.assign({}, x, { state: "queued" }) : x; }); });
            setStamp(function (n) { return n + 1; }); loadSessions(projectRef.current); loadProjects();
            if (emb && p.onChanged) p.onChanged();
            return;
          }
          timer = setTimeout(tick, 1400);
        }, function () { if (alive) timer = setTimeout(tick, 2500); });
      }
      timer = setTimeout(tick, 900);
      return function () { alive = false; clearTimeout(timer); if (ctl) ctl.abort(); };
    }
    var stopFollow = useRef(null);
    function detachRun() {
      pendingSend.current = null;
      if (stopFollow.current) { stopFollow.current(); stopFollow.current = null; }
    }
    useEffect(function () { return detachRun; }, []);

    /* ---- slash commands and @file mentions (the text rules live in compose.js) ---- */
    var cmdHits = menuOff ? [] : C.matchCommands(text);
    var mention = menuOff || cmdHits.length ? null : C.mentionAt(text, caret);
    var fileHits = mention ? C.rankFiles(files, mention.query, 8) : [];
    var menu = cmdHits.length ? cmdHits.map(function (c) { return { key: c.name, label: "/" + c.name + (c.args ? " " + c.args : ""), hint: c.hint, cmd: c }; })
      : fileHits.map(function (f) { return { key: f, label: f, hint: "", file: f }; });
    var menuSel = Math.min(menuAt, Math.max(0, menu.length - 1));
    function typed(e) { setText(e.target.value); setCaret(e.target.selectionStart); setMenuAt(0); setMenuOff(false); }
    function focusBox(pos) { setTimeout(function () { var b = boxRef.current; if (!b) return; b.focus(); if (typeof pos === "number") { try { b.setSelectionRange(pos, pos); } catch (x) { /* not focusable */ } } }, 0); }
    function pick(item, fillOnly) {
      if (item.file) { var r = C.applyMention(text, caret, mention, item.file); setText(r.text); setCaret(r.caret); focusBox(r.caret); return; }
      if (fillOnly || item.cmd.args) { var v = "/" + item.cmd.name + " "; setText(v); setCaret(v.length); focusBox(v.length); return; }
      runCommand({ command: item.cmd, name: item.cmd.name, arg: "" }); focusBox();
    }
    function boxKey(e) {
      if (menu.length) {
        if (e.key === "ArrowDown") { e.preventDefault(); setMenuAt((menuSel + 1) % menu.length); return; }
        if (e.key === "ArrowUp") { e.preventDefault(); setMenuAt((menuSel + menu.length - 1) % menu.length); return; }
        if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) { e.preventDefault(); pick(menu[menuSel], e.key === "Tab"); return; }
        if (e.key === "Escape") { e.preventDefault(); setMenuOff(true); return; }
      }
      if (e.key === "Enter" && e.altKey && running) { e.preventDefault(); queueNow(); return; }
      if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); send(); }
    }
    function runCommand(p) {
      var c = p.command; setErr("");
      if (!c) { setErr("There is no command called /" + p.name + ". Type /help to see them all."); return; }
      if (c.kind === "ask") { if (running) { setErr("Wait for this run to finish, or stop it first."); return; } sendText(c.prompt + (p.arg ? "\n\n" + p.arg : "")); return; }
      setText(""); setNote("");
      if (c.name === "help") setNote(C.COMMANDS.map(function (x) { var l = "/" + x.name + (x.args ? " " + x.args : ""); return l + new Array(Math.max(2, 20 - l.length)).join(" ") + x.hint; }).join("\n") + "\n\nType @ and part of a file name to point " + agent + " at a file.");
      else if (c.name === "new") newSession();
      else if (c.name === "stop") { if (running) stop(); else setNote("Nothing is running."); }
      else if (c.name === "rewind") { if (running) setErr("Stop the run before rewinding."); else if (checkpoints.length) rewind(checkpoints[0]); else setNote("There are no restore points yet. One is saved before each message."); }
      else if (c.name === "diff") showTab("changes");
      else if (c.name === "files" || c.name === "terminal" || c.name === "browser") showTab(c.name);
      else if (c.name === "mode") {
        var a = p.arg.toLowerCase();
        if (a === "ask" || a === "auto") { pickMode(a); setNote(a === "ask" ? "Permissions: you are asked before each risky step." : "Permissions: everything is approved for you."); }
        else setNote("Permissions are set to: " + (mode === "auto" ? "approve everything (auto)" : "ask me (ask)") + ". Use /mode ask or /mode auto to change it.");
      }
      else if (c.name === "status") {
        var ch = gstat && gstat.changes ? gstat.changes : [];
        setNote("Project: " + (projectLabel || "none") + "\nBranch: " + (gstat && gstat.git ? (gstat.branch === "HEAD" ? "no commits yet" : gstat.branch) : "not a git project") +
          "\nChanged files: " + ch.length + "\nRestore points: " + checkpoints.length + "\nPermissions: " + (mode === "auto" ? "approve everything" : "ask me") + "\nSession: " + (session ? "open" : "new"));
      }
    }

    /* ---- attachments: a file is saved in the project's attachments folder and named in the message like an @file ---- */
    function addFiles(list) {
      if (!project || !list || !list.length) return;
      setErr("");
      Array.prototype.slice.call(list, 0, 10).forEach(function (f) {
        var id = "a" + Date.now() + Math.random().toString(36).slice(2, 6), fname = f.name || ("pasted-" + Date.now() + (/^image\//.test(f.type) ? "." + f.type.slice(6).replace("jpeg", "jpg") : ""));
        if (f.size > 25000000) { setErr(fname + " is over the 25 MB limit."); return; }
        if (!f.size) { setErr(fname + " is empty."); return; }
        setAtts(function (c) { return c.concat([{ id: id, name: fname, size: f.size, state: "up" }]); });
        fetchJSON(CODE + "/upload?" + q({ project: project, name: fname }), { method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: f }).then(function (r) {
          setAtts(function (c) { return c.map(function (a) { return a.id === id ? Object.assign({}, a, { state: "ok", path: r.path }) : a; }); }); setStamp(function (n) { return n + 1; });
        }, function (e) {
          setAtts(function (c) { return c.filter(function (a) { return a.id !== id; }); }); setErr("Could not attach " + fname + ": " + errText(e));
        });
      });
    }
    function dropped(e) { e.preventDefault(); setDragging(false); if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length) addFiles(e.dataTransfer.files); }
    function pastedFiles(e) { var fl2 = e.clipboardData && e.clipboardData.files; if (fl2 && fl2.length) { e.preventDefault(); addFiles(fl2); } }
    var uploading = atts.some(function (a) { return a.state === "up"; });
    function kb(n) { return n < 1024 ? n + " B" : n < 1048576 ? Math.round(n / 1024) + " KB" : (n / 1048576).toFixed(1) + " MB"; }

    function send() {
      var t = text.trim();
      if ((!t && !atts.length) || !project || uploading) return;
      var cmd = C.parseCommand(t);
      if (cmd) { runCommand(cmd); return; }
      if (running) { steer(t); return; }
      var ready = atts.filter(function (a) { return a.state === "ok"; });
      if (ready.length) { t = (t || "Please look at the attached file" + (ready.length > 1 ? "s" : "") + ".") + "\n\nAttached: " + ready.map(function (a) { return "@" + a.path; }).join(" "); setAtts([]); }
      sendText(t);
    }
    /* While a run works, a message goes to the agent after its next tool call without stopping it (attachments wait
       for the next message). If the run can no longer take it, it is sent as the next message once the run ends. */
    function steer(t) {
      if (!t || readOnly) return;
      var last = entries[entries.length - 1];
      var s = { id: "s" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6), text: t, state: "sent", run: live && live.id,
                after: last ? last.id : "", afterText: last && last.kind === "user" ? last.text : null };
      setErr(""); setText(""); setNote("");
      setSteers(function (c) { return c.concat([s]); });
      function later() { setSteers(function (c) { return c.map(function (x) { return x.id === s.id ? Object.assign({}, x, { state: "queued" }) : x; }); }); }
      if (!s.run || t.length > 8000) { later(); return; }
      post(CHAT + "/runs/" + encodeURIComponent(s.run) + "/steer", { text: t }).catch(later);
    }
    /* Queue instead (Alt+Enter, or the queue button): it waits above the box, can still be changed or taken back, and goes as the next message */
    function queueNow() {
      var t = text.trim();
      if (!running || !t || readOnly || C.parseCommand(t)) return;
      setErr(""); setText(""); setNote("");
      setSteers(function (c) { return c.concat([{ id: "s" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6), text: t, state: "queued", run: live && live.id, after: "", afterText: null }]); });
    }
    function editQueued(id, t) { setSteers(function (c) { return t ? c.map(function (x) { return x.id === id ? Object.assign({}, x, { text: t }) : x; }) : c.filter(function (x) { return x.id !== id; }); }); }
    function removeQueued(id) { setSteers(function (c) { return c.filter(function (x) { return x.id !== id; }); }); }
    useEffect(function () {
      if (running || pendingSend.current || queueHold) return;
      var waiting = steers.filter(function (x) { return x.state === "queued"; });
      if (!waiting.length) return;
      var t = waiting.map(function (x) { return x.text; }).join("\n\n");
      setSteers(function (c) { return c.filter(function (x) { return x.state !== "queued"; }); });
      if (readOnly || (live && live.status === "cancelled")) { setText(function (p) { return p && p.trim() ? t + "\n\n" + p : t; }); return; }   // stopped: back into the box
      sendText(t, true);
    }, [running, steers, queueHold]);

    function sendText(t, keepDraft) {
      if (pendingSend.current || running || readOnly || !project) return;
      var request = {};
      pendingSend.current = request;
      setLive({ status: "starting", parts: [], controls: [], asked: t.trim() });
      setErr(""); if (!keepDraft) setText(""); setNote("");
      setItems(function (c) { return c.concat([{ kind: "user", text: t, id: "tmp" + Date.now() }]); });
      var body = { project: project, message: t, session_id: session || undefined };
      if (!session && parentRef.current) body.parent_session = parentRef.current.id;   // a new session started from another one
      parentRef.current = null; setFromTitle("");
      post(CODE + "/send", body).then(function (r) {
        if (pendingSend.current !== request) return;
        pendingSend.current = null;
        if (textKey.current === draftKey("")) { var left = textRef.current; DR.set(textKey.current, ""); textKey.current = draftKey(r.session_id); DR.set(textKey.current, left); }   // the new session's box is now its own
        setSession(r.session_id); sessionRef.current = r.session_id; remember(r.session_id); setLive({ id: r.run_id, status: "started", parts: [], controls: [], asked: t.trim() });
        if (stopFollow.current) stopFollow.current();
        stopFollow.current = follow(r.run_id);
      }, function (e) {
        if (pendingSend.current !== request) return;
        pendingSend.current = null; setLive(null); setErr(errText(e));
      });
    }
    function decide(c, choice) { post(CHAT + "/runs/" + live.id + "/approval", { request_id: c.request_id || c.prompt_id || c.id, execution_generation: live.gen, choice: choice }).catch(function (e) { setErr(errText(e)); }); }
    function stop() { if (live && live.id) fetchJSON(CHAT + "/runs/" + live.id + "/stop", { method: "POST" }).catch(function (e) { setErr(errText(e)); }); }
    function newSession(from) {                                                // from: the session this one continues (a hand-off), if any
      detachRun(); setSession(""); sessionRef.current = ""; remember(""); setItems([]); setSteers([]); setLive(null); setReadOnly(false);
      switchText(draftKey(""));
      parentRef.current = from && typeof from.id === "string" ? { id: from.id, title: from.title || "" } : null; setFromTitle(parentRef.current ? parentRef.current.title || "an earlier session" : "");
    }
    var selected = projects.find(function (p) { return p.name === project; });
    var projectLabel = selected && selected.label || project;
    function rewind(c) {
      if (!window.confirm("Put " + project + " back the way it was at \"" + c.label + "\"? Anything changed since will be undone (a restore point of right now is saved first).")) return;
      post(CODE + "/git/rewind", { project: project, ref: c.ref }).then(function () { setStamp(function (n) { return n + 1; }); }, function (e) { setErr(errText(e)); });
    }
    function pickMode(m) { setMode(m); setPref("mode", m); }

    if (!setup) return h("div", { className: "cd-page" }, h(window.__APP_UI__.kit.Loading, { label: "Loading…" }));
    if (!setup.configured) return h("div", { className: "cd-page" }, h("h1", null, "Coding workspace"), h("div", { className: "cd-note" }, "The coding workspace is not set up on this install yet. It needs the workspace service (see ", h("code", null, "code-sidecar/"), ") and the CODE_URL and CODE_TOKEN settings."));
    if (!setup.up) return h("div", { className: "cd-page" }, h("h1", null, "Coding workspace"), h("div", { className: "cd-note" }, "The coding workspace service is not answering. Check that its container is running."));

    var tabBtn = function (id, label) { return h("button", { type: "button", role: "tab", "aria-selected": tab === id ? "true" : "false", className: "cd-tab" + (tab === id ? " cd-on" : ""), onClick: function () { setTab(id); } }, label); };
    var changes = gstat && gstat.changes ? gstat.changes.length : 0;
    // the agent's words are drawn by the shared renderer (markdown, tables, charts, diagrams); the person's own stay plain text
    function said(text, agentSaid, streaming) {
      var MD = window.AtriumMarkdown;
      return agentSaid && MD ? h("div", { className: "cd-text cd-md atc-md" }, MD.render(text, { chat: true, streaming: streaming })) : h("div", { className: "cd-text" }, text);
    }
    function replyBody(message, latest, agentSaid, streaming) {
      var decision = latest && session && !readOnly && !running && (!live || live.status === "completed") && C.parseChoices(message);
      if (!decision) return said(message, agentSaid, streaming);
      return h("div", null,
        said(decision.question, agentSaid, false),
        h("div", { className: "cd-choices", role: "group", "aria-label": "Reply options" }, decision.choices.map(function (choice, index) {
          return h("button", { key: index, type: "button", className: "cd-btn" + (choice.recommended ? " cd-primary" : ""),
            onClick: function () { sendText(choice.label, true); } }, choice.label, choice.recommended ? " (Recommended)" : "");
        })));
    }
    // a message said while the run worked sits after what was on screen when it was sent
    var steerAfter = {}, steerEnd = [];
    steers.forEach(function (s) {
      if (s.state === "queued" && window.__APP_SESSIONS__ && window.__APP_SESSIONS__.QueuePanel) return;   // waiting ones sit in the queue above the box
      var at = -1;
      for (var i = entries.length - 1; i >= 0 && at < 0; i--) if ((s.after && entries[i].id === s.after) || (s.afterText !== null && entries[i].kind === "user" && entries[i].text === s.afterText)) at = i;
      if (at < 0) steerEnd.push(s); else (steerAfter[at] = steerAfter[at] || []).push(s);
    });
    function steerRow(s) {
      return h("div", { key: s.id, className: "cd-msg cd-user cd-steered" }, h("div", { className: "cd-text" }, s.text),
        h("div", { className: "cd-steer-note" }, s.state === "queued" ? "Sends when " + agent + " finishes" : "Sent while working"));
    }
    var rows = [];
    // the agent's name heads its turn; remarks between tool steps follow without it, the way a coding terminal shows them
    entries.forEach(function (m, i) {
      var prev = entries[i - 1], cont = m.kind === "assistant" && prev && prev.kind !== "user";
      rows.push(m.kind === "tool" ? h(ToolBlock, { key: m.id, tool: m.tool, live: running })
        : h("div", { key: m.id, className: "cd-msg cd-" + m.kind + (cont ? " cd-cont" : "") }, m.kind === "assistant" && !cont ? h("div", { className: "cd-who" }, agent) : null, replyBody(m.text, m.kind === "assistant" && i === entries.length - 1, m.kind === "assistant", running && i === entries.length - 1)));
      (steerAfter[i] || []).forEach(function (s) { rows.push(steerRow(s)); });
    });
    steerEnd.forEach(function (s) { rows.push(steerRow(s)); });
    /* The /code page is the idea pipeline now; coding conversations live in Chat, and "chat about this" opens one there. */
    if (!emb) {
      if (!window.__APP_PIPELINE__) return h("div", { className: "cd-page" }, h("div", { className: "cd-note" }, "Coding conversations are in ", h("a", { href: "/chat" }, "Chat"), "."));
      return h("div", { className: "cd-page" },
        h("div", { className: "cd-pipe-head" }, h("h1", null, "Idea pipeline"), h("a", { className: "cd-btn", href: "/chat" }, "Open coding chats in Chat")),
        h(window.__APP_PIPELINE__, { mode: mode, onProjects: loadProjects, project: project, projects: projects.map(function (x) { return x.name; }), onPick: function (n) { setProject(n); setPref("project", n); },
          onChat: function (name, firstText) { window.location.href = "/chat?" + q(firstText ? { project: name, draft: String(firstText).slice(0, 6000) } : { project: name }); } }));
    }
    function showTab(id) { setTab(id); if (!panel) togglePanel(); }
    return h("div", { className: "cd-page cd-emb" },
      h("div", { className: "cd-layout" + (panel ? "" : " cd-nopanel") },
        h("section", { className: "cd-main", "aria-label": "Conversation" },
          h("div", { className: "cd-bar" },
            p.onMenu ? h("button", { type: "button", className: "hx-iconbtn hx-menu", "aria-label": "Show chats", onClick: p.onMenu }, "☰") : null,
            h("span", { className: "cd-bar-title" }, h("span", { className: "cd-bar-proj" }, "📁 " + (projectLabel || "No project")), h("span", { className: "cd-bar-name" }, p.title || (session ? "" : "New session"))),
            gstat && gstat.git ? h("span", { className: "cd-chip" }, "⎇ " + (gstat.branch === "HEAD" ? "no commits yet" : gstat.branch)) : null,
            changes ? h("button", { type: "button", className: "cd-chip cd-chip-btn", onClick: function () { showTab("changes"); } }, changes + " changed") : null,
            h("span", { style: { flex: 1 } }),
            h("button", { type: "button", className: "hx-iconbtn" + (panel ? " hx-on" : ""), "aria-pressed": panel ? "true" : "false", title: panel ? "Hide the files, changes, terminal and browser panel" : "Show the files, changes, terminal and browser panel", "aria-label": panel ? "Hide side panel" : "Show side panel", onClick: togglePanel },
              h("svg", { viewBox: "0 0 24 24", width: 18, height: 18, fill: "none", stroke: "currentColor", strokeWidth: 1.8, "aria-hidden": "true" }, h("rect", { x: 3, y: 4, width: 18, height: 16, rx: 2.5 }), h("path", { d: "M15 4v16" })))),
          readOnly ? h("div", { className: "cd-cmdnote", role: "status" }, "Read only: this is one of " + agent + "'s worker sessions on the linked card. Start a new session to give her something to do here.") : null,
          h("div", { className: "cd-log", ref: logRef, role: "log", "aria-live": "polite" },
            rows.length || live ? [rows,
              running && !(tail && tail.live && tail.kind === "assistant") && !(live && live.controls && live.controls.length) ? h("div", { key: "busy", className: "cd-working" }, h("i", { className: "cd-dot" }), agent + " is working…") : null,
              live && live.controls && live.controls.length ? h("div", { key: "ctl", className: "cd-approve", role: "alert" }, live.controls.map(function (c, i) {
                return h("div", { key: i, className: "cd-approve-row" }, h("span", null, agent + " wants to: " + String(c.title || c.description || c.prompt || c.command || "do something")),
                  h("button", { type: "button", className: "cd-btn cd-primary", onClick: function () { decide(c, "once"); } }, "Allow once"), h("button", { type: "button", className: "cd-btn", onClick: function () { decide(c, "deny"); } }, "Deny"));
              })) : null,
              live && live.status && TERMINAL[live.status] && live.status !== "completed" ? h("div", { key: "fail", className: "cd-err" }, "That run ended: " + live.status + (live.error ? " (" + live.error + ")" : "")) : null]
              : h("div", { className: "cd-empty" }, h("h2", null, project ? "What are we building in " + projectLabel + "?" : "Create a project to begin"), fromTitle ? h("p", { className: "cd-chip cd-from" }, "Continues from \u201c" + fromTitle + "\u201d") : null, h("p", { className: "cd-muted" }, "Tell " + agent + " what to do. Every tool she uses shows up here, and a restore point is saved before each message."))),
          err ? h("div", { className: "cd-err", role: "alert" }, err) : null,
          note ? h("div", { className: "cd-cmdnote", role: "status" }, h("pre", { className: "cd-pre" }, note), h("button", { type: "button", className: "cd-btn", "aria-label": "Close", onClick: function () { setNote(""); } }, "×")) : null,
          window.__APP_SESSIONS__ && window.__APP_SESSIONS__.QueuePanel ? h(window.__APP_SESSIONS__.QueuePanel, { agent: agent, items: steers.filter(function (x) { return x.state === "queued"; }),
            onSave: editQueued, onRemove: removeQueued, onHold: setQueueHold }) : null,
          h("div", { className: "cd-compose hx-bar1" + (/\n/.test(text) || text.length > 80 ? " hx-expanded" : "") + (dragging ? " cd-drop" : ""), onDragOver: function (e) { if (project) { e.preventDefault(); setDragging(true); } }, onDragLeave: function (e) { if (!e.currentTarget.contains(e.relatedTarget)) setDragging(false); }, onDrop: dropped },
            atts.length ? h("div", { className: "cd-atts", "aria-label": "Attached files" }, atts.map(function (a) { return h("span", { key: a.id, className: "cd-att" + (a.state === "up" ? " cd-att-up" : "") }, h("span", { className: "cd-att-name" }, a.name), h("span", { className: "cd-att-size" }, a.state === "up" ? "uploading…" : kb(a.size)), h("button", { type: "button", className: "cd-att-x", "aria-label": "Remove " + a.name, onClick: function () { setAtts(function (c) { return c.filter(function (x) { return x.id !== a.id; }); }); } }, "×")); })) : null,
            menu.length ? h("div", { className: "cd-menu", role: "listbox", id: "cd-menu", "aria-label": cmdHits.length ? "Commands" : "Files" }, menu.map(function (it, i) {
              return h("button", { key: it.key, type: "button", role: "option", "aria-selected": i === menuSel ? "true" : "false", className: "cd-menu-item" + (i === menuSel ? " cd-on" : ""),
                onMouseDown: function (e) { e.preventDefault(); }, onClick: function () { pick(it, false); } }, h("span", { className: "cd-menu-label" }, it.label), it.hint ? h("span", { className: "cd-menu-hint" }, it.hint) : null);
            })) : null,
            h("input", { type: "file", multiple: true, ref: fileIn, className: "cd-file-in", tabIndex: -1, "aria-hidden": "true", onChange: function (e) { addFiles(e.target.files); e.target.value = ""; } }),
            h("button", { type: "button", className: "hx-plus", disabled: !project || readOnly, title: "Attach files (or drop or paste them here)", "aria-label": "Attach files", onClick: function () { if (fileIn.current) fileIn.current.click(); } },
              h("svg", { viewBox: "0 0 24 24", width: 18, height: 18, fill: "none", stroke: "currentColor", strokeWidth: 2, strokeLinecap: "round", "aria-hidden": "true" }, h("path", { d: "M12 5v14M5 12h14" }))),
            h("textarea", { className: "cd-text-in hx-field", ref: boxRef, rows: 1, maxLength: 12000, "aria-label": "Message", "aria-controls": menu.length ? "cd-menu" : undefined, disabled: !project || readOnly,
              title: running ? "Enter adds it after the next step · Alt+Enter queues it" : "Enter to send · / for commands · @ for files",
              placeholder: !project ? "Create or pick a project first" : running ? "Add to what " + agent + " is doing…" : "Ask " + agent + " to build, fix or explain in " + projectLabel, value: text,
              onChange: typed, onPaste: pastedFiles, onKeyDown: boxKey, onKeyUp: function (e) { if (e.target.selectionStart !== caret) setCaret(e.target.selectionStart); }, onClick: function (e) { setCaret(e.target.selectionStart); } }),
            h("div", { className: "hx-tools" },
              h("div", { className: "hx-options" },
                window.AtriumContextMeter && session ? h(window.AtriumContextMeter, { key: session, id: session, busy: running }) : null,
                window.__APP_HX__ ? h(window.__APP_HX__.HxMenu, { label: "Permissions: " + (mode === "auto" ? "Approve everything" : "Ask me first"), className: "hx-pill-btn",
                  trigger: [h("span", { key: "l" }, mode === "auto" ? "Approve everything" : "Ask me first"), h(window.__APP_HX__.Caret, { key: "c" })] }, function (close) {
                  return [h("div", { key: "h", className: "hx-pop-head" }, "When " + agent + " wants to do something risky")].concat([["ask", "Ask me first", "You approve each risky step"], ["auto", "Approve everything", "Nothing waits for you"]].map(function (o) {
                    return h("button", { key: o[0], type: "button", role: "menuitemradio", "aria-checked": mode === o[0] ? "true" : "false", className: "hx-pop-row", onClick: function () { close(); pickMode(o[0]); } },
                      h("span", { className: "hx-pop-main" }, o[1], h("span", { className: "hx-pop-note" }, o[2])), h("span", { className: "hx-check", "aria-hidden": "true" }, mode === o[0] ? "✓" : ""));
                  }));
                }) : h("label", { className: "hx-pill" }, h("select", { className: "hx-pill-select", value: mode, "aria-label": "Permissions", onChange: function (e) { pickMode(e.target.value); } }, h("option", { value: "ask" }, "Ask me first"), h("option", { value: "auto" }, "Approve everything")))),
              running ? h("button", { type: "button", className: "hx-iconbtn hx-queue-btn", "aria-label": "Queue for after this turn", title: "Send when " + agent + " finishes (Alt+Enter; you can still change it)", disabled: readOnly || !text.trim(), onClick: queueNow },
                h("svg", { viewBox: "0 0 24 24", width: 16, height: 16, fill: "none", stroke: "currentColor", strokeWidth: 2, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": "true" }, h("path", { d: "M12 3 3 8l9 5 9-5-9-5zM3 13l9 5 9-5M3 18l9 5 9-5" }))) : null,
              running && live.id ? h("button", { type: "button", className: "hx-stop", onClick: stop, "aria-label": "Stop", title: "Stop " + agent }, h("span", { className: "hx-stop-sq" })) : null,
              h("button", { type: "button", className: "hx-send", "aria-label": "Send", disabled: !project || readOnly || uploading || (!text.trim() && !atts.length) || (running && !text.trim()), onClick: send, title: running ? agent + " reads it after the next step, without stopping" : "Send" },
                h("svg", { viewBox: "0 0 24 24", width: 18, height: 18, fill: "none", stroke: "currentColor", strokeWidth: 2.2, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": "true" }, h("path", { d: "M12 19V5M5 12l7-7 7 7" }))),
            h("span", { className: "hx-glow", "aria-hidden": "true" })))),
        panel ? h("aside", { className: "cd-right", "aria-label": "Project tools" },
          h("div", { className: "cd-tabs", role: "tablist" }, tabBtn("files", "Files"), tabBtn("changes", "Changes" + (changes ? " (" + changes + ")" : "")), tabBtn("terminal", "Terminal"), tabBtn("browser", "Browser")),
          !project && tab !== "browser" ? h("div", { className: "cd-pane" }, h("p", { className: "cd-muted" }, "Pick or create a project on the left first. The files, changes and terminal belong to a project.")) : null,
          project && tab === "files" ? h("div", { className: "cd-pane" }, [h(Tree, { key: "t", project: project, stamp: stamp, current: file, onOpen: setFile }), h(FileView, { key: "f", project: project, path: file, stamp: stamp, onSaved: function () { setStamp(function (n) { return n + 1; }); } })]) : null,
          project && tab === "changes" ? h("div", { className: "cd-pane" },
            h("div", { className: "cd-row" }, h("label", { className: "cd-muted" }, "Compare with "),
              h("select", { className: "cd-select", value: compare, "aria-label": "Compare with", onChange: function (e) { setCompare(e.target.value); } }, h("option", { value: "" }, "last commit"), checkpoints.map(function (c) { return h("option", { key: c.ref, value: c.ref }, c.label + " · " + ago(c.time)); }))),
            diff && diff.error ? h("p", { className: "cd-muted" }, diff.error) : h(Diff, { text: diff && diff.diff }),
            checkpoints.length ? h("div", { className: "cd-cps" }, h("div", { className: "cd-label" }, "Restore points"), checkpoints.slice(0, 10).map(function (c) { return h("div", { key: c.ref, className: "cd-cp" }, h("span", null, c.label || "checkpoint", h("small", null, " · " + ago(c.time))), h("button", { type: "button", className: "cd-btn", onClick: function () { rewind(c); } }, "Rewind")); })) : null) : null,
          tab === "browser" ? h("div", { className: "cd-pane cd-pane-term" }, h(Browser, null)) : null,
          project && tab === "terminal" ? h("div", { className: "cd-pane cd-pane-term" }, h(Term, { project: project, nonce: termNonce, onReconnect: function () { setTermNonce(termNonce + 1); } })) : null) : null));
  }

  REG.register("code-page", Page);
  window.__APP_CODE_CHAT__ = function (props) { return h(Page, Object.assign({}, props, { embedded: true })); };   // Chat draws coding sessions with this
})();
