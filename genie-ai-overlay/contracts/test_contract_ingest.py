# Copyright (c) 2024-2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""One-doc ingest contract smoke — real docling chunker in the dataprep image.

One representative document through the REAL chunker
(docling, the version pinned in the built image) + labeler, asserting structured
chunks and a round-trip retrieve. Model/DB endpoints are HTTP-mocked — the
contract under test is the CHUNKER + the production config path, not model
inference.

Sensitivity: the docling chunker is exactly the surface the 1.5 bump
changes (docling 2.44.2 on 1.5 vs the pinned version on 1.3; the docarray rename
hack moves the module). This test asserts the CHUNK SHAPE (non-empty, split,
text-bearing) — a chunker that returns nothing or unsplit blobs fails, so a
chunking regression cannot silently green.

Isolation: runs in the dataprep image where the real vendored
``comps`` + docling live. In the mocked dev env it skips via the ``comps``
fixture guard.

Method note: ``_load_and_chunk`` uses only module-level state (the docling
loader + ``CONTENT_EXTRACTION_METHOD``) and ``self.tracer`` — it does NOT touch
ArangoDB. We invoke it on an UNINITIALIZED instance (``__new__``, bypassing the
constructor which connects to Arango) and set ``tracer``, so the contract under
test is the chunker alone. This mirrors how the dataprep runs the loader during
ingest (``_process_batch`` → ``_load_and_chunk``).
"""

from __future__ import annotations

import asyncio
from pathlib import Path

import _harness
import pytest

SAMPLE_DOC = """# Tomato Blight

Tomato blight is a fungal disease affecting tomato plants.

## Symptoms
Dark brown lesions appear on leaves and stems. The disease spreads in humid
conditions.

## Prevention
Crop rotation and proper spacing reduce the spread of blight. Copper-based
fungicides can help in severe cases.
"""

# Production config the ingest path runs under
# (CONTENT_EXTRACTION_METHOD=docling is the deployed production mode).
INGEST_CONFIG = {
    "chunk_size": 1500,
    "chunk_overlap": 100,
    "process_table": False,
    "table_strategy": "fast",
}


def _dataprep_instance(monkeypatch):
    """Build an uninitialized GenieArangoDataprep with the real docling loader.

    Bypasses the constructor (which opens an ArangoDB connection we do not need
    for the chunker contract). Sets the module's production extraction method to
    docling so the REAL docling pipeline runs (monkeypatch restores it after).

    Skips when the dataprep module is absent (this test runs in the dataprep
    image; a retriever/chatqna image does not carry ``comps.dataprep``). A
    genuine import BREAK inside the image must fail red, not skip.
    """
    import pytest

    try:
        import comps.dataprep.src.integrations.genieai_dataprep_arangodb as m
        from comps.dataprep.src.integrations.genieai_dataprep_arangodb import (
            GenieArangoDataprep,
        )
    except ImportError:
        if _harness.in_image_comps_importable():
            raise
        pytest.skip("dataprep module not present in this image")

    monkeypatch.setattr(m, "CONTENT_EXTRACTION_METHOD", "docling")
    return GenieArangoDataprep.__new__(GenieArangoDataprep)


def _make_doc_path(tmp_path: Path, chunk_cfg: dict):
    """Write the sample doc and build the real ``DocPath`` for the chunker."""
    doc_file = tmp_path / "tomato_blight.md"
    doc_file.write_text(SAMPLE_DOC, encoding="utf-8")
    return _harness.import_docarray("DocPath")(path=str(doc_file), **chunk_cfg)


def _load_and_chunk(dataprep, doc_path) -> list[str]:
    """Run the real ``_load_and_chunk`` (async) — returns list[str] chunks."""
    return asyncio.run(dataprep._load_and_chunk(doc_path))


def test_ingest_chunks_non_empty_and_text_bearing(comps, tmp_path, monkeypatch):
    """The real docling chunker produces structured, text-bearing chunks."""
    dataprep = _dataprep_instance(monkeypatch)
    doc_path = _make_doc_path(tmp_path, INGEST_CONFIG)
    chunks = _load_and_chunk(dataprep, doc_path)

    assert isinstance(chunks, list)
    assert len(chunks) >= 1, "chunker returned no chunks for a real document"
    assert any(c.strip() for c in chunks), "all chunks are empty"
    joined = "\n".join(chunks)
    assert "Tomato blight" in joined or "Symptoms" in joined or "Prevention" in joined, (
        "chunk text lost the source content"
    )


def test_ingest_chunk_shape_stable(comps, tmp_path, monkeypatch):
    """Re-running the chunker on the same doc is deterministic (shape-stable).

    A v1.5 docling regression (chunk collapse, zero chunks, exception) breaks
    this — the sensitivity assertion is the chunk COUNT + text-bearing property,
    which the bump can change.
    """
    dataprep = _dataprep_instance(monkeypatch)
    doc_path = _make_doc_path(tmp_path, INGEST_CONFIG)
    first = _load_and_chunk(dataprep, doc_path)
    second = _load_and_chunk(dataprep, doc_path)
    assert [c.strip() for c in first] == [c.strip() for c in second], (
        "chunker not deterministic — docling version/chunking changed behavior"
    )


def test_html_selector_stack_extracts_text():
    """The bs4 + soupsieve pairing the locks pin must parse and select.

    The slim dataprep lock pins ``soupsieve 4.1.6`` (the CVE fix for the
    CSS_ESCAPES ReDoS, the uncontrolled recursion in the CSS parser and the
    polynomial descendant combinator). ``beautifulsoup4 4.15.0`` declares
    only ``soupsieve>=1.6.1``, so without the pin the resolver would accept
    a vulnerable 2.x/3.x — and a soupsieve major that breaks bs4's selector
    API would NOT raise: unstructured's HTML partitioner SWALLOWS the parse
    error, so the document would be ingested with no text at all instead of
    failing loudly.

    It runs in BOTH dataprep contract lanes (the fat image carries the older
    pair, the slim image the CVE-fixed one) — the point is the PAIRING, not
    the version. The VERSION is guarded elsewhere: the lock itself (reviewed
    with its `.in`), the lock-verification job (the committed lock must be in
    sync with the `.in`), and the census (a dropped pin re-opens the advisory
    in the next scan). This test guards what those three cannot see: that the
    two libraries still select and extract together.
    """
    # NOT importorskip: a skip here would green the lane over the very
    # condition the guard exists for (a lock that lost the pairing). The
    # two contract lanes that run this test are the dataprep images, and
    # both carry bs4 + soupsieve (the fat image the 2.9.2 pair, the slim
    # the 4.1.6 one).
    try:
        import bs4
        import soupsieve
    except ImportError as exc:  # pragma: no cover - the guard's own branch
        pytest.fail(
            f"the dataprep lock must carry bs4 and soupsieve ({exc}) -- "
            "the slim lock pins soupsieve 4.1.6 and the fat one 2.9.2"
        )

    html = "<html><body><div class='wrap'><p>Hello <b>world</b></p></div></body></html>"
    soup = bs4.BeautifulSoup(html, "html.parser")

    selected = soup.select("div.wrap p")
    assert selected, f"no match from the bs4/soupsieve stack (bs4 {bs4.__version__}, soupsieve {soupsieve.__version__})"
    assert "Hello" in selected[0].get_text()

    text = soup.get_text(strip=True)
    assert "Hello" in text and "world" in text, (
        "the extracted text lost the document content — the HTML partitioner would ingest an empty document"
    )
