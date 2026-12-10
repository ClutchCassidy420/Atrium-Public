"""Files the agent made, shown as cards in the chat (app/chat_files.py)."""
from pathlib import Path

import chat_backend
import chat_files
from conftest import PW, PW2, login

P = "/api/plugins/atrium-chat"
H = {"origin": "https://app.test"}


def _setup(make, cfg, tmp_path, monkeypatch, extra=None):
    cfg.hermes_data_dir = str(tmp_path / "hermes")
    cfg.chat_file_roots = [str(extra)] if extra else []
    monkeypatch.setenv("HERMES_HOME", cfg.hermes_data_dir)
    c = make(users=(("alice", "owner", PW), ("bob", "user", PW2), ("carol", "user", PW2)))
    monkeypatch.setenv("HERMES_HOME", cfg.hermes_data_dir)
    return c


def _put(folder: Path, name: str, body: bytes = b"hello") -> str:
    folder.mkdir(parents=True, exist_ok=True)
    (folder / name).write_bytes(body)
    return str((folder / name).resolve())


def _outputs(tmp_path, user):
    return tmp_path / "hermes" / "atrium" / "outputs" / user


def _docx(path: Path) -> None:
    import docx
    d = docx.Document()
    d.add_heading("Quarterly plan", level=1)
    d.add_paragraph("Draft for review")
    t = d.add_table(rows=1, cols=2)
    t.rows[0].cells[0].text, t.rows[0].cells[1].text = "a", "b"
    d.save(str(path))


def _xlsx(path: Path) -> None:
    import openpyxl
    wb = openpyxl.Workbook()
    ws = wb.active
    ws.title = "Sums"
    ws["A1"], ws["A2"], ws["A3"] = 2, 3, "=SUM(A1:A2)"
    wb.create_sheet("Notes")["A1"] = "hi"
    wb.save(str(path))


def _pptx(path: Path) -> None:
    from pptx import Presentation
    pr = Presentation()
    s = pr.slides.add_slide(pr.slide_layouts[1])
    s.shapes.title.text = "Launch plan"
    s.placeholders[1].text = "first point"
    pr.save(str(path))


def test_a_person_sees_their_own_files_and_nobody_elses(make, cfg, tmp_path, monkeypatch):
    c = _setup(make, cfg, tmp_path, monkeypatch)
    mine = _put(_outputs(tmp_path, "bob"), "report.pdf", b"%PDF-1.4 test")
    theirs = _put(_outputs(tmp_path, "carol"), "secret.pdf", b"%PDF-1.4 test")
    login(c, "bob", PW2)
    r = c.get(P + "/made/info", params={"path": mine})
    assert r.status_code == 200, r.text
    assert r.json()["show"] == "pdf" and r.json()["name"] == "report.pdf"
    assert c.get(P + "/made/info", params={"path": theirs}).status_code == 404
    assert c.get(P + "/made/file", params={"path": theirs}).status_code == 404
    f = c.get(P + "/made/file", params={"path": mine})
    assert f.status_code == 200 and f.headers["content-type"].startswith("application/pdf")
    assert f.headers["content-disposition"].startswith("inline")
    assert f.headers["x-content-type-options"] == "nosniff"


def test_owners_see_everyones_outputs_and_the_extra_folders(make, cfg, tmp_path, monkeypatch):
    extra = tmp_path / "craft" / "out"
    c = _setup(make, cfg, tmp_path, monkeypatch, extra=extra)
    bobs = _put(_outputs(tmp_path, "bob"), "a.txt")
    tool = _put(extra, "made-by-a-tool.txt")
    login(c, "alice", PW)
    assert c.get(P + "/made/info", params={"path": bobs}).status_code == 200
    assert c.get(P + "/made/info", params={"path": tool}).status_code == 200
    login(c, "bob", PW2)
    assert c.get(P + "/made/info", params={"path": tool}).status_code == 404     # the extra folders are for owners only


def test_nothing_outside_the_folders_and_no_unknown_types(make, cfg, tmp_path, monkeypatch):
    c = _setup(make, cfg, tmp_path, monkeypatch)
    outside = _put(tmp_path / "hermes" / "atrium", "users.txt")
    script = _put(_outputs(tmp_path, "alice"), "run.sh", b"echo hi")
    sneaky = str(_outputs(tmp_path, "alice")) + "/../../users.txt"
    login(c, "alice", PW)
    for path in (outside, script, sneaky, "relative/report.pdf", "/does/not/exist.pdf"):
        assert c.get(P + "/made/info", params={"path": path}).status_code == 404, path
    assert c.get(P + "/made/info", params={"path": outside}).status_code == 404


def test_links_that_lead_outside_are_refused(make, cfg, tmp_path, monkeypatch):
    c = _setup(make, cfg, tmp_path, monkeypatch)
    target = _put(tmp_path / "private", "keys.txt")
    link = _outputs(tmp_path, "bob") / "keys.txt"
    link.parent.mkdir(parents=True)
    try:
        link.symlink_to(target)
    except (OSError, NotImplementedError):
        return                                         # no symlinks here (Windows without the right); Linux CI runs it
    login(c, "bob", PW2)
    assert c.get(P + "/made/info", params={"path": str(link)}).status_code == 404


def test_text_is_plain_and_risky_types_only_download(make, cfg, tmp_path, monkeypatch):
    c = _setup(make, cfg, tmp_path, monkeypatch)
    txt = _put(_outputs(tmp_path, "alice"), "notes.md", b"# hi")
    page = _put(_outputs(tmp_path, "alice"), "page.html", b"<script>alert(1)</script>")
    login(c, "alice", PW)
    r = c.get(P + "/made/file", params={"path": txt})
    assert r.headers["content-type"].startswith("text/plain") and r.headers["x-content-type-options"] == "nosniff"
    assert "script-src 'self'" in r.headers["content-security-policy"]
    r = c.get(P + "/made/file", params={"path": page})
    assert r.status_code == 200 and r.headers["content-type"] == "application/octet-stream"
    assert r.headers["content-disposition"].startswith("attachment")
    r = c.get(P + "/made/file", params={"path": txt, "dl": 1})
    assert r.headers["content-disposition"].startswith("attachment")


def test_office_previews(make, cfg, tmp_path, monkeypatch):
    c = _setup(make, cfg, tmp_path, monkeypatch)
    folder = _outputs(tmp_path, "alice")
    folder.mkdir(parents=True)
    _docx(folder / "doc.docx"); _xlsx(folder / "book.xlsx"); _pptx(folder / "deck.pptx")
    login(c, "alice", PW)
    d = c.get(P + "/made/preview", params={"path": str(folder / "doc.docx")}).json()
    assert d["kind"] == "docx"
    assert {"type": "heading", "level": 1, "text": "Quarterly plan"} in d["blocks"]
    assert any(b.get("text") == "Draft for review" for b in d["blocks"])
    assert any(b["type"] == "table" and b["rows"] == [["a", "b"]] for b in d["blocks"])
    x = c.get(P + "/made/preview", params={"path": str(folder / "book.xlsx")}).json()
    assert [s["name"] for s in x["sheets"]] == ["Sums", "Notes"]
    assert x["sheets"][0]["rows"][:2] == [["2"], ["3"]] and "SUM(A1:A2)" in x["sheets"][0]["rows"][2][0]
    p = c.get(P + "/made/preview", params={"path": str(folder / "deck.pptx")}).json()
    assert p["slides"][0]["title"] == "Launch plan" and p["slides"][0]["lines"] == ["first point"]
    bad = _put(folder, "broken.docx", b"not a zip")
    r = c.get(P + "/made/preview", params={"path": bad})
    assert r.status_code == 422
    pdf = _put(folder, "x.pdf", b"%PDF-1.4")
    assert c.get(P + "/made/preview", params={"path": pdf}).status_code == 400


def test_each_message_tells_the_agent_where_to_save_and_to_name_the_path(make, cfg, tmp_path, monkeypatch):
    c = _setup(make, cfg, tmp_path, monkeypatch)
    sent = {}

    async def fake_call(method, path, payload=None, **kw):
        sent.update(payload or {})
        return 200, {"run_id": "run_abc123", "status": "started"}
    monkeypatch.setattr(chat_backend, "_call", fake_call)
    login(c, "alice", PW)
    r = c.post(P + "/send", json={"session_id": "atrium-chat-alicechat1", "message": "make me a pdf"}, headers=H)
    assert r.status_code == 200, r.text
    folder = str(chat_files.own_folder("alice"))
    assert folder in sent["instructions"] and "full path" in sent["instructions"]
    assert Path(folder).is_dir()
