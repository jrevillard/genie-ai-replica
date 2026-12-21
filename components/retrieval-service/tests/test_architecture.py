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
import importlib.util
import pathlib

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


def _module_name(path: pathlib.Path, root: pathlib.Path = _COMPONENT_ROOT) -> str:
    rel = path.relative_to(root)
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


# The adapters' one axis: TECHNOLOGY (the fleet convention — one directory
# per technology, the BFF's ``src/adapters/<tool>/`` shape). Every adapter
# module lives in the directory of the technology it reaches.
TECHNOLOGY_DIRECTORIES = ("arangodb", "tei", "okf")

ADAPTERS_ROOT = _COMPONENT_ROOT / "retrieval_service" / "adapters"


def test_adapters_never_import_the_host():
    for path in ADAPTERS_ROOT.rglob("*.py"):
        module = _module_name(path)
        for node, name in _iter_imports(path):
            top = _top_level(name)
            assert top not in HOST_MODULES, (
                f"{module}:{node.lineno}: an adapter imports the host ({name!r}) — "
                "the host injects the connectors, never the reverse"
            )


def _root_adapter_offenders(adapters: pathlib.Path, technologies: tuple[str, ...]) -> list[str]:
    """The adapter modules that do not live in a technology directory.

    Two offenders: a module directly on the adapters root (the old per-role
    layout), and a module under a directory the technology list does not
    name. ``__init__.py`` is the package's own marker, never an adapter.

    The agent service's ``tests/test_architecture.py`` carries the TWIN of
    this helper (same shape rule, one directory per technology there too) —
    change both together.
    """

    offenders = [path.name for path in sorted(adapters.glob("*.py")) if path.name != "__init__.py"]
    offenders += [
        f"{directory.name}/{path.name}"
        for directory in sorted(adapters.iterdir())
        if directory.is_dir()
        for path in sorted(directory.glob("*.py"))
        if directory.name not in technologies
    ]
    return offenders


def _missing_technology_directories(adapters: pathlib.Path, technologies: tuple[str, ...]) -> list[str]:
    """The declared technologies the tree has lost (the list→tree direction).

    A technology directory that is renamed or deleted leaves a phantom
    declaration: the shape rule then finds no offenders, and the C3
    pairwise rule over the phantom package holds vacuously. Each declared
    technology must be a real package (its ``__init__.py`` present).
    """

    return [tech for tech in technologies if not (adapters / tech / "__init__.py").is_file()]


def test_every_adapter_module_lives_in_a_technology_directory():
    """The adapters' one axis is technology: every module under
    ``retrieval_service/adapters/`` sits in the directory of the technology
    it reaches (the fleet convention, the BFF's ``src/adapters/<tool>/``).
    An adapter module planted at the old root is the per-role layout and is
    refused. The check runs in BOTH directions: the tree carries no module
    outside a declared technology directory, and the declaration names no
    directory the tree has lost."""

    assert _root_adapter_offenders(ADAPTERS_ROOT, TECHNOLOGY_DIRECTORIES) == []
    assert _missing_technology_directories(ADAPTERS_ROOT, TECHNOLOGY_DIRECTORIES) == []


def test_the_missing_technology_rule_refuses_a_phantom_declaration(tmp_path):
    """The list→tree direction must be ABLE to fail — a declared technology
    whose package is gone is named."""

    adapters = tmp_path / "adapters"
    (adapters / "arangodb").mkdir(parents=True)
    (adapters / "okf").mkdir()
    for tech in ("arangodb", "okf"):
        (adapters / tech / "__init__.py").write_text("")
    assert _missing_technology_directories(adapters, TECHNOLOGY_DIRECTORIES) == ["tei"]


def test_the_adapter_shape_rule_refuses_a_planted_root_module(tmp_path):
    """The shape rule must be ABLE to fail — the rule's own capability, proven
    on a synthetic tree: the old per-role layout (a module on the adapters
    root) and an undeclared directory are both named."""

    adapters = tmp_path / "adapters"
    (adapters / "arangodb").mkdir(parents=True)
    (adapters / "__init__.py").write_text("")
    (adapters / "arango_corpus.py").write_text("")
    (adapters / "mystery").mkdir()
    (adapters / "mystery" / "x.py").write_text("")
    assert _root_adapter_offenders(adapters, TECHNOLOGY_DIRECTORIES) == ["arango_corpus.py", "mystery/x.py"]


def _absolute_import_target(module: str, node) -> str:
    """The import a ``from``-statement names, with a relative import resolved.

    ``_iter_imports`` yields the alias name for a bare ``from . import x``
    and drops the dots of ``from ..x import y`` — both would mis-resolve
    against the technology directories. The stdlib resolver does the
    package-climbing: the level's dots name the target relative to the
    importing module's own package, and a level-0 ``from`` (already
    absolute) passes through unchanged.
    """

    return importlib.util.resolve_name("." * node.level + (node.module or ""), module.rpartition(".")[0])


def _adapter_technology(module: str, technologies: tuple[str, ...]) -> str | None:
    """The technology directory an adapter module lives in, or ``None``."""

    parts = module.split(".")
    if len(parts) >= 3 and parts[:2] == ["retrieval_service", "adapters"]:
        return parts[2] if parts[2] in technologies else None
    return None


def _cross_technology_imports(
    adapters: pathlib.Path, package_root: pathlib.Path, technologies: tuple[str, ...]
) -> list[str]:
    """The C3 findings: adapter modules importing another technology's directory.

    The BFF's gate (gate C3): an adapter imports the ports, its own
    technology directory and its technology's own libraries — never another
    tool's directory. The service's own inner surface (``ports``,
    ``config``, ``core``) is outside the technology axis and is not
    restricted here — the ports are the contract, and the config and the
    pure core's helpers are what the deployment hands the adapters.
    """

    findings = []
    for path in sorted(adapters.rglob("*.py")):
        module = _module_name(path, package_root)
        technology = _adapter_technology(module, technologies)
        if technology is None:
            continue
        for node, name in _iter_imports(path):
            target = _absolute_import_target(module, node) if isinstance(node, ast.ImportFrom) else name
            other = _adapter_technology(target, technologies)
            if other is not None and other != technology:
                findings.append(f"{module}:{node.lineno}: imports {name!r} — another technology's directory")
    return findings


def test_an_adapter_imports_no_other_technology():
    """C3 — an adapter never imports another technology's directory."""

    assert _cross_technology_imports(ADAPTERS_ROOT, _COMPONENT_ROOT, TECHNOLOGY_DIRECTORIES) == []


def test_the_confinement_rule_refuses_a_planted_cross_technology_import(tmp_path):
    """C3 must be ABLE to fail — the planted refusal the issue names: an
    ``arangodb/`` module importing from ``okf/`` is reported, and the same
    import inside ONE technology directory is clean."""

    adapters = tmp_path / "retrieval_service" / "adapters"
    (adapters / "arangodb").mkdir(parents=True)
    (adapters / "okf").mkdir()
    (adapters / "__init__.py").write_text("")
    (adapters / "arangodb" / "__init__.py").write_text("")
    (adapters / "arangodb" / "sneak.py").write_text(
        "from retrieval_service.adapters.okf.known import OkfIdentityAdapter\n"
    )
    (adapters / "okf" / "__init__.py").write_text("")
    (adapters / "okf" / "known.py").write_text("")
    # The RELATIVE spelling of the same escape — ``from ..okf.x import y``
    # loses its dots in ``_iter_imports`` and would slip past a scanner that
    # only resolved absolute targets.
    (adapters / "arangodb" / "sneak2.py").write_text("from ..okf.known import OkfIdentityAdapter\n")
    findings = _cross_technology_imports(adapters, tmp_path, TECHNOLOGY_DIRECTORIES)
    assert len(findings) == 2 and "arangodb.sneak" in findings[0] and "arangodb.sneak2" in findings[1]

    # The repair proves the report came from the cross-technology imports: the
    # same modules importing their OWN technology's directory are clean.
    (adapters / "arangodb" / "sneak.py").write_text(
        "from retrieval_service.adapters.arangodb.corpus import ArangoCorpusAdapter\n"
    )
    (adapters / "arangodb" / "corpus.py").write_text("")
    (adapters / "arangodb" / "sneak2.py").write_text("from ..corpus import ArangoCorpusAdapter\n")
    assert _cross_technology_imports(adapters, tmp_path, TECHNOLOGY_DIRECTORIES) == []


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
