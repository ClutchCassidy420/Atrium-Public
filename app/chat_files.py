"""Files the agent made, shown in the chat as cards the person can open.

When the agent saves a file and names its full path in a reply, the chat page asks these routes about that path and, when
the person may see it, draws a card: open it in the browser (PDF, pictures, text), see a preview of a Word, Excel or
PowerPoint file right in the chat, or download it.

Routes (mounted under /api/plugins/atrium-chat with the chat's own sign-in guard):
  GET /made/info?path=       name, size, type and how the page can show it; 404 for anything the person may not see
  GET /made/preview?path=    a Word, Excel or PowerPoint file as plain structured data (headings, paragraphs, table cells, slides)
  GET /made/file?path=&dl=1  the file itself: PDFs, pictures and text open in the browser; everything else downloads

Which folders count:
  * everyone: their own outputs folder, <Hermes data>/atrium/outputs/<user>. The chat tells the agent to save there.
  * owners: every person's outputs folder, plus the folders listed in CHAT_FILE_ROOTS (for tools that can only write to
    their own folder).
Nothing outside those folders is ever served, links are followed before the check, and only known file types are offered.
"""
from __future__ import annotations

import asyncio
import contextlib
import os
import re
import stat
from itertools import islice
from pathlib import Path
from typing import Callable
from urllib.parse import quote

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import FileResponse, Response, StreamingResponse
from starlette.background import BackgroundTask

import docreader
from agentkit import hermes_home as _hermes_home
from agent_endpoints import url_id
from users import USERNAME_RE

router = APIRouter()

MAX_FILE_BYTES = 200 * 1024 * 1024
EXTRA_ROOTS: list[str] = []                                  # set from CHAT_FILE_ROOTS by chatmount
GUEST_DOCUMENTS = "/opt/data/documents"
IS_ADMIN: Callable[[dict], bool] = lambda who: False          # set by chatmount

# how each type can be shown: "pdf" and "image" open in the browser, "text" opens as plain text, "office" gets a preview
# in the chat, "file" only downloads. The media type for "file" is always a plain download, never something a browser runs.
TYPES = {
    ".pdf": ("pdf", "application/pdf", "PDF"),
    ".png": ("image", "image/png", "Picture"), ".jpg": ("image", "image/jpeg", "Picture"),
    ".jpeg": ("image", "image/jpeg", "Picture"), ".webp": ("image", "image/webp", "Picture"), ".gif": ("image", "image/gif", "Picture"),
    ".txt": ("text", "text/plain", "Text"), ".md": ("text", "text/plain", "Text"), ".csv": ("text", "text/plain", "CSV table"),
    ".tsv": ("text", "text/plain", "Table"), ".json": ("text", "text/plain", "JSON"), ".log": ("text", "text/plain", "Log"),
    ".docx": ("office", None, "Word document"), ".xlsx": ("office", None, "Excel workbook"), ".pptx": ("office", None, "PowerPoint deck"),
    ".odt": ("file", None, "Document"), ".ods": ("file", None, "Spreadsheet"), ".odp": ("file", None, "Presentation"),
    ".zip": ("file", None, "Zip archive"), ".mp3": ("file", None, "Audio"), ".wav": ("file", None, "Audio"),
    ".mp4": ("file", None, "Video"), ".svg": ("file", None, "Drawing"), ".html": ("file", None, "Web page"),
}
_SLUG = re.compile(r"[^a-z0-9._-]")

PREVIEW_PARAGRAPHS = 200
PREVIEW_ROWS = 60
PREVIEW_COLS = 20
PREVIEW_SHEETS = 6
PREVIEW_SLIDES = 40
PREVIEW_CELL_CHARS = 200
PREVIEW_TEXT_CHARS = 20000


def outputs_base() -> Path:
    return _hermes_home() / "atrium" / "outputs"


def own_folder(user: str) -> Path:
    return outputs_base() / _SLUG.sub("_", (user or "").lower())


INSTRUCTIONS = (
    "When you create or change a file for the user, save it in {folder} unless they asked for another place or the tool "
    "you use can only save somewhere else; create that folder if it is missing. Then end your reply with the full path of "
    "each file on its own line, written exactly as it is on disk (for example {folder}/report.pdf). The chat turns those "
    "paths into cards the user can click to open or download the file, so do not leave them out."
)


def instructions_for(user: str) -> str:
    """The note sent with each chat message. Makes the person's outputs folder first, so the agent can write into it."""
    folder = own_folder(user)
    with contextlib.suppress(OSError):
        folder.mkdir(parents=True, exist_ok=True)
        os.chmod(folder, 0o2775)                      # the agent runs as another user in the same group
    return INSTRUCTIONS.format(folder=str(folder))


def _roots(who: dict) -> list[Path]:
    if IS_ADMIN(who):
        roots = [outputs_base()] + [Path(r) for r in EXTRA_ROOTS if r]
    else:
        roots = [own_folder(who.get("user", ""))]
    out = []
    for r in roots:
        try:
            out.append(r.resolve())
        except (OSError, RuntimeError):
            continue
    return out


def find(path: str, who: dict) -> tuple[Path, tuple]:
    """The file at `path` when this person may see it; 404 otherwise (the same answer whether it exists or not)."""
    nope = HTTPException(status_code=404, detail="Not found.")
    if not isinstance(path, str) or len(path) > 1000 or "\x00" in path or not os.path.isabs(path):
        raise nope
    try:
        target = Path(path).resolve()
    except (OSError, ValueError, RuntimeError):
        raise nope from None
    kind = TYPES.get(target.suffix.lower())
    if kind is None or not any(root in target.parents for root in _roots(who)):
        raise nope
    try:
        if not target.is_file() or target.stat().st_size > MAX_FILE_BYTES:
            raise nope
    except OSError:
        raise nope from None
    return target, kind


def _cell(v) -> str:
    return docreader.scrub("" if v is None else str(v))[:PREVIEW_CELL_CHARS]


def separate(request: Request) -> bool:
    return bool(request.state.who.get("separate_agent"))


@contextlib.contextmanager
def guest_directory(request: Request):
    agent = request.state.agent
    user = request.state.who["user"]
    root = Path(request.app.state.guest_outputs_root)
    if not agent or not root.is_absolute() or os.open not in os.supports_dir_fd or not USERNAME_RE.fullmatch(user):
        raise HTTPException(404, "Guest downloads are unavailable.")
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    with contextlib.ExitStack() as stack:
        try:
            owner_home = _hermes_home().resolve()
            resolved_root = root.resolve()
            if resolved_root.is_relative_to(owner_home) or owner_home.is_relative_to(resolved_root):
                raise ValueError("Guest mounts must be separate from the default agent.")
            root_fd = os.open(root, flags)
            stack.callback(os.close, root_fd)
            user_fd = os.open(user, flags, dir_fd=root_fd)
            stack.callback(os.close, user_fd)
            # The operator mounts only this account's documents directory at this leaf.
            fd = os.open(url_id(agent.api_base), flags, dir_fd=user_fd)
            stack.callback(os.close, fd)
        except (OSError, ValueError, RuntimeError):
            raise HTTPException(404, "Guest downloads are unavailable.") from None
        yield fd


def open_guest_file(directory: int, path: str):
    name = path.removeprefix(GUEST_DOCUMENTS + "/")
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._ -]{0,199}", name) or Path(name).suffix.lower() not in TYPES:
        raise HTTPException(404, "Not found.")
    try:
        fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
    except OSError:
        raise HTTPException(404, "Not found.") from None
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_size > MAX_FILE_BYTES:
            raise HTTPException(404, "Not found.")
        details = metadata(name, GUEST_DOCUMENTS + "/" + name, info.st_size, guest=True)
        return os.fdopen(fd, "rb"), details
    except BaseException:
        os.close(fd)
        raise


def metadata(name: str, path: str, size: int, *, guest: bool = False) -> dict:
    suffix = Path(name).suffix.lower()
    show, _, label = TYPES[suffix]
    return {"name": name, "path": path, "size": size, "ext": suffix[1:], "kind": label,
            "show": "file" if guest else show}


def _preview_docx(path: Path) -> dict:
    import docx
    d = docx.Document(str(path))
    blocks = []
    for p in d.paragraphs:
        text = docreader.scrub(p.text)
        if not text:
            continue
        style = (p.style.name if p.style is not None else "") or ""
        m = re.match(r"(?i)heading\s*(\d)", style)
        level = int(m.group(1)) if m else (1 if style.lower() == "title" else 0)
        blocks.append({"type": "heading" if level else "para", "level": min(level, 4), "text": text[:4000]})
        if len(blocks) >= PREVIEW_PARAGRAPHS:
            break
    for t in d.tables[:10]:
        rows = [[_cell(c.text) for c in r.cells[:PREVIEW_COLS]] for r in t.rows[:PREVIEW_ROWS]]
        blocks.append({"type": "table", "rows": rows})
    return {"kind": "docx", "blocks": blocks, "more": len(d.paragraphs) > PREVIEW_PARAGRAPHS}


def _preview_xlsx(path: Path) -> dict:
    import openpyxl
    wb = openpyxl.load_workbook(str(path), read_only=True, data_only=False)
    try:
        sheets = []
        for name in wb.sheetnames[:PREVIEW_SHEETS]:
            ws = wb[name]
            rows = []
            for row in ws.iter_rows(max_row=PREVIEW_ROWS, max_col=PREVIEW_COLS, values_only=True):
                rows.append([_cell(c) for c in row])
            while rows and not any(rows[-1]):
                rows.pop()
            width = max((max((i + 1 for i, c in enumerate(r) if c), default=0) for r in rows), default=0)
            rows = [r[:width] for r in rows]
            sheets.append({"name": name, "rows": rows})
        try:
            values = openpyxl.load_workbook(str(path), read_only=True, data_only=True)
        except Exception:
            values = None
        if values is not None:                        # show the last saved result of a formula next to it, when there is one
            try:
                for sheet in sheets:
                    vs = values[sheet["name"]]
                    for r, row in enumerate(vs.iter_rows(max_row=len(sheet["rows"]), max_col=PREVIEW_COLS, values_only=True)):
                        for c, v in enumerate(row):
                            if c < len(sheet["rows"][r]) and sheet["rows"][r][c].startswith("=") and v is not None:
                                sheet["rows"][r][c] = _cell(v) + "  (" + sheet["rows"][r][c] + ")"
            finally:
                values.close()
        return {"kind": "xlsx", "sheets": sheets, "more": len(wb.sheetnames) > PREVIEW_SHEETS}
    finally:
        wb.close()


def _preview_pptx(path: Path) -> dict:
    from pptx import Presentation
    pr = Presentation(str(path))
    slides = []
    for idx, slide in enumerate(pr.slides, 1):
        if idx > PREVIEW_SLIDES:
            break
        title = ""
        try:
            if slide.shapes.title is not None and slide.shapes.title.has_text_frame:
                title = docreader.scrub(slide.shapes.title.text_frame.text)
        except (AttributeError, KeyError):
            title = ""
        lines = []
        for sh in slide.shapes:
            if getattr(sh, "has_text_frame", False) and sh.text_frame.text.strip():
                t = docreader.scrub(sh.text_frame.text)
                if t and t != title:
                    lines.extend(x for x in t.split("\n") if x.strip())
        slides.append({"n": idx, "title": title[:300], "lines": [x[:400] for x in lines[:20]]})
    return {"kind": "pptx", "slides": slides, "more": len(pr.slides) > PREVIEW_SLIDES}


def preview(path: Path) -> dict:
    ext = path.suffix.lower()
    with path.open("rb") as fh:
        if not fh.read(2).startswith(b"PK"):
            raise ValueError("That file is damaged or not really a %s file." % ext.lstrip("."))
    docreader.check_zip(path)
    if ext == ".docx":
        return _preview_docx(path)
    if ext == ".xlsx":
        return _preview_xlsx(path)
    return _preview_pptx(path)


@router.get("/made/info")
async def made_info(path: str, request: Request) -> dict:
    if separate(request):
        with guest_directory(request) as directory:
            file, details = open_guest_file(directory, path)
            file.close()
            return details
    target, _ = find(path, request.state.who)
    return metadata(target.name, str(target), target.stat().st_size)


@router.get("/made/list")
async def made_list(request: Request):
    if not separate(request):
        raise HTTPException(403, "This list is for separate agents.")
    files = []
    with guest_directory(request) as directory, os.scandir(directory) as entries:
        for entry in islice(entries, 1000):
            try:
                file, details = open_guest_file(directory, entry.name)
            except HTTPException as error:
                if error.status_code != 404:
                    raise
                continue
            with file:
                files.append((os.fstat(file.fileno()).st_mtime_ns, details))
    files.sort(key=lambda row: row[0], reverse=True)
    return {"files": [details for _, details in files[:100]]}


@router.get("/made/preview")
async def made_preview(path: str, request: Request) -> dict:
    if separate(request):
        raise HTTPException(404, "Not found.")
    target, (show, _media, _label) = find(path, request.state.who)
    if show != "office":
        raise HTTPException(status_code=400, detail="That file opens on its own; it has no preview here.")
    try:
        return await asyncio.to_thread(preview, target)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from None
    except Exception:                                 # a damaged or odd file: say so plainly rather than fail the page
        raise HTTPException(status_code=422, detail="Could not read that file for a preview. Download it instead.") from None


@router.get("/made/file")
async def made_file(path: str, request: Request, dl: int = 0) -> Response:
    if separate(request):
        with guest_directory(request) as directory:
            file, details = open_guest_file(directory, path)
        chunks = iter(lambda: file.read(64 * 1024), b"")
        return StreamingResponse(chunks, media_type="application/octet-stream", background=BackgroundTask(file.close),
                                 headers={"Content-Disposition": "attachment; filename*=UTF-8''" + quote(details["name"]),
                                          "X-Content-Type-Options": "nosniff", "Cache-Control": "private, no-store"})
    target, (show, media, _label) = find(path, request.state.who)
    inline = not dl and show in ("pdf", "image", "text")
    headers = {"X-Content-Type-Options": "nosniff", "Cache-Control": "private, no-store"}
    if show == "text":                                # always plain text (the app's own strict CSP covers every response)
        media = "text/plain; charset=utf-8"
    if not inline:
        media = "application/octet-stream"
    return FileResponse(str(target), media_type=media, filename=target.name,
                        content_disposition_type="inline" if inline else "attachment", headers=headers)
