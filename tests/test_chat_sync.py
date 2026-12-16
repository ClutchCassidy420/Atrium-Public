"""Chat: an open chat picks up messages that land in it from elsewhere (the logic is tested in tests/chat-sync.test.js, node);
this runs it when node is installed, and checks the page loads the helper and polls only while idle."""
import json
import shutil
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
APP = ROOT / "app"


@pytest.mark.skipif(shutil.which("node") is None, reason="node is not installed")
def test_chat_sync_logic():
    out = subprocess.run(["node", str(ROOT / "tests" / "chat-sync.test.js")], capture_output=True, text=True, timeout=120)
    assert out.returncode == 0, out.stdout + out.stderr


def _has_jsdom():
    if shutil.which("node") is None:
        return False
    return subprocess.run(["node", "-e", "require('jsdom')"], capture_output=True, cwd=ROOT).returncode == 0


@pytest.mark.skipif(not _has_jsdom(), reason="node with jsdom is not installed")
def test_open_chat_shows_messages_from_elsewhere():
    out = subprocess.run(["node", str(ROOT / "tests" / "chat-outside.test.js")], capture_output=True, text=True, timeout=180)
    assert out.returncode == 0, out.stdout + out.stderr


def test_chat_page_loads_the_sync_helper_before_the_page():
    pages = json.loads((APP / "pages.json").read_text(encoding="utf-8"))
    scripts = next(p for p in pages if p["id"] == "chat")["scripts"]
    assert "/static/pages/chat/chatsync.js" in scripts
    assert scripts.index("/static/pages/chat/chatsync.js") < scripts.index("/static/pages/chat/index.js")


def test_chat_page_polls_only_while_idle_and_visible():
    page = (APP / "static/pages/chat/index.js").read_text(encoding="utf-8")
    assert "window.__APP_CHAT_SYNC__" in page
    assert "SYNC.toMessages(" in page and "SYNC.step(" in page
    assert 'document.visibilityState === "hidden"' in page
    assert "runRef.current || loadingRef.current" in page     # a followed turn's stream covers the window
    assert "attachRun(lr)" in page.split("SYNC.EVERY_MS")[0].split("pick up what lands in it")[1]
