# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
#
# OVERRIDE build-patches.comps_dataprep_utils_pymupdf_patch | disposition: still-needed | reason: upstream comps/dataprep/src/utils.py (v1.5) imports fitz (PyMuPDF, dual AGPL-3.0 / Artifex commercial) at module level and the repo's genieai_dataprep_utils.py imports that module at boot — with PyMuPDF removed from the shipped locks (issue #2241) the vendored import would crash the service. The patcher rewrites the vendored fitz usage onto pypdf (BSD-3-Clause) at image build time, mirroring the same swap the repo's own PDF extractor made | test: tests/test_comps_dataprep_utils_pymupdf_patch.py  # noqa: E501

"""comps_dataprep_utils_pymupdf_patch.py — rewrite the vendored comps
``dataprep/src/utils.py`` PDF path from PyMuPDF onto ``pypdf``.

THE DEFECT (issue #2241)
------------------------
Upstream ``comps/dataprep/src/utils.py`` (v1.5) imports ``fitz`` (PyMuPDF)
at module level (:31) and uses it in ``load_pdf``/``process_page``. The
repo's ``genieai_dataprep_utils.py`` imports that module at boot:

    from comps.dataprep.src.utils import document_loader as origin_document_loader

so ``import fitz`` runs on every dataprep start. PyMuPDF 1.28.x is dual
AGPL-3.0 / Artifex-commercial; the dataprep image is a redistributed
Apache-2.0 artefact, so a linked AGPL library contradicts the declared
licence. Issue #2241 removes PyMuPDF from the shipped locks and swaps the
repo's own PDF extractor to ``pypdf`` (BSD-3-Clause) — but the vendored
module ships from the OPEA clone (``COPY --from=opea_base /src/comps/``),
so its ``import fitz`` can only be fixed at image build time. Left in
place, the lock removal would turn the licence fix into an ImportError at
boot.

THE FIX
-------
Seven content-anchored rewrites map the MuPDF API onto the pypdf API:

- ``import fitz``                      -> ``import pypdf``
- ``doc = fitz.open(pdf_path)``        -> ``doc = pypdf.PdfReader(pdf_path)``
- ``doc.page_count``                   -> ``len(doc.pages)``
- ``doc.load_page(idx)``               -> ``doc.pages[idx]``
- ``page.get_text()``                  -> ``(page.extract_text() or "")``
- ``doc.get_page_images(idx)``         -> ``page.images``
- ``xref = img[0]`` / ``doc.extract_image(xref)`` / ``img_data["image"]``
                                       -> ``img.data``

This is the same mapping the repo's ``genieai_dataprep_utils.py``
applied to its own extractor, so the two PDF paths stay on one library
and one API shape. The semantics the callers see are unchanged: page
text, embedded-image bytes for OCR, threaded per-page processing, page
order preserved. Extraction is library-rendered text, so the exact
whitespace differs between MuPDF and pypdf — the chunking/ingestion
downstream normalises it either way.

THREE OUTCOMES, NEVER A SILENT NO-OP
------------------------------------
1. unpatched      -> rewrite all sites, compile-check, re-read and verify
2. already patched -> idempotent no-op, exit 0 (upstream bump re-ships the
   file unpatched; the next build re-applies)
3. anything else  -> ``SystemExit`` so the IMAGE BUILD FAILS LOUDLY rather
   than shipping an image that imports PyMuPDF (or, worse, half-rewrites
   it) — same contract as ``comps_dataprep_utils_logging_patch.py``.
"""

import re
import sys
from pathlib import Path

DEFAULT_TARGET = Path("/app/comps/dataprep/src/utils.py")

# (pattern, replacement) pairs, applied with re.subn and an exact-count
# assertion per site. Content-anchored so a drifted or grown upstream file
# aborts the build instead of half-patching.
SITES = [
    # Module-level import (the boot-crash site).
    (r"^import fitz$", "import pypdf"),
    # load_pdf: open + page count.
    (r"^    doc = fitz\.open\(pdf_path\)$", "    doc = pypdf.PdfReader(pdf_path)"),
    (
        # 8-space indent: the comprehension sits inside the `with
        # ThreadPoolExecutor` block, one level below the function body.
        r"^        futures = \[executor\.submit\(process_page, doc, i\) for i in range\(doc\.page_count\)\]$",
        "        futures = [executor.submit(process_page, doc, i) for i in range(len(doc.pages))]",
    ),
    # process_page: page handle + text + images.
    (r"^    page = doc\.load_page\(idx\)$", "    page = doc.pages[idx]"),
    (r"^    pagetext = page\.get_text\(\)\.strip\(\)$", '    pagetext = (page.extract_text() or "").strip()'),
    (r"^    page_images = doc\.get_page_images\(idx\)$", "    page_images = page.images"),
    # The image-bytes extraction: three MuPDF lines collapse to one pypdf line.
    (
        r"^            xref = img\[0\]\n"
        r"            img_data = doc\.extract_image\(xref\)\n"
        r"            img_bytes = img_data\[\"image\"\]$",
        "            img_bytes = img.data",
    ),
]


def target_path() -> Path:
    """The vendored utils.py in the image; argv[1] overrides it for a manual run
    against a different target (the tests call apply_patch() with explicit paths)."""
    if len(sys.argv) > 1:
        return Path(sys.argv[1])
    return DEFAULT_TARGET


def _read(path: Path) -> str:
    with path.open("r", encoding="utf-8", newline="") as handle:
        return handle.read()


def _write(path: Path, text: str) -> None:
    with path.open("w", encoding="utf-8", newline="") as handle:
        handle.write(text)


def apply_patch(path: Path) -> str:
    """Patch, verify idempotently, or fail loudly. Returns a short outcome label."""
    if not path.is_file():
        raise SystemExit(f"ASSERT-ON-PATCH GUARD FAILED: {path} does not exist")

    text = _read(path)

    # Already patched: the file carries no fitz reference at all. A file that
    # never used fitz (a future upstream that ships pypdf natively) lands here
    # too — the no-op is correct for it. The pypdf check is the module-level
    # import line, not a substring: an unrelated name that merely CONTAINS
    # "pypdf" (a stub import, a comment) must not read as "the library is
    # already there".
    if "fitz" not in text:
        if not re.search(r"^import pypdf$", text, flags=re.MULTILINE):
            raise SystemExit(
                f"ASSERT-ON-PATCH GUARD FAILED: {path} carries neither fitz nor a module-level `import pypdf` "
                f"— upstream replaced its PDF library. Re-derive the site table and update "
                f"genie-ai-overlay/OVERRIDES.yaml."
            )
        return "already-patched"

    for pattern, replacement in SITES:
        new_text, count = re.subn(pattern, replacement, text, flags=re.MULTILINE)
        if count != 1:
            raise SystemExit(
                f"ASSERT-ON-PATCH GUARD FAILED: expected exactly one match for `{pattern}` in {path}, "
                f"found {count}. Upstream restructured comps/dataprep/src/utils.py — re-derive the site "
                f"table for the new version and update genie-ai-overlay/OVERRIDES.yaml."
            )
        text = new_text

    if "fitz" in text:
        raise SystemExit(
            f"ASSERT-ON-PATCH GUARD FAILED: a fitz reference survives in {path} after rewriting every "
            f"known site — upstream grew a new fitz use; add it to the site table."
        )

    # Compile the edited source BEFORE writing it, so a syntactically botched
    # edit can never reach disk.
    compile(text, str(path), "exec")
    _write(path, text)
    # Re-read: the file on disk is the artefact that ships, so verify THAT.
    post = _read(path)
    if "fitz" in post:
        raise SystemExit(f"ASSERT-ON-PATCH GUARD FAILED: a fitz reference survives on disk in {path} after patching.")
    return "patched"


def main() -> int:
    path = target_path()
    outcome = apply_patch(path)
    print(f"comps_dataprep_utils_pymupdf_patch: {outcome} {path}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
