# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The component-wide AQL call-shape contract.

python-arango's ``AQL.execute`` binds its second positional parameter to
``count`` — a positional bind dict is accepted by Python, ships no
``bindVars`` at all, and is rejected server-side on the first real read.
Every adapter in the component therefore passes ``bind_vars`` by keyword,
and this file is that contract's canonical owner: an AST sweep over the
production package rejects a positional second argument to any
``.aql.execute`` call, in both shapes the component uses (the direct call
and the ``asyncio.to_thread`` form, where the bound method rides as an
argument). The per-suite module sweeps (``conftest.assert_module_aql_
fakes_faithful``) are the test-side twin: they keep every fake double
shaped like the real driver, so a call-shape regression cannot hide behind
a double that accepts it.
"""

from pathlib import Path

from conftest import assert_no_positional_aql_execute


def test_production_aql_calls_pass_bind_vars_by_keyword():
    assert_no_positional_aql_execute(Path(__file__).parent.parent / "capabilities")


def _modules_with_aql_doubles_without_self_assert(tests_dir: Path):
    """The convention-enforcement sweep: every suite module that DEFINES an
    aql double (an ``execute`` function carrying a ``bind_vars`` parameter —
    the faithful-assert's own detector shape) must also CALL
    ``assert_module_aql_fakes_faithful`` on itself. The per-suite asserts
    guard their own module only; a new suite that carries a double and
    forgets the call would be unguarded forever — this sweep is the net."""
    import ast

    offenders = []
    for py in sorted(tests_dir.glob("test_*.py")):
        if py.name == "test_aql_call_shapes.py":
            continue  # this file owns the sweeps; it defines no doubles
        tree = ast.parse(py.read_text(encoding="utf-8"))
        defines_double = any(
            isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef))
            and node.name == "execute"
            and any(a.arg == "bind_vars" for a in node.args.args)
            for node in ast.walk(tree)
        )
        if not defines_double:
            continue
        # The CALL is the contract, not the name's presence: an import (or a
        # comment, or a docstring mention) without an actual call leaves the
        # module's doubles unguarded. Read the AST.
        calls_assert = any(
            isinstance(node, ast.Call) and getattr(node.func, "id", "") == "assert_module_aql_fakes_faithful"
            for node in ast.walk(tree)
        )
        if not calls_assert:
            offenders.append(py.name)
    return offenders


def test_every_suite_with_aql_doubles_self_asserts_faithfulness(tmp_path):
    # (a) the REAL suite tree: every double-carrying module self-asserts.
    real = _modules_with_aql_doubles_without_self_assert(Path(__file__).parent)
    assert not real, (
        "suite module(s) define aql fakes but never call "
        f"assert_module_aql_fakes_faithful: {real} — the fake could drift "
        "from the real driver surface without its suite going red"
    )
    # (b) the detector's negative control: a synthetic module that defines a
    # double and skips the assert is FLAGGED (the sweep works, not vacuous).
    synthetic = tmp_path / "test_unguarded.py"
    synthetic.write_text(
        "class FakeDb:\n    def execute(self, query, count=None, bind_vars=None):\n        return []\n",
        encoding="utf-8",
    )
    flagged = _modules_with_aql_doubles_without_self_assert(synthetic.parent)
    assert "test_unguarded.py" in flagged
    # (c) the second negative control: the same module WITH the assert call
    # passes clean — the detector reads the call, not the file's existence.
    synthetic.write_text(
        "from pathlib import Path\n"
        "from conftest import assert_module_aql_fakes_faithful\n"
        "class FakeDb:\n"
        "    def execute(self, query, count=None, bind_vars=None):\n"
        "        return []\n"
        "def test_x():\n"
        "    assert_module_aql_fakes_faithful(Path(__file__))\n",
        encoding="utf-8",
    )
    assert not _modules_with_aql_doubles_without_self_assert(synthetic.parent)


def test_the_net_kills_a_substring_detector(tmp_path):
    """The mutation-history control: the detector that reads the NAME's
    presence (substring) passed a module whose only call was replaced by
    `pass` — the import kept the string alive. The AST detector must flag
    exactly that shape: import present, double defined, call gone."""
    synthetic = tmp_path / "test_import_only.py"
    synthetic.write_text(
        "from pathlib import Path\n"
        "from conftest import assert_module_aql_fakes_faithful\n"
        "class FakeDb:\n"
        "    def execute(self, query, count=None, bind_vars=None):\n"
        "        return []\n"
        "def test_x():\n"
        "    pass  # MUTATION: the self-assert call removed, the import stays\n",
        encoding="utf-8",
    )
    flagged = _modules_with_aql_doubles_without_self_assert(synthetic.parent)
    assert "test_import_only.py" in flagged
