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

import importlib.util
import json
import shutil
import subprocess
import sys
from collections import Counter
from pathlib import Path

import pytest

SCRIPT = Path(__file__).with_name("chart-comment-path-check.py")
REPO_ROOT = Path(__file__).resolve().parents[2]

# A chart file whose comment names a repo path.
CHART = "charts/genieai-umbrella/values.yaml"
COMMENT = "# the gate lives at scripts/ci/values-schema-bools-check.py\n"


def _load_module():
    """The gate itself, imported - the twin must not own a second copy of
    the rules or of the numbers they check.

    The gate is loaded ONCE: it has no import-time side effects, and the
    twin reads its rules and its pins, never a copy of them."""
    global _GATE
    if _GATE is None:
        spec = importlib.util.spec_from_file_location(
            "chart_comment_path_check", SCRIPT
        )
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        _GATE = module
    return _GATE


_GATE = None


def _tree(tmp_path, comment, extra_files=(), top_level=("scripts",)):
    """A minimal repo tree: charts/ with one comment file, plus the
    top-level entries a pointer's first segment must name, plus the paths
    the comment names.

    Every top-level entry carries a WITNESS file: the repo is read from
    the paths git tracks, and an empty directory holds none - a top-level
    entry with nothing tracked in it is not a top-level entry of the
    repo."""
    chart = tmp_path / CHART
    chart.parent.mkdir(parents=True, exist_ok=True)
    chart.write_text("key: value\n" + comment, encoding="utf-8")
    for name in top_level:
        witness = tmp_path / name / "witness.txt"
        witness.parent.mkdir(parents=True, exist_ok=True)
        witness.write_text("x\n", encoding="utf-8")
    for relative in extra_files:
        target = tmp_path / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text("x\n", encoding="utf-8")
    return tmp_path


def _git_tree(tmp_path):
    """Turn the tree into a git checkout, so the gate reads it the way it
    reads the real repo: from the TRACKED paths.

    Only the chart tree and the scripts/ tree are staged: a stray
    directory stays untracked, which is what the determinism test needs."""
    subprocess.run(
        ["git", "init", "--quiet", str(tmp_path)],
        capture_output=True,
        text=True,
        timeout=60,
        check=True,
    )
    subprocess.run(
        ["git", "-C", str(tmp_path), "add", "-A", "charts", "scripts"],
        capture_output=True,
        text=True,
        timeout=60,
        check=True,
    )
    return tmp_path


def _run(root):
    return subprocess.run(
        [sys.executable, str(SCRIPT), "--root", str(root)],
        capture_output=True,
        text=True,
        timeout=60,
        check=False,
    )


def _collect(root):
    """The gate's own API: the repo's tracked paths are an explicit
    argument, so the twin reads the same snapshot the gate would."""
    module = _load_module()
    return module.collect_pointers(root, module._repo_files(root))


def _shipped():
    """The shipped tree's pointers, collected ONCE: the tree does not
    change while the suite runs, and collecting it reads every chart file
    and spawns git."""
    global _SHIPPED
    if _SHIPPED is None:
        _SHIPPED = _collect(REPO_ROOT)
    return _SHIPPED


_SHIPPED = None


def _pointers(root):
    return {pointer for pointer, _, _ in _collect(root)}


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


def test_a_path_in_a_sequence_block_scalar_is_not_a_pointer(tmp_path):
    """A block scalar that is a sequence item ("- |") is literal content
    too."""
    root = _tree(
        tmp_path,
        "items:\n  - |\n    # scripts/ci/absent-gate.py\n    text\n",
    )
    proc = _run(root)
    assert proc.returncode == 0, proc.stdout + proc.stderr


def test_a_second_block_scalar_starts_where_the_first_one_ends(tmp_path):
    """The line that ends a block scalar may open the next one: its
    content is literal too. A scanner that ends the first block without
    testing the terminating line as a header reads the second block's
    content as comments - a silent narrowing of the extraction."""
    root = _tree(
        tmp_path,
        "first: |\n  text\nsecond: |\n  # scripts/ci/absent-gate.py\n",
    )
    proc = _run(root)
    assert proc.returncode == 0, proc.stdout + proc.stderr


def test_a_helm_comment_inside_a_block_scalar_is_not_a_pointer(tmp_path):
    """A Helm comment inside a block scalar is literal content of the
    YAML, not a comment of the chart."""
    root = _tree(
        tmp_path,
        "body: |\n  {{- /* see scripts/ci/absent-gate.py */ -}}\n",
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


def test_an_apostrophe_in_a_plain_scalar_does_not_swallow_the_comment(tmp_path):
    """A plain scalar may hold an apostrophe ("the operator's own file").
    A scanner that opened a quoted scalar there would swallow the rest of
    the line - the comment with it - and miss the pointer."""
    root = _tree(
        tmp_path,
        "description: the operator's note # see scripts/ci/absent-gate.py\n",
    )
    proc = _run(root)
    assert proc.returncode == 1, proc.stdout + proc.stderr
    assert "scripts/ci/absent-gate.py" in proc.stderr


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
    """A "./"-prefixed path is repo-relative: the prefix is dropped and the
    rest is read as the pointer it is."""
    root = _tree(tmp_path, "# see ./scripts/ci/absent-gate.py\n")
    proc = _run(root)
    assert proc.returncode == 1, proc.stdout + proc.stderr
    assert "scripts/ci/absent-gate.py" in proc.stderr


def test_a_parent_relative_link_resolves_against_its_own_file(tmp_path):
    """A "../"-prefixed path is relative to the file that carries it: in
    charts/README.md, "../docs/charts/absent.md" names
    docs/charts/absent.md, and that file moving away dangles the link."""
    root = _tree(tmp_path, "", top_level=("scripts", "docs"))
    (root / "charts/README.md").write_text(
        "see [the status](../docs/charts/absent.md)\n", encoding="utf-8"
    )
    proc = _run(root)
    assert proc.returncode == 1, proc.stdout + proc.stderr
    assert "docs/charts/absent.md" in proc.stderr


def test_a_parent_relative_link_that_resolves_to_a_live_file_passes(tmp_path):
    """The resolution lands on the file the link names, not on a path that
    merely looks like one."""
    root = _tree(tmp_path, "", top_level=("scripts", "docs"))
    (root / "docs/charts").mkdir(parents=True, exist_ok=True)
    (root / "docs/charts/present.md").write_text("x\n", encoding="utf-8")
    (root / "charts/README.md").write_text(
        "see [the status](../docs/charts/present.md)\n", encoding="utf-8"
    )
    assert "docs/charts/present.md" in _pointers(root)
    proc = _run(root)
    assert proc.returncode == 0, proc.stdout + proc.stderr


def test_a_parent_relative_link_that_climbs_out_of_the_repo_is_dropped(tmp_path):
    """A path that climbs above the repo root names something outside the
    repo: it cannot be resolved here, and it is not a pointer."""
    root = _tree(tmp_path, "", top_level=("scripts", "docs", "etc"))
    (root / "charts/README.md").write_text(
        "see [the host](../../etc/config.json)\n", encoding="utf-8"
    )
    proc = _run(root)
    assert proc.returncode == 0, proc.stdout + proc.stderr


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


def test_an_extensionless_repo_file_is_a_pointer(tmp_path):
    """A repo file without an extension (charts/ci/kube-version) is a
    pointer like any other: renaming it moves the census, and the census
    pin says so."""
    root = _tree(
        tmp_path,
        "# see charts/ci/kube-version\n",
        extra_files=("charts/ci/kube-version",),
        top_level=("scripts", "charts"),
    )
    assert "charts/ci/kube-version" in _pointers(root)


def test_an_extensionless_path_that_is_not_a_file_is_not_a_pointer(tmp_path):
    """An extensionless path that names no repo file is a directory, a
    Kubernetes resource or a glob - not a file pointer."""
    root = _tree(
        tmp_path,
        "# kubectl logs deploy/genieai-agent\n",
        top_level=("scripts", "deploy"),
    )
    assert "deploy/genieai-agent" not in _pointers(root)


def test_an_untracked_top_level_directory_is_not_a_pointer(tmp_path):
    """The repo is read from git, not from the filesystem: a stray
    directory a developer box carries (a log directory, a coverage report)
    is not a top-level entry of the repo, so the same commit gives the
    same verdict on that box and in CI."""
    if shutil.which("git") is None:
        pytest.skip("git is not installed")
    root = _tree(tmp_path, "# see logs/absent-gate.py\n")
    stray = root / "logs"
    stray.mkdir()
    (stray / "ingest.log").write_text("x\n", encoding="utf-8")
    _git_tree(root)
    proc = _run(root)
    assert proc.returncode == 0, proc.stdout + proc.stderr


def test_the_shipped_tree_passes_with_its_census(tmp_path):
    """The shipped chart tree: every pointer resolves and the census pins
    hold."""
    proc = _run(REPO_ROOT)
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert "resolve" in proc.stdout


def test_the_census_pins_describe_the_shipped_tree():
    """The census is read from the gate itself (the twin must not own a
    second copy of the numbers it checks)."""
    module = _load_module()
    occurrences = _shipped()
    seen = {pointer for pointer, _, _ in occurrences}
    files = {relative for _, relative, _ in occurrences}
    assert seen == set(module.EXPECTED_POINTERS)
    assert len(occurrences) == module.EXPECTED_POINTER_OCCURRENCES
    assert len(files) == module.EXPECTED_POINTER_FILES
    for pointer in module.REQUIRED_POINTERS:
        assert pointer in seen
    for pointer in module.EXTERNAL_REFERENCES:
        assert pointer in seen


def test_a_narrowed_extraction_fails_the_census():
    """A scanner that stops reading the comment the required pointer sits
    in must fail, even when the counts could still balance."""
    module = _load_module()
    occurrences = _shipped()
    # Drop the dataprep bools pointer: the counts could still balance if
    # another pointer took its place, so the presence pin is what catches
    # the narrowing on its own.
    filtered = [
        item
        for item in occurrences
        if item[0] != "scripts/ci/values-schema-bools-check.py"
    ]
    failures = module.census_failures(filtered)
    assert any(
        "values-schema-bools-check.py" in failure for failure in failures
    )


def test_a_swapped_pointer_fails_the_census():
    """A census that keeps its COUNT but loses a pointer and gains another
    one is a narrowing the counts cannot see: the pin names the pointers,
    so it sees it."""
    module = _load_module()
    occurrences = _shipped()
    counts = Counter(pointer for pointer, _, _ in occurrences)
    unique = next((p for p, count in counts.items() if count == 1), None)
    assert unique is not None, "the census must hold a pointer seen once"
    swapped = [
        item for item in occurrences if item[0] != unique
    ] + [("scripts/ci/synthetic.py", unique, 1)]
    failures = module.census_failures(swapped)
    assert any("the pointer census moved" in failure for failure in failures)
    assert any(unique in failure for failure in failures)


def test_a_moved_census_fails_every_count_pin():
    """The count pins are the mechanism the census doctrine names, and each
    of them must fail when the census moves: deleting any of the three
    checks leaves this test red."""
    module = _load_module()
    occurrences = _shipped()
    files = {relative for _, relative, _ in occurrences}

    counts = Counter(pointer for pointer, _, _ in occurrences)
    repeated = next((p for p, count in counts.items() if count > 1), None)
    assert repeated is not None, "the census must hold a pointer seen twice"

    without_one = []
    dropped = False
    for item in occurrences:
        if not dropped and item[0] == repeated:
            dropped = True
            continue
        without_one.append(item)
    failures = module.census_failures(without_one)
    assert any("pointer occurrences extracted (pinned:" in f for f in failures)

    dropped_file = min(files)
    without_file = [
        item for item in occurrences if item[1] != dropped_file
    ]
    failures = module.census_failures(without_file)
    assert any("files carry a pointer (pinned:" in f for f in failures)

    # The census GREW past its pin: that fails too. A pin that only
    # notices a shrinking census lets the tree drift past it silently.
    synthetic = "charts/genieai-umbrella/synthetic.yaml"
    bigger = occurrences + [("scripts/ci/synthetic.py", synthetic, 1)]
    failures = module.census_failures(bigger)
    assert any("the pointer census moved" in f for f in failures)
    assert any("pointer occurrences extracted (pinned:" in f for f in failures)
    assert any("files carry a pointer (pinned:" in f for f in failures)


def test_a_vacuous_run_fails_the_census():
    """A run that finds no pointer at all has judged nothing: a vacuous
    pass is a false pass."""
    module = _load_module()
    failures = module.census_failures([])
    assert any("no pointer found" in failure for failure in failures)


def test_a_stale_external_reference_row_fails():
    """A row that matches nothing is a row to delete or re-point."""
    module = _load_module()
    failures = module.census_failures(
        [("scripts/ci/values-schema-bools-check.py", "charts/a.yaml", 1)]
    )
    assert any("external reference" in failure for failure in failures)


# --- chart-internal pointers (#3366) ----------------------------------------
# A token whose first segment is a directory name under charts/ resolves
# against a SET of bases, not one directory - the bases are what make a
# single-base rule mis-resolve live pointers. The fixtures build on _tree,
# with extra_files carrying whatever the tested base needs.


def test_an_owning_chart_root_token_resolves(tmp_path):
    """`templates/services/backend.yaml` named from the owning chart's
    values.yaml means the owning chart's own root."""
    root = _tree(
        tmp_path,
        "# see templates/services/backend.yaml\n",
        extra_files=("charts/genieai-umbrella/templates/services/backend.yaml",),
    )
    proc = _run(root)
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert "templates/services/backend.yaml" in _pointers(root)


def test_an_owning_templates_root_token_resolves(tmp_path):
    """`_lib/_env-rows.tpl` named from a template means the owning chart's
    templates/_lib, not the chart root."""
    root = _tree(
        tmp_path,
        "",
        extra_files=(
            "charts/genieai-umbrella/templates/services/agent.yaml",
            "charts/genieai-umbrella/templates/_lib/_env-rows.tpl",
        ),
    )
    agent = root / "charts/genieai-umbrella/templates/services/agent.yaml"
    agent.write_text(
        "key: value\n# the rows come from _lib/_env-rows.tpl\n",
        encoding="utf-8",
    )
    proc = _run(root)
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert "_lib/_env-rows.tpl" in _pointers(root)


def test_a_sibling_chart_root_token_resolves(tmp_path):
    """`files/genie-realm.yaml` named from the umbrella means the ASSETS
    chart's file - the sibling chart root is a base."""
    root = _tree(
        tmp_path,
        "",
        extra_files=(
            "charts/genieai-umbrella/README.md",
            "charts/genieai-assets/files/genie-realm.yaml",
        ),
    )
    readme = root / "charts/genieai-umbrella/README.md"
    readme.write_text(
        "# the realm copy: files/genie-realm.yaml\n",
        encoding="utf-8",
    )
    proc = _run(root)
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert "files/genie-realm.yaml" in _pointers(root)


def test_a_charts_root_token_resolves(tmp_path):
    """`genieai-umbrella/Chart.yaml` named from charts/README.md means the
    charts/-level path - the charts/ root is a base."""
    root = _tree(
        tmp_path,
        "",
        extra_files=(
            "charts/README.md",
            "charts/genieai-umbrella/Chart.yaml",
        ),
    )
    readme = root / "charts/README.md"
    readme.write_text(
        "# the umbrella's own chart: genieai-umbrella/Chart.yaml\n",
        encoding="utf-8",
    )
    proc = _run(root)
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert "genieai-umbrella/Chart.yaml" in _pointers(root)


def test_a_directory_token_resolves(tmp_path):
    """A chart-internal pointer may name a DIRECTORY: `templates/hooks` is
    a claim about the chart's hooks directory."""
    root = _tree(
        tmp_path,
        "# the hooks live in templates/hooks\n",
        extra_files=("charts/genieai-umbrella/templates/hooks/pre-install.yaml",),
    )
    proc = _run(root)
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert "templates/hooks" in _pointers(root)


def test_a_trailing_slash_token_is_normalized(tmp_path):
    """`templates/services/` is the directory token `templates/services`:
    the trailing slash is normalized away."""
    root = _tree(
        tmp_path,
        "# rendered from templates/services/\n",
        extra_files=("charts/genieai-umbrella/templates/services/backend.yaml",),
    )
    proc = _run(root)
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert "templates/services" in _pointers(root)


def test_a_dangling_chart_internal_file_fails_naming_it(tmp_path):
    """The mutation, chart-internal shape: the template the comment names
    does not exist under any base."""
    root = _tree(
        tmp_path,
        "# see templates/services/absent.yaml\n",
        extra_files=("charts/genieai-umbrella/templates/services/other.yaml",),
    )
    proc = _run(root)
    assert proc.returncode == 1, proc.stdout + proc.stderr
    assert "templates/services/absent.yaml" in proc.stderr
    assert "resolves under no chart" in proc.stderr


def test_an_extensionless_unresolvable_token_is_not_a_pointer(tmp_path):
    """The prose pair (`the hooks/test pods`) and the assets-chart
    shorthand (`dashboards/observability/`) resolve under no base and
    carry no extension: they are not pointers, and a rule that read them
    would flood the census with false dangles."""
    root = _tree(
        tmp_path,
        "# architecture for the tooling images the hooks/test pods download\n"
        "# the dashboards mirror dashboards/observability/\n",
        extra_files=(
            "charts/genieai-umbrella/hooks/pre-install.yaml",
            "charts/genieai-assets/files/dashboards/x.yaml",
        ),
    )
    proc = _run(root)
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert "hooks/test" not in _pointers(root)
    assert "dashboards/observability" not in _pointers(root)


def test_a_top_level_first_segment_stays_a_repo_pointer(tmp_path):
    """`tests` is BOTH a top-level repo entry and a directory under charts/
    (templates/tests): a token starting with it is judged as a REPO
    pointer, never as a chart-internal one."""
    root = _tree(
        tmp_path,
        "# see tests/test_architecture.py\n",
        extra_files=("charts/genieai-umbrella/templates/tests/test.yaml",),
        top_level=("scripts", "tests"),
    )
    proc = _run(root)
    assert proc.returncode == 1, proc.stdout + proc.stderr
    assert "does not exist in this repo" in proc.stderr


def test_prose_pairs_are_not_chart_internal_pointers(tmp_path):
    """The discriminator is REQUIRED: "AI/ML", "OTLP/HTTP" and
    "100m/128Mi" have no first segment that is a directory under charts/,
    and are never pointers."""
    root = _tree(tmp_path, "# the OTLP/HTTP receiver and the AI/ML tiers\n")
    proc = _run(root)
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert _pointers(root) == set()


# --- the prose scope (#3370) ------------------------------------------------


def test_a_rules_file_pointer_is_scanned(tmp_path):
    """A .claude/rules path in the SCOPED list is read: a rule naming a
    dangling repo path fails like a chart comment would."""
    root = _tree(
        tmp_path,
        "",
        extra_files=(
            ".claude/rules/TESTING.md",
            "scripts/ci/values-schema-bools-check.py",
        ),
    )
    rule = root / ".claude/rules/TESTING.md"
    rule.write_text(
        "# the gate lives at scripts/ci/values-schema-bools-check.py\n",
        encoding="utf-8",
    )
    proc = _run(root)
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert "scripts/ci/values-schema-bools-check.py" in _pointers(root)


def test_a_rules_file_dangling_pointer_fails(tmp_path):
    root = _tree(
        tmp_path,
        "",
        extra_files=(".claude/rules/TESTING.md",),
        top_level=("scripts", "components"),
    )
    rule = root / ".claude/rules/TESTING.md"
    rule.write_text(
        "# the middleware lives at components/gov-chat-backend/index.js\n",
        encoding="utf-8",
    )
    proc = _run(root)
    assert proc.returncode == 1, proc.stdout + proc.stderr
    assert "components/gov-chat-backend/index.js" in proc.stderr


def test_a_fenced_block_in_a_rules_file_is_not_scanned(tmp_path):
    """A fenced code block in a prose-tree markdown file is an EXAMPLE,
    not a claim - the sibling link checker's doctrine. A fenced command's
    path (run from a component directory, relative on purpose) must not
    read as a dangling repo pointer."""
    root = _tree(tmp_path, "", extra_files=(".claude/rules/TESTING.md",))
    rule = root / ".claude/rules/TESTING.md"
    rule.write_text(
        "# run from the component directory:\n"
        "```bash\n"
        "cd components/gov-chat-backend && node --test scripts/absent-suite.js\n"
        "```\n",
        encoding="utf-8",
    )
    proc = _run(root)
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert "scripts/absent-suite.js" not in _pointers(root)


def test_a_fenced_block_in_chart_markdown_is_still_scanned(tmp_path):
    """The chart tree keeps #3363's own semantics: EVERY line of a chart
    markdown file is prose - its census was pinned that way - and a fence
    changes nothing there."""
    root = _tree(
        tmp_path,
        "",
        extra_files=("charts/genieai-umbrella/README.md",),
    )
    readme = root / "charts/genieai-umbrella/README.md"
    readme.write_text(
        "text\n\n"
        "```yaml\n"
        "# see scripts/ci/absent-gate.py\n"
        "```\n",
        encoding="utf-8",
    )
    proc = _run(root)
    assert proc.returncode == 1, proc.stdout + proc.stderr
    assert "scripts/ci/absent-gate.py" in proc.stderr


def test_a_root_scoped_file_is_scanned(tmp_path):
    """The root CLAUDE.md and README.md join through the empty name-tree
    (the repo root itself): read by name."""
    root = _tree(
        tmp_path,
        "",
        extra_files=("CLAUDE.md",),
        top_level=("scripts", "deploy"),
    )
    claude = root / "CLAUDE.md"
    claude.write_text(
        "# the template: deploy/ansible/templates/env.j2\n",
        encoding="utf-8",
    )
    proc = _run(root)
    assert proc.returncode == 1, proc.stdout + proc.stderr
    assert "deploy/ansible/templates/env.j2" in proc.stderr


def test_a_docs_file_pointer_is_scanned(tmp_path):
    """docs/ is a SCOPED tree (#3410): a doc naming a dangling repo path
    fails like a chart comment would."""
    root = _tree(
        tmp_path,
        "",
        extra_files=("docs/runbook.md",),
        top_level=("scripts",),
    )
    note = root / "docs/runbook.md"
    note.write_text(
        "run it with scripts/ci/absent-gate.py\n",
        encoding="utf-8",
    )
    proc = _run(root)
    assert proc.returncode == 1, proc.stdout + proc.stderr
    assert "scripts/ci/absent-gate.py" in proc.stderr


def test_a_site_content_file_pointer_is_scanned(tmp_path):
    """site/content/ is a SCOPED tree (#3410): the published docs' prose
    is judged the same way."""
    root = _tree(
        tmp_path,
        "",
        extra_files=("site/content/en/docs/operate/page.md",),
        top_level=("scripts", "configs"),
    )
    page = root / "site/content/en/docs/operate/page.md"
    page.write_text(
        "verify against configs/otel/absent-config.yaml\n",
        encoding="utf-8",
    )
    proc = _run(root)
    assert proc.returncode == 1, proc.stdout + proc.stderr
    assert "configs/otel/absent-config.yaml" in proc.stderr


def test_a_site_deployed_host_secret_is_an_external_reference(tmp_path):
    """The deployed host's TLS material (the tracked secrets/ tree carries
    no keys or certs) is declared in EXTERNAL_REFERENCES: named exactly,
    never judged as a repo pointer."""
    root = _tree(
        tmp_path,
        "",
        extra_files=(
            "site/content/en/docs/deploy/setup.md",
            "scripts/ci/values-schema-bools-check.py",
        ),
        top_level=("scripts", "secrets"),
    )
    page = root / "site/content/en/docs/deploy/setup.md"
    page.write_text(
        "put a real cert in secrets/ssl/server.crt\n",
        encoding="utf-8",
    )
    assert "secrets/ssl/server.crt" in _pointers(root)
    proc = _run(root)
    assert proc.returncode == 0, proc.stdout + proc.stderr


def test_an_out_of_scope_tree_is_not_scanned(tmp_path):
    """A tree outside the scope lists is not read: scanning it would fail
    this tree's run over a pointer it decided not to judge."""
    root = _tree(
        tmp_path,
        "",
        extra_files=(
            "misc/notes.md",
            "scripts/ci/values-schema-bools-check.py",
        ),
    )
    note = root / "misc/notes.md"
    note.write_text(
        "# the gate lives at scripts/ci/absent-gate.py\n",
        encoding="utf-8",
    )
    proc = _run(root)
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert "scripts/ci/absent-gate.py" not in _pointers(root)


def test_a_pair_named_file_in_an_unlisted_tree_is_not_scanned(tmp_path):
    """The empty root row must not LEAK: a pair-named file under a tree no
    SCOPED_NAME_TREES row covers stays out. A root row that matched by
    bare prefix ("" as a prefix of every path) would scan it."""
    root = _tree(
        tmp_path,
        "",
        extra_files=("misc/README.md",),
    )
    readme = root / "misc/README.md"
    readme.write_text(
        "scratch: scripts/ci/absent-gate.py\n",
        encoding="utf-8",
    )
    proc = _run(root)
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert "scripts/ci/absent-gate.py" not in _pointers(root)


def test_an_exempted_record_tree_is_not_scanned(tmp_path):
    """A DATED RECORD inside a scoped tree is exempt (#3410): an ADR's
    pointer was true when written, and repairing it would falsify the
    record. docs/adr/ is one of the EXEMPTED_PATHS."""
    root = _tree(
        tmp_path,
        "",
        extra_files=(
            "docs/adr/0001-a-decision.md",
            "scripts/ci/values-schema-bools-check.py",
        ),
    )
    adr = root / "docs/adr/0001-a-decision.md"
    adr.write_text(
        "as recorded in scripts/ci/absent-gate.py\n",
        encoding="utf-8",
    )
    proc = _run(root)
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert "scripts/ci/absent-gate.py" not in _pointers(root)


def test_an_exempted_record_file_is_not_scanned():
    """A single-file exemption (a self-declared historical record) drops
    exactly that file from the walk."""
    module = _load_module()
    scoped = module._scoped_relatives(
        {
            "docs/charts/helm-charts-design.md",
            "docs/charts/migration-status.md",
            "docs/security/cve-triage-2026q3.md",
            "docs/security/producer-threat-model.md",
        }
    )
    assert "docs/charts/helm-charts-design.md" not in scoped
    assert "docs/security/cve-triage-2026q3.md" not in scoped
    assert "docs/charts/migration-status.md" in scoped
    assert "docs/security/producer-threat-model.md" in scoped


def test_a_name_scoped_pair_file_is_scanned(tmp_path):
    """A CLAUDE.md under a SCOPED_NAME_TREES tree is read by name
    (#3410): a component pair naming a dangling repo path fails."""
    root = _tree(
        tmp_path,
        "",
        extra_files=("components/agent-service/CLAUDE.md",),
        top_level=("components", "tests"),
    )
    claude = root / "components/agent-service/CLAUDE.md"
    claude.write_text(
        "the architecture test is tests/absent_test.py\n",
        encoding="utf-8",
    )
    proc = _run(root)
    assert proc.returncode == 1, proc.stdout + proc.stderr
    assert "tests/absent_test.py" in proc.stderr


def test_a_non_pair_file_in_a_name_tree_is_not_scanned(tmp_path):
    """Only the pair names join under SCOPED_NAME_TREES: any other
    markdown file in the tree stays out (its tree may not be scoped at
    all)."""
    root = _tree(
        tmp_path,
        "",
        extra_files=(
            "components/agent-service/NOTES.md",
            "scripts/ci/values-schema-bools-check.py",
        ),
        top_level=("components",),
    )
    note = root / "components/agent-service/NOTES.md"
    note.write_text(
        "scratch: scripts/ci/absent-gate.py\n",
        encoding="utf-8",
    )
    proc = _run(root)
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert "scripts/ci/absent-gate.py" not in _pointers(root)


def test_a_straggler_tree_pair_file_is_scanned(tmp_path):
    """A pair spelling under a straggler tree (#3417) is read by name: the
    exact-path rows admitted only the measured files, so a new AGENTS.md
    beside deploy/ansible/README.md went unscanned. The pair convention
    holds from birth now."""
    root = _tree(
        tmp_path,
        "",
        extra_files=("deploy/ansible/AGENTS.md",),
        top_level=("scripts",),
    )
    agents = root / "deploy/ansible/AGENTS.md"
    agents.write_text(
        "the charts cycle: scripts/ci/absent-gate.py\n",
        encoding="utf-8",
    )
    proc = _run(root)
    assert proc.returncode == 1, proc.stdout + proc.stderr
    assert "scripts/ci/absent-gate.py" in proc.stderr


def test_a_deeper_pair_file_under_a_straggler_tree_is_scanned(tmp_path):
    """The name tree matches at ANY depth: the exact-path list carried
    api-gateway-solution/nginx/conf/README.md as its own row because a
    deeper spelling had no mechanism - a CLAUDE.md beside it was the blind
    spot (#3417)."""
    root = _tree(
        tmp_path,
        "",
        extra_files=("api-gateway-solution/nginx/conf/CLAUDE.md",),
        top_level=("scripts",),
    )
    claude = root / "api-gateway-solution/nginx/conf/CLAUDE.md"
    claude.write_text(
        "the conf sample: scripts/ci/absent-gate.py\n",
        encoding="utf-8",
    )
    proc = _run(root)
    assert proc.returncode == 1, proc.stdout + proc.stderr
    assert "scripts/ci/absent-gate.py" in proc.stderr


def test_a_straggler_tree_stays_name_scoped(tmp_path):
    """The straggler trees join as NAME trees, not as SCOPED_TREES: a
    non-pair file under one stays out, or every file under
    deploy/ansible would flood the census."""
    root = _tree(
        tmp_path,
        "",
        extra_files=("deploy/ansible/NOTES.md",),
        top_level=("scripts",),
    )
    note = root / "deploy/ansible/NOTES.md"
    note.write_text(
        "scratch: scripts/ci/absent-gate.py\n",
        encoding="utf-8",
    )
    proc = _run(root)
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert "scripts/ci/absent-gate.py" not in _pointers(root)


def test_a_vendored_tree_under_mobile_is_exempt(tmp_path):
    """The vendored/generated trees under mobile/ are EXEMPTED_PATHS: an
    upstream README names its own project's paths, not this repo's."""
    root = _tree(
        tmp_path,
        "",
        extra_files=(
            "mobile/genie_ai_mobile/flutter_appauth/README.md",
            "scripts/ci/values-schema-bools-check.py",
        ),
        top_level=("mobile",),
    )
    readme = root / "mobile/genie_ai_mobile/flutter_appauth/README.md"
    readme.write_text(
        "see scripts/ci/absent-gate.py\n",
        encoding="utf-8",
    )
    proc = _run(root)
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert "scripts/ci/absent-gate.py" not in _pointers(root)


def test_an_ellipsis_path_is_not_a_pointer(tmp_path):
    """A token carrying an explicit `...` segment is a prose ABBREVIATION
    ("mobile/.../Insecure.java" - the writer left segments out on
    purpose), not a full-path claim: not a pointer (#3410)."""
    root = _tree(
        tmp_path,
        "",
        extra_files=(
            "docs/security/triage.md",
            "scripts/ci/values-schema-bools-check.py",
        ),
        top_level=("mobile",),
    )
    note = root / "docs/security/triage.md"
    note.write_text(
        "the class sits in mobile/.../InsecureConnectionBuilder.java\n",
        encoding="utf-8",
    )
    proc = _run(root)
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert _pointers(root) == set()


def test_the_census_sidecar_is_the_scripts_own_pin():
    """The census set is read from the sidecar file next to the script:
    the twin reads the module's set, never a second copy."""
    module = _load_module()
    sidecar = SCRIPT.with_name("chart-comment-path-census.txt")
    lines = [
        line.strip()
        for line in sidecar.read_text(encoding="utf-8").splitlines()
        if line.strip() and not line.lstrip().startswith("#")
    ]
    assert module.EXPECTED_POINTERS == frozenset(lines)
    assert len(lines) > 0


def test_a_prose_file_chart_internal_token_resolves(tmp_path):
    """The chart-internal shape applies in the prose trees too: a rule
    naming `templates/services/backend.yaml` resolves against the chart
    bases (no owning chart exists for a rule file - the chart roots and
    charts/ carry it)."""
    root = _tree(
        tmp_path,
        "",
        extra_files=(
            ".claude/rules/CHARTS.md",
            "charts/genieai-umbrella/templates/services/backend.yaml",
        ),
    )
    rule = root / ".claude/rules/CHARTS.md"
    rule.write_text(
        "# the backend template: templates/services/backend.yaml\n",
        encoding="utf-8",
    )
    proc = _run(root)
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert "templates/services/backend.yaml" in _pointers(root)
