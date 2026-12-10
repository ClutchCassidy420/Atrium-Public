"""Rich visual answers in chat: charts, diagrams and interactive visuals (static/pages/visuals.js, docs/VISUALS.md).

The drawing itself is tested in tests/visuals.test.js (node); this runs it when node is installed, and checks what the server
and the pages are responsible for: the pinned Mermaid build, the sandbox frame's headers, load order, and the agent-facing doc."""
import hashlib
import json
import re
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "app"))

from conftest import PW, login

ROOT = Path(__file__).resolve().parent.parent
APP = ROOT / "app"
PAGES = APP / "static" / "pages"
MERMAID = APP / "static" / "vendor" / "mermaid" / "mermaid-12.4.1.min.js"
MERMAID_SHA256 = "9b5293fd4b93ee841010d1089147c585d2a29a7f9605070d2a0d8d3c32f90820"


@pytest.mark.skipif(shutil.which("node") is None, reason="node is not installed")
def test_the_node_suite_for_charts_and_fallbacks_passes():
    out = subprocess.run(["node", str(ROOT / "tests" / "visuals.test.js")], capture_output=True, text=True, timeout=120)
    assert out.returncode == 0, out.stdout + out.stderr
    assert "visuals core OK" in out.stdout


def test_the_mermaid_build_is_pinned_and_unchanged():
    assert hashlib.sha256(MERMAID.read_bytes()).hexdigest() == MERMAID_SHA256
    assert (MERMAID.parent / "LICENSE").is_file()
    src = (PAGES / "visuals.js").read_text(encoding="utf-8")
    assert '"/static/vendor/mermaid/' + MERMAID.name + '"' in src, "the page loads exactly the pinned file"
    assert 'securityLevel: "strict"' in src


def test_mermaid_loads_only_when_a_diagram_appears():
    pages = json.loads((APP / "pages.json").read_text(encoding="utf-8"))
    for page in pages:
        assert not any("mermaid" in s for s in page["scripts"]), page["id"] + " must not load Mermaid up front"


@pytest.mark.parametrize("page_id,last", [("chat", "/static/pages/chat/index.js"), ("code", "/static/pages/code/index.js")])
def test_chat_and_coding_load_the_shared_renderer_first(page_id, last):
    page = next(p for p in json.loads((APP / "pages.json").read_text(encoding="utf-8")) if p["id"] == page_id)
    s = page["scripts"]
    assert s[-1] == last
    assert s.index("/static/pages/visuals.js") < s.index("/static/pages/markdown.js") < s.index(last)
    assert "/static/pages/markdown.css" in page["styles"]
    own = [x for x in page["styles"] if x.endswith("/style.css")][-1]
    assert page["styles"].index("/static/pages/markdown.css") < page["styles"].index(own), "the page's own styles still win"
    for f in s + page["styles"]:
        assert (APP / f.lstrip("/")).is_file(), f


def test_the_renderers_never_inject_html():
    for name in ("visuals.js", "markdown.js"):
        src = (PAGES / name).read_text(encoding="utf-8")
        for bad in ("dangerouslySetInnerHTML", ".innerHTML", "outerHTML", "insertAdjacentHTML", "srcdoc", "eval(", "new Function"):
            assert bad not in src, "%s uses %s" % (name, bad)
    chat = (PAGES / "chat" / "index.js").read_text(encoding="utf-8")
    assert "window.AtriumMarkdown" in chat and "function inline(" not in chat, "chat uses the shared renderer, not a copy"


def test_widgets_run_only_in_the_sandboxed_frame():
    src = (PAGES / "visuals.js").read_text(encoding="utf-8")
    assert re.search(r'sandbox: "allow-scripts"', src), "no allow-same-origin, forms, popups or top navigation"
    assert "allow-same-origin" not in src
    frame = (PAGES / "visual-frame.html").read_text(encoding="utf-8")
    assert "ev.source !== window.parent" in frame


def test_the_frame_page_has_its_own_locked_down_headers(make):
    c = make(users=(("alice", "owner", PW),))
    r = c.get("/static/pages/visual-frame.html")
    assert r.status_code == 200 and "atrium-visual" in r.text
    csp = r.headers["content-security-policy"]
    for part in ("default-src 'none'", "connect-src 'none'", "form-action 'none'", "frame-ancestors 'self'", "sandbox allow-scripts", "base-uri 'none'"):
        assert part in csp, part
    assert "'self'" not in csp.replace("frame-ancestors 'self'", ""), "the frame may load nothing, not even from this site"
    assert r.headers["x-frame-options"] == "SAMEORIGIN"
    # every other page keeps the strict policy, and still refuses to be framed
    other = c.get("/static/pages/visuals.js")
    assert other.headers["x-frame-options"] == "DENY" and "frame-ancestors 'none'" in other.headers["content-security-policy"]
    assert "unsafe-inline" not in other.headers["content-security-policy"].split("script-src", 1)[1].split(";", 1)[0]
    assert login(c, "alice", PW, ip="10.7.0.1").status_code == 303
    page = c.get("/chat")
    assert page.headers["x-frame-options"] == "DENY"


def test_the_agent_doc_gives_every_format():
    doc = (ROOT / "docs" / "VISUALS.md").read_text(encoding="utf-8")
    for fence in ("```chart", "```mermaid", "```widget"):
        assert fence in doc, fence
    for kind in ("bar", "line", "scatter", "pie", "donut", "progress", "gauge", "timeline"):
        assert '"type": "%s"' % kind in doc, kind
    for rule in ("Never invent", "estimate", "unit"):
        assert rule.lower() in doc.lower(), rule
    # every chart example in the doc must actually draw (they are what the agent copies)
    examples = re.findall(r"^```chart\n(.*?)\n```", doc, flags=re.S | re.M)
    assert len(examples) >= 8
    for ex in examples:
        json.loads(ex)
