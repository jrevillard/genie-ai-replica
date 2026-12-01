# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""
Tests for build-patches/comps_dataprep_utils_pymupdf_patch.py.

Upstream ``comps/dataprep/src/utils.py`` (OPEA v1.5) imports ``fitz``
(PyMuPDF, dual AGPL-3.0 / Artifex commercial) at module level and the
repo's ``genieai_dataprep_utils.py`` imports that module at boot — so with
PyMuPDF removed from the shipped locks (issue #2241) the vendored import
would crash the service instead of fixing the licence. The patcher
rewrites the vendored fitz usage onto pypdf (BSD-3-Clause) at image build
time; the vendored file is not in this repository, so these tests run the
patcher against a fixture carrying the fitz sites VERBATIM (hand-copied
from the upstream v1.5 tag, independent of the patcher's own table — a
typo in either fails here, not at image build).

NON-VACUITY. The fail-loud tests are the load-bearing ones: they prove the
image build FAILS when the patch cannot be applied, rather than shipping
an image that still imports PyMuPDF (or half-rewrites it).
"""

import importlib.util
import sys
from pathlib import Path

import pytest

PATCHER = Path(__file__).resolve().parents[1] / "build-patches" / "comps_dataprep_utils_pymupdf_patch.py"


def _load_module():
    """Load the patcher by path — it lives outside the package tree."""
    spec = importlib.util.spec_from_file_location("comps_dataprep_utils_pymupdf_patch", PATCHER)
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


mod = _load_module()

# The fitz sites, VERBATIM from opea-project/GenAIComps tag v1.5,
# comps/dataprep/src/utils.py (indentation as shipped). Hand-copied, not
# derived from the patcher's table, so the two cannot mask each other's typos.
UPSTREAM_FITZ_LINES = [
    "import fitz",
    "    page = doc.load_page(idx)",
    "    pagetext = page.get_text().strip()",
    "    page_images = doc.get_page_images(idx)",
    "            xref = img[0]",
    "            img_data = doc.extract_image(xref)",
    '            img_bytes = img_data["image"]',
    "    doc = fitz.open(pdf_path)",
    # 8 spaces: the comprehension sits inside the `with ThreadPoolExecutor`
    # block, one level below the function body (verbatim v1.5 shape).
    "        futures = [executor.submit(process_page, doc, i) for i in range(doc.page_count)]",
]

# The expected pypdf rewrites (the overlay's own extractor made the same swap).
EXPECTED_PYPDF_LINES = [
    "import pypdf",
    "    page = doc.pages[idx]",
    '    pagetext = (page.extract_text() or "").strip()',
    "    page_images = page.images",
    "            img_bytes = img.data",
    "    doc = pypdf.PdfReader(pdf_path)",
    "        futures = [executor.submit(process_page, doc, i) for i in range(len(doc.pages))]",
]


def _fixture_module() -> str:
    """A syntactically valid stand-in for upstream utils.py around the sites.

    The patcher compile()s its output, so a bare fragment would not exercise
    the real path. The process_page/load_pdf bodies carry the upstream lines
    inside functions at the shipped indentation; enough surrounding API
    surface (imports, a caller) keeps the module legal without replicating
    the whole 700-line upstream file.
    """
    return (
        "import fitz\n"
        "import pypdf_stub_never_used\n"  # an unrelated import must survive untouched
        "\n"
        "\n"
        "def process_page(doc, idx):\n"
        "    page = doc.load_page(idx)\n"
        "    pagetext = page.get_text().strip()\n"
        '    result = pagetext if pagetext.endswith(("!", "?", ".")) else pagetext + "."\n'
        "\n"
        "    page_images = doc.get_page_images(idx)\n"
        "    if page_images:\n"
        "        for img_index, img in enumerate(page_images):\n"
        "            xref = img[0]\n"
        "            img_data = doc.extract_image(xref)\n"
        '            img_bytes = img_data["image"]\n'
        "    return result\n"
        "\n"
        "\n"
        "def load_pdf(pdf_path):\n"
        "    doc = fitz.open(pdf_path)\n"
        "    results = {}\n"
        "\n"
        "    with ThreadPoolExecutor(max_workers=4) as executor:\n"
        "        futures = [executor.submit(process_page, doc, i) for i in range(doc.page_count)]\n"
        "        return futures\n"
    )


def _write(tmp_path, text: str) -> Path:
    p = tmp_path / "utils.py"
    # newline="" so the fixture is LF regardless of host OS.
    with p.open("w", encoding="utf-8", newline="") as handle:
        handle.write(text)
    return p


def test_patches_all_fitz_sites(tmp_path):
    path = _write(tmp_path, _fixture_module())

    assert mod.apply_patch(path) == "patched"
    body = path.read_text(encoding="utf-8")
    assert "fitz" not in body, "every fitz reference must be rewritten"
    for expected in EXPECTED_PYPDF_LINES:
        assert expected in body, f"missing rewritten line: {expected.strip()}"


def test_is_idempotent(tmp_path):
    """A second build against the already-patched file is a no-op (exit 0)."""
    path = _write(tmp_path, _fixture_module())
    assert mod.apply_patch(path) == "patched"
    assert mod.apply_patch(path) == "already-patched"


def test_fails_loud_when_a_site_drifts(tmp_path):
    """A restructured upstream site must abort the build, not half-patch."""
    body = _fixture_module().replace("    page = doc.load_page(idx)", "    page = doc.load_page(index)")
    path = _write(tmp_path, body)

    with pytest.raises(SystemExit, match="GUARD FAILED"):
        mod.apply_patch(path)


def test_fails_loud_when_a_new_fitz_use_survives(tmp_path):
    """A fitz use the table does not know must abort, not silently ship."""
    body = _fixture_module() + "\n\ndef load_pdf2(p):\n    return fitz.open(p)\n"
    path = _write(tmp_path, body)

    with pytest.raises(SystemExit, match="GUARD FAILED"):
        mod.apply_patch(path)


def test_fails_loud_when_the_file_is_missing(tmp_path):
    with pytest.raises(SystemExit, match="does not exist"):
        mod.apply_patch(tmp_path / "absent.py")


def test_fails_loud_when_upstream_dropped_fitz_without_pypdf(tmp_path):
    """Neither fitz nor pypdf in the file: upstream replaced its PDF library.

    The no-op path is only correct for a file that legitimately carries no
    fitz; an upstream that switched to something else entirely needs the
    site table re-derived, not a silent pass.
    """
    body = _fixture_module().replace("import fitz\n", "")
    for line in UPSTREAM_FITZ_LINES[1:]:
        stripped = line.strip()
        body = body.replace(stripped, "pass  # upstream PDF site")
    path = _write(tmp_path, body)

    with pytest.raises(SystemExit, match="neither fitz nor a module-level"):
        mod.apply_patch(path)
