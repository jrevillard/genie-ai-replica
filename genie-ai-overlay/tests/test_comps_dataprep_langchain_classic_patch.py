# Copyright (c) 2024-2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""
Tests for build-patches/comps_dataprep_langchain_classic_patch.py.

The patch exists because the dataprep locks moved to the langchain 1.x line
(#3170, wave W-A222) while upstream comps v1.5 still imports the legacy
chain/splitter modules from the pre-split `langchain` package paths — and
the repo imports both vendored modules at boot, so the vendored lines would
ModuleNotFoundError on every service start.

NON-VACUITY. The guard tests below are the load-bearing ones: they prove the
build FAILS when the patch cannot be applied or when a legacy import the
site table does not know survives, rather than shipping an image that
ImportErrors at boot.
"""

import importlib.util
import sys
from pathlib import Path

import pytest

PATCHER = Path(__file__).resolve().parents[1] / "build-patches" / "comps_dataprep_langchain_classic_patch.py"


def _load_module():
    """Load the patcher by path — it lives outside the package tree."""
    spec = importlib.util.spec_from_file_location("comps_dataprep_langchain_classic_patch", PATCHER)
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


mod = _load_module()

# Minimal but SYNTACTICALLY VALID stand-ins carrying the exact legacy lines
# (content-anchored matching requires the verbatim text; the surrounding
# body is enough to compile the rewritten result). The lazy site sits
# indented inside a function, as it does in upstream v1.5 (:714).
UTILS_LEGACY = (
    "import json\n"
    "\n"
    "from langchain import LLMChain, PromptTemplate\n"
    "from langchain_community.document_loaders import UnstructuredHTMLLoader\n"
    "\n"
    "\n"
    "def load_html_content(links):\n"
    "    from langchain.text_splitter import RecursiveCharacterTextSplitter\n"
    "    return links\n"
)

UTILS_PATCHED = (
    "import json\n"
    "\n"
    "from langchain_classic.chains import LLMChain\n"
    "from langchain_core.prompts import PromptTemplate\n"
    "from langchain_community.document_loaders import UnstructuredHTMLLoader\n"
    "\n"
    "\n"
    "def load_html_content(links):\n"
    "    from langchain_text_splitters import RecursiveCharacterTextSplitter\n"
    "    return links\n"
)

ARANGODB_LEGACY = (
    "import os\n"
    "\n"
    "from langchain.text_splitter import RecursiveCharacterTextSplitter\n"
    "from langchain_arangodb import ArangoGraph\n"
    "\n"
    "\n"
    "def build():\n"
    "    return None\n"
)

ARANGODB_PATCHED = (
    "import os\n"
    "\n"
    "from langchain_text_splitters import RecursiveCharacterTextSplitter\n"
    "from langchain_arangodb import ArangoGraph\n"
    "\n"
    "\n"
    "def build():\n"
    "    return None\n"
)


def _write(path: Path, text: str) -> Path:
    # newline="" so the fixture is LF regardless of host OS.
    with path.open("w", encoding="utf-8", newline="") as handle:
        handle.write(text)
    return path


def test_patches_both_utils_sites(tmp_path):
    p = _write(tmp_path / "utils.py", UTILS_LEGACY)
    assert mod.apply_patch(p, mod.SITES[mod.UTILS_TARGET]) == "patched"
    assert p.read_text(encoding="utf-8") == UTILS_PATCHED
    compile(p.read_text(encoding="utf-8"), str(p), "exec")


def test_patches_arangodb_site(tmp_path):
    p = _write(tmp_path / "arangodb.py", ARANGODB_LEGACY)
    assert mod.apply_patch(p, mod.SITES[mod.ARANGODB_TARGET]) == "patched"
    assert p.read_text(encoding="utf-8") == ARANGODB_PATCHED


def test_is_idempotent(tmp_path):
    """Re-running must not fail the build — an upstream bump re-ships the
    vendored file and the next build re-applies, but a re-run on an already
    patched tree is the graceful path."""
    p = _write(tmp_path / "utils.py", UTILS_LEGACY)
    mod.apply_patch(p, mod.SITES[mod.UTILS_TARGET])
    assert mod.apply_patch(p, mod.SITES[mod.UTILS_TARGET]) == "already-patched"
    assert p.read_text(encoding="utf-8") == UTILS_PATCHED


def test_patch_preserves_line_endings(tmp_path):
    """A one-site patch must not rewrite the file's line endings (CRLF in,
    CRLF out — the sibling patchers' newline contract)."""
    p = tmp_path / "arangodb.py"
    original = ARANGODB_LEGACY.replace("\n", "\r\n").encode("utf-8")
    p.write_bytes(original)
    assert mod.apply_patch(p, mod.SITES[mod.ARANGODB_TARGET]) == "patched"
    raw = p.read_bytes()
    assert b"\r\n" in raw, "fixture should be CRLF"
    assert b"from langchain_text_splitters import" in raw
    # Undo exactly the rewrite and demand the ORIGINAL BYTES back.
    assert raw.replace(b"from langchain_text_splitters import", b"from langchain.text_splitter import") == original


def test_guard_fails_when_site_restructured(tmp_path):
    """THE LOAD-BEARING TEST.

    A file whose legacy import the table does not recognise must abort the
    BUILD. Without this, the patcher would no-op and ship an image that
    ImportErrors at boot.
    """
    p = _write(
        tmp_path / "utils.py",
        UTILS_LEGACY.replace(
            "from langchain import LLMChain, PromptTemplate",
            "from langchain.chains import LLMChain\nfrom langchain.prompts import PromptTemplate",
        ),
    )
    with pytest.raises(SystemExit, match="ASSERT-ON-PATCH GUARD FAILED"):
        mod.apply_patch(p, mod.SITES[mod.UTILS_TARGET])


def test_partially_patched_file_heals_fully(tmp_path):
    """One site already patched, one still legacy: the per-site logic rewrites
    the legacy half and leaves the patched half alone — the end state is the
    fully patched file (an upstream bump re-ships the file with only some
    sites re-applied upstream; the next build finishes the job)."""
    text = UTILS_PATCHED.replace(
        "from langchain_classic.chains import LLMChain\nfrom langchain_core.prompts import PromptTemplate",
        "from langchain import LLMChain, PromptTemplate",
    )
    p = _write(tmp_path / "utils.py", text)
    assert mod.apply_patch(p, mod.SITES[mod.UTILS_TARGET]) == "patched"
    assert p.read_text(encoding="utf-8") == UTILS_PATCHED


def test_guard_fails_on_unknown_surviving_legacy_import(tmp_path):
    """A `from langchain ...` import the site table does not know must abort
    even after every known site is rewritten — it crashes the boot the same
    way the known ones would."""
    p = _write(
        tmp_path / "utils.py",
        UTILS_PATCHED.replace(
            "def load_html_content(links):",
            "from langchain.chains import ConversationChain\n\n\ndef load_html_content(links):",
        ),
    )
    with pytest.raises(SystemExit, match="ASSERT-ON-PATCH GUARD FAILED"):
        mod.apply_patch(p, mod.SITES[mod.UTILS_TARGET])


def test_sweep_ignores_underscore_packages(tmp_path):
    """`from langchain_core/...` etc. are the NEW package names — the sweep
    must not fire on them."""
    p = _write(tmp_path / "arangodb.py", ARANGODB_PATCHED)
    assert mod.apply_patch(p, mod.SITES[mod.ARANGODB_TARGET]) == "already-patched"


def test_guard_fails_on_missing_file(tmp_path):
    with pytest.raises(SystemExit, match="ASSERT-ON-PATCH GUARD FAILED"):
        mod.apply_patch(tmp_path / "nope.py", mod.SITES[mod.UTILS_TARGET])
