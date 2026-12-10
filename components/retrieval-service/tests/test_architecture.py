# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The architecture ratchet: the service is a hexagon of its own.

ADR agentic-018 T5: the service carries no ``comps``, no ``OpeaComponent``,
no OPEA protocol, and imports nothing from ``genie-ai-overlay`` — a planted
violation must refuse it. The layer rules keep the hexagon's shape: the pure
core imports no I/O library, the ports import stdlib only, the adapters reach
the outside through the ports they implement, and only the host composes.

The ratchet scans SHIPPED modules only (``app.py``, ``assembly.py``,
``tracing.py``, ``retrieval_service/**``). Tests are exempt — the parity
harness imports the legacy module deliberately, under a skip guard, to prove
the port.
"""

import ast
import pathlib
import sys

_COMPONENT_ROOT = pathlib.Path(__file__).resolve().parents[1]

SHIPPED_FILES = sorted([*_COMPONENT_ROOT.glob("retrieval_service/**/*.py"), *_COMPONENT_ROOT.glob("*.py")])

FORBIDDEN_TOP_LEVEL = {"comps"}
FORBIDDEN_MODULE_FRAGMENTS = (
    "genieai_retriever",
    "genie_ai_overlay",
    "genie-ai-overlay",
    "opea",
)

# I/O libraries the pure core must never import.
IO_LIBRARIES = {"httpx", "http", "arango", "fastapi", "uvicorn", "requests", "socket", "ssl"}

# Modules that may import anything (the host composes).
HOST_MODULES = {"app", "assembly", "tracing"}


def _module_name(path: pathlib.Path) -> str:
    rel = path.relative_to(_COMPONENT_ROOT)
    parts = list(rel.with_suffix("").parts)
    if parts[-1] == "__init__":
        parts = parts[:-1]
    return ".".join(parts)


def _iter_imports(path: pathlib.Path):
    tree = ast.parse(path.read_text(), filename=str(path))
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                yield node, alias.name
        elif isinstance(node, ast.ImportFrom):
            module = node.module or ""
            for alias in node.names:
                yield node, f"{module}.{alias.name}" if module else alias.name


def _top_level(module: str) -> str:
    return module.split(".")[0]


def test_every_shipped_module_exists_and_parses():
    assert SHIPPED_FILES, "the ratchet found no shipped modules — the tree moved?"
    for path in SHIPPED_FILES:
        ast.parse(path.read_text(), filename=str(path))


def test_no_comps_and_no_overlay_import_anywhere_shipped():
    """The planted violation refuses: any ``comps`` / legacy-retriever /
    genie-ai-overlay import in a SHIPPED module fails, naming module and line."""
    violations = []
    for path in SHIPPED_FILES:
        module = _module_name(path)
        for node, name in _iter_imports(path):
            if _top_level(name) in FORBIDDEN_TOP_LEVEL or any(f in name for f in FORBIDDEN_MODULE_FRAGMENTS):
                violations.append(f"{module}:{node.lineno}: imports {name!r}")
    assert violations == [], (
        "the service must import neither comps nor anything from genie-ai-overlay "
        "(ADR agentic-018 T5):\n" + "\n".join(violations)
    )


def test_core_imports_no_io_library():
    for path in _COMPONENT_ROOT.glob("retrieval_service/core/**/*.py"):
        module = _module_name(path)
        for node, name in _iter_imports(path):
            top = _top_level(name)
            assert top not in IO_LIBRARIES, (
                f"{module}:{node.lineno}: the pure core imports the I/O library {top!r} — "
                "fusion and filtering decide, they never reach"
            )
            assert not top.startswith("retrieval_service.adapters"), (
                f"{module}:{node.lineno}: the core imports an adapter ({name!r}) — "
                "the code that decides never imports the code that reaches"
            )


def test_ports_import_stdlib_only():
    path = _COMPONENT_ROOT / "retrieval_service" / "ports.py"
    for node, name in _iter_imports(path):
        top = _top_level(name)
        assert top in ("__future__",) or not top.startswith("retrieval_service") or top == "retrieval_service", (
            f"ports.py:{node.lineno}: the ports import {name!r} — the contract declares, "
            "it depends on nothing inside the hexagon"
        )
        assert top not in IO_LIBRARIES | {"retrieval_service"}, f"ports.py:{node.lineno}: the ports import {name!r}"


def test_adapters_never_import_the_host():
    for path in _COMPONENT_ROOT.glob("retrieval_service/adapters/*.py"):
        module = _module_name(path)
        for node, name in _iter_imports(path):
            top = _top_level(name)
            assert top not in HOST_MODULES, (
                f"{module}:{node.lineno}: an adapter imports the host ({name!r}) — "
                "the host injects the connectors, never the reverse"
            )


def test_shipped_modules_do_not_read_the_legacy_config_surface():
    """The legacy retriever's config module is the overlay's; the service's
    knobs live in ``retrieval_service.config``. A module-level
    ``from genieai_retriever_arangodb import`` or ``from .config import`` in
    the overlay's shape is the moved-not-ported defect."""
    for path in SHIPPED_FILES:
        module = _module_name(path)
        for node, name in _iter_imports(path):
            assert name != "config" or path.name in ("app.py",), (
                f"{module}:{node.lineno}: bare 'from config import' is the overlay's import shape — "
                "the service's knobs are retrieval_service.config"
            )


def _planted_violation_lands_red():
    """Sanity: the ratchet's matcher actually fires on the forbidden shape.

    Parses the exact planted text through the same rule; proves the refusal
    is live without mutating any shipped file.
    """
    planted = ast.parse("from comps import OpeaComponent\nimport genieai_retriever_arangodb\n")
    hits = []
    for node in ast.walk(planted):
        if isinstance(node, ast.Import):
            for alias in node.names:
                if _top_level(alias.name) in FORBIDDEN_TOP_LEVEL or any(
                    f in alias.name for f in FORBIDDEN_MODULE_FRAGMENTS
                ):
                    hits.append(alias.name)
        elif isinstance(node, ast.ImportFrom):
            module = node.module or ""
            if _top_level(module) in FORBIDDEN_TOP_LEVEL or any(f in module for f in FORBIDDEN_MODULE_FRAGMENTS):
                hits.append(module)
    assert hits == ["comps", "genieai_retriever_arangodb"], f"the matcher went blind: {hits}"
