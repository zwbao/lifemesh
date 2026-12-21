"""OCR and layout extraction for medical documents (docs/01 §5.1, docs/05 §3).

Reads the encrypted blob through the loopback range proxy, so a hospital PDF or
a photo of a lab slip is decrypted only in sidecar memory. Embedded PDF text is
preferred (confidence 1.0); scanned pages and images go through RapidOCR
(ONNX, runs offline) and keep per-line confidence and bounding boxes so the UI
can highlight the region a low-confidence field came from.
"""
from __future__ import annotations

import base64
import io
import math
import re
import unicodedata
from typing import Any

from .remote import RangeFile
from .rpc_server import InvalidParams, Unavailable, emit_progress, method

MAX_BYTES = 256 * 1024 * 1024
_OCR: Any = None


def _ocr_engine():
    global _OCR
    if _OCR is None:
        try:
            from rapidocr_onnxruntime import RapidOCR
        except ImportError as exc:  # pragma: no cover
            raise Unavailable("RapidOCR is not installed") from exc
        _OCR = RapidOCR()
    return _OCR


def _ocr_image(image_bytes: bytes) -> tuple[list[dict[str, Any]], list[list[str]]]:
    engine = _ocr_engine()
    result, _ = engine(image_bytes)
    blocks: list[dict[str, Any]] = []
    tables: list[list[str]] = []
    if not result:
        return blocks, tables
    # RapidOCR returns [box(4 points), text, score]; sort top-to-bottom, then left-to-right, and group lines on the same baseline.
    lines = []
    for box, text, score in result:
        xs = [p[0] for p in box]
        ys = [p[1] for p in box]
        lines.append((min(ys), min(xs), max(ys), max(xs), text, float(score)))
    lines.sort(key=lambda l: (round(l[0] / 12), l[1]))
    current: list[tuple] = []
    current_y: float | None = None
    for line in lines:
        if current_y is None or abs(line[0] - current_y) <= 14:
            current.append(line)
            current_y = line[0] if current_y is None else current_y
        else:
            tables.append([c[4] for c in sorted(current, key=lambda c: c[1])])
            current, current_y = [line], line[0]
    if current:
        tables.append([c[4] for c in sorted(current, key=lambda c: c[1])])
    for y0, x0, y1, x1, text, score in lines:
        blocks.append({"page": 1, "bbox": [float(x0), float(y0), float(x1), float(y1)], "text": text, "kind": "text", "confidence": round(score, 4)})
    return blocks, tables


def _pdf_term(text: str) -> str:
    return "".join(unicodedata.normalize("NFKC", text).casefold().split())


def _locate_pdf(doc: Any, term: str, start: int) -> dict[str, Any]:
    """Only return page numbers. Absence from embedded text is inconclusive."""
    if doc.needs_pass or type(start) is not int or start < 1 or start > doc.page_count:
        raise InvalidParams("page unavailable")
    if not isinstance(term, str) or len(term) > 64 or not _pdf_term(term):
        raise InvalidParams("invalid text search")
    needle = _pdf_term(term)
    matches: list[int] = []
    unreadable = 0
    last = start
    for last in range(start, min(doc.page_count, start + 159) + 1):
        try:
            text = _pdf_term(doc[last - 1].get_text("text"))
        except (ValueError, RuntimeError):
            text = ""
        if not text:
            unreadable += 1
        elif needle in text:
            matches.append(last)
            if len(matches) >= 24:
                break
    return {"first": start, "last": last, "pages": doc.page_count, "matches": matches, "unreadable": unreadable}


@method("ocr.locate_pdf")
def locate_pdf(p: dict[str, Any]) -> dict[str, Any]:
    """Local preview only. Do not OCR, store a text index, or launch links."""
    import fitz

    with RangeFile(p["range_url"], p.get("token")) as rf:
        data = rf.read_all(MAX_BYTES)
    if not data.startswith(b"%PDF"):
        raise InvalidParams("not a PDF")
    with fitz.open(stream=data, filetype="pdf") as doc:
        return _locate_pdf(doc, p["term"], p["start"])


@method("ocr.preview_pdf_page")
def preview_pdf_page(p: dict[str, Any]) -> dict[str, Any]:
    """Rasterize a single requested page in memory, without active PDF content."""
    number = p.get("page")
    if type(number) is not int or number < 1:
        raise InvalidParams("page must be a positive integer")
    import fitz

    with RangeFile(p["range_url"], p.get("token")) as rf:
        data = rf.read_all(MAX_BYTES)
    if not data.startswith(b"%PDF"):
        raise InvalidParams("not a PDF")
    with fitz.open(stream=data, filetype="pdf") as doc:
        if doc.needs_pass or number > doc.page_count:
            raise InvalidParams("page unavailable")
        page = doc[number - 1]
        width, height = page.rect.width, page.rect.height
        if not (0 < width < 100000 and 0 < height < 100000):
            raise InvalidParams("invalid page size")
        scale = min(2.5, 1600 / max(width, height), math.sqrt(2000000 / (width * height)))
        pix = page.get_pixmap(matrix=fitz.Matrix(scale, scale), colorspace=fitz.csRGB, alpha=False, annots=False)
        png = base64.b64encode(pix.tobytes("png")).decode("ascii")
        return {"page": number, "pages": doc.page_count, "png": png}


@method("ocr.parse_medical_document")
def parse_medical_document(p: dict[str, Any]) -> dict[str, Any]:
    max_pages = int(p.get("max_pages") or 0) or None
    if p.get("text"):
        text = str(p["text"])
        return {"text": text, "markdown": text, "tables": [], "blocks": [{"page": 1, "bbox": [0, 0, 0, 0], "text": text, "kind": "text", "confidence": 1.0}], "pages": 1, "engine": "plain-text"}

    mime = str(p.get("mime_type") or "").lower()
    with RangeFile(p["range_url"], p.get("token")) as rf:
        data = rf.read_all(MAX_BYTES)
    is_pdf = data.startswith(b"%PDF") or mime == "application/pdf"
    is_image = mime.startswith("image/") or data[:4] in (b"\x89PNG", b"\xff\xd8\xff\xe0", b"\xff\xd8\xff\xe1", b"\xff\xd8\xff\xe2") or data[4:12] in (b"ftypheic", b"ftypheix", b"ftyphevx", b"ftypmif1")

    if is_pdf:
        try:
            import fitz  # PyMuPDF
        except ImportError as exc:  # pragma: no cover
            raise Unavailable("PyMuPDF is not installed") from exc
        pages_text: list[str] = []
        blocks: list[dict[str, Any]] = []
        tables: list[dict[str, Any]] = []
        engine = "embedded-text"
        with fitz.open(stream=data, filetype="pdf") as doc:
            page_count = doc.page_count
            # Do not partially extract a clinical history from book-length PDFs.
            # Callers that explicitly ask for a page preview can still request one.
            page_limit = int(p.get("archive_above_pages") or 0)
            if not max_pages and page_limit > 0 and page_count > page_limit:
                return {"text": "", "markdown": "", "tables": [], "blocks": [],
                        "pages": page_count, "engine": engine, "archive_only": True}
            for index, page in enumerate(doc):
                if max_pages and index >= max_pages:
                    break
                emit_progress(index / max(1, page_count), f"page {index + 1}/{page_count}")
                text = page.get_text("text")
                if len(text.strip()) < 20:
                    # Scanned page: render and OCR it.
                    pix = page.get_pixmap(dpi=220)
                    page_blocks, page_tables = _ocr_image(pix.tobytes("png"))
                    text = "\n".join(b["text"] for b in page_blocks)
                    for b in page_blocks:
                        blocks.append({**b, "page": index + 1})
                    # Keep the page header and following rows together, as with a photo.
                    if page_tables:
                        tables.append({"page": index + 1, "index": len(tables), "rows": page_tables})
                    engine = "image-ocr"
                else:
                    for b in page.get_text("blocks"):
                        x0, y0, x1, y1, btext = b[0], b[1], b[2], b[3], b[4].strip()
                        if btext:
                            blocks.append({"page": index + 1, "bbox": [float(x0), float(y0), float(x1), float(y1)], "text": btext, "kind": "text", "confidence": 1.0})
                    # Table structure: try PyMuPDF's table finder, fall back to whitespace-aligned rows.
                    page_tables: list[list[list[str]]] = []
                    try:
                        for found in page.find_tables().tables:
                            page_tables.append(found.extract())
                    except Exception:
                        page_tables = []
                    if not page_tables:
                        page_tables = _text_tables(text)
                    for rows in page_tables:
                        tables.append({"page": index + 1, "index": len(tables), "rows": [[("" if c is None else str(c).strip()) for c in row] for row in rows]})
                pages_text.append(text)
        return {"text": "\n\f\n".join(pages_text), "markdown": _tables_to_markdown(tables, pages_text), "tables": tables, "blocks": blocks, "pages": len(pages_text), "engine": engine}

    if is_image:
        blocks, rows = _ocr_image(data)
        text = "\n".join(b["text"] for b in blocks)
        tables = [{"page": 1, "index": 0, "rows": rows}] if rows else []
        return {"text": text, "markdown": _tables_to_markdown(tables, [text]), "tables": tables, "blocks": blocks, "pages": 1, "engine": "image-ocr"}

    # Anything else: treat as text.
    text = data.decode("utf-8", errors="replace")
    return {"text": text, "markdown": text, "tables": [{"page": 1, "index": 0, "rows": [line.split("\t") for line in text.splitlines()]}], "blocks": [{"page": 1, "bbox": [0, 0, 0, 0], "text": text, "kind": "text", "confidence": 1.0}], "pages": 1, "engine": "plain-text"}


_CELL = re.compile(r"\s{2,}")


def _text_tables(text: str) -> list[list[list[str]]]:
    """Rows of a monospaced or multi-space separated lab table."""
    rows: list[list[str]] = []
    for line in text.splitlines():
        if "\t" in line:
            rows.append([c.strip() for c in line.split("\t")])
        elif _CELL.search(line.strip()):
            rows.append([c.strip() for c in _CELL.split(line.strip()) if c.strip()])
    return [rows] if rows else []


def _tables_to_markdown(tables: list[dict[str, Any]], pages_text: list[str]) -> str:
    out = ["\n".join(pages_text)]
    for t in tables:
        rows = [r for r in t.get("rows", []) if r]
        if not rows:
            continue
        out.append(f"\n\n<!-- table page {t.get('page')} #{t.get('index')} -->\n")
        width = max(len(r) for r in rows)
        for i, r in enumerate(rows):
            cells = [c.replace("|", "\\|") for c in r] + [""] * (width - len(r))
            out.append("| " + " | ".join(cells) + " |")
            if i == 0:
                out.append("|" + "---|" * width)
    return "\n".join(out)
