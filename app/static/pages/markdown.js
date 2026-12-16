/**
 * Atrium: the small markdown renderer for the agent's messages, shared by Chat and Agentic coding.
 *
 * It builds React elements only and never injects HTML: headings, paragraphs, lists, quotes, rules, tables, inline code, bold,
 * italics, links, and fenced code blocks. A fenced block in a visual language (```chart, ```mermaid, ```widget) is handed to
 * visuals.js (window.AtriumVisuals), which draws it, shows a placeholder while it is still being written, or falls back to the
 * plain code block when it cannot be drawn.
 *
 *   window.AtriumMarkdown.render(text, { streaming: bool })  -> an array of React elements
 *   window.AtriumMarkdown.CodeBlock                          -> the code block component (with its Copy button)
 *   window.AtriumMarkdown.copyText(text)                     -> Promise; copies to the clipboard
 *
 * Load order: visuals.js, then this file, then the page. Plain IIFE, no build step.
 */
(function () {
  "use strict";

  var SDK = window.__HERMES_PLUGIN_SDK__;
  if (!SDK) return;
  var React = SDK.React, h = React.createElement, useState = SDK.hooks.useState;

  function copyText(text) {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) return navigator.clipboard.writeText(text);
    } catch (x) { /* fall back */ }
    return new Promise(function (resolve, reject) {
      try {
        var ta = document.createElement("textarea");
        ta.value = text; ta.style.position = "fixed"; ta.style.opacity = "0";
        document.body.appendChild(ta); ta.select();
        var ok = document.execCommand("copy");
        document.body.removeChild(ta);
        ok ? resolve() : reject(new Error("copy failed"));
      } catch (e) { reject(e); }
    });
  }

  var INLINE_RE = /(`[^`\n]+`)|(\*\*[^*\n]+\*\*)|(\*[^*\s][^*\n]*\*)|(\[[^\]\n]+\]\(https?:\/\/[^\s)]+\))|(https?:\/\/[^\s<>"')\]]+)/g;

  function inline(text, keyBase) {
    var out = [], last = 0, m, n = 0;
    INLINE_RE.lastIndex = 0;
    while ((m = INLINE_RE.exec(text)) !== null) {
      if (m.index > last) out.push(text.slice(last, m.index));
      var tok = m[0], key = keyBase + "-" + (n++);
      if (m[1]) out.push(h("code", { key: key, className: "atc-code-inline" }, tok.slice(1, -1)));
      else if (m[2]) out.push(h("strong", { key: key }, tok.slice(2, -2)));
      else if (m[3]) out.push(h("em", { key: key }, tok.slice(1, -1)));
      else if (m[4]) {
        var mm = /^\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)$/.exec(tok);
        out.push(mm ? h("a", { key: key, href: mm[2], target: "_blank", rel: "noopener noreferrer" }, mm[1]) : tok);
      } else out.push(h("a", { key: key, href: tok, target: "_blank", rel: "noopener noreferrer" }, tok));
      last = m.index + tok.length;
    }
    if (last < text.length) out.push(text.slice(last));
    return out;
  }

  function CodeBlock(props) {
    var cs = useState(false), copied = cs[0], setCopied = cs[1];
    function copy() {
      copyText(props.code).then(function () { setCopied(true); setTimeout(function () { setCopied(false); }, 1400); }, function () {});
    }
    return h("div", { className: "atc-codeblock" },
      h("div", { className: "atc-codeblock-bar" },
        h("span", { className: "atc-codeblock-lang" }, props.lang || "code"),
        h("button", { type: "button", className: "atc-linkbtn", onClick: copy }, copied ? "Copied" : "Copy")),
      h("pre", null, h("code", null, props.code)));
  }

  var BULLET_RE = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;
  var TABLE_SEP_RE = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;
  var FENCE_RE = /^\s{0,3}```\s*([\w+-]*)[^`]*$/;
  var FENCE_END_RE = /^\s{0,3}```\s*$/;

  function splitRow(line) {
    var s = line.trim();
    if (s.charAt(0) === "|") s = s.slice(1);
    if (s.charAt(s.length - 1) === "|") s = s.slice(0, -1);
    return s.split("|").map(function (c) { return c.trim(); });
  }

  function isBlockStart(line, next) {
    return FENCE_RE.test(line) || /^#{1,4}\s/.test(line) || /^>\s?/.test(line) || /^\s*(---+|\*\*\*+)\s*$/.test(line) ||
      BULLET_RE.test(line) || (line.indexOf("|") >= 0 && next != null && TABLE_SEP_RE.test(next));
  }

  function render(src, opts) {
    if (!opts || !opts.chat) return blocks(src, opts);
    var collapse = true, hide = false, previews = false;
    try {
      collapse = localStorage.getItem("atc.collapse") !== "0";
      hide = localStorage.getItem("atc.diff") === "1";
      previews = localStorage.getItem("atc.links") === "1";
    } catch (e) {}
    var source = String(src || ""), out = [];
    var thinking = source.match(/^\s*<think>([\s\S]*?)(?:<\/think>|$)/i);
    if (thinking) {
      out.push(h("details", { key: "thought", open: !collapse }, h("summary", null, "Thinking"), thinking[1]));
      source = source.slice(thinking[0].length);
    }
    var urls = previews && !opts.streaming ? new Set() : null;
    out = out.concat(blocks(source, { streaming: opts.streaming, hide: hide, urls: urls }));
    if (urls) urls.forEach(function (url) {
      out.push(h("a", { key: url, href: url, className: "atc-destination", target: "_blank", rel: "noopener noreferrer" },
        h("strong", null, new URL(url).hostname), h("span", null, new URL(url).pathname)));
    });
    return out;
  }

  function blocks(src, opts) {
    var streaming = !!(opts && opts.streaming);
    var V = window.AtriumVisuals;
    var lines = String(src || "").replace(/\r\n?/g, "\n").split("\n");
    var out = [], i = 0, k = 0;
    while (i < lines.length) {
      var line = lines[i];
      if (!line.trim()) { i++; continue; }

      var fence = FENCE_RE.exec(line);
      if (fence) {
        var code = []; i++;
        while (i < lines.length && !FENCE_END_RE.test(lines[i])) { code.push(lines[i]); i++; }
        var closed = i < lines.length;
        i++;
        var key = "b" + (k++), body = code.join("\n");
        var drawn = V && V.renderFence ? V.renderFence(fence[1], body, { key: key, closed: closed, streaming: streaming, CodeBlock: CodeBlock }) : null;
        var block = drawn || h(CodeBlock, { key: key, lang: fence[1], code: body });
        out.push(opts && opts.hide && /^(diff|patch)$/i.test(fence[1])
          ? h("details", { key: key }, h("summary", null, "Show changes"), block) : block);
        continue;
      }
      var hd = /^(#{1,4})\s+(.*)$/.exec(line);
      if (hd) { out.push(h("div", { key: "b" + (k++), className: "atc-h atc-h" + hd[1].length }, inline(hd[2], "h" + k))); i++; continue; }
      if (/^\s*(---+|\*\*\*+)\s*$/.test(line)) { out.push(h("hr", { key: "b" + (k++), className: "atc-hr" })); i++; continue; }
      if (/^>\s?/.test(line)) {
        var q = [];
        while (i < lines.length && /^>\s?/.test(lines[i])) { q.push(lines[i].replace(/^>\s?/, "")); i++; }
        out.push(h("blockquote", { key: "b" + (k++), className: "atc-quote" }, inline(q.join(" "), "q" + k)));
        continue;
      }
      if (line.indexOf("|") >= 0 && i + 1 < lines.length && TABLE_SEP_RE.test(lines[i + 1])) {
        var head = splitRow(line), rows = []; i += 2;
        while (i < lines.length && lines[i].indexOf("|") >= 0 && lines[i].trim()) { rows.push(splitRow(lines[i])); i++; }
        out.push(h("div", { key: "b" + (k++), className: "atc-tablewrap" },
          h("table", { className: "atc-table" },
            h("thead", null, h("tr", null, head.map(function (c, ci) { return h("th", { key: ci, scope: "col" }, inline(c, "th" + ci)); }))),
            h("tbody", null, rows.map(function (r, ri) {
              return h("tr", { key: ri }, r.map(function (c, ci) { return h("td", { key: ci }, inline(c, "td" + ri + "-" + ci)); }));
            })))));
        continue;
      }
      var bm = BULLET_RE.exec(line);
      if (bm) {
        var ordered = /\d/.test(bm[2]), items = [];
        while (i < lines.length) {
          var b2 = BULLET_RE.exec(lines[i]);
          if (!b2) break;
          items.push({ depth: Math.min(3, Math.floor(b2[1].length / 2)), text: b2[3] });
          i++;
        }
        out.push(h(ordered ? "ol" : "ul", { key: "b" + (k++), className: "atc-list" }, items.map(function (it, ii) {
          return h("li", { key: ii, style: it.depth ? { marginLeft: (it.depth * 1.1) + "rem" } : null }, inline(it.text, "li" + ii));
        })));
        continue;
      }
      var para = [line]; i++;
      while (i < lines.length && lines[i].trim() && !isBlockStart(lines[i], lines[i + 1])) { para.push(lines[i]); i++; }
      var kids = [];
      para.forEach(function (pl, pi) { if (pi) kids.push(h("br", { key: "br" + pi })); kids = kids.concat(inline(pl, "p" + k + "-" + pi)); });
      if (opts && opts.urls) kids.forEach(function (kid) {
        if (!kid || kid.type !== "a" || opts.urls.size >= 3) return;
        try {
          var dest = new URL(kid.props.href);
          if (/^https?:$/.test(dest.protocol) && !dest.username && !dest.password) opts.urls.add(dest.href);
        } catch (e) {}
      });
      out.push(h("p", { key: "b" + (k++), className: "atc-p" }, kids));
    }
    return out;
  }

  window.AtriumMarkdown = { render: render, inline: inline, CodeBlock: CodeBlock, copyText: copyText };
})();
