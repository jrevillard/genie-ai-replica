# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""Tests for the dataprep PDF extractor (issue #2241).

The dataprep PDF path must run on ``pypdf`` (BSD-3-Clause), not PyMuPDF
(dual AGPL-3.0 / Artifex commercial) — an Apache-2.0 project linking an
AGPL library into a redistributed image contradicts its own declared
licence. The tests exercise the real ``pypdf`` extractor against a
minimal in-file PDF fixture and pin the licence contract itself: the
module must carry no PyMuPDF/fitz reference at all.
"""

import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

DATAPREP_DIR = Path(__file__).resolve().parent.parent / "dataprep"
UTILS_SOURCE = (DATAPREP_DIR / "genieai_dataprep_utils.py").read_text(encoding="utf-8")


def _build_pdf(pages_text):
    """Assemble a minimal two-object-per-page PDF and return its bytes.

    Objects: 1 catalog, 2 pages tree, one page dict + one content stream
    per entry, one Helvetica font last. xref offsets are computed from the
    assembled byte image, so the fixture is deterministic and valid.
    """
    n_pages = len(pages_text)
    objects: list[bytes] = []

    kids = " ".join(f"{3 + i * 2} 0 R" for i in range(n_pages))
    objects.append(b"<< /Type /Catalog /Pages 2 0 R >>")
    objects.append(f"<< /Type /Pages /Kids [{kids}] /Count {n_pages} >>".encode())
    font_ref = 3 + n_pages * 2
    for i, text in enumerate(pages_text):
        content_ref = 4 + i * 2
        objects.append(
            f"<< /Type /Page /Parent 2 0 R /Contents {content_ref} 0 R "
            f"/Resources << /Font << /F1 {font_ref} 0 R >> >> /MediaBox [0 0 612 792] >>".encode()
        )
        stream = f"BT /F1 24 Tf 72 720 Td ({text}) Tj ET".encode()
        objects.append(f"<< /Length {len(stream)} >>\nstream\n".encode() + stream + b"\nendstream")
    objects.append(b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>")

    out = bytearray(b"%PDF-1.4\n")
    offsets = []
    for num, body in enumerate(objects, start=1):
        offsets.append(len(out))
        out += f"{num} 0 obj\n".encode() + body + b"\nendobj\n"
    xref_pos = len(out)
    out += f"xref\n0 {len(objects) + 1}\n".encode()
    out += b"0000000000 65535 f \n"
    for off in offsets:
        out += f"{off:010d} 00000 n \n".encode()
    out += f"trailer\n<< /Size {len(objects) + 1} /Root 1 0 R >>\nstartxref\n{xref_pos}\n%%EOF\n".encode()
    return bytes(out)


@pytest.fixture
def utils_module():
    """Import the module the way the suite does (conftest stubs the heavy deps)."""
    import importlib.util

    spec = importlib.util.spec_from_file_location(
        "genieai_dataprep_utils_pdf_test", DATAPREP_DIR / "genieai_dataprep_utils.py"
    )
    module = importlib.util.module_from_spec(spec)
    sys.modules.setdefault(spec.name, module)
    spec.loader.exec_module(module)
    return module


class TestPdfExtractorLicenceContract:
    def test_module_has_no_pymupdf_reference(self):
        """The licence contract itself (issue #2241): no PyMuPDF/fitz reference
        may remain in the dataprep PDF path, and pypdf is the extractor."""
        assert "pymupdf" not in UTILS_SOURCE
        assert "import fitz" not in UTILS_SOURCE
        assert "import pypdf" in UTILS_SOURCE

    def test_dataprep_slim_input_no_longer_pins_pymupdf(self):
        slim_in = (DATAPREP_DIR / "requirements-slim.in").read_text(encoding="utf-8")
        assert "pymupdf" not in slim_in


class TestGenieaiLoadPdf:
    def test_extracts_text_in_page_order(self, utils_module, tmp_path):
        pdf = tmp_path / "two_pages.pdf"
        pdf.write_bytes(_build_pdf(["Alpha page", "Beta page"]))

        result = utils_module.genieai_load_pdf(str(pdf))

        assert "Alpha page" in result
        assert "Beta page" in result
        assert result.index("Alpha page") < result.index("Beta page")

    def test_text_without_terminal_punctuation_is_padded(self, utils_module, tmp_path):
        pdf = tmp_path / "one_page.pdf"
        pdf.write_bytes(_build_pdf(["Alpha page"]))

        result = utils_module.genieai_load_pdf(str(pdf))

        assert result == "Alpha page."


class TestGenieaiProcessPage:
    def test_page_without_images_skips_ocr(self, utils_module, monkeypatch):
        reader_calls = []
        monkeypatch.setattr(utils_module, "reader", SimpleNamespace(readtext=lambda *a, **k: reader_calls.append(1)))
        doc = SimpleNamespace(pages=[SimpleNamespace(images=[], extract_text=lambda: "plain text")])

        result = utils_module.genieai_process_page(doc, 0)

        assert result == "plain text."
        assert reader_calls == []

    def test_embedded_images_run_through_ocr_and_append(self, utils_module, monkeypatch):
        fake_reader = SimpleNamespace(readtext=lambda *a, **k: ["OCRD"])
        monkeypatch.setattr(utils_module, "reader", fake_reader)
        page = SimpleNamespace(images=[SimpleNamespace(data=b"\x89PNG-fake-bytes")], extract_text=lambda: "body")
        doc = SimpleNamespace(pages=[page])

        result = utils_module.genieai_process_page(doc, 0)

        # The OCR sentence is appended after the page text, padded the same way.
        assert result == "body." + "OCRD."

    def test_undecodable_image_bytes_are_skipped_with_warning(self, utils_module, monkeypatch):
        """pypdf hands back raw XObject bytes (CCITT/JBIG2 scans); PyMuPDF used to
        re-encode every image to PNG. One image cv2 cannot decode must skip with a
        warning, not kill the page future and the whole ingest. The module logger is
        a comps CustomLogger with propagate=False, so the warning is captured by
        stubbing the logger, not through caplog."""
        warnings = []
        monkeypatch.setattr(
            utils_module, "logger", SimpleNamespace(warning=lambda msg, *a, **k: warnings.append(str(msg)))
        )
        fake_reader = SimpleNamespace(readtext=lambda *a, **k: ["never reached"])
        monkeypatch.setattr(utils_module, "reader", fake_reader)
        monkeypatch.setattr(utils_module, "cv2", SimpleNamespace(IMREAD_COLOR=1, imdecode=lambda *a, **k: None))
        page = SimpleNamespace(images=[SimpleNamespace(data=b"ccitt-raw-not-a-container")], extract_text=lambda: "body")
        doc = SimpleNamespace(pages=[page])

        result = utils_module.genieai_process_page(doc, 0)

        assert result == "body."
        assert any("undecodable" in warning.lower() for warning in warnings)

    def test_ocr_failure_on_one_image_skips_that_image(self, utils_module, monkeypatch):
        """An OCR blow-up on one embedded image must not fail the whole page."""
        calls = {"n": 0}

        def flaky_readtext(*a, **k):
            calls["n"] += 1
            if calls["n"] == 1:
                raise ValueError("easyocr blew up")
            return ["ok"]

        monkeypatch.setattr(utils_module, "reader", SimpleNamespace(readtext=flaky_readtext))
        page = SimpleNamespace(
            images=[SimpleNamespace(data=b"img-one"), SimpleNamespace(data=b"img-two")],
            extract_text=lambda: "body",
        )
        doc = SimpleNamespace(pages=[page])

        result = utils_module.genieai_process_page(doc, 0)

        assert result == "body." + "ok."
        assert calls["n"] == 2

    def test_uninitialised_reader_raises_a_config_error(self, utils_module, monkeypatch):
        """The easyocr reader is only built when the local docling pipeline is
        (DOCLING_ENDPOINT unset). Hitting the OCR branch without it must name the
        configuration, not NameError on a global."""
        monkeypatch.setattr(utils_module, "reader", None)
        page = SimpleNamespace(images=[SimpleNamespace(data=b"img")], extract_text=lambda: "body")
        doc = SimpleNamespace(pages=[page])

        with pytest.raises(RuntimeError, match="DOCLING_ENDPOINT"):
            utils_module.genieai_process_page(doc, 0)
