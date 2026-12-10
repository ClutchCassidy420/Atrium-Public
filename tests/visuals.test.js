// Chat visuals: chart spec parsing, the SVG they become, the fallbacks, and that nothing the agent writes becomes markup.
// usage: node tests/visuals.test.js   (plain node; the last part also renders messages in jsdom when jsdom is installed)
const assert = require("assert"), path = require("path"), fs = require("fs");
const V = require(path.join(__dirname, "..", "app", "static", "pages", "visuals.js"));

// 1. which fences are visuals
assert.strictEqual(V.langOf("chart"), "chart");
assert.strictEqual(V.langOf("Chart"), "chart", "case does not matter");
assert.strictEqual(V.langOf("mermaid"), "mermaid");
assert.strictEqual(V.langOf("widget"), "widget");
assert.strictEqual(V.langOf("html"), "", "an html block stays code: the agent may be showing code to copy");
assert.strictEqual(V.langOf("svg"), "");
assert.strictEqual(V.langOf("json"), "");
assert.strictEqual(V.langOf(""), "");

// 2. forgiving JSON: what a local model tends to write
assert.deepStrictEqual(V.parseLoose('{"a": 1}').value, { a: 1 });
assert.deepStrictEqual(V.parseLoose('{"a": [1, 2,], }').value, { a: [1, 2] }, "trailing commas");
assert.deepStrictEqual(V.parseLoose('{“a”: 1}').value, { a: 1 }, "curly quotes");
assert.deepStrictEqual(V.parseLoose('// revenue\n{"a": 1 /* k */}').value, { a: 1 }, "comments");
assert.ok(V.parseLoose("{not json").error, "broken JSON is an error, not an exception");
assert.ok(V.parseLoose("").error);
assert.ok(V.parseLoose("x".repeat(70000)).error, "too long");

// 3. numbers
assert.strictEqual(V.num("1,200"), 1200);
assert.strictEqual(V.num("$5.50"), 5.5);
assert.strictEqual(V.num("45%"), 45);
assert.ok(isNaN(V.num("abc")) && isNaN(V.num(null)) && isNaN(V.num(Infinity)) && isNaN(V.num("1e999")));
assert.strictEqual(V.fmt(1200, "$"), "$1,200");
assert.strictEqual(V.fmt(-1200, "$"), "-$1,200");
assert.strictEqual(V.fmt(45, "%"), "45%");
assert.strictEqual(V.fmt(3.25, "kg"), "3.25 kg");
assert.strictEqual(V.fmt(1500000, "$", true), "$1.5M");
assert.strictEqual(V.fmt(null, "$"), "–");

// 4. axis ticks are "nice" and cover the data; bars always include zero
let t = V.ticks(0, 97, 5);
assert.strictEqual(t[0], 0); assert.ok(t[t.length - 1] >= 97);
t = V.ticks(-12, 30, 5);
assert.ok(t[0] <= -12 && t.indexOf(0) >= 0, "a negative range keeps a zero line");
assert.ok(V.ticks(5, 5).length >= 2, "a single value still has an axis");

// 5. the shapes data can come in all give the same model
const shapes = [
  { type: "bar", data: [{ label: "Jan", value: 10 }, { label: "Feb", value: 20 }] },
  { type: "bar", data: [["Jan", 10], ["Feb", 20]] },
  { type: "bar", data: { Jan: 10, Feb: 20 } },
  { type: "bar", labels: ["Jan", "Feb"], values: [10, 20] },
  { type: "bar", labels: ["Jan", "Feb"], series: [{ name: "Value", values: [10, 20] }] },
  { type: "column", data: [{ name: "Jan", amount: "10" }, { name: "Feb", amount: "20" }] },
];
shapes.forEach((s, i) => {
  const n = V.normalize(s);
  assert.ok(n.ok, "shape " + i + ": " + n.error);
  assert.deepStrictEqual(n.chart.labels, ["Jan", "Feb"], "shape " + i);
  assert.deepStrictEqual(n.chart.series[0].values, [10, 20], "shape " + i);
});
let n = V.normalize({ type: "bar", series: [{ name: "A", data: [{ label: "x", value: 1 }, { label: "y", value: 2 }] }, { name: "B", data: [{ label: "y", value: 5 }] }] });
assert.ok(n.ok); assert.deepStrictEqual(n.chart.labels, ["x", "y"]); assert.deepStrictEqual(n.chart.series[1].values, [null, 5], "a gap is null, not zero");
assert.strictEqual(V.normalize({ type: "hbar", data: { a: 1 } }).chart.horizontal, true);
assert.strictEqual(V.normalize({ type: "area", data: { a: 1, b: 2 } }).chart.area, true);
assert.strictEqual(V.normalize({ type: "doughnut", data: { a: 1 } }).chart.type, "donut");
assert.strictEqual(V.normalize({ type: "bar", data: [{ label: "a", value: 1, status: "warning" }] }).chart.series[0].statuses[0], "warn", "status aliases");

// 6. what cannot be drawn says why
[[[], "object"], [{ type: "radar", data: { a: 1 } }, "Unknown chart type"], [{ type: "bar" }, "data"], [{ type: "bar", data: { a: "x" } }, "number"],
 [{ type: "pie", data: { a: 3, b: -1 } }, "negative"], [{ type: "pie", data: { a: 0 } }, "above zero"], [{ type: "scatter", points: [{ x: "a" }] }, "points"],
 [{ type: "gauge" }, "value"], [{ type: "gauge", value: 5, min: 10, max: 10 }, "max"], [{ type: "timeline", events: [{}] }, "label"],
 [{ type: "progress", items: [{ label: "x" }] }, "value"], [{ type: "line", series: [{ values: [1] }] }, "labels"]].forEach(([spec, word]) => {
  const r = V.normalize(spec);
  assert.ok(!r.ok && r.error.indexOf(word) >= 0, JSON.stringify(spec) + " -> " + r.error);
});
assert.strictEqual(V.chart("{oops").ok, false, "invalid JSON is not drawn (the page shows the source)");

// 7. every type draws, with an accessible name and a text summary
const specs = {
  bar: { type: "bar", title: "Revenue", unit: "$", data: { Jan: 1200, Feb: 1500, Mar: 900 } },
  hbar: { type: "bar", horizontal: true, data: { "Very long category name": 3, B: 5 } },
  multi: { type: "bar", labels: ["Q1", "Q2"], series: [{ name: "2025", values: [1, 2] }, { name: "2026", values: [2, 3] }] },
  line: { type: "line", labels: ["a", "b", "c"], series: [{ name: "x", values: [1, null, 3] }] },
  scatter: { type: "scatter", xLabel: "Hours", yLabel: "Score", points: [[1, 50, "Ann"], [2, 60], { x: 3, y: 80 }] },
  pie: { type: "pie", data: { A: 1, B: 3 } },
  donut: { type: "donut", unit: "GB", data: { Used: 70, Free: 30 } },
  one: { type: "pie", data: { All: 5 } },
  progress: { type: "progress", items: [{ label: "Tasks", value: 7, max: 10, status: "good" }, { label: "Budget", value: 120, max: 100, status: "bad" }] },
  single: { type: "progress", value: 40 },
  gauge: { type: "gauge", value: 72, label: "CPU", unit: "%", status: "warn" },
  timeline: { type: "timeline", events: [{ date: "2026-01", label: "Start", status: "done" }, "Launch", { when: "Q3", title: "Review", detail: "With the team" }] },
};
Object.keys(specs).forEach(k => {
  const r = V.chart(JSON.stringify(specs[k]));
  assert.ok(r.ok, k + ": " + r.error);
  const html = V.toMarkup(r.node);
  assert.ok(/^<figure class="av-figure/.test(html), k);
  if (k !== "timeline") assert.ok(html.indexOf('<svg class="av-svg') >= 0 && html.indexOf('role="img"') >= 0 && html.indexOf("aria-label=") >= 0, k + " is an accessible image");
  assert.ok(html.indexOf('<figcaption class="av-sr">') >= 0, k + " has a screen-reader summary");
  assert.ok(r.summary.length > 10 && r.table.head.length && r.table.rows.length, k + " has a summary and a data table");
  assert.ok(!/NaN|undefined|Infinity/.test(html), k + " has no broken numbers: " + html.match(/.{40}(NaN|undefined|Infinity).{20}/));
});
let r = V.chart(JSON.stringify(specs.bar));
assert.ok(r.summary.indexOf("Highest Feb ($1,500), lowest Mar ($900)") >= 0, r.summary);
assert.ok(V.toMarkup(r.node).indexOf(">$0<") >= 0, "the bar axis starts at zero");
assert.ok(V.chart(JSON.stringify(specs.multi)).node.c.some(c => c && c.a && c.a.className === "av-legend"), "two series get a legend");
r = V.chart(JSON.stringify(specs.progress));
assert.ok(V.toMarkup(r.node).indexOf("av-st-bad") >= 0 && V.toMarkup(r.node).indexOf("av-st-good") >= 0, "status colours");
r = V.chart(JSON.stringify({ type: "bar", estimate: true, note: "Source: survey", data: { a: 1 } }));
assert.ok(V.toMarkup(r.node).indexOf("Estimated figures. Source: survey") >= 0 && r.summary.indexOf("estimates") >= 0, "estimates are labelled");
r = V.chart(JSON.stringify({ type: "pie", data: Object.fromEntries(Array.from({ length: 20 }, (_, i) => ["s" + i, i + 1])) }));
assert.strictEqual(r.model.slices.length, 12, "many slices fold into Other");
assert.strictEqual(r.model.slices[11].label, "Other");
assert.strictEqual(V.normalize({ type: "bar", data: Object.fromEntries(Array.from({ length: 200 }, (_, i) => ["k" + i, i])) }).chart.labels.length, 60, "labels are capped");

// every chart example in the agent-facing doc draws (the agent copies them)
const docExamples = [...fs.readFileSync(path.join(__dirname, "..", "docs", "VISUALS.md"), "utf8").matchAll(/^```chart\n([\s\S]*?)\n```/gm)].map(m => m[1]);
assert.ok(docExamples.length >= 8, "the doc has an example per type");
docExamples.forEach(ex => { const d = V.chart(ex); assert.ok(d.ok, "doc example: " + d.error + "\n" + ex); });

// 8. nothing the agent writes becomes markup
const evil = '<script>alert(1)</script>"><img src=x onerror=alert(2)>';
r = V.chart(JSON.stringify({ type: "bar", title: evil, subtitle: evil, unit: "<b>", note: evil, data: [{ label: evil, value: 1 }] }));
let html = V.toMarkup(r.node);
assert.ok(html.indexOf("<script") < 0 && html.indexOf("<img") < 0 && html.indexOf("<b>") < 0, "tags are escaped");
assert.ok(html.indexOf("&lt;script&gt;") >= 0, "and still shown as text");
assert.ok(!/<[^>]*\son[a-z]+=/i.test(html.replace(/"[^"]*"/g, '""')), "no event handler attributes");
r = V.chart(JSON.stringify({ type: "timeline", events: [{ date: evil, label: evil, detail: evil }] }));
assert.ok(V.toMarkup(r.node).indexOf("<script") < 0);
// the describe->element step only lets known tags and attributes through, even if a description were tampered with
assert.strictEqual(V.toMarkup({ t: "script", a: {}, c: ["x"] }), "");
assert.strictEqual(V.toMarkup({ t: "rect", a: { onClick: "x", dangerouslySetInnerHTML: { __html: "<i>" }, href: "javascript:x", style: "x", width: 3 }, c: [] }), '<rect width="3"></rect>');
const made = [];
const FakeReact = { createElement(type, props, ...kids) { made.push({ type, props }); return { type, props, kids }; } };
V.toReact(FakeReact, V.chart(JSON.stringify(specs.bar)).node, 0);
assert.ok(made.length > 10);
made.forEach(m => {
  assert.ok(!("dangerouslySetInnerHTML" in m.props), "never sets inner HTML");
  Object.keys(m.props).forEach(k => assert.ok(!/^on/i.test(k) && k !== "href" && k !== "style", m.type + " has " + k));
});
V.toReact(FakeReact, { t: "iframe", a: { src: "x" }, c: [] });
assert.ok(!made.some(m => m.type === "iframe"), "unknown tags are dropped");

// 9. Mermaid output is cleaned: no scripts, foreign HTML, handlers, outside links or CSS fetches
class El {
  constructor(tag, attrs, kids, text) { this.nodeType = 1; this.localName = tag; this.attributes = Object.entries(attrs || {}).map(([name, value]) => ({ name, value })); this.children = []; this.textContent = text || ""; (kids || []).forEach(k => { k.parentNode = this; this.children.push(k); }); }
  removeChild(k) { this.children = this.children.filter(c => c !== k); }
  removeAttribute(n) { this.attributes = this.attributes.filter(a => a.name !== n); }
  attr(n) { const a = this.attributes.find(x => x.name === n); return a && a.value; }
  find(tag) { if (this.localName === tag) return this; for (const c of this.children) { const f = c.find(tag); if (f) return f; } return null; }
}
const g = new El("g", { onclick: "alert(1)", class: "node", style: "fill: url(https://evil.test/x)" }, [new El("text", { "font-size": "12" })]);
const svg = new El("svg", { id: "m1", onload: "alert(1)", viewBox: "0 0 10 10" }, [
  new El("style", {}, [], "@import url(https://evil.test/a.css); .x{background:url(https://evil.test/b.png)} .y{marker-end:url(#arrow)}"),
  new El("script", {}, [], "alert(1)"), new El("foreignObject", {}, [new El("div", {})]), new El("a", { href: "https://evil.test" }, [new El("rect", {})]),
  new El("image", { href: "https://evil.test/i.png" }), new El("use", { href: "#arrow" }), new El("use", { "xlink:href": "https://evil.test/#x" }),
  new El("path", { "marker-end": "url(#arrow)", d: "M0 0" }), new El("rect", { fill: "url(https://evil.test/p)" }), g]);
assert.strictEqual(V.cleanSvg(svg), svg);
assert.ok(!svg.attr("onload") && svg.attr("viewBox"), "root handlers removed, layout kept");
["script", "foreignObject", "a", "image"].forEach(tag => assert.strictEqual(svg.find(tag), null, tag + " removed"));
const uses = svg.children.filter(c => c.localName === "use");
assert.strictEqual(uses[0].attr("href"), "#arrow", "local references stay");
assert.strictEqual(uses[1].attr("xlink:href"), undefined, "outside references go");
assert.strictEqual(svg.children.find(c => c.localName === "path").attr("marker-end"), "url(#arrow)");
assert.strictEqual(svg.children.find(c => c.localName === "rect").attr("fill"), undefined, "a fill fetched from outside goes");
assert.ok(!g.attr("onclick") && !g.attr("style") && g.attr("class") === "node");
const css = svg.children.find(c => c.localName === "style").textContent;
assert.ok(css.indexOf("@import") < 0 && css.indexOf("evil.test") < 0 && css.indexOf("url(#arrow)") >= 0, css);
assert.strictEqual(V.cleanSvg(new El("div", {})), null, "only an svg root is accepted");

// 10. placeholders while a block is still arriving
assert.strictEqual(V.placeholderText("chart"), "Drawing a chart…");
assert.strictEqual(V.placeholderText("mermaid"), "Drawing a diagram…");
assert.ok(V.placeholderText("widget").length > 5);
assert.strictEqual(V.placeholderText("js"), "");
assert.ok(/^\/static\/vendor\/mermaid\/mermaid-\d+\.\d+\.\d+\.min\.js$/.test(V.MERMAID_SRC) && fs.existsSync(path.join(__dirname, "..", "app", V.MERMAID_SRC)), "the pinned Mermaid build is there");

console.log("visuals core OK: langs, loose JSON, numbers, ticks, shapes, errors, every type, escaping, allowlists, svg cleaning, placeholders");

// 11. in a page (jsdom): the shared renderer draws charts, falls back to code, shows placeholders, and never injects HTML
let JSDOM = null;
try { ({ JSDOM } = require("jsdom")); } catch (x) { console.log("jsdom not installed: skipping the in-page part"); }
if (JSDOM) (async () => {
  const ROOT = path.join(__dirname, "..", "app", "static");
  const dom = new JSDOM('<main id="root"></main>', { url: "https://app.test/", runScripts: "outside-only", pretendToBeVisual: true });
  const w = dom.window, load = f => w.eval(fs.readFileSync(path.join(ROOT, f), "utf8"));
  load("vendor/react.production.min.js"); load("vendor/react-dom.production.min.js");
  w.__HERMES_PLUGIN_SDK__ = { React: w.React, hooks: w.React };
  let innerHTMLWrites = 0;
  const desc = Object.getOwnPropertyDescriptor(w.Element.prototype, "innerHTML");
  Object.defineProperty(w.Element.prototype, "innerHTML", { get: desc.get, set(v) { innerHTMLWrites++; desc.set.call(this, v); }, configurable: true });
  load("pages/visuals.js"); load("pages/markdown.js");
  assert.ok(w.AtriumVisuals && w.AtriumMarkdown, "both modules register");
  const rootEl = w.document.getElementById("root"), root = w.ReactDOM.createRoot(rootEl);
  const show = (text, streaming) => new Promise(res => { root.render(w.React.createElement("div", { className: "atc-md" }, w.AtriumMarkdown.render(text, { streaming }))); setTimeout(res, 30); });
  const chartText = "Here:\n\n```chart\n" + JSON.stringify(specs.bar) + "\n```\n\nDone.";
  await show(chartText, false);
  assert.ok(rootEl.querySelector("figure.av-figure svg[role=img]"), "a chart is drawn");
  assert.strictEqual(rootEl.querySelector(".av-title").textContent, "Revenue");
  assert.ok(rootEl.querySelectorAll("rect.av-bar").length === 3);
  [...rootEl.querySelectorAll(".av-toolbtn")].find(b => b.textContent === "Data").click();
  await new Promise(res => setTimeout(res, 30));
  assert.ok(rootEl.querySelector(".av-data table"), "the Data button shows the numbers as a table");
  await show("Look:\n\n```chart\n{\"type\": \"bar\", \"data\": {\"a\"", true);
  assert.strictEqual(rootEl.querySelector(".av-pending").textContent, "Drawing a chart…", "a placeholder while the block is still arriving");
  assert.strictEqual(rootEl.querySelector("pre"), null, "half a spec is not shown as code while streaming");
  await show("Look:\n\n```chart\n{\"type\": \"bar\", \"data\": {\"a\"", false);
  assert.ok(rootEl.querySelector(".av-fallback pre") && /cut off/.test(rootEl.textContent), "a block that never closed falls back to its source");
  await show("```chart\n{\"type\": \"bar\", \"data\": <img src=x onerror=alert(1)>}\n```", false);
  assert.ok(/could not be drawn/.test(rootEl.textContent) && rootEl.querySelector(".av-fallback pre code").textContent.indexOf("<img") >= 0, "an invalid spec falls back to its source, as text");
  assert.strictEqual(rootEl.querySelector("img"), null);
  await show("```js\nconst a = '<b>x</b>';\n```\n\n```html\n<script>alert(1)</script>\n```", false);
  assert.strictEqual(rootEl.querySelectorAll(".atc-codeblock").length, 2, "ordinary code blocks, html included, stay code");
  assert.strictEqual(rootEl.querySelector("script"), null);
  await show("```widget\n<button>Hi</button>\n```", false);
  const frame = rootEl.querySelector("iframe.av-frame");
  assert.ok(frame && frame.getAttribute("sandbox") === "allow-scripts", "a widget runs only in a sandboxed frame without same-origin");
  assert.strictEqual(frame.getAttribute("src"), "/static/pages/visual-frame.html");
  assert.ok(!frame.hasAttribute("srcdoc"), "its HTML is never put in this page");
  await show("```widget\n" + "x".repeat(130000) + "\n```", false);
  assert.ok(/too large/.test(rootEl.textContent) && !rootEl.querySelector("iframe"));
  await show("| a | b |\n|---|---|\n| 1 | 2 |\n\n- one\n- two\n\n**bold** and `code` and [link](https://example.com)", false);
  assert.ok(rootEl.querySelector("table.atc-table") && rootEl.querySelectorAll("li").length === 2 && rootEl.querySelector("a[rel='noopener noreferrer']"), "plain markdown still renders");
  assert.strictEqual(innerHTMLWrites, 0, "the renderer never wrote innerHTML");
  console.log("visuals in-page OK: chart, data table, streaming placeholder, cut-off and invalid fallbacks, widget sandbox, markdown");
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
