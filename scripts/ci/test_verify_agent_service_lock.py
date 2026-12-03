#!/usr/bin/env python3
# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""Unit tests for the agent-service lock checker (main()).

The checker's contract is a set of named FAIL branches: every way a variant
lock can stop being "the base tree plus its runtime's dependency" is
reported by name, never as a bare "something is wrong". Each test drives
main() over a temp component directory that trips exactly one branch and
asserts the checker's own words for it, so a branch that stops reporting
(or reports the wrong reason) is a red test and not a silently weaker
audit — the property the retired licence gate's test file carried (#2182).
"""

import importlib.util
from pathlib import Path

import pytest

SCRIPT = Path(__file__).with_name("verify-agent-service-lock.py")


def _load_script():
    # The script's file name carries hyphens and is not importable by name.
    spec = importlib.util.spec_from_file_location("verify_agent_service_lock", SCRIPT)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


checker = _load_script()

RUNTIME_DISTRIBUTION = checker.RUNTIME_DISTRIBUTION
DEEP_DISTRIBUTION = checker.DEEP_AGENTS_DISTRIBUTION


def _write(path: Path, lines) -> Path:
    path.write_text("".join(f"{line}\n" for line in lines), encoding="utf-8")
    return path


def _component(
    tmp_path,
    *,
    base,
    variant,
    compile_input,
    extra_version="2.78.0",
    extra=True,
    deep_lock=None,
    deep_compile_input=None,
    deep_extra_version="0.7.44",
):
    """A temp component directory with the files the checker reads — the
    pydantic-ai variant's four, and the deep-agents variant's (which rides
    VALID always: the checker walks BOTH variants, so every fixture needs
    a passing deep lock; a test that breaks the deep variant passes its
    own pieces — deep_lock / deep_compile_input / deep_extra_version)."""
    service = tmp_path / "components" / "agent-service"
    service.mkdir(parents=True)
    _write(service / "requirements.txt", base)
    _write(service / "requirements-pydantic.txt", variant)
    _write(service / "requirements-pydantic.in", compile_input)
    if extra:
        _write(
            service / "pyproject.toml",
            [
                "[project.optional-dependencies]",
                f'runtime-pydantic-ai = ["{RUNTIME_DISTRIBUTION}=={extra_version}"]',
                f'runtime-deep-agents = ["{DEEP_DISTRIBUTION}=={deep_extra_version}"]',
            ],
        )
    else:
        _write(
            service / "pyproject.toml", ["[project]", 'name = "genie-ai-agent-service"']
        )
    _write(
        service / "requirements-deep-agents.txt",
        deep_lock if deep_lock is not None else _deep_tree(),
    )
    _write(
        service / "requirements-deep-agents.in",
        deep_compile_input if deep_compile_input is not None else _deep_compile_input(),
    )
    return service


def _base_tree(*overrides):
    """A small base tree, optionally overridden with (name, version) pins."""
    pins = {"anyio": "4.16.0", "httpx": "0.28.1", "pydantic": "2.14.4"}
    pins.update(dict(overrides))
    return [f"{name}=={version}" for name, version in pins.items()]


def _variant_tree(*overrides):
    """The pydantic-ai variant lock: every base pin, unchanged, plus the
    runtime's own dependency and its accounted transitive tree."""
    pins = {
        "anyio": "4.16.0",
        "httpx": "0.28.1",
        "pydantic": "2.14.4",
        RUNTIME_DISTRIBUTION: "2.78.0",
        "genai-prices": "0.2.5",
        "griffelib": "2.4.1",
        "logfire-api": "6.1.0",
        "pydantic-graph": "2.78.0",
    }
    pins.update(dict(overrides))
    return [f"{name}=={version}" for name, version in pins.items()]


def _compile_input():
    return ["-r requirements.txt", f"{RUNTIME_DISTRIBUTION}==2.78.0"]


def _deep_tree(**overrides):
    """The deep-agents variant lock: every base pin, unchanged, plus the
    harness's own dependency and its REAL accounted tree (the checker's
    own constant — a stub would disagree with the accounting and the
    incomplete-tree branch would fire on every fixture)."""
    pins = {name: "1.0.0" for name in checker.DEEP_AGENTS_KNOWN_TREE}
    pins.update(
        {
            "anyio": "4.16.0",
            "httpx": "0.28.1",
            "pydantic": "2.14.4",
            DEEP_DISTRIBUTION: "0.7.44",
        }
    )
    pins.update({k: v for k, v in overrides.items() if v is not None})
    pins = {
        k: v
        for k, v in pins.items()
        if k not in {name for name, v in overrides.items() if v is None}
    }
    return [f"{name}=={version}" for name, version in pins.items()]


def _deep_compile_input():
    return ["-r requirements.txt", f"{DEEP_DISTRIBUTION}==0.7.44"]


def _run(service, capsys):
    """Run main() once against the temp component; return (code, FAIL lines)."""
    code = checker.main(["verify-agent-service-lock.py", str(service)])
    out = capsys.readouterr().out
    problems = [
        line[len("FAIL: ") :] for line in out.splitlines() if line.startswith("FAIL: ")
    ]
    return code, problems


def _run_raw(service, capsys):
    """Run main() once and return (code, full output)."""
    code = checker.main(["verify-agent-service-lock.py", str(service)])
    return code, capsys.readouterr().out


def test_the_checker_passes_on_the_base_tree_plus_the_runtime(tmp_path, capsys):
    service = _component(
        tmp_path,
        base=_base_tree(),
        variant=_variant_tree(),
        compile_input=_compile_input(),
    )
    code, out = _run_raw(service, capsys)
    assert code == 0
    assert "the variant lock is the base tree" in out


def test_a_base_tree_that_grows_the_runtime_dependency_fails(tmp_path, capsys):
    service = _component(
        tmp_path,
        base=_base_tree((RUNTIME_DISTRIBUTION, "2.78.0")),
        variant=_variant_tree(),
        compile_input=_compile_input(),
    )
    code, problems = _run(service, capsys)
    assert code == 1
    assert any(
        RUNTIME_DISTRIBUTION in problem and "base image's weight" in problem
        for problem in problems
    )


def test_a_base_pin_that_drifts_in_the_variant_fails(tmp_path, capsys):
    service = _component(
        tmp_path,
        base=_base_tree(("pydantic", "2.14.4")),
        variant=_variant_tree(("pydantic", "2.15.0")),
        compile_input=_compile_input(),
    )
    code, problems = _run(service, capsys)
    assert code == 1
    assert any(
        "pydantic" in problem and "2.14.4" in problem and "2.15.0" in problem
        for problem in problems
    )


def test_a_base_pin_absent_from_the_variant_fails(tmp_path, capsys):
    service = _component(
        tmp_path,
        base=_base_tree() + ["only-in-base==1.0.0"],
        variant=_variant_tree(),
        compile_input=_compile_input(),
    )
    code, problems = _run(service, capsys)
    assert code == 1
    assert any(
        "only-in-base" in problem and "absent from requirements-pydantic.txt" in problem
        for problem in problems
    )


def test_a_compile_input_declaration_missing_from_the_lock_fails(tmp_path, capsys):
    service = _component(
        tmp_path,
        base=_base_tree(),
        variant=_variant_tree(),
        # The FULL pydantic-ai distribution — the lock carries the -slim
        # one: a declaration the lock does not carry trips the re-compile
        # refusal (the original shape of this pin, restored).
        compile_input=_compile_input() + ["pydantic-ai==2.78.0"],
    )
    code, problems = _run(service, capsys)
    assert code == 1
    assert any("re-compile the lock" in problem for problem in problems)


def test_two_declarations_of_the_runtime_pin_that_disagree_fail(tmp_path, capsys):
    service = _component(
        tmp_path,
        base=_base_tree(),
        variant=_variant_tree(),
        compile_input=_compile_input(),
        extra_version="2.79.0",
    )
    code, problems = _run(service, capsys)
    assert code == 1
    assert any(
        "declared twice" in problem and "2.79.0" in problem for problem in problems
    )


def test_a_missing_input_file_is_reported_not_skipped(tmp_path, capsys):
    service = _component(
        tmp_path,
        base=_base_tree(),
        variant=_variant_tree(),
        compile_input=_compile_input(),
    )
    (service / "requirements-pydantic.in").unlink()
    code, out = _run_raw(service, capsys)
    assert code == 1
    assert "is missing" in out


def test_a_compile_input_with_no_runtime_pin_fails(tmp_path, capsys):
    """Check 4's other half: a compile input that carries no
    pydantic-ai-slim pin at all is a failure naming the missing pin — the
    compile would resolve nothing for the runtime and the lock would
    silently lose it."""
    service = _component(
        tmp_path,
        base=_base_tree(),
        variant=_variant_tree(),
        compile_input=["-r requirements.txt"],
    )
    code, problems = _run(service, capsys)
    assert code == 1
    assert any(
        f"declares no {RUNTIME_DISTRIBUTION} pin" in problem for problem in problems
    )


def test_a_pyproject_without_the_extra_fails(tmp_path, capsys):
    """Check 4's fourth branch: a pyproject with no
    ``[runtime-pydantic-ai]`` extra is a failure naming the missing
    declaration — the local ``pip install -e ".[...]"`` path would have
    nothing to install."""
    service = _component(
        tmp_path,
        base=_base_tree(),
        variant=_variant_tree(),
        compile_input=_compile_input(),
        extra=False,
    )
    code, problems = _run(service, capsys)
    assert code == 1
    assert any(
        f"pyproject.toml declares no [runtime-pydantic-ai] extra pinning {RUNTIME_DISTRIBUTION}"
        in problem
        for problem in problems
    )


def test_an_unaccounted_variant_pin_fails(tmp_path, capsys):
    """Check 5: a variant pin that is neither a base pin, nor the runtime's
    declared dependency, nor one of its known transitives is a FAILURE
    naming it — a hand-added lock line must not ship in the variant image
    while the success line claims the lock is 'the base tree plus the
    runtime'."""
    service = _component(
        tmp_path,
        base=_base_tree(),
        variant=_variant_tree() + ["somepkg==1.0"],
        compile_input=_compile_input(),
    )
    code, problems = _run(service, capsys)
    assert code == 1
    assert any(
        "cannot account for" in problem and "somepkg" in problem for problem in problems
    )


def test_an_incomplete_runtime_tree_fails(tmp_path, capsys):
    """Check 5's other half: a known transitive missing from the variant
    lock is a FAILURE naming it — the lock the compile produced must still
    be the runtime's whole accounted tree."""
    service = _component(
        tmp_path,
        base=_base_tree(),
        variant=_variant_tree(),
        compile_input=_compile_input(),
    )
    lines = [
        line
        for line in (service / "requirements-pydantic.txt")
        .read_text(encoding="utf-8")
        .splitlines()
        if not line.startswith("pydantic-graph==")
    ]
    (service / "requirements-pydantic.txt").write_text(
        "\n".join(lines) + "\n", encoding="utf-8"
    )
    code, problems = _run(service, capsys)
    assert code == 1
    assert any(
        "known transitive tree is incomplete" in problem and "pydantic-graph" in problem
        for problem in problems
    )


def test_a_marker_bearing_pin_still_enters_the_compared_maps(tmp_path, capsys):
    """A pin carrying an environment marker or a trailing comment is still
    a pin: the checker reads it, compares it, and stays green when base and
    variant agree — a pin it silently dropped would be a pin checks 2 and 3
    stop covering."""
    service = _component(
        tmp_path,
        base=_base_tree()
        + [
            "httpx==0.28.1 ; python_version<'3.12'",
            "# a trailing comment line is not a pin",
        ],
        variant=_variant_tree() + ["anyio==4.16.0  # kept for the ASGI lifespan"],
        compile_input=_compile_input(),
    )
    code, problems = _run(service, capsys)
    assert code == 0
    assert not problems


def test_a_pin_the_checker_cannot_read_is_a_failure_not_a_skip(tmp_path, capsys):
    """A line that LOOKS like a pin but does not parse (a malformed
    version, an editable path with ==) must not vanish from the compared
    maps: the checker refuses loudly."""
    service = _component(
        tmp_path,
        base=_base_tree() + ["httpx=="],
        variant=_variant_tree(),
        compile_input=_compile_input(),
    )
    with pytest.raises(SystemExit) as refusal:
        checker.main(["verify-agent-service-lock.py", str(service)])
    assert "cannot compare" in str(refusal.value)


def test_a_marker_only_line_that_is_not_a_pin_is_ignored(tmp_path, capsys):
    """A comment carrying == (a sentence, not a pin) is not mistaken for a
    pin: comment lines are skipped before the parser looks at them."""
    service = _component(
        tmp_path,
        base=_base_tree() + ["# httpx==0.28.1 was pinned here once"],
        variant=_variant_tree(),
        compile_input=_compile_input(),
    )
    code, problems = _run(service, capsys)
    assert code == 0
    assert not problems


# ---------------------------------------------------------------------
# The deep-agents variant: the same invariants, the second lock
# ---------------------------------------------------------------------


def test_the_checker_walks_the_deep_agents_variant_too(tmp_path, capsys):
    """A base pin that DRIFTS inside the deep-agents lock is the same
    defect class the pydantic lock's drift is (two images of one service
    serving different code) — the checker walks the second variant and
    names it, never a silently unverified lock."""
    service = _component(
        tmp_path,
        base=_base_tree(),
        variant=_variant_tree(),
        compile_input=_compile_input(),
        deep_lock=_deep_tree(httpx="0.27.0"),
        deep_compile_input=_deep_compile_input(),
    )
    code, problems = _run(service, capsys)
    assert code == 1
    assert any(
        "httpx" in problem and "requirements-deep-agents.txt" in problem
        for problem in problems
    ), problems


def test_the_deep_agents_variant_passes_on_its_own_accounted_tree(tmp_path, capsys):
    service = _component(
        tmp_path,
        base=_base_tree(),
        variant=_variant_tree(),
        compile_input=_compile_input(),
        deep_lock=_deep_tree(),
        deep_compile_input=_deep_compile_input(),
    )
    code, out = _run_raw(service, capsys)
    assert code == 0
    assert "the variant lock is the base tree" in out
    assert "deepagents" in out


def test_a_base_tree_that_grows_the_deep_agents_harness_fails(tmp_path, capsys):
    service = _component(
        tmp_path,
        base=_base_tree((DEEP_DISTRIBUTION, "0.7.44")),
        variant=_variant_tree(),
        compile_input=_compile_input(),
        deep_lock=_deep_tree(),
        deep_compile_input=_deep_compile_input(),
    )
    code, problems = _run(service, capsys)
    assert code == 1
    assert any(
        "deepagents" in problem and "base tree" in problem for problem in problems
    ), problems


def test_the_deep_agents_pin_declarations_must_agree(tmp_path, capsys):
    service = _component(
        tmp_path,
        base=_base_tree(),
        variant=_variant_tree(),
        compile_input=_compile_input(),
        deep_lock=_deep_tree(),
        deep_compile_input=_deep_compile_input(),
        deep_extra_version="0.7.45",
    )
    code, problems = _run(service, capsys)
    assert code == 1
    assert any("0.7.44" in problem and "0.7.45" in problem for problem in problems), (
        problems
    )


def test_an_unaccounted_deep_agents_extra_fails(tmp_path, capsys):
    service = _component(
        tmp_path,
        base=_base_tree(),
        variant=_variant_tree(),
        compile_input=_compile_input(),
        deep_lock=_deep_tree(mystery_pkg="1.0.0"),
        deep_compile_input=_deep_compile_input(),
    )
    code, problems = _run(service, capsys)
    assert code == 1
    assert any("mystery-pkg" in problem for problem in problems), problems


def test_a_deep_agents_lock_missing_its_accounted_tree_fails(tmp_path, capsys):
    service = _component(
        tmp_path,
        base=_base_tree(),
        variant=_variant_tree(),
        compile_input=_compile_input(),
        deep_lock=_deep_tree(langchain=None, langgraph=None),
        deep_compile_input=_deep_compile_input(),
    )
    code, problems = _run(service, capsys)
    assert code == 1
    assert any(
        "known transitive tree is incomplete" in problem for problem in problems
    ), problems


def test_a_variant_lock_file_that_vanishes_fails_loudly(tmp_path, capsys):
    """A deleted variant lock is an UNVERIFIED variant, not a skipped one:
    the checker names the missing file and refuses — the walk never
    treats a lock it cannot read as a lock that passes."""
    service = _component(
        tmp_path,
        base=_base_tree(),
        variant=_variant_tree(),
        compile_input=_compile_input(),
    )
    import os

    os.unlink(service / "requirements-deep-agents.txt")
    code, problems = _run(service, capsys)
    assert code == 1
    assert any(
        "requirements-deep-agents.txt is missing" in problem for problem in problems
    ), problems
