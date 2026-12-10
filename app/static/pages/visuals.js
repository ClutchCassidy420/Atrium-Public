/**
 * Atrium: rich visual answers in chat (charts, diagrams, interactive visuals).
 *
 * The agent writes a fenced block and the chat draws it in place:
 *   ```chart    a small JSON spec, drawn here as plain SVG (bar, line, scatter, pie, donut, progress, gauge, timeline)
 *   ```mermaid  a Mermaid diagram (flowchart, sequence, timeline...), drawn by a pinned copy of Mermaid loaded only when needed
 *   ```widget   a small HTML page (a calculator, a slider) run in a sandboxed frame with no network and no access to this page
 * The agent-facing formats are in docs/VISUALS.md.
 *
 * Safety: charts are built as plain element descriptions and turned into React elements, so every text the agent wrote is set as
 * text, never parsed as markup. Mermaid output is parsed as SVG and copied over through an allowlist (no scripts, no event handlers,
 * no outside links). Widgets never run in this page: they run in /static/pages/visual-frame.html inside an iframe sandbox without
 * same-origin, under a content policy that blocks every network request. Anything that cannot be drawn falls back to its source.
 *
 * The first part (spec parsing, layout, descriptions) is plain JavaScript and is tested under node (tests/visuals.test.js).
 * The second part (React components) only runs in the browser.
 */
(function (root, factory) {
  var api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.AtriumVisuals = api;
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  var MAX_SPEC = 60000;          // characters in a chart spec
  var MAX_MERMAID = 20000;       // characters in a diagram
  var MAX_WIDGET = 120000;       // characters in a widget page
  var MAX_LABELS = 60, MAX_SERIES = 8, MAX_POINTS = 500, MAX_SLICES = 12, MAX_ITEMS = 24, MAX_EVENTS = 40;
  var W = 640;                   // the SVG drawing width; it scales to the bubble

  var LANGS = { chart: "chart", charts: "chart", mermaid: "mermaid", diagram: "mermaid", widget: "widget", interactive: "widget" };
  function langOf(lang) { return LANGS[String(lang || "").toLowerCase()] || ""; }

  /* ---------- small helpers ---------- */

  function str(v, cap) {
    if (v === null || v === undefined) return "";
    if (typeof v === "number" || typeof v === "boolean") v = String(v);
    if (typeof v !== "string") return "";
    v = v.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "").trim();
    return cap && v.length > cap ? v.slice(0, cap - 1) + "…" : v;
  }

  // a number from a number or a forgiving string: "1,200", "$5", "45%", " 3.5 "
  function num(v) {
    if (typeof v === "number") return isFinite(v) ? v : NaN;
    if (typeof v !== "string") return NaN;
    var s = v.replace(/[\s,$€£¥%]/g, "");
    if (!/^[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?$/i.test(s)) return NaN;
    var n = parseFloat(s);
    return isFinite(n) ? n : NaN;
  }

  function pick(o, names) {
    for (var i = 0; i < names.length; i++) if (o && Object.prototype.hasOwnProperty.call(o, names[i]) && o[names[i]] !== undefined && o[names[i]] !== null) return o[names[i]];
    return undefined;
  }

  var STATUS = { good: "good", ok: "good", success: "good", green: "good", done: "good", complete: "good", completed: "good", pass: "good",
    warn: "warn", warning: "warn", caution: "warn", amber: "warn", yellow: "warn", orange: "warn", pending: "warn", "in progress": "warn", active: "warn",
    bad: "bad", error: "bad", danger: "bad", critical: "bad", red: "bad", fail: "bad", failed: "bad", late: "bad", blocked: "bad",
    neutral: "neutral", info: "neutral", none: "neutral", grey: "neutral", gray: "neutral", planned: "neutral" };
  function status(v) { return STATUS[str(v).toLowerCase()] || ""; }

  /* Parse a spec the way a model might write it: plain JSON first; then the same with comments, trailing commas and curly
     quotes removed. Returns { value } or { error }. */
  function parseLoose(text) {
    var src = String(text || "");
    if (src.length > MAX_SPEC) return { error: "The chart spec is too long." };
    src = src.replace(/^﻿/, "").trim();
    if (!src) return { error: "The chart spec is empty." };
    try { return { value: JSON.parse(src) }; } catch (x) { /* try the forgiving pass */ }
    var fixed = src.replace(/[“”]/g, "\"").replace(/[‘’]/g, "'")
      .replace(/^\s*\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "").replace(/,(\s*[}\]])/g, "$1");
    try { return { value: JSON.parse(fixed) }; } catch (e) { return { error: "The chart spec is not valid JSON (" + str(e && e.message, 120) + ")." }; }
  }

  var TYPES = { bar: ["bar"], bars: ["bar"], column: ["bar"], columns: ["bar"], histogram: ["bar"],
    hbar: ["bar", "h"], barh: ["bar", "h"], horizontalbar: ["bar", "h"], "horizontal-bar": ["bar", "h"], horizontal_bar: ["bar", "h"],
    line: ["line"], lines: ["line"], area: ["line", "area"], trend: ["line"],
    scatter: ["scatter"], points: ["scatter"], dot: ["scatter"], dots: ["scatter"],
    pie: ["pie"], donut: ["donut"], doughnut: ["donut"], ring: ["donut"],
    progress: ["progress"], progressbar: ["progress"], progress_bar: ["progress"], "progress-bar": ["progress"], bullet: ["progress"],
    gauge: ["gauge"], meter: ["gauge"], dial: ["gauge"],
    timeline: ["timeline"], events: ["timeline"], milestones: ["timeline"] };

  /* ---------- turning a spec into a clean model ---------- */

  // Category data in any of the shapes a model tends to write. Returns { labels, series: [{ name, values, statuses }] } or an error string.
  function categories(spec) {
    var labels = [], series = [];
    var data = pick(spec, ["data", "values", "items", "rows", "bars", "slices"]);
    var rawSeries = pick(spec, ["series", "datasets"]);
    var rawLabels = pick(spec, ["labels", "categories", "x", "xLabels"]);
    if (Array.isArray(rawSeries) && rawSeries.length) {
      if (!Array.isArray(rawLabels)) {
        // series of point lists: [{ name, data: [{label, value}] }]
        var first = rawSeries[0] && pick(rawSeries[0], ["data", "values", "points"]);
        if (Array.isArray(first) && first.length && typeof first[0] === "object") {
          var seen = {};
          rawSeries.forEach(function (s) { (pick(s, ["data", "values", "points"]) || []).forEach(function (p) {
            var l = Array.isArray(p) ? str(p[0], 40) : str(pick(p, ["label", "name", "x", "category", "key"]), 40);
            if (!seen[l]) { seen[l] = 1; labels.push(l); }
          }); });
          rawSeries.slice(0, MAX_SERIES).forEach(function (s, si) {
            var vals = labels.map(function () { return null; });
            (pick(s, ["data", "values", "points"]) || []).forEach(function (p) {
              var l = Array.isArray(p) ? str(p[0], 40) : str(pick(p, ["label", "name", "x", "category", "key"]), 40);
              var v = Array.isArray(p) ? num(p[1]) : num(pick(p, ["value", "y", "amount", "count", "total"]));
              var at = labels.indexOf(l); if (at >= 0 && isFinite(v)) vals[at] = v;
            });
            series.push({ name: str(pick(s, ["name", "label", "title"]), 40) || "Series " + (si + 1), values: vals, statuses: [], status: status(s.status) });
          });
          return { labels: labels.slice(0, MAX_LABELS), series: series.map(function (s) { s.values = s.values.slice(0, MAX_LABELS); return s; }) };
        }
        return "A chart with series needs a \"labels\" list.";
      }
      labels = rawLabels.slice(0, MAX_LABELS).map(function (l) { return str(l, 40); });
      rawSeries.slice(0, MAX_SERIES).forEach(function (s, si) {
        var vals = Array.isArray(s) ? s : pick(s, ["values", "data", "points"]);
        if (!Array.isArray(vals)) return;
        series.push({ name: str(pick(s, ["name", "label", "title"]), 40) || "Series " + (si + 1),
          values: labels.map(function (l, i) { var v = num(vals[i]); return isFinite(v) ? v : null; }), statuses: [], status: status(s.status) });
      });
      return series.length ? { labels: labels, series: series } : "None of the series has a list of values.";
    }
    if (Array.isArray(data) && Array.isArray(rawLabels) && data.length && typeof data[0] !== "object") {
      labels = rawLabels.slice(0, MAX_LABELS).map(function (l) { return str(l, 40); });
      return { labels: labels, series: [{ name: str(spec.name || spec.label, 40) || "Value", values: labels.map(function (l, i) { var v = num(data[i]); return isFinite(v) ? v : null; }), statuses: [] }] };
    }
    var values = [], statuses = [];
    if (Array.isArray(data)) {
      data.slice(0, MAX_LABELS).forEach(function (p, i) {
        if (Array.isArray(p)) { labels.push(str(p[0], 40)); values.push(num(p[1])); statuses.push(""); return; }
        if (p && typeof p === "object") {
          labels.push(str(pick(p, ["label", "name", "category", "x", "key", "title"]), 40) || String(i + 1));
          values.push(num(pick(p, ["value", "y", "amount", "count", "total", "v"])));
          statuses.push(status(p.status));
          return;
        }
        labels.push(String(i + 1)); values.push(num(p)); statuses.push("");
      });
    } else if (data && typeof data === "object") {
      Object.keys(data).slice(0, MAX_LABELS).forEach(function (key) { labels.push(str(key, 40)); values.push(num(data[key])); statuses.push(""); });
    } else return "The chart has no \"data\".";
    if (!labels.length) return "The chart's \"data\" is empty.";
    values = values.map(function (v) { return isFinite(v) ? v : null; });
    if (values.every(function (v) { return v === null; })) return "None of the chart's values is a number.";
    return { labels: labels, series: [{ name: str(spec.name || spec.seriesName, 40) || "Value", values: values, statuses: statuses }] };
  }

  function points(list) {
    var out = [];
    (Array.isArray(list) ? list : []).slice(0, MAX_POINTS).forEach(function (p) {
      var x, y, label = "";
      if (Array.isArray(p)) { x = num(p[0]); y = num(p[1]); label = str(p[2], 40); }
      else if (p && typeof p === "object") { x = num(pick(p, ["x", "a"])); y = num(pick(p, ["y", "b", "value"])); label = str(pick(p, ["label", "name", "title"]), 40); }
      if (isFinite(x) && isFinite(y)) out.push({ x: x, y: y, label: label });
    });
    return out;
  }

  /* normalize(spec) -> { ok: true, chart } or { ok: false, error }. The chart model is what the drawing code reads. */
  function normalize(spec) {
    if (!spec || typeof spec !== "object" || Array.isArray(spec)) return { ok: false, error: "The chart spec must be a JSON object." };
    var t = TYPES[str(pick(spec, ["type", "kind", "chart"])).toLowerCase().replace(/\s+/g, "")];
    if (!t) return { ok: false, error: "Unknown chart type \"" + str(pick(spec, ["type", "kind", "chart"]), 30) + "\". Use bar, line, scatter, pie, donut, progress, gauge or timeline." };
    var c = { type: t[0], title: str(pick(spec, ["title", "name"]), 120), subtitle: str(pick(spec, ["subtitle", "caption", "description"]), 200),
      unit: str(pick(spec, ["unit", "units"]), 12), xLabel: str(pick(spec, ["xLabel", "x_label", "xAxis", "x_axis"]), 40),
      yLabel: str(pick(spec, ["yLabel", "y_label", "yAxis", "y_axis"]), 40), note: str(pick(spec, ["note", "source", "footnote"]), 200),
      estimate: spec.estimate === true || spec.estimated === true || spec.estimates === true, status: status(spec.status),
      horizontal: t[1] === "h" || spec.horizontal === true || spec.orientation === "horizontal", area: t[1] === "area" || spec.area === true,
      stacked: false, zero: spec.zero === true || spec.beginAtZero === true };
    if (typeof c.xLabel !== "string") c.xLabel = "";
    if (c.type === "bar" || c.type === "line" || c.type === "pie" || c.type === "donut") {
      var cat = categories(spec);
      if (typeof cat === "string") return { ok: false, error: cat };
      c.labels = cat.labels; c.series = cat.series;
      if (c.type === "pie" || c.type === "donut") {
        var s = c.series[0], slices = [];
        c.labels.forEach(function (l, i) { if (s.values[i] !== null) slices.push({ label: l, value: s.values[i], status: s.statuses[i] || "" }); });
        if (slices.some(function (x) { return x.value < 0; })) return { ok: false, error: "A pie or donut chart cannot show negative values." };
        slices = slices.filter(function (x) { return x.value > 0; });
        if (!slices.length) return { ok: false, error: "A pie or donut chart needs at least one value above zero." };
        if (slices.length > MAX_SLICES) {
          slices.sort(function (a, b) { return b.value - a.value; });
          var rest = slices.slice(MAX_SLICES - 1).reduce(function (a, x) { return a + x.value; }, 0);
          slices = slices.slice(0, MAX_SLICES - 1).concat([{ label: "Other", value: rest, status: "" }]);
        }
        c.slices = slices;
        c.total = slices.reduce(function (a, x) { return a + x.value; }, 0);
        var tot = num(spec.total); if (isFinite(tot) && tot > 0) c.centerTotal = tot;
      }
      return { ok: true, chart: c };
    }
    if (c.type === "scatter") {
      var rs = pick(spec, ["series", "datasets"]);
      c.series = [];
      if (Array.isArray(rs)) rs.slice(0, MAX_SERIES).forEach(function (s, si) {
        var pts = points(pick(s, ["points", "data", "values"]));
        if (pts.length) c.series.push({ name: str(pick(s, ["name", "label"]), 40) || "Series " + (si + 1), points: pts });
      });
      else { var pts = points(pick(spec, ["points", "data", "values"])); if (pts.length) c.series.push({ name: str(spec.name, 40) || "Points", points: pts }); }
      if (!c.series.length) return { ok: false, error: "A scatter chart needs \"points\" with numeric x and y." };
      return { ok: true, chart: c };
    }
    if (c.type === "progress") {
      var items = pick(spec, ["items", "data", "bars", "tasks"]);
      if (!Array.isArray(items)) items = [spec];
      c.items = [];
      items.slice(0, MAX_ITEMS).forEach(function (it, i) {
        if (!it || typeof it !== "object") return;
        var v = num(pick(it, ["value", "done", "current", "progress", "percent"])), max = num(pick(it, ["max", "total", "target", "of"]));
        if (!isFinite(max) || max <= 0) max = 100;
        if (!isFinite(v)) return;
        c.items.push({ label: str(pick(it, ["label", "name", "title", "task"]), 60) || (items.length > 1 ? "Item " + (i + 1) : c.title || "Progress"),
          value: v, max: max, unit: str(pick(it, ["unit"]), 12) || c.unit, status: status(it.status) || (items.length === 1 ? c.status : "") });
      });
      if (!c.items.length) return { ok: false, error: "A progress chart needs a numeric \"value\" (and a \"max\", or it is out of 100)." };
      return { ok: true, chart: c };
    }
    if (c.type === "gauge") {
      c.value = num(pick(spec, ["value", "current", "score"]));
      c.min = num(spec.min); if (!isFinite(c.min)) c.min = 0;
      c.max = num(pick(spec, ["max", "total", "target"])); if (!isFinite(c.max)) c.max = 100;
      c.label = str(pick(spec, ["label"]), 60);
      if (!isFinite(c.value)) return { ok: false, error: "A gauge needs a numeric \"value\"." };
      if (!(c.max > c.min)) return { ok: false, error: "A gauge's \"max\" must be above its \"min\"." };
      return { ok: true, chart: c };
    }
    // timeline
    var ev = pick(spec, ["events", "items", "data", "milestones", "steps"]);
    if (!Array.isArray(ev)) return { ok: false, error: "A timeline needs an \"events\" list." };
    c.events = [];
    ev.slice(0, MAX_EVENTS).forEach(function (e) {
      if (typeof e === "string") { c.events.push({ date: "", label: str(e, 120), detail: "", status: "" }); return; }
      if (!e || typeof e !== "object") return;
      var label = str(pick(e, ["label", "title", "event", "name", "what"]), 120);
      if (!label) return;
      c.events.push({ date: str(pick(e, ["date", "when", "time", "at", "year", "period"]), 40), label: label,
        detail: str(pick(e, ["detail", "details", "description", "text", "note"]), 300), status: status(e.status) });
    });
    if (!c.events.length) return { ok: false, error: "The timeline's events need a \"label\"." };
    return { ok: true, chart: c };
  }

  /* ---------- numbers ---------- */

  var PREFIX_UNITS = { "$": 1, "€": 1, "£": 1, "¥": 1, "₹": 1, "US$": 1, "A$": 1, "C$": 1 };
  function plain(n, digits) {
    var abs = Math.abs(n), d = digits !== undefined ? digits : (abs >= 100 ? 0 : abs >= 10 ? 1 : 2);
    var s = n.toFixed(d);
    if (s.indexOf(".") >= 0) s = s.replace(/0+$/, "").replace(/\.$/, "");
    var parts = s.split(".");
    parts[0] = parts[0].replace(/\B(?=(\d{3})+(?!\d))/g, ",");
    return parts.join(".");
  }
  function compact(n) {
    var abs = Math.abs(n);
    if (abs >= 1e9) return plain(n / 1e9, 1) + "B";
    if (abs >= 1e6) return plain(n / 1e6, 1) + "M";
    if (abs >= 1e3) return plain(n / 1e3, 1) + "k";
    return plain(n);
  }
  // a word unit ("tickets", "hours") is left off short labels (ticks, bar values); the axis title carries it instead
  function wordUnit(unit) { return !!unit && !PREFIX_UNITS[unit] && unit !== "%" && unit.length > 3; }
  function fmt(n, unit, short) {
    if (n === null || n === undefined || !isFinite(n)) return "–";
    var body = short ? compact(n) : plain(n);
    if (!unit || (short && wordUnit(unit))) return body;
    if (PREFIX_UNITS[unit]) return (n < 0 ? "-" + unit + body.slice(1) : unit + body);
    if (unit === "%") return body + "%";
    return body + " " + unit;
  }

  // "nice" axis ticks covering [lo, hi]
  function ticks(lo, hi, count) {
    if (lo === hi) { if (lo === 0) { hi = 1; } else if (lo > 0) { lo = 0; } else { hi = 0; } }
    var span = hi - lo, raw = span / Math.max(1, count || 5), mag = Math.pow(10, Math.floor(Math.log(raw) / Math.LN10)), f = raw / mag;
    var step = (f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10) * mag;
    var a = Math.floor(lo / step) * step, b = Math.ceil(hi / step) * step, out = [];
    for (var v = a, guard = 0; v <= b + step / 2 && guard < 50; v += step, guard++) out.push(Math.abs(v) < step / 1e6 ? 0 : +v.toPrecision(12));
    return out;
  }

  /* ---------- element descriptions ---------- */

  // { t: tag, a: attributes (React names), c: children (descriptions or strings) }. Text is always a child string, never markup.
  function el(t, a, c) { return { t: t, a: a || {}, c: c === undefined ? [] : (Array.isArray(c) ? c : [c]) }; }
  function r1(n) { return Math.round(n * 10) / 10; }
  function seriesClass(i, st) { return st ? "av-st-" + st : "av-s" + (i % 8); }
  function clip(s, chars) { return s.length > chars ? s.slice(0, Math.max(1, chars - 1)) + "…" : s; }

  function legend(names) {
    if (names.length < 2) return null;
    return el("ul", { className: "av-legend", "aria-hidden": "true" }, names.map(function (n, i) {
      return el("li", { key: i }, [el("span", { className: "av-swatch av-s" + (i % 8) }), n]);
    }));
  }

  function axisTitle(c) {
    return c.yLabel ? c.yLabel + (c.unit && c.yLabel.indexOf(c.unit) < 0 ? " (" + c.unit + ")" : "") : wordUnit(c.unit) ? c.unit : "";
  }

  function barChart(c) {
    var n = c.labels.length, ns = c.series.length, all = [];
    c.series.forEach(function (s) { s.values.forEach(function (v) { if (v !== null) all.push(v); }); });
    var tk = ticks(Math.min(0, Math.min.apply(null, all)), Math.max(0, Math.max.apply(null, all)), 5), lo = tk[0], hi = tk[tk.length - 1];
    var kids = [], showValues = n * ns <= 16;
    if (c.horizontal) {
      var longest = Math.max.apply(null, c.labels.map(function (l) { return l.length; }));
      var L = Math.min(170, Math.max(60, longest * 7 + 12)), R = 56, T = 12, row = ns > 1 ? 14 * ns + 10 : 30, H = T + n * row + 34;
      var pw = W - L - R, X = function (v) { return L + (v - lo) / (hi - lo) * pw; };
      tk.forEach(function (v, i) {
        kids.push(el("line", { key: "g" + i, className: v === 0 ? "av-zero" : "av-grid", x1: r1(X(v)), x2: r1(X(v)), y1: T, y2: T + n * row }));
        kids.push(el("text", { key: "t" + i, className: "av-tick", x: r1(X(v)), y: T + n * row + 16, textAnchor: "middle" }, fmt(v, c.unit, true)));
      });
      c.labels.forEach(function (l, li) {
        var y0 = T + li * row;
        kids.push(el("text", { key: "l" + li, className: "av-label", x: L - 8, y: r1(y0 + row / 2 + 4), textAnchor: "end" }, clip(l, Math.floor((L - 12) / 6.5))));
        c.series.forEach(function (s, si) {
          var v = s.values[li]; if (v === null) return;
          var bh = (row - 8) / ns, y = y0 + 4 + si * bh, x0 = X(Math.min(0, v)), x1 = X(Math.max(0, v));
          kids.push(el("rect", { key: "b" + li + "-" + si, className: "av-bar " + seriesClass(si, s.statuses[li] || s.status), x: r1(x0), y: r1(y), width: r1(Math.max(1, x1 - x0)), height: r1(Math.max(2, bh - 2)), rx: 3 },
            el("title", null, (ns > 1 ? s.name + ", " : "") + l + ": " + fmt(v, c.unit))));
          if (showValues) kids.push(el("text", { key: "v" + li + "-" + si, className: "av-value", x: r1(x1 + 4), y: r1(y + bh / 2 + 2), textAnchor: "start" }, fmt(v, c.unit, true)));
        });
      });
      if (axisTitle(c)) kids.push(el("text", { key: "ax", className: "av-axis-title", x: L + pw / 2, y: H - 2, textAnchor: "middle" }, axisTitle(c)));
      return { h: H, kids: kids };
    }
    var Lm = 58, Rm = 12, Tm = 14, Bm = c.xLabel ? 54 : 40, H2 = 300, ph = H2 - Tm - Bm, pw2 = W - Lm - Rm;
    var Y = function (v) { return Tm + ph - (v - lo) / (hi - lo) * ph; }, band = pw2 / n;
    tk.forEach(function (v, i) {
      kids.push(el("line", { key: "g" + i, className: v === 0 ? "av-zero" : "av-grid", x1: Lm, x2: W - Rm, y1: r1(Y(v)), y2: r1(Y(v)) }));
      kids.push(el("text", { key: "t" + i, className: "av-tick", x: Lm - 6, y: r1(Y(v) + 4), textAnchor: "end" }, fmt(v, c.unit, true)));
    });
    var every = Math.max(1, Math.ceil(n / Math.max(1, Math.floor(pw2 / 46))));
    c.labels.forEach(function (l, li) {
      var x0 = Lm + li * band, inner = band * 0.72, bw = inner / ns;
      if (li % every === 0) kids.push(el("text", { key: "l" + li, className: "av-label", x: r1(x0 + band / 2), y: Tm + ph + 16, textAnchor: "middle" }, clip(l, Math.max(3, Math.floor(band * every / 6.5)))));
      c.series.forEach(function (s, si) {
        var v = s.values[li]; if (v === null) return;
        var x = x0 + (band - inner) / 2 + si * bw, y0 = Y(Math.max(0, v)), y1 = Y(Math.min(0, v));
        kids.push(el("rect", { key: "b" + li + "-" + si, className: "av-bar " + seriesClass(si, s.statuses[li] || s.status), x: r1(x + 1), y: r1(y0), width: r1(Math.max(1, bw - 2)), height: r1(Math.max(1, y1 - y0)), rx: 3 },
          el("title", null, (ns > 1 ? s.name + ", " : "") + l + ": " + fmt(v, c.unit))));
        if (showValues) kids.push(el("text", { key: "v" + li + "-" + si, className: "av-value", x: r1(x + bw / 2), y: r1(v >= 0 ? y0 - 5 : y1 + 13), textAnchor: "middle" }, fmt(v, c.unit, true)));
      });
    });
    if (c.xLabel) kids.push(el("text", { key: "xt", className: "av-axis-title", x: Lm + pw2 / 2, y: H2 - 6, textAnchor: "middle" }, c.xLabel));
    if (axisTitle(c)) kids.push(el("text", { key: "yt", className: "av-axis-title", x: 12, y: Tm + ph / 2, textAnchor: "middle", transform: "rotate(-90 12 " + (Tm + ph / 2) + ")" }, axisTitle(c)));
    return { h: H2, kids: kids };
  }

  function lineChart(c) {
    var n = c.labels.length, all = [];
    c.series.forEach(function (s) { s.values.forEach(function (v) { if (v !== null) all.push(v); }); });
    var mn = Math.min.apply(null, all), mx = Math.max.apply(null, all);
    if (c.zero || c.area || (mn >= 0 && mn <= mx * 0.35)) mn = Math.min(0, mn);
    if (mx <= 0 && c.zero) mx = 0;
    var tk = ticks(mn, mx, 5), lo = tk[0], hi = tk[tk.length - 1];
    var Lm = 58, Rm = 16, Tm = 14, Bm = c.xLabel ? 54 : 40, H = 300, ph = H - Tm - Bm, pw = W - Lm - Rm;
    var X = function (i) { return n === 1 ? Lm + pw / 2 : Lm + i * pw / (n - 1); }, Y = function (v) { return Tm + ph - (v - lo) / (hi - lo) * ph; };
    var kids = [];
    tk.forEach(function (v, i) {
      kids.push(el("line", { key: "g" + i, className: v === 0 ? "av-zero" : "av-grid", x1: Lm, x2: W - Rm, y1: r1(Y(v)), y2: r1(Y(v)) }));
      kids.push(el("text", { key: "t" + i, className: "av-tick", x: Lm - 6, y: r1(Y(v) + 4), textAnchor: "end" }, fmt(v, c.unit, true)));
    });
    var every = Math.max(1, Math.ceil(n / Math.max(1, Math.floor(pw / 54))));
    c.labels.forEach(function (l, i) {
      if (i % every === 0 || i === n - 1 && n <= 12) kids.push(el("text", { key: "l" + i, className: "av-label", x: r1(X(i)), y: Tm + ph + 16, textAnchor: "middle" }, clip(l, Math.max(3, Math.floor(pw / n * every / 6.5)))));
    });
    c.series.forEach(function (s, si) {
      var cls = seriesClass(si, s.status), d = "", open = false, firstX = null, lastX = null;
      s.values.forEach(function (v, i) {
        if (v === null) { open = false; return; }
        d += (open ? "L" : "M") + r1(X(i)) + " " + r1(Y(v)) + " "; open = true;
        if (firstX === null) firstX = X(i); lastX = X(i);
      });
      if (c.area && c.series.length === 1 && firstX !== null && s.values.every(function (v) { return v !== null; }))
        kids.push(el("path", { key: "a" + si, className: "av-area " + cls, d: d + "L" + r1(lastX) + " " + r1(Y(Math.max(lo, 0))) + " L" + r1(firstX) + " " + r1(Y(Math.max(lo, 0))) + " Z" }));
      kids.push(el("path", { key: "p" + si, className: "av-line " + cls, d: d.trim(), fill: "none" }));
      if (n <= 40) s.values.forEach(function (v, i) {
        if (v === null) return;
        kids.push(el("circle", { key: "c" + si + "-" + i, className: "av-dot " + cls, cx: r1(X(i)), cy: r1(Y(v)), r: 3.5 },
          el("title", null, (c.series.length > 1 ? s.name + ", " : "") + c.labels[i] + ": " + fmt(v, c.unit))));
      });
    });
    if (c.xLabel) kids.push(el("text", { key: "xt", className: "av-axis-title", x: Lm + pw / 2, y: H - 6, textAnchor: "middle" }, c.xLabel));
    if (axisTitle(c)) kids.push(el("text", { key: "yt", className: "av-axis-title", x: 12, y: Tm + ph / 2, textAnchor: "middle", transform: "rotate(-90 12 " + (Tm + ph / 2) + ")" }, axisTitle(c)));
    return { h: H, kids: kids };
  }

  function scatterChart(c) {
    var xs = [], ys = [];
    c.series.forEach(function (s) { s.points.forEach(function (p) { xs.push(p.x); ys.push(p.y); }); });
    var tx = ticks(Math.min.apply(null, xs), Math.max.apply(null, xs), 6), ty = ticks(Math.min.apply(null, ys), Math.max.apply(null, ys), 5);
    var Lm = 58, Rm = 16, Tm = 14, Bm = c.xLabel ? 54 : 40, H = 300, ph = H - Tm - Bm, pw = W - Lm - Rm;
    var X = function (v) { return Lm + (v - tx[0]) / (tx[tx.length - 1] - tx[0]) * pw; }, Y = function (v) { return Tm + ph - (v - ty[0]) / (ty[ty.length - 1] - ty[0]) * ph; };
    var kids = [];
    ty.forEach(function (v, i) {
      kids.push(el("line", { key: "gy" + i, className: v === 0 ? "av-zero" : "av-grid", x1: Lm, x2: W - Rm, y1: r1(Y(v)), y2: r1(Y(v)) }));
      kids.push(el("text", { key: "ty" + i, className: "av-tick", x: Lm - 6, y: r1(Y(v) + 4), textAnchor: "end" }, fmt(v, c.unit, true)));
    });
    tx.forEach(function (v, i) {
      kids.push(el("line", { key: "gx" + i, className: "av-grid", x1: r1(X(v)), x2: r1(X(v)), y1: Tm, y2: Tm + ph }));
      kids.push(el("text", { key: "tx" + i, className: "av-tick", x: r1(X(v)), y: Tm + ph + 16, textAnchor: "middle" }, fmt(v, "", true)));
    });
    c.series.forEach(function (s, si) {
      s.points.forEach(function (p, pi) {
        kids.push(el("circle", { key: "p" + si + "-" + pi, className: "av-dot av-scatter " + seriesClass(si), cx: r1(X(p.x)), cy: r1(Y(p.y)), r: 4.5 },
          el("title", null, (p.label ? p.label + ": " : "") + (c.xLabel || "x") + " " + fmt(p.x, "") + ", " + (c.yLabel || "y") + " " + fmt(p.y, c.unit))));
      });
    });
    if (c.xLabel) kids.push(el("text", { key: "xt", className: "av-axis-title", x: Lm + pw / 2, y: H - 6, textAnchor: "middle" }, c.xLabel));
    if (axisTitle(c)) kids.push(el("text", { key: "yt", className: "av-axis-title", x: 12, y: Tm + ph / 2, textAnchor: "middle", transform: "rotate(-90 12 " + (Tm + ph / 2) + ")" }, axisTitle(c)));
    return { h: H, kids: kids };
  }

  function arc(cx, cy, r, a0, a1) {
    var large = a1 - a0 > Math.PI ? 1 : 0;
    return "M" + r1(cx + r * Math.sin(a0)) + " " + r1(cy - r * Math.cos(a0)) + " A" + r + " " + r + " 0 " + large + " 1 " + r1(cx + r * Math.sin(a1)) + " " + r1(cy - r * Math.cos(a1));
  }

  function pieChart(c) {
    var donut = c.type === "donut", cx = 150, cy = 130, R = 110, rIn = donut ? 66 : 0, H = Math.max(260, 40 + c.slices.length * 24), kids = [], a = 0;
    cy = H / 2;
    c.slices.forEach(function (s, i) {
      var frac = s.value / c.total, a1 = a + frac * Math.PI * 2, cls = "av-slice " + seriesClass(i, s.status);
      var tip = el("title", null, s.label + ": " + fmt(s.value, c.unit) + " (" + plain(frac * 100, 1) + "%)");
      if (frac >= 0.9999) {
        kids.push(el("circle", { key: "s" + i, className: cls, cx: cx, cy: cy, r: R }, tip));
      } else {
        var d = arc(cx, cy, R, a, a1);
        d += donut ? " L" + r1(cx + rIn * Math.sin(a1)) + " " + r1(cy - rIn * Math.cos(a1)) + " A" + rIn + " " + rIn + " 0 " + (a1 - a > Math.PI ? 1 : 0) + " 0 " + r1(cx + rIn * Math.sin(a)) + " " + r1(cy - rIn * Math.cos(a)) + " Z"
          : " L" + cx + " " + cy + " Z";
        kids.push(el("path", { key: "s" + i, className: cls, d: d }, tip));
      }
      a = a1;
      var ly = cy - c.slices.length * 12 + i * 24 + 12;
      kids.push(el("rect", { key: "k" + i, className: "av-swatch-rect " + seriesClass(i, s.status), x: 300, y: r1(ly - 10), width: 12, height: 12, rx: 3 }));
      kids.push(el("text", { key: "n" + i, className: "av-label", x: 320, y: r1(ly) }, clip(s.label, 28) + "  " + plain(frac * 100, 1) + "% · " + fmt(s.value, c.unit, true)));
    });
    if (donut) {
      kids.push(el("circle", { key: "hole", className: "av-hole", cx: cx, cy: cy, r: rIn - 1 }));
      kids.push(el("text", { key: "tv", className: "av-center", x: cx, y: cy + 4, textAnchor: "middle" }, fmt(c.centerTotal || c.total, c.unit, (c.centerTotal || c.total) >= 1e5)));
      kids.push(el("text", { key: "tl", className: "av-tick", x: cx, y: cy + 22, textAnchor: "middle" }, "total"));
    }
    return { h: H, kids: kids };
  }

  function progressChart(c) {
    var row = 44, T = 6, H = T + c.items.length * row, kids = [];
    c.items.forEach(function (it, i) {
      var y = T + i * row, frac = Math.max(0, Math.min(1, it.value / it.max)), pct = it.value / it.max * 100;
      var cls = it.status ? "av-st-" + it.status : "av-s0";
      kids.push(el("text", { key: "l" + i, className: "av-label", x: 0, y: y + 14 }, clip(it.label, 60)));
      kids.push(el("text", { key: "v" + i, className: "av-value", x: W, y: y + 14, textAnchor: "end" },
        (it.max === 100 && (!it.unit || it.unit === "%") ? plain(it.value) + "%" : fmt(it.value, it.unit) + " of " + fmt(it.max, it.unit) + " · " + plain(pct, 0) + "%")));
      kids.push(el("rect", { key: "t" + i, className: "av-track", x: 0, y: y + 22, width: W, height: 12, rx: 6 }));
      kids.push(el("rect", { key: "f" + i, className: "av-fill " + cls, x: 0, y: y + 22, width: r1(Math.max(frac > 0 ? 6 : 0, W * frac)), height: 12, rx: 6 },
        el("title", null, it.label + ": " + plain(pct, 1) + "%")));
    });
    return { h: H, kids: kids };
  }

  function gaugeChart(c) {
    var cx = W / 2, cy = 170, R = 140, frac = Math.max(0, Math.min(1, (c.value - c.min) / (c.max - c.min)));
    var a0 = -Math.PI / 2, a1 = a0 + frac * Math.PI, cls = c.status ? "av-st-" + c.status : "av-s0", kids = [];
    kids.push(el("path", { key: "track", className: "av-gauge-track", d: arc(cx, cy, R, a0, Math.PI / 2), fill: "none" }));
    if (frac > 0) kids.push(el("path", { key: "val", className: "av-gauge-fill " + cls, d: arc(cx, cy, R, a0, Math.max(a1, a0 + 0.02)), fill: "none" }));
    kids.push(el("text", { key: "v", className: "av-center av-gauge-value", x: cx, y: cy - 22, textAnchor: "middle" }, fmt(c.value, c.unit)));
    if (c.label) kids.push(el("text", { key: "l", className: "av-label", x: cx, y: cy + 2, textAnchor: "middle" }, clip(c.label, 50)));
    kids.push(el("text", { key: "mn", className: "av-tick", x: cx - R, y: cy + 22, textAnchor: "middle" }, fmt(c.min, c.unit, true)));
    kids.push(el("text", { key: "mx", className: "av-tick", x: cx + R, y: cy + 22, textAnchor: "middle" }, fmt(c.max, c.unit, true)));
    return { h: 200, kids: kids };
  }

  function timeline(c) {
    return el("ol", { className: "av-timeline" }, c.events.map(function (e, i) {
      return el("li", { key: i, className: "av-event" + (e.status ? " av-ev-" + e.status : "") }, [
        el("span", { className: "av-ev-dot", "aria-hidden": "true" }),
        e.date ? el("span", { className: "av-ev-date" }, e.date) : null,
        el("strong", { className: "av-ev-label" }, e.label),
        e.detail ? el("p", { className: "av-ev-detail" }, e.detail) : null,
        e.status ? el("span", { className: "av-sr" }, " (" + (e.status === "good" ? "done" : e.status === "warn" ? "in progress or at risk" : e.status === "bad" ? "late or blocked" : "planned") + ")") : null
      ].filter(Boolean));
    }));
  }

  /* A one-paragraph text version for screen readers (and the "data" view's caption). */
  function summary(c) {
    var name = { bar: "Bar chart", line: "Line chart", scatter: "Scatter chart", pie: "Pie chart", donut: "Donut chart", progress: "Progress", gauge: "Gauge", timeline: "Timeline" }[c.type];
    var parts = [name + (c.title ? ": " + c.title : "") + "."];
    if (c.estimate) parts.push("Figures are estimates.");
    function list(labels, values, unit) {
      var out = [], cap = 24;
      for (var i = 0; i < labels.length && i < cap; i++) if (values[i] !== null) out.push(labels[i] + " " + fmt(values[i], unit));
      if (labels.length > cap) out.push("and " + (labels.length - cap) + " more");
      return out.join(", ");
    }
    if (c.type === "bar" || c.type === "line") {
      c.series.forEach(function (s) {
        parts.push((c.series.length > 1 ? s.name + ": " : "") + list(c.labels, s.values, c.unit) + ".");
        var vals = s.values.filter(function (v) { return v !== null; });
        if (vals.length > 2) {
          var hi = Math.max.apply(null, vals), lo = Math.min.apply(null, vals);
          parts.push("Highest " + c.labels[s.values.indexOf(hi)] + " (" + fmt(hi, c.unit) + "), lowest " + c.labels[s.values.indexOf(lo)] + " (" + fmt(lo, c.unit) + ").");
        }
      });
    } else if (c.type === "pie" || c.type === "donut") {
      parts.push(c.slices.map(function (s) { return s.label + " " + fmt(s.value, c.unit) + " (" + plain(s.value / c.total * 100, 1) + "%)"; }).join(", ") + ". Total " + fmt(c.total, c.unit) + ".");
    } else if (c.type === "scatter") {
      c.series.forEach(function (s) { parts.push((c.series.length > 1 ? s.name + ": " : "") + s.points.length + " points" + (s.points.length <= 12 ? ", " + s.points.map(function (p) { return (p.label ? p.label + " " : "") + "(" + fmt(p.x, "") + ", " + fmt(p.y, c.unit) + ")"; }).join(", ") : "") + "."); });
    } else if (c.type === "progress") {
      parts.push(c.items.map(function (it) { return it.label + " " + fmt(it.value, it.unit) + " of " + fmt(it.max, it.unit) + " (" + plain(it.value / it.max * 100, 0) + "%)" + (it.status ? ", " + it.status : ""); }).join("; ") + ".");
    } else if (c.type === "gauge") {
      parts.push((c.label ? c.label + ": " : "") + fmt(c.value, c.unit) + " on a scale from " + fmt(c.min, c.unit) + " to " + fmt(c.max, c.unit) + (c.status ? ", status " + c.status : "") + ".");
    } else if (c.type === "timeline") {
      parts.push(c.events.map(function (e) { return (e.date ? e.date + ": " : "") + e.label; }).join("; ") + ".");
    }
    if (c.note) parts.push(c.note);
    return parts.join(" ");
  }

  /* The same numbers as a table, for the "Data" view. */
  function table(c) {
    if (c.type === "bar" || c.type === "line") return { head: [c.xLabel || "Label"].concat(c.series.map(function (s) { return s.name + (c.unit ? " (" + c.unit + ")" : ""); })),
      rows: c.labels.map(function (l, i) { return [l].concat(c.series.map(function (s) { return s.values[i] === null ? "–" : plain(s.values[i]); })); }) };
    if (c.type === "pie" || c.type === "donut") return { head: ["Label", "Value" + (c.unit ? " (" + c.unit + ")" : ""), "Share"],
      rows: c.slices.map(function (s) { return [s.label, plain(s.value), plain(s.value / c.total * 100, 1) + "%"]; }) };
    if (c.type === "scatter") return { head: (c.series.length > 1 ? ["Series"] : []).concat(["Label", c.xLabel || "x", (c.yLabel || "y") + (c.unit ? " (" + c.unit + ")" : "")]),
      rows: [].concat.apply([], c.series.map(function (s) { return s.points.map(function (p) { return (c.series.length > 1 ? [s.name] : []).concat([p.label, plain(p.x), plain(p.y)]); }); })) };
    if (c.type === "progress") return { head: ["Item", "Value", "Of", "Percent"], rows: c.items.map(function (it) { return [it.label, fmt(it.value, it.unit), fmt(it.max, it.unit), plain(it.value / it.max * 100, 1) + "%"]; }) };
    if (c.type === "gauge") return { head: ["Value", "Min", "Max"], rows: [[fmt(c.value, c.unit), fmt(c.min, c.unit), fmt(c.max, c.unit)]] };
    return { head: ["When", "What", "Detail"], rows: c.events.map(function (e) { return [e.date, e.label, e.detail]; }) };
  }

  /* chart(code) -> { ok, model, node, summary, table } or { ok: false, error }. node is the whole figure as a description. */
  function chart(code) {
    var p = parseLoose(code);
    if (p.error) return { ok: false, error: p.error };
    var n = normalize(p.value);
    if (!n.ok) return n;
    var c = n.chart, text = summary(c), body;
    if (c.type === "timeline") body = timeline(c);
    else {
      var drawn = c.type === "bar" ? barChart(c) : c.type === "line" ? lineChart(c) : c.type === "scatter" ? scatterChart(c)
        : c.type === "progress" ? progressChart(c) : c.type === "gauge" ? gaugeChart(c) : pieChart(c);
      body = el("svg", { className: "av-svg av-svg-" + c.type, viewBox: "0 0 " + W + " " + Math.ceil(drawn.h), role: "img", "aria-label": text,
        preserveAspectRatio: "xMidYMid meet", focusable: "false" }, [el("title", { key: "title" }, c.title || summary(c).split(".")[0])].concat(drawn.kids));
    }
    var names = (c.type === "bar" || c.type === "line" || c.type === "scatter") ? c.series.map(function (s) { return s.name; }) : [];
    var head = [];
    if (c.title) head.push(el("div", { key: "t", className: "av-title" }, c.title));
    if (c.subtitle) head.push(el("div", { key: "s", className: "av-subtitle" }, c.subtitle));
    var foot = [];
    if (c.estimate) foot.push("Estimated figures.");
    if (c.note) foot.push(c.note);
    var node = el("figure", { className: "av-figure av-type-" + c.type + (c.status ? " av-status-" + c.status : "") }, [
      head.length ? el("div", { key: "h", className: "av-head" }, head) : null,
      body,
      legend(names),
      foot.length ? el("div", { key: "f", className: "av-note" }, foot.join(" ")) : null,
      el("figcaption", { key: "sr", className: "av-sr" }, text)
    ].filter(Boolean));
    return { ok: true, model: c, node: node, summary: text, table: table(c) };
  }

  /* ---------- turning descriptions into something ---------- */

  var TAGS = { svg: 1, g: 1, rect: 1, circle: 1, line: 1, path: 1, polyline: 1, text: 1, tspan: 1, title: 1, desc: 1,
    div: 1, span: 1, ul: 1, ol: 1, li: 1, figure: 1, figcaption: 1, p: 1, strong: 1 };
  var ATTR_OK = /^(className|key|viewBox|role|preserveAspectRatio|focusable|x|y|x1|x2|y1|y2|cx|cy|r|rx|width|height|d|fill|transform|textAnchor|aria-label|aria-hidden)$/;

  // into React elements; anything not on the allowlists is dropped (a description never carries markup, so this is a second fence)
  function toReact(React, node, key) {
    if (node === null || node === undefined || node === false) return null;
    if (typeof node === "string" || typeof node === "number") return String(node);
    if (!TAGS[node.t]) return null;
    var props = {};
    Object.keys(node.a).forEach(function (k) { if (ATTR_OK.test(k)) props[k] = node.a[k]; });
    if (key !== undefined && props.key === undefined) props.key = key;
    return React.createElement.apply(null, [node.t, props].concat(node.c.map(function (ch, i) { return toReact(React, ch, i); })));
  }

  // into an SVG/HTML string with every text escaped (used by the tests, and handy for saving a chart)
  function esc(s) { return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"); }
  function attrName(k) { return k === "className" ? "class" : k === "textAnchor" ? "text-anchor" : k; }
  function toMarkup(node) {
    if (node === null || node === undefined || node === false) return "";
    if (typeof node === "string" || typeof node === "number") return esc(node);
    if (!TAGS[node.t]) return "";
    var attrs = Object.keys(node.a).filter(function (k) { return k !== "key" && ATTR_OK.test(k); }).map(function (k) { return " " + attrName(k) + "=\"" + esc(node.a[k]) + "\""; }).join("");
    if (node.t === "svg") attrs += " xmlns=\"http://www.w3.org/2000/svg\"";
    return "<" + node.t + attrs + ">" + node.c.map(toMarkup).join("") + "</" + node.t + ">";
  }

  /* ---------- cleaning Mermaid's SVG before it touches the page ---------- */

  var SVG_TAGS = { svg: 1, g: 1, defs: 1, style: 1, path: 1, rect: 1, circle: 1, ellipse: 1, line: 1, polyline: 1, polygon: 1, text: 1, tspan: 1,
    textpath: 1, marker: 1, title: 1, desc: 1, lineargradient: 1, radialgradient: 1, stop: 1, clippath: 1, mask: 1, pattern: 1, symbol: 1, use: 1, image: 0 };
  var SVG_ATTR_BAD = /^on|^(href|xlink:href|src|action|formaction)$/i;

  /* Walk an element tree (DOM elements, or anything with the same methods) and remove what could run code or reach the network:
     unknown elements (foreignObject, script, iframe, a...), event handlers, links (except "#local" references), and CSS that
     imports or fetches. Mutates in place; returns the root. */
  function cleanSvg(root) {
    function walk(node) {
      var kids = Array.prototype.slice.call(node.children || node.childNodes || []);
      kids.forEach(function (ch) {
        if (ch.nodeType !== undefined && ch.nodeType !== 1) { if (ch.nodeType !== 3 && ch.parentNode) ch.parentNode.removeChild(ch); return; }
        var tag = String(ch.localName || ch.tagName || "").toLowerCase();
        if (!SVG_TAGS[tag]) { (ch.parentNode || node).removeChild(ch); return; }
        scrub(ch, tag);
        walk(ch);
      });
    }
    function scrub(n, tag) {
      Array.prototype.slice.call(n.attributes || []).forEach(function (at) {
        var name = String(at.name), val = String(at.value || "");
        if (/^(href|xlink:href)$/i.test(name) && tag === "use" && /^#[\w-]+$/.test(val)) return;
        if (/^(href|xlink:href)$/i.test(name) && /^#[\w-]+$/.test(val) && tag !== "a") return;
        if (name.toLowerCase() === "style") { if (/url\s*\(|expression|@import|javascript:/i.test(val)) n.removeAttribute(name); return; }
        if (SVG_ATTR_BAD.test(name) || /javascript:|data:/i.test(val) && /href|src/i.test(name)) { n.removeAttribute(name); return; }
        if (/url\s*\(\s*['"]?(?!#)/i.test(val)) n.removeAttribute(name);
      });
      if (tag === "style") {
        var css = String(n.textContent || "");
        var safe = css.replace(/@import[^;]*;?/gi, "").replace(/url\s*\(\s*(['"]?)(?!#)[^)]*\)/gi, "none");
        if (safe !== css) n.textContent = safe;
      }
    }
    var tag = String(root.localName || root.tagName || "").toLowerCase();
    if (tag !== "svg") return null;
    scrub(root, tag);
    walk(root);
    return root;
  }

  /* ---------- streaming ---------- */

  function placeholderText(lang) {
    var l = langOf(lang);
    return l === "chart" ? "Drawing a chart…" : l === "mermaid" ? "Drawing a diagram…" : l === "widget" ? "Building an interactive visual…" : "";
  }

  var api = {
    LANGS: LANGS, langOf: langOf, isVisual: function (lang) { return !!langOf(lang); },
    parseLoose: parseLoose, normalize: normalize, chart: chart, summary: summary, table: table, ticks: ticks, fmt: fmt, num: num,
    toMarkup: toMarkup, toReact: toReact, cleanSvg: cleanSvg, placeholderText: placeholderText,
    MAX_MERMAID: MAX_MERMAID, MAX_WIDGET: MAX_WIDGET, MERMAID_SRC: "/static/vendor/mermaid/mermaid-12.4.1.min.js", FRAME_SRC: "/static/pages/visual-frame.html"
  };

  /* ==================== the browser part: React components ==================== */

  if (typeof window === "undefined" || typeof document === "undefined") return api;

  function sdkReact() { var S = window.__HERMES_PLUGIN_SDK__; return (S && S.React) || window.React; }

  // the page's colours, read from the theme tokens, so diagrams and widgets match light or dark themes
  function themeColors() {
    var cs = window.getComputedStyle(document.documentElement), g = function (n, d) { var v = cs.getPropertyValue(n).trim(); return v || d; };
    var c = { fg: g("--color-foreground", "#e6e9ff"), bg: g("--color-background", "#070a14"), muted: g("--color-muted-foreground", "#98a0c8"),
      primary: g("--color-primary", "#8b7bff"), accent: g("--color-accent", "#3dd6f5"), border: g("--color-border", "rgba(160,170,255,.14)"),
      card: g("--surface-deep", g("--color-muted", "#121a2e")), good: g("--color-success", "#38e1a5"), warn: g("--color-warning", "#ffc857"),
      bad: g("--color-destructive", "#ff5c7a"), font: g("--font-sans", "system-ui, sans-serif") };
    c.dark = isDark(c.bg);
    return c;
  }
  function isDark(color) {
    var m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(color), r, gg, b;
    if (m) { var hx = m[1].length === 3 ? m[1].replace(/./g, "$&$&") : m[1]; r = parseInt(hx.slice(0, 2), 16); gg = parseInt(hx.slice(2, 4), 16); b = parseInt(hx.slice(4, 6), 16); }
    else { var p = /rgba?\(\s*(\d+)[\s,]+(\d+)[\s,]+(\d+)/i.exec(color); if (!p) return true; r = +p[1]; gg = +p[2]; b = +p[3]; }
    return (0.2126 * r + 0.7152 * gg + 0.0722 * b) < 140;
  }

  function Fallback(props) {
    var h = sdkReact().createElement;
    return h("div", { className: "av-fallback" },
      h("div", { className: "av-fallback-note", role: "note" }, props.note),
      props.CodeBlock ? h(props.CodeBlock, { lang: props.lang, code: props.code }) : h("pre", { className: "av-pre" }, props.code));
  }

  function Toolbar(props) {
    var h = sdkReact().createElement;
    return h("div", { className: "av-tools" }, props.items.filter(Boolean).map(function (it, i) {
      return h("button", { key: i, type: "button", className: "av-toolbtn" + (it.on ? " av-on" : ""), "aria-pressed": it.on === undefined ? undefined : !!it.on, onClick: it.onClick }, it.label);
    }));
  }

  function ChartBlock(props) {
    var React = sdkReact(), h = React.createElement;
    var st = React.useState(""), view = st[0], setView = st[1];
    var result = React.useMemo(function () { return chart(props.code); }, [props.code]);
    if (!result.ok) return h(Fallback, { note: "This chart could not be drawn: " + result.error + " Showing its source instead.", lang: "chart", code: props.code, CodeBlock: props.CodeBlock });
    var t = result.table;
    return h("div", { className: "av-block av-chart" },
      toReact(React, result.node, "fig"),
      view === "data" ? h("div", { className: "atc-tablewrap av-data" }, h("table", { className: "atc-table" },
        h("thead", null, h("tr", null, t.head.map(function (c, i) { return h("th", { key: i, scope: "col" }, c); }))),
        h("tbody", null, t.rows.map(function (r, ri) { return h("tr", { key: ri }, r.map(function (c, ci) { return h("td", { key: ci }, c); })); })))) : null,
      view === "source" ? h(Fallback, { note: "The spec this chart was drawn from:", lang: "chart", code: props.code, CodeBlock: props.CodeBlock }) : null,
      h(Toolbar, { items: [
        { label: "Data", on: view === "data", onClick: function () { setView(view === "data" ? "" : "data"); } },
        { label: "Source", on: view === "source", onClick: function () { setView(view === "source" ? "" : "source"); } }] }));
  }

  /* Mermaid: loaded once, the first time a diagram appears; diagrams are drawn one at a time (Mermaid is not re-entrant). */
  var mermaidLoad = null, mermaidQueue = Promise.resolve(), mermaidSeq = 0;
  function loadMermaid() {
    if (mermaidLoad) return mermaidLoad;
    mermaidLoad = new Promise(function (resolve, reject) {
      if (window.mermaid && window.mermaid.render) return resolve(window.mermaid);
      var s = document.createElement("script");
      s.src = api.MERMAID_SRC; s.async = true;
      s.onload = function () { window.mermaid && window.mermaid.render ? resolve(window.mermaid) : reject(new Error("Mermaid did not start.")); };
      s.onerror = function () { reject(new Error("Mermaid could not be loaded.")); };
      document.head.appendChild(s);
    }).then(function (m) {
      var c = themeColors();
      m.initialize({ startOnLoad: false, securityLevel: "strict", theme: "base", fontFamily: c.font, htmlLabels: false,
        flowchart: { htmlLabels: false, useMaxWidth: true }, sequence: { useMaxWidth: true }, maxTextSize: MAX_MERMAID,
        themeVariables: { darkMode: c.dark, background: "transparent", fontFamily: c.font, primaryColor: c.dark ? "#1c2340" : "#eef0ff", primaryTextColor: c.fg,
          primaryBorderColor: c.primary, lineColor: c.muted, secondaryColor: c.dark ? "#16304a" : "#e6f7fb", tertiaryColor: c.dark ? "#2a1c3a" : "#fbeef6",
          textColor: c.fg, mainBkg: c.dark ? "#1c2340" : "#eef0ff", nodeBorder: c.primary, clusterBkg: c.dark ? "rgba(255,255,255,0.04)" : "rgba(0,0,0,0.03)",
          clusterBorder: c.border, edgeLabelBackground: c.dark ? "#121a2e" : "#ffffff", titleColor: c.fg, noteBkgColor: c.dark ? "#2b2a18" : "#fff8dc", noteTextColor: c.fg,
          actorBkg: c.dark ? "#1c2340" : "#eef0ff", actorBorder: c.primary, actorTextColor: c.fg, signalColor: c.fg, signalTextColor: c.fg, labelTextColor: c.fg,
          cScale0: c.primary, cScale1: c.accent, cScale2: c.good, cScale3: c.warn } });
      return m;
    });
    mermaidLoad.catch(function () { mermaidLoad = null; });
    return mermaidLoad;
  }
  function drawMermaid(code) {
    var job = mermaidQueue.then(function () {
      return loadMermaid().then(function (m) {
        var id = "av-mermaid-" + (++mermaidSeq);
        return Promise.resolve(m.parse(code)).then(function () { return m.render(id, code); }).then(function (out) {
          var doc = new DOMParser().parseFromString(out && out.svg || "", "image/svg+xml");
          if (doc.getElementsByTagName("parsererror").length) throw new Error("The diagram came out unreadable.");
          var svg = cleanSvg(doc.documentElement);
          if (!svg) throw new Error("The diagram came out empty.");
          return document.importNode(svg, true);
        }).finally(function () { var junk = document.getElementById("d" + id) || document.getElementById(id); if (junk && junk.parentNode && !junk.closest(".av-diagram")) junk.parentNode.removeChild(junk); });
      });
    });
    mermaidQueue = job.then(function () {}, function () {});
    return job;
  }

  function MermaidBlock(props) {
    var React = sdkReact(), h = React.createElement;
    var box = React.useRef(null);
    var st = React.useState("drawing"), state = st[0], setState = st[1];
    var er = React.useState(""), err = er[0], setErr = er[1];
    var sv = React.useState(false), showSrc = sv[0], setShowSrc = sv[1];
    React.useEffect(function () {
      var live = true;
      if (props.code.length > MAX_MERMAID) { setState("failed"); setErr("The diagram is too long."); return; }
      setState("drawing");
      drawMermaid(props.code).then(function (node) {
        if (!live || !box.current) return;
        node.removeAttribute("height");
        node.setAttribute("role", "img");
        node.setAttribute("aria-label", "Diagram. Its source is available with the Source button.");
        while (box.current.firstChild) box.current.removeChild(box.current.firstChild);
        box.current.appendChild(node);
        setState("done");
      }, function (e) {
        if (!live) return;
        setErr(String(e && (e.message || e.str) || "Mermaid could not read it.").split("\n")[0].slice(0, 200));
        setState("failed");
      });
      return function () { live = false; };
    }, [props.code]);
    if (state === "failed") return h(Fallback, { note: "This diagram could not be drawn (" + err + "). Showing its source instead.", lang: "mermaid", code: props.code, CodeBlock: props.CodeBlock });
    return h("div", { className: "av-block av-mermaid" },
      state === "drawing" ? h("div", { className: "av-placeholder", role: "status" }, "Drawing a diagram…") : null,
      h("div", { className: "av-diagram", ref: box }),
      showSrc ? h(Fallback, { note: "The diagram's source:", lang: "mermaid", code: props.code, CodeBlock: props.CodeBlock }) : null,
      state === "done" ? h(Toolbar, { items: [{ label: "Source", on: showSrc, onClick: function () { setShowSrc(!showSrc); } }] }) : null);
  }

  // the base styles a widget starts from, in the page's colours
  function widgetCss() {
    var c = themeColors();
    return ":root{color-scheme:" + (c.dark ? "dark" : "light") + ";--fg:" + c.fg + ";--muted:" + c.muted + ";--primary:" + c.primary + ";--accent:" + c.accent +
      ";--border:" + c.border + ";--good:" + c.good + ";--warn:" + c.warn + ";--bad:" + c.bad + ";--card:" + c.card + "}" +
      "html,body{margin:0;padding:0;background:transparent}body{padding:6px 8px;color:var(--fg);font:14px/1.5 " + c.font + "}" +
      "input,select,button,textarea{font:inherit;color:inherit}input,select,textarea{background:rgba(127,127,127,.12);border:1px solid var(--border);border-radius:8px;padding:.35rem .5rem}" +
      "button{background:var(--primary);color:#fff;border:0;border-radius:8px;padding:.4rem .8rem;cursor:pointer}input[type=range]{accent-color:var(--primary);padding:0;background:none;border:0}" +
      "label{display:block;margin:.4rem 0 .15rem;color:var(--muted);font-size:.85em}table{border-collapse:collapse}td,th{border:1px solid var(--border);padding:.3rem .55rem}";
  }

  var MIN_FRAME = 60, MAX_FRAME = 900;
  function WidgetBlock(props) {
    var React = sdkReact(), h = React.createElement;
    var frame = React.useRef(null);
    var hs = React.useState(240), height = hs[0], setHeight = hs[1];
    var sv = React.useState(false), showSrc = sv[0], setShowSrc = sv[1];
    var tooBig = props.code.length > MAX_WIDGET;
    // the frame and its page must agree on light/dark, or the browser paints the frame opaque instead of see-through
    var scheme = React.useMemo(function () { return themeColors().dark ? "dark" : "light"; }, []);
    React.useEffect(function () {
      if (tooBig) return undefined;
      function onMessage(ev) {
        var f = frame.current;
        if (!f || ev.source !== f.contentWindow || !ev.data || typeof ev.data !== "object") return;
        if (ev.data.type === "atrium-visual-ready") f.contentWindow.postMessage({ type: "atrium-visual", html: props.code, css: widgetCss() }, "*");
        else if (ev.data.type === "atrium-visual-height" && typeof ev.data.h === "number" && isFinite(ev.data.h)) setHeight(Math.max(MIN_FRAME, Math.min(MAX_FRAME, Math.ceil(ev.data.h) + 4)));
      }
      window.addEventListener("message", onMessage);
      return function () { window.removeEventListener("message", onMessage); };
    }, [props.code, tooBig]);
    if (tooBig) return h(Fallback, { note: "This interactive visual is too large to run. Showing its source instead.", lang: "html", code: props.code, CodeBlock: props.CodeBlock });
    return h("div", { className: "av-block av-widget" },
      h("iframe", { ref: frame, className: "av-frame", onLoad: function () { var f = frame.current; if (f && f.contentWindow) f.contentWindow.postMessage({ type: "atrium-visual", html: props.code, css: widgetCss() }, "*"); }, src: api.FRAME_SRC, sandbox: "allow-scripts", referrerPolicy: "no-referrer", loading: "lazy",
        title: "Interactive visual (runs in a sandbox with no network access)", style: { height: height + "px", colorScheme: scheme } }),
      showSrc ? h(Fallback, { note: "The visual's source:", lang: "html", code: props.code, CodeBlock: props.CodeBlock }) : null,
      h(Toolbar, { items: [{ label: "Source", on: showSrc, onClick: function () { setShowSrc(!showSrc); } }] }),
      h("span", { className: "av-badge" }, "Interactive · sandboxed"));
  }

  /* The one entry point the markdown renderer calls for a fenced block. Returns null when the language is not a visual one.
     opts: { key, closed (the closing fence has arrived), streaming (the message is still being written), CodeBlock } */
  function renderFence(lang, code, opts) {
    var kind = langOf(lang);
    if (!kind) return null;
    var React = sdkReact(), h = React.createElement;
    opts = opts || {};
    if (!opts.closed) {
      if (opts.streaming) return h("div", { key: opts.key, className: "av-block av-placeholder av-pending", role: "status" }, placeholderText(kind));
      return h(Fallback, { key: opts.key, note: "This visual was cut off before it finished. Showing what arrived.", lang: lang, code: code, CodeBlock: opts.CodeBlock });
    }
    var Comp = kind === "chart" ? ChartBlock : kind === "mermaid" ? MermaidBlock : WidgetBlock;
    return h(Comp, { key: opts.key, code: code, CodeBlock: opts.CodeBlock });
  }

  api.renderFence = renderFence;
  api.themeColors = themeColors;
  return api;
});
