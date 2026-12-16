# Copyright (c) 2024-2026 International Telecommunication Union (ITU)

import importlib.util
import subprocess
import sys
from pathlib import Path

import pytest

OVERLAY_ROOT = Path(__file__).resolve().parent.parent
LINT_SCRIPT = OVERLAY_ROOT / "build-patches" / "lint_overrides.py"


def _load_lint():
    """Load lint_overrides.py as a module so tests can point MANIFEST at a tmp file."""
    spec = importlib.util.spec_from_file_location("lint_overrides", LINT_SCRIPT)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


@pytest.fixture
def lint(tmp_path):
    """Fresh lint module with MANIFEST redirected to a temp file."""
    mod = _load_lint()
    mod.MANIFEST = tmp_path / "OVERRIDES.yaml"
    return mod


def test_manifest_lints_clean():
    """The OVERRIDES.yaml override-audit manifest must lint clean."""
    if not LINT_SCRIPT.exists():
        pytest.fail("build-patches/lint_overrides.py not present — override-audit lint must be enforced")
    result = subprocess.run(
        [sys.executable, str(LINT_SCRIPT)],
        capture_output=True,
        text=True,
        cwd=str(OVERLAY_ROOT),
    )
    assert result.returncode == 0, f"lint_overrides failed:\n{result.stdout}\n{result.stderr}"


@pytest.mark.parametrize(
    "manifest_text",
    [
        # invalid disposition
        "overrides:\n- override: a.b\n  disposition: bogus\n  owner: x\n  ticket: t\n",
        # entry with no matching source marker
        "overrides:\n- override: a.b\n  disposition: still-needed\n  owner: x\n  ticket: t\n",
        # duplicate override id across entries
        "overrides:\n"
        "- override: a.b\n  disposition: still-needed\n  owner: x\n  ticket: t\n"
        "- override: a.b\n  disposition: still-needed\n  owner: x\n  ticket: t\n",
        # duplicate key within a single entry
        "overrides:\n- override: a.b\n  disposition: still-needed\n  owner: x\n  owner: y\n  ticket: t\n",
        # missing required key
        "overrides:\n- override: a.b\n  disposition: still-needed\n  owner: x\n",
        # unparsed line
        "overrides:\n  broken line\n",
        # empty manifest
        "overrides:\n",
    ],
)
def test_manifest_violations_exit_nonzero(lint, manifest_text):
    """A malformed or unrecorded manifest must fail the lint (exit != 0)."""
    lint.MANIFEST.write_text(manifest_text, encoding="utf-8")
    assert lint.validate() != 0


def test_marker_disposition_disagreement(lint, monkeypatch):
    """A manifest entry whose disposition disagrees with its source marker must fail."""
    monkeypatch.setattr(lint, "scan_markers", lambda: {"a.b": {"still-needed"}})
    lint.MANIFEST.write_text(
        "overrides:\n- override: a.b\n  disposition: re-graft-to-new-API\n  owner: x\n  ticket: t\n",
        encoding="utf-8",
    )
    assert lint.validate() != 0


def test_orphan_marker_fails_lint(lint, monkeypatch):
    """A source marker with no manifest entry must fail the lint (reverse-direction check)."""
    # scan_markers returns two markers; manifest only has one → orphan must fail.
    monkeypatch.setattr(
        lint,
        "scan_markers",
        lambda: {"a.b": {"still-needed"}, "orphan.x": {"still-needed"}},
    )
    lint.MANIFEST.write_text(
        "overrides:\n- override: a.b\n  disposition: still-needed\n  owner: x\n  ticket: t\n",
        encoding="utf-8",
    )
    assert lint.validate() != 0


def test_module_layer_marker_is_scanned(lint, tmp_path, monkeypatch):
    """Markers in reranker/*.py and contracts/*.py must be included in the scan."""
    # Create a mini overlay tree with a marker in contracts/
    overlay = tmp_path / "overlay"
    contracts_dir = overlay / "contracts"
    contracts_dir.mkdir(parents=True)
    (contracts_dir / "_harness.py").write_text(
        "# OVERRIDE contracts._harness.import_docarray | disposition: re-graft-to-new-API\n",
        encoding="utf-8",
    )
    # Point the lint module at the temp overlay
    monkeypatch.setattr(lint, "OVERLAY_ROOT", overlay)
    markers = lint.scan_markers()
    assert "contracts._harness.import_docarray" in markers
    assert "re-graft-to-new-API" in markers["contracts._harness.import_docarray"]


FULL_ENTRY = (
    "overrides:\n"
    "- override: a.b\n"
    "  disposition: still-needed\n"
    "  owner: x\n"
    "  justification: j\n"
    "  added_in: v1.5\n"
    "  last_validated: v1.5\n"
    "  test: {tests}\n"
)


def test_marker_test_field_disagreement_fails(lint, monkeypatch):
    """A manifest test: list the source marker does not mirror must fail the lint.

    The recorded drift (#2777): the manifest's entry gains a test name and the
    marker keeps the old one — one copy updated, the other left behind.
    """
    monkeypatch.setattr(lint, "scan_markers", lambda: {"a.b": {"still-needed"}})
    monkeypatch.setattr(lint, "scan_marker_tests", lambda: {"a.b": {"tests/test_old.py"}})
    lint.MANIFEST.write_text(FULL_ENTRY.format(tests="tests/test_new.py"), encoding="utf-8")
    assert lint.validate() != 0


def test_manifest_test_without_marker_test_fails(lint, monkeypatch):
    """A manifest test: list with no marker test: field at all must fail the lint."""
    monkeypatch.setattr(lint, "scan_markers", lambda: {"a.b": {"still-needed"}})
    monkeypatch.setattr(lint, "scan_marker_tests", lambda: {})
    lint.MANIFEST.write_text(FULL_ENTRY.format(tests="tests/test_x.py"), encoding="utf-8")
    assert lint.validate() != 0


def test_marker_test_field_agreement_passes(lint, monkeypatch):
    """Mirrored test: lists must keep the lint green."""
    monkeypatch.setattr(lint, "scan_markers", lambda: {"a.b": {"still-needed"}})
    monkeypatch.setattr(lint, "scan_marker_tests", lambda: {"a.b": {"tests/test_a.py", "tests/test_b.py"}})
    lint.MANIFEST.write_text(
        FULL_ENTRY.format(tests="tests/test_b.py, tests/test_a.py"),  # order-insensitive sets
        encoding="utf-8",
    )
    assert lint.validate() == 0


def test_marker_test_without_manifest_test_fails(lint, monkeypatch):
    """A marker test: list the manifest does not record must fail the lint.

    The mirror runs in both directions: a manifest edit that drops the test:
    line while the source marker keeps the paths is the same drift as the
    forward direction (#2777's review).
    """
    monkeypatch.setattr(lint, "scan_markers", lambda: {"a.b": {"still-needed"}})
    monkeypatch.setattr(lint, "scan_marker_tests", lambda: {"a.b": {"tests/test_old.py"}})
    lint.MANIFEST.write_text(FULL_ENTRY.format(tests=""), encoding="utf-8")
    assert lint.validate() != 0


def test_scan_marker_tests_reads_the_whole_record(lint, tmp_path, monkeypatch):
    """The parser reads continuation lines and strips annotations and noqa tails.

    The real markers carry the test: field in three dresses: an inline comment
    after code, a single-line record closing with ``# noqa:``, and a record
    whose test: field rides a continuation line, each path optionally annotated
    in parentheses. All must reduce to the plain path set. A record that
    directly follows another one starts its own block: its paths stay its own.
    """
    overlay = tmp_path / "overlay"
    core_dir = overlay / "core"
    core_dir.mkdir(parents=True)
    (core_dir / "m.py").write_text(
        "TRANSLATOR = 29  # OVERRIDE core.m | disposition: still-needed\n"
        "# reason: r | test: tests/test_a.py::test_one (the shim holds), tests/test_b.py  # noqa: E501\n",
        encoding="utf-8",
    )
    (core_dir / "n.py").write_text(
        "# OVERRIDE core.n | disposition: still-needed\n# reason: r | test: tests/test_c.py\n",
        encoding="utf-8",
    )
    (core_dir / "p.py").write_text(
        "# OVERRIDE core.p | disposition: still-needed | reason: r | test: tests/test_p1.py\n"
        "# OVERRIDE core.q | disposition: still-needed | reason: r | test: tests/test_q1.py\n",
        encoding="utf-8",
    )
    monkeypatch.setattr(lint, "OVERLAY_ROOT", overlay)
    tests = lint.scan_marker_tests()
    assert tests["core.m"] == {"tests/test_a.py::test_one", "tests/test_b.py"}
    assert tests["core.n"] == {"tests/test_c.py"}
    assert tests["core.p"] == {"tests/test_p1.py"}
    assert tests["core.q"] == {"tests/test_q1.py"}
