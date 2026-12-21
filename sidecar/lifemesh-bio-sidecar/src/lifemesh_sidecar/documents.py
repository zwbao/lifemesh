"""Document rendering (docs/02 tool 9): the IPS "one-pager" as a printable PDF.

The Markdown arrives as text over the local socket; the PDF is written only
inside the caller-designated review directory (the one place LifeMesh keeps
plaintext exports), optionally AES-256 encrypted.
"""
from __future__ import annotations

import hashlib
import os
import re
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from .rpc_server import InvalidParams, Unavailable, method

FONT = "china-ss"  # MuPDF's built-in CJK sans (Droid Sans Fallback): no system font needed
PAGE = (595, 842)  # A4 portrait in points
MARGIN = 50


def _clean(line: str) -> str:
    line = re.sub(r"\*\*(.+?)\*\*", r"\1", line)
    line = re.sub(r"(?<!\w)_(.+?)_(?!\w)", r"\1", line)
    line = re.sub(r"`([^`]*)`", r"\1", line)
    return line.replace("|", " | ").strip()


def _blocks(markdown: str) -> list[tuple[str, str]]:
    """(kind, text) blocks: title, heading, bullet, footer, paragraph, separator, table-row."""
    blocks: list[tuple[str, str]] = []
    for raw in markdown.replace("\r\n", "\n").split("\n"):
        line = raw.rstrip()
        if not line.strip():
            continue
        if re.fullmatch(r"-{3,}|\*{3,}", line.strip()):
            blocks.append(("separator", ""))
        elif line.startswith("# "):
            blocks.append(("title", _clean(line[2:])))
        elif line.startswith("## ") or line.startswith("### "):
            blocks.append(("heading", _clean(line.lstrip("#"))))
        elif re.match(r"^\s*[-*•] ", line):
            blocks.append(("bullet", _clean(re.sub(r"^\s*[-*•] ", "", line))))
        elif re.match(r"^\s*\d+\. ", line):
            blocks.append(("bullet", _clean(line.strip())))
        elif line.startswith("_") and line.endswith("_"):
            blocks.append(("footer", _clean(line)))
        elif "|" in line and not line.strip().startswith("|-"):
            cells = [c.strip() for c in line.strip().strip("|").split("|")]
            if all(re.fullmatch(r":?-{2,}:?", c) for c in cells):
                continue
            blocks.append(("table", "  ".join(c for c in cells if c)))
        else:
            blocks.append(("paragraph", _clean(line)))
    return blocks


@method("documents.render_markdown_pdf")
def render_markdown_pdf(p: dict[str, Any]) -> dict[str, Any]:
    markdown = str(p.get("markdown") or "")
    review_dir = str(p.get("review_dir") or "")
    filename = str(p.get("filename") or "lifemesh-summary.pdf")
    title = str(p.get("title") or "LifeMesh summary")
    passphrase = p.get("passphrase")
    if not markdown.strip():
        raise InvalidParams("markdown must not be empty")
    if not review_dir:
        raise InvalidParams("review_dir must be given")
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9 ._()-]*\.pdf", filename):
        raise InvalidParams("filename must be a simple .pdf name")
    try:
        import pymupdf
    except ImportError as exc:  # pragma: no cover
        raise Unavailable("PyMuPDF is not installed") from exc

    root = Path(review_dir).expanduser().resolve()
    if not root.is_dir():
        raise InvalidParams("review_dir does not exist")
    output = (root / filename).resolve()
    if output.parent != root:
        raise InvalidParams("output must stay inside review_dir")

    styles = {
        "title": (17, 1.35),
        "heading": (12.5, 1.35),
        "bullet": (10, 1.5),
        "paragraph": (10, 1.5),
        "table": (9.5, 1.5),
        "footer": (8.5, 1.4),
    }
    doc = pymupdf.open()
    page = doc.new_page(width=PAGE[0], height=PAGE[1])
    y = MARGIN
    pages = 1

    def new_page() -> None:
        nonlocal page, y, pages
        page = doc.new_page(width=PAGE[0], height=PAGE[1])
        y = MARGIN
        pages += 1

    def draw(text: str, size: float, leading: float, indent: float = 0, grey: bool = False) -> None:
        """Write one block below `y`, wrapping inside the margins and paginating when it does not fit."""
        nonlocal y
        colour = (0.35, 0.35, 0.35) if grey else (0, 0, 0)
        unused = page.insert_textbox(pymupdf.Rect(MARGIN + indent, y, PAGE[0] - MARGIN, PAGE[1] - MARGIN), text, fontname=FONT, fontsize=size, lineheight=leading, color=colour)
        if unused < 0:
            if y > MARGIN:
                new_page()
                draw(text, size, leading, indent, grey)
                return
            # A single block longer than a page: emit it in pieces.
            for piece in [text[i:i + 300] for i in range(0, len(text), 300)]:
                draw(piece, size, leading, indent, grey)
            return
        y += (PAGE[1] - MARGIN - y) - unused

    for kind, text in _blocks(markdown):
        if kind == "separator":
            page.draw_line((MARGIN, y + 4), (PAGE[0] - MARGIN, y + 4), color=(0.75, 0.75, 0.75))
            y += 14
            if y > PAGE[1] - MARGIN - 20:
                new_page()
            continue
        size, leading = styles[kind]
        if kind == "heading" and y > MARGIN + 20:
            y += 6
        draw(("•  " if kind == "bullet" else "") + text, size, leading, indent=8 if kind in ("bullet", "table") else 0, grey=kind == "footer")
        y += 3 if kind in ("bullet", "paragraph", "table") else 8
        if y > PAGE[1] - MARGIN - 20:
            new_page()

    doc.set_metadata({
        "title": title[:120],
        "author": "LifeMesh",
        "subject": "Patient summary generated locally",
        "creator": "lifemesh-bio-sidecar",
        "creationDate": datetime.now(timezone.utc).strftime("D:%Y%m%d%H%M%SZ"),
    })
    options: dict[str, Any] = {"garbage": 3, "deflate": True}
    if passphrase:
        options.update(encryption=pymupdf.PDF_ENCRYPT_AES_256, owner_pw=str(passphrase), user_pw=str(passphrase), permissions=int(pymupdf.PDF_PERM_PRINT | pymupdf.PDF_PERM_ACCESSIBILITY))
    doc.save(output, **options)
    os.chmod(output, 0o600)  # owner-only: the file is a plaintext export
    data = output.read_bytes()
    return {"path": str(output), "bytes": len(data), "pages": pages, "sha256": hashlib.sha256(data).hexdigest(), "encrypted": bool(passphrase)}
