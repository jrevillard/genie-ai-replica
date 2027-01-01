#!/usr/bin/env python3
# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""Unit tests for the chart comment path-pointer gate (#3363).

The gate answers ONE question per path-shaped token in a chart comment:
does the path still exist in this repo? A token that does not resolve is a
DANGLING pointer - the class #3361 was the second instance of, and the one
nothing guards today.

The gate is a hyphenated script, so the tests drive it as the pipeline
does - a subprocess over a temp tree - and assert its exit code and its
own words.

The suite carries its own MUTATION GATE: a gate with no proof it can fail
is decoration. A fixture whose comment names a path that does not exist
must FAIL naming that path; the same fixture with the path present must
PASS; and the shipped tree must pass with its census intact.
"""

import json
import subprocess
import sys
from pathlib import Path

SCRIPT = Path(__file__).with_name("chart-comment-path-check.py")
REPO_ROOT = Path(__file__).resolve().parents[2]

# A chart file whose comment names a repo path.
CHART = "charts/genieai-umbrella/values.yaml"
COMMENT = "# the gate lives at scripts/ci/values-schema-bools-check.py\n"


def _tree(tmp_path, comment, extra_files=(), top_level=("scripts",)):
    """A minimal repo tree: charts/ with one comment file, plus the
    top-level entries a pointer's first segment must name, plus the paths
    the comment names."""
    chart = tmp_path / CHART
    chart.parent.mkdir(parents=True, exist_ok=True)
    chart.write_text("key: value\n" + comment, encoding="utf-8")
    for name in top_level:
        (tmp_path / name).mkdir(parents=True, exist_ok=True)
    for relative in extra_files:
        target = tmp_path / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text("x\n", encoding="utf-8")
    return tmp_path


def _run(root):
    return subprocess.run(
        [sys.executable, str(SCRIPT), "--root", str(root)],
        capture_output=True,
        text=True,
        timeout=60,
        check=False,
    )


def test_a_comment_naming_a_live_path_passes(tmp_path):
    root = _tree(
        tmp_path,
        COMMENT,
        extra_files=("scripts/ci/values-schema-bools-check.py",),
    )
    proc = _run(root)
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert "resolve" in proc.stdout


def test_a_comment_naming_a_dangling_path_fails_naming_it(tmp_path):
    """The mutation: the path the comment names does not exist."""
    root = _tree(tmp_path, COMMENT)
    proc = _run(root)
    assert proc.returncode == 1, proc.stdout + proc.stderr
    assert "scripts/ci/values-schema-bools-check.py" in proc.stderr
    assert "does not exist in this repo" in proc.stderr
    assert CHART in proc.stderr


def test_a_path_in_a_value_is_not_a_pointer(tmp_path):
    """A path in a VALUE is resolved inside the image, not on this
    checkout: it is not a claim about this repo."""
    root = _tree(tmp_path, "key: scripts/ci/absent-gate.py\n")
    proc = _run(root)
    assert proc.returncode == 0, proc.stdout + proc.stderr


def test_a_path_in_a_url_is_not_a_pointer(tmp_path):
    root = _tree(tmp_path, "# see https://example.com/scripts/ci/absent.py\n")
    proc = _run(root)
    assert proc.returncode == 0, proc.stdout + proc.stderr


def test_a_path_in_a_block_scalar_is_not_a_pointer(tmp_path):
    """Inside a block scalar a "#" is a character, not a comment."""
    root = _tree(
        tmp_path,
        "description: |\n  # scripts/ci/absent-gate.py\n  text\n",
    )
    proc = _run(root)
    assert proc.returncode == 0, proc.stdout + proc.stderr


def test_a_path_in_a_helm_comment_is_a_pointer(tmp_path):
    root = _tree(tmp_path, "{{- /*\n# see scripts/ci/absent-gate.py\n*/ -}}\n")
    proc = _run(root)
    assert proc.returncode == 1, proc.stdout + proc.stderr
    assert "scripts/ci/absent-gate.py" in proc.stderr


def test_a_path_inside_the_repo_but_not_top_level_is_not_a_pointer(tmp_path):
    """A path whose first segment is not a top-level repo entry is a path
    inside a package, not a claim about this repo."""
    root = _tree(tmp_path, "# see pkg/action/install.go\n", top_level=())
    proc = _run(root)
    assert proc.returncode == 0, proc.stdout + proc.stderr


def test_a_quoted_hash_is_not_a_comment_start(tmp_path):
    root = _tree(tmp_path, 'key: "text # scripts/ci/absent-gate.py"\n')
    proc = _run(root)
    assert proc.returncode == 0, proc.stdout + proc.stderr


def test_an_escaped_quote_does_not_end_the_scalar(tmp_path):
    """A backslash-escaped quote inside a double-quoted scalar is not the
    end of the scalar: a "#" after it is still content."""
    root = _tree(tmp_path, 'key: "/trace_id=\\"([^\\"]+)\\"/ # scripts/ci/absent.py"\n')
    proc = _run(root)
    assert proc.returncode == 0, proc.stdout + proc.stderr


def test_a_doubled_single_quote_does_not_end_the_scalar(tmp_path):
    root = _tree(tmp_path, "key: 'it''s # scripts/ci/absent.py'\n")
    proc = _run(root)
    assert proc.returncode == 0, proc.stdout + proc.stderr


def test_a_comment_line_is_not_a_block_scalar_header(tmp_path):
    """A comment line that ends in ": |" is a COMMENT, not a block-scalar
    header: reading it as a header would swallow the comment lines below
    it (a silent narrowing of the extraction)."""
    root = _tree(
        tmp_path,
        "# note: |\n# scripts/ci/absent-gate.py\n",
    )
    proc = _run(root)
    assert proc.returncode == 1, proc.stdout + proc.stderr
    assert "scripts/ci/absent-gate.py" in proc.stderr


def test_an_absolute_path_is_not_a_pointer(tmp_path):
    """An absolute path is a path inside the image or the container, not a
    repo-relative one."""
    root = _tree(tmp_path, "# see /app/dist/runtime/config.js\n")
    proc = _run(root)
    assert proc.returncode == 0, proc.stdout + proc.stderr


def test_a_dot_slash_prefixed_path_is_a_pointer(tmp_path):
    """A "./"-prefixed path is repo-relative: the prefix is dropped and
    the rest is read as the pointer it is."""
    root = _tree(tmp_path, "# see ./scripts/ci/absent-gate.py\n")
    proc = _run(root)
    assert proc.returncode == 1, proc.stdout + proc.stderr
    assert "scripts/ci/absent-gate.py" in proc.stderr


def test_a_json_comment_field_is_a_pointer(tmp_path):
    """JSON's own comment convention is the "$comment" key."""
    root = _tree(tmp_path, "")
    (root / "charts/genieai-umbrella/values.schema.json").write_text(
        json.dumps({"$comment": "typed by scripts/ci/absent-gate.py"}),
        encoding="utf-8",
    )
    proc = _run(root)
    assert proc.returncode == 1, proc.stdout + proc.stderr
    assert "scripts/ci/absent-gate.py" in proc.stderr


def test_an_unreadable_json_fails_loudly(tmp_path):
    """A file the gate cannot read must not read as "no pointers"."""
    root = _tree(tmp_path, "")
    (root / "charts/genieai-umbrella/values.schema.json").write_text(
        "{not json", encoding="utf-8"
    )
    proc = _run(root)
    assert proc.returncode == 1, proc.stdout + proc.stderr
    assert "unreadable JSON" in proc.stderr


def test_markdown_prose_is_a_pointer(tmp_path):
    """Markdown has no comment syntax: its prose is the comment."""
    root = _tree(tmp_path, "")
    (root / "charts/README.md").write_text(
        "the gate is scripts/ci/absent-gate.py\n", encoding="utf-8"
    )
    proc = _run(root)
    assert proc.returncode == 1, proc.stdout + proc.stderr
    assert "scripts/ci/absent-gate.py" in proc.stderr


def test_the_shipped_tree_passes_with_its_census(tmp_path):
    """The shipped chart tree: every pointer resolves and the census pins
    hold."""
    proc = _run(REPO_ROOT)
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert "resolve" in proc.stdout


def test_the_census_pins_describe_the_shipped_tree():
    """The census is read from the gate itself (the twin must not own a
    second copy of the numbers it checks)."""
    import importlib.util

    spec = importlib.util.spec_from_file_location(
        "chart_comment_path_check", SCRIPT
    )
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    occurrences, files = module.collect_pointers(REPO_ROOT)
    seen = {pointer for pointer, _, _ in occurrences}
    assert len(seen) == module.EXPECTED_POINTERS
    assert len(occurrences) == module.EXPECTED_POINTER_OCCURRENCES
    assert len(files) == module.EXPECTED_POINTER_FILES
    for pointer in module.REQUIRED_POINTERS:
        assert pointer in seen
    for pointer in module.EXTERNAL_REFERENCES:
        assert pointer in seen


def test_a_narrowed_extraction_fails_the_census(tmp_path):
    """A scanner that stops reading the comment the required pointer sits
    in must fail, even when the counts could still balance."""
    import importlib.util

    spec = importlib.util.spec_from_file_location(
        "chart_comment_path_check", SCRIPT
    )
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    occurrences, files = module.collect_pointers(REPO_ROOT)
    # Drop the dataprep bools pointer: the census still counts 31 pointers
    # only if the removal is compensated, so assert the presence pin
    # catches it on its own.
    filtered = [item for item in occurrences if item[0] != "scripts/ci/values-schema-bools-check.py"]
    failures = module.census_failures(filtered, files)
    assert any("values-schema-bools-check.py" in failure for failure in failures)


def test_a_stale_external_reference_row_fails(tmp_path):
    """A row that matches nothing is a row to delete or re-point."""
    import importlib.util

    spec = importlib.util.spec_from_file_location(
        "chart_comment_path_check", SCRIPT
    )
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    failures = module.census_failures([], set())
    assert any("no pointer found" in failure for failure in failures)
