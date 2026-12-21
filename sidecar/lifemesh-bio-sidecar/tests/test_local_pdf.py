"""The preview locator works on embedded text only. No document text leaves it."""
import pymupdf
import pytest

from lifemesh_sidecar.ocr import _locate_pdf
from lifemesh_sidecar.rpc_server import InvalidParams


def test_bounded_search_resumes_without_skipping_pages_or_exposing_text():
    with pymupdf.open() as doc:
        for i in range(1, 188):
            page = doc.new_page()
            if i <= 25 or i >= 186:
                page.insert_text((72, 100), "Glu cose / LOCAL_ONLY")
        one = _locate_pdf(doc, "ＧＬＵＣＯＳＥ", 1)
        assert one == {"first": 1, "last": 24, "pages": 187, "matches": list(range(1, 25)), "unreadable": 0}
        two = _locate_pdf(doc, "glucose", one["last"] + 1)
        assert two == {"first": 25, "last": 184, "pages": 187, "matches": [25], "unreadable": 159}
        three = _locate_pdf(doc, "Glucose", two["last"] + 1)
        assert three == {"first": 185, "last": 187, "pages": 187, "matches": [186, 187], "unreadable": 1}
        for term, first in [("", 1), (" ", 1), ("a" * 65, 1), ("glucose", 188), ("glucose", 0)]:
            with pytest.raises(InvalidParams):
                _locate_pdf(doc, term, first)
