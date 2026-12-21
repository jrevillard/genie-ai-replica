# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The dependency rules of the agent service.

Every module of the service belongs to one of five layers:

* HOST — ``app.py`` composes; ``tracing.py`` wires the telemetry SDK.
* CORE — decides: ``agent/``, ``preparation/`` and the contract
  modules of ``capabilities/``.
* LEAF ADAPTERS — ``capabilities/adapters/``: reach the corpus.
* CAPABILITY — ``capabilities/search_knowledge.py``: the search capability,
  which builds its own adapters today.
* MEASUREMENT — ``measurement/``: the surfaces that verify a deployment
  (the probe, the harnesses, the config-B pipeline). They reach the core
  and the host; the core never reaches them.
* PACKS — ``packs/``: the capabilities that ship OUTSIDE the kernel. A
  pack carries its own port, adapter, tool source and catalog entries,
  and imports the kernel through the seam (``agent.kernel_contracts``)
  only. The kernel never imports a pack.

Nine rules keep the layers apart:

* **C** — every module is classified. A module outside the layers would have
  no rule looking at it.
* **R1** — a core module imports no I/O library.
* **R2** — a core module imports no module of another layer, the telemetry
  facade ``tracing`` excepted.
* **R3** — the modules that import the leaf adapters are a listed set.
* **T** — the telemetry SDK is imported by ``tracing`` and by nothing else.
* **L1**, **L2** — a leaf adapter accesses only the ports it implements; the
  capability accesses only the ports. The host injects the connectors the
  capability drives (ADR agentic-009, F2), so the code that decides never
  imports the code that reaches.
* **R7**, **R8** — a kernel module imports no pack; a pack imports the
  kernel through the seam only. The extension contract is a seam, and
  the seam is enforced here: a capability plugs in through the host's
  declared row, never through an import (ADR agentic-018 T3).

Three more rules read the code's TEXT rather than its imports: **R4** (the
deciding modules carry no platform vocabulary), **R5** (the identifier guards
accept any safe token) and **R6** (the core states no platform's acceptance
rules). An import rule cannot see a claim the code makes about a platform —
a guard that encodes the database's identifier rules refuses what the database
accepts — so the claims get their own rule (ADR agentic-009).

R1 and R2 do not hold on the whole tree yet. They are written as a ratchet:
the violations found on the tree are asserted equal to a listed set
(``KNOWN_IO_VIOLATIONS``, ``KNOWN_INTERNAL_VIOLATIONS``). A violation is a
(module, import) pair, named by the file that causes it. Closing a leak removes
its pair from the tree and the test goes red until the list shrinks with it; a
new leak adds a pair and the test goes red as well. The lists change only
through a visible edit of this file.

``pytestarch`` reads imports from the syntax tree: a function-local ``import``
is seen, a dynamic ``importlib.import_module`` is not. It names an import after
the PACKAGE it comes from — ``from urllib import request`` is the import of
``urllib`` — so the rules name packages. The last test plants each violation on
a synthetic package and checks that the same helpers report it.
"""

import ast
import os
import re
import tokenize
from pathlib import Path
from typing import NamedTuple

import pytest
from pytestarch import EvaluableArchitecture, LayeredArchitecture, LayerRule, Rule, get_evaluable_architecture
from pytestarch.eval_structure.evaluable_architecture import ModuleNameFilter

SERVICE = Path(__file__).resolve().parents[1]


class Layout(NamedTuple):
    """What each layer is made of, by module name relative to the service root.

    The host is named module by module: a module that joins the host is
    declared here, so the rules see it. The measurement surfaces are named
    the same way: a script that assembles its own runtime to verify a
    deployment is not core, and the rules read it as such.
    """

    host: tuple[str, ...]
    core_packages: tuple[str, ...]
    core_modules: tuple[str, ...]
    leaf_adapters: str
    capability: str
    measurement: tuple[str, ...]
    packs: tuple[str, ...] = ()
    """The pack layer: the capabilities that ship OUTSIDE the kernel.

    A pack is a package of its own (a directory of modules), so the
    layer names PACKAGE roots here — the leaf-adapter and capability
    layers name one module each, a pack names every package root it
    ships under. The default is empty: a layout that declares no pack
    has no pack layer. The service's own layout declares one (``packs``),
    and the rule that polices it asserts its subject list is non-empty —
    a rule that inspects nothing is green by looking at nothing.
    """


SERVICE_LAYOUT = Layout(
    host=("app", "auth", "tracing", "assembly", "tool_catalog", "repo_layout", "skills_catalog", "pipeline_registry"),
    # "pipelines" — core code above the runtime port (ADR agentic-006):
    # imports agent.*; the ONE agent.* module that imports pipelines is
    # agent.orchestrator (the plan-resolution edge, sanctioned by
    # ADR-006 — the dependency direction orchestrator > pipelines >
    # agent is by design, and no agent.* module besides the
    # orchestrator may import pipelines)
    core_packages=("agent", "preparation", "pipelines"),
    core_modules=(
        "capabilities",
        "capabilities.__init__",
        "capabilities.contract",
        "capabilities.executor",
        "capabilities.citations",
        "capabilities.identifiers",
        "capabilities.retrieval",
        "capabilities.model",
        "capabilities.memory",
        "capabilities.sources",
        "capabilities.score_calibration",
    ),
    leaf_adapters="capabilities.adapters",
    capability="capabilities.search_knowledge",
    measurement=("measurement",),
    # The pack layer: the pilot pack (the redaction service) ships under
    # the packs/ root. A pack imports the kernel through the seam only,
    # and the kernel never imports a pack.
    packs=("packs",),
)

# The telemetry facade: the one module of the host the core may import, and
# the only one allowed to import the telemetry SDK.
TELEMETRY_FACADE = "tracing"
# The one core module that adapts the second external harness — the only
# importer the whitelist's harness libraries are legalized for.
DEEP_AGENTS_DRIVER = "agent.runtimes.deep_agents"
# The one core module that adapts the THIRD external harness — the only
# importer the whitelist's "pydantic_ai" is legalized for.
PYDANTIC_AI_DRIVER = "agent.runtimes.pydantic_ai"
# What the core and the adapters exchange.
PORTS = (
    "agent.lane",
    "agent.pause_store",
    "agent.run_store",
    "agent.scope",
    "capabilities.contract",
    "capabilities.identifiers",
    "capabilities.model",
    "capabilities.retrieval",
    "capabilities.memory",
    "capabilities.sources",
)
# The import names a core module never imports. The list names PACKAGES, so
# ``from urllib import request`` is caught as the import of ``urllib``.
IO_LIBRARIES = (
    "httpx",
    "requests",
    "aiohttp",
    "http",
    "urllib",
    "socket",
    "fastapi",
    "starlette",
    "uvicorn",
    "arango",
    "sqlite3",
    "redis",
    "mcp",
    "openai",
    "subprocess",
    "fcntl",
)
# The libraries of the list above that the service does not import yet. A
# library that enters the tree leaves this set; a name of IO_LIBRARIES that is
# neither imported nor declared here is a typo, and the rule that checks the
# list says so.
IO_LIBRARIES_NOT_YET_IMPORTED = (
    "aiohttp",
    "starlette",
    "uvicorn",
    "sqlite3",
    "redis",
    "openai",
    "subprocess",
    "fcntl",
)
TELEMETRY_SDK = "opentelemetry"

# The libraries a core module may import, besides the standard library's
# own shape: the modelling, the detection and the async plumbing. The I/O
# list above names the ones it may NOT import; a library in neither list is
# a leak the ratchet would not see — this whitelist is what makes the hole
# visible.
# The harness libraries: "langchain"/"langchain_core"/"deepagents" = the
# deep-agents runtime driver, "pydantic_ai" = the pydantic-ai runtime
# driver — each is the ONE core module that adapts that external harness;
# every other module stays harness-free. "pydantic_ai" names the adapter's
# message types, its deferred-tool plumbing and its Model protocol — never
# a way to reach the model itself: the model call goes through the core's
# bounded client, exactly as the reference loop's does, so the budget and
# cancellation gates keep their single home (ADR agentic-004).
CORE_ALLOWED_LIBRARIES = (
    "anyio",
    "deepagents",
    "fastapi",
    "langchain",
    "langchain_core",
    "langdetect",
    "pydantic",
    "pydantic_ai",
)

# The standard-library modules a core module imports today. The list is
# explicit: the standard library is a closed set for the pinned Python
# (3.11), and naming it is what makes a NEW import (smtplib, ftplib, a
# socket's own module) visible instead of invisible.
CORE_ALLOWED_STDLIB = (
    "__future__",
    "asyncio",
    "collections",
    "concurrent",
    "contextlib",
    "copy",
    "dataclasses",
    "enum",
    "fnmatch",
    "hashlib",
    "hmac",
    "importlib",
    "json",
    "logging",
    "math",
    "os",
    "pathlib",
    "posixpath",
    "re",
    "time",
    "typing",
    "uuid",
)

# R1 — (core module, library): the files that still import an I/O library.
KNOWN_IO_VIOLATIONS: set[tuple[str, str]] = set()
# R2 — (core module, module of another layer): the files that still reach another layer.
KNOWN_INTERNAL_VIOLATIONS: set[tuple[str, str]] = set()
# R3 — the modules that import the leaf adapters.
KNOWN_ADAPTER_IMPORTERS = {
    "assembly",  # assembly.py: the host builds the corpus adapters
    "app",  # app.py: the composition root builds the transport adapter
}

# The MEASUREMENT layer's edges, declared rather than excluded. The probe
# drives the deployment (it calls the host's assembly) and the v06 harness
# drives the transport and the model client itself: a measurement surface
# assembles its own runtime, and those edges are legal BY DECISION. Leaving
# the layer out of the checks made them legal by OMISSION — a new
# measurement import would have been invisible.
KNOWN_MEASUREMENT_EDGES = {
    ("measurement.probe", "assembly"),
    # The probe derives the scope-cache key for its own bearer: the tenant
    # is normalized through the SAME issuer home the ingress uses, so two
    # aliases of one realm are one partition there too.
    ("measurement.probe", "auth"),
    ("measurement.probe", "capabilities.adapters"),
    ("measurement.v06_harness", "capabilities.adapters"),
    ("measurement.s05_pipeline_comparison", "assembly"),
    ("measurement.s05_pipeline_comparison", "capabilities.adapters"),
    ("measurement.s05_pipeline_comparison", "repo_layout"),
    # The harness resolves a plan through the HOST's declared registry —
    # the measurement surface drives the deployment, and the registry is
    # the deployment's own declaration.
    ("measurement.s05_pipeline_comparison", "pipeline_registry"),
    # The config-B pipeline (a measurement surface) traces its own spans
    # through the telemetry facade — the same facade the core may use.
    ("measurement.noagent.pipeline", "tracing"),
}

# The adapters' one axis: TECHNOLOGY (the fleet convention — one directory per
# technology, the BFF's ``src/adapters/<tool>/`` shape). Every adapter module
# lives in the directory of the technology it reaches; the per-role layout
# (one file per satisfied port on the adapters root) is refused.
TECHNOLOGY_DIRECTORIES = (
    "arangodb",
    "okf",
    "vllm",
    "docrepo",
    "retrieval_service",
    "web_search",
    "mcp",
    "http",
    "env",
)
# The declared seam: the transport seam ``http/`` (its protocol module and the
# ``httpx`` driver) is the one technology the other adapters ride — okf, docrepo,
# vllm and web_search speak HTTP through it. Every OTHER cross-technology
# import is refused (C3, the BFF's gate: an adapter never imports another
# technology's directory).
TRANSPORT_SEAM = "http"

# R4 — the platform vocabulary the core's TEXT carries.
#
# R1–R3 and L1/L2 police the IMPORTS: a core module may hold a platform's
# NAME without importing a platform's MODULE, and the import rules stay
# green. This rule reads the core's source instead — the text is where the
# next leak hides (ADR agentic-009).
#
# The scan reads CODE, not prose: a comment or a docstring that NAMES a
# platform (to explain it, to point at it) is documentation, not a
# dependency. Only the code's own literals count.
#
# Each pattern is a platform's own vocabulary, and a finding is
# ``(module, pattern)``: the file that carries it, and the literal found.
# The patterns are REGEXES, because a leak is a SHAPE and not a spelling:
# the id-derived display value written ``replace("_", " ")`` is caught, and
# so is the same call written ``replace("_"," ")`` or with single quotes —
# a grep for one exact spelling let the others through.
PLATFORM_VOCABULARY = {
    # ArangoDB's collections (the corpus's own names).
    "arango_collection": (r"GRAPH_SOURCE", r"GRAPH_ENTITY", r"GRAPH_LINKS_TO"),
    # ArangoDB's configuration prefix.
    "arango_env": (r"ARANGO_",),
    # The document repository's own HTTP surface and its upload directory.
    "docrepo_surface": (r"/api/files", r"uploaded_files"),
    # An identifier turned into a display value — the core deriving a name
    # from a token it was handed. The FIRST argument is the separator the
    # token carries; the second is whatever display value it is turned
    # into, and the rule does not care which (a space, a dash, a title).
    "id_derived_value": (r"""replace\(\s*['"]_['"]\s*,""",),
}

# The leak set the core still carries. A fix removes one finding and shrinks
# this list in the same commit; a NEW leak adds one and turns the test red.
KNOWN_PLATFORM_VOCABULARY: set[tuple[str, str]] = set()
# EMPTY, and that is the point: F5 is closed on BOTH branches. The
# legacy branch resolves the document's own name through the document
# repository's port, and the OKF branch resolves the concept's own name
# through the OKF server's port — each branch asks the platform that
# holds the source, and neither derives a name from a token
# (ADR agentic-009). The rule that found them stays: an id turned into
# a display value is still a leak, and a NEW one turns this test red.

# The modules whose TEXT the rule reads: the core and the capability — the
# modules that DECIDE. The ports (contract, identifiers, model, sources) are
# excluded: a port names the vocabulary it expects from its connector, which
# is the port's job (ADR agentic-009, "the counterparty's vocabulary stays
# in the port").
DECIDING_LAYERS = ("core", "capability")

LAYERS = {
    "ports": PORTS,
    "leaf adapters": (SERVICE_LAYOUT.leaf_adapters,),
    "capability": (SERVICE_LAYOUT.capability,),
}


def _graph(root: Path, *, with_libraries: bool) -> EvaluableArchitecture:
    """The dependency graph of one package tree; its tests, caches and environments left out."""

    return get_evaluable_architecture(
        root,
        root,
        exclusions=(f"*{root.name}/tests*", "*__pycache__*", "*/.venv/*"),
        exclude_external_libraries=not with_libraries,
    )


def _named(root: str, module: str) -> str:
    return f"{root}.{module}"


def _imports_no_library(root: str, subject: str, library: str) -> Rule:
    """``root.subject`` does not import ``library`` nor any of its submodules."""

    return (
        Rule().modules_that().are_named([_named(root, subject)]).should_not().import_modules_that().are_named([library])
    )


def _imports_no_module(root: str, subject: str, forbidden: str) -> Rule:
    """``root.subject`` does not import ``root.forbidden`` nor any of its submodules."""

    return _imports_no_library(root, subject, _named(root, forbidden))


def _violated(rule: Rule, graph: EvaluableArchitecture) -> bool:
    """True when the rule does not hold on the graph."""

    try:
        rule.assert_applies(graph)
    except AssertionError:
        return True
    return False


def _is_module(name: str, prefix: str) -> bool:
    """True for the node of a source file under ``prefix``.

    ``pytestarch`` keeps a node for a cache or an environment directory even
    when its files are excluded; the nodes of such directories are not modules.
    """

    if not name.startswith(prefix):
        return False
    relative = name[len(prefix) :]
    return bool(relative) and not relative.startswith(".") and ".." not in relative and "__pycache__" not in relative


def _modules(graph: EvaluableArchitecture, root: str) -> list[str]:
    """The modules of the tree, relative to ``root``."""

    return sorted(name[len(root) + 1 :] for name in graph.modules if _is_module(name, root + "."))


def _leaf_modules(modules: list[str]) -> list[str]:
    """The modules that hold imports of their own.

    A package node carries none: the imports of its ``__init__.py`` sit in its
    ``__init__`` node.
    """

    return [module for module in modules if f"{module}.__init__" not in modules]


def _within(module: str, package: str) -> bool:
    return module == package or module.startswith(package + ".")


def _layer_of(module: str, layout: Layout) -> str | None:
    """The layer a module belongs to, or ``None`` when it belongs to none."""

    if module in layout.host:
        return "host"
    if any(_within(module, name) for name in layout.measurement):
        return "measurement"
    if _within(module, layout.leaf_adapters):
        return "leaf adapters"
    if module == layout.capability:
        return "capability"
    if any(_within(module, package) for package in layout.packs):
        return "packs"
    if module in layout.core_modules or any(_within(module, package) for package in layout.core_packages):
        return "core"
    return None


def _in_layers(modules: list[str], layers: tuple[str, ...], layout: Layout) -> list[str]:
    """The modules of the given layers."""

    return [module for module in modules if _layer_of(module, layout) in layers]


def _other_layers(layout: Layout) -> list[str]:
    """The roots of what a core module may not import: the host, the adapters,
    the capability, the MEASUREMENT layer — and the PACKS.

    The measurement layer is a measurement surface, not core: it reaches the
    corpus through the adapters and the core's own modules, so a core module
    importing it would make the core depend on an evidence surface (the
    probe ships in the image and reaches the adapters). The direction is
    one-way: the measurement layer may use the core, never the reverse.
    The packs are a capability OUTSIDE the kernel: a core module that
    reaches one would make the kernel depend on what ships beside it (the
    same direction R7 polices, named here so this rule's own path sees the
    layer too).
    """

    return [module for module in layout.host if module != TELEMETRY_FACADE] + [
        layout.leaf_adapters,
        layout.capability,
        layout.measurement[0],
        *layout.packs,
    ]


def _external_modules(graph: EvaluableArchitecture) -> list[str]:
    """The modules outside the service's own tree — the libraries it imports."""

    return sorted(name for name in graph.modules if name != SERVICE.name and not _is_module(name, SERVICE.name + "."))


def _present(graph: EvaluableArchitecture, library: str) -> bool:
    """True when the library is in the graph at all."""

    return any(name == library or name.startswith(library + ".") for name in graph.modules)


def _io_violations(
    root: str, subjects: list[str], graph: EvaluableArchitecture, libraries: tuple[str, ...] = IO_LIBRARIES
) -> set[tuple[str, str]]:
    """The (module, library) pairs of ``subjects`` that import a library of ``libraries``."""

    violations = set()
    for module in subjects:
        for library in libraries:
            if not _present(graph, library):
                continue  # nothing imports this library: the rule has nothing to check
            if _violated(_imports_no_library(root, module, library), graph):
                violations.add((module, library))
    return violations


def _internal_violations(
    root: str, subjects: list[str], forbidden: tuple[str, ...], graph: EvaluableArchitecture
) -> set[tuple[str, str]]:
    """The (module, forbidden module) pairs of ``subjects`` that import a module of ``forbidden``."""

    return {
        (module, other)
        for module in subjects
        for other in forbidden
        if _violated(_imports_no_module(root, module, other), graph)
    }


def _accesses_only(root: str, subject: str, allowed: list[str], layers: dict[str, tuple[str, ...]]) -> LayerRule:
    """A layer rule: ``subject`` accesses none but the ``allowed`` layers of ``layers``."""

    architecture = LayeredArchitecture()
    for name, modules in layers.items():
        architecture.layer(name).containing_modules([_named(root, module) for module in modules])
    return (
        LayerRule()
        .based_on(architecture)
        .layers_that()
        .are_named(subject)
        .should_only()
        .access_layers_that()
        .are_named(allowed)
    )


@pytest.fixture(scope="session")
def with_libraries() -> EvaluableArchitecture:
    return _graph(SERVICE, with_libraries=True)


@pytest.fixture(scope="session")
def internal() -> EvaluableArchitecture:
    return _graph(SERVICE, with_libraries=False)


def test_every_module_belongs_to_a_layer(internal: EvaluableArchitecture) -> None:
    modules = _modules(internal, SERVICE.name)
    assert "app" in modules
    assert [module for module in modules if _layer_of(module, SERVICE_LAYOUT) is None] == []


def test_the_io_library_list_covers_the_tree(with_libraries: EvaluableArchitecture) -> None:
    """Every name of the list is imported by the service or declared as not yet imported."""

    modules = _leaf_modules(_modules(with_libraries, SERVICE.name))
    imported = {
        library
        for library in IO_LIBRARIES
        if _present(with_libraries, library)
        and any(_violated(_imports_no_library(SERVICE.name, module, library), with_libraries) for module in modules)
    }
    assert imported | set(IO_LIBRARIES_NOT_YET_IMPORTED) == set(IO_LIBRARIES)
    assert not imported & set(IO_LIBRARIES_NOT_YET_IMPORTED)


def test_core_modules_import_no_io_library(with_libraries: EvaluableArchitecture) -> None:
    core = _in_layers(_leaf_modules(_modules(with_libraries, SERVICE.name)), ("core",), SERVICE_LAYOUT)
    assert _io_violations(SERVICE.name, core, with_libraries) == KNOWN_IO_VIOLATIONS


def test_the_core_imports_no_undeclared_library(with_libraries: EvaluableArchitecture) -> None:
    """Every library the core reaches is named.

    Rule R1 watches the libraries IO_LIBRARIES names; a core module that
    starts importing a library nobody listed would slip past it. This test
    closes the hole: the core's external imports are the named standard
    library modules plus the named libraries, so a new one — a third-party
    package or a standard-library module — turns this red.
    """

    core = _in_layers(_leaf_modules(_modules(with_libraries, SERVICE.name)), ("core",), SERVICE_LAYOUT)
    undeclared = set()
    for node in _external_modules(with_libraries):
        library = node.split(".")[0]
        if (
            not library
            or library == SERVICE.name  # the cache directories leave nodes behind
            or library in CORE_ALLOWED_STDLIB
            or library in CORE_ALLOWED_LIBRARIES
        ):
            continue
        undeclared |= {name for _, name in _io_violations(SERVICE.name, core, with_libraries, (library,))}
    assert undeclared == set()


def test_core_modules_import_no_other_layer(internal: EvaluableArchitecture) -> None:
    core = _in_layers(_leaf_modules(_modules(internal, SERVICE.name)), ("core",), SERVICE_LAYOUT)
    violations = _internal_violations(SERVICE.name, core, tuple(_other_layers(SERVICE_LAYOUT)), internal)
    assert violations == KNOWN_INTERNAL_VIOLATIONS


def test_only_the_listed_modules_import_the_leaf_adapters(internal: EvaluableArchitecture) -> None:
    modules = [
        module
        for module in _leaf_modules(_modules(internal, SERVICE.name))
        if not _within(module, SERVICE_LAYOUT.leaf_adapters) and _layer_of(module, SERVICE_LAYOUT) != "measurement"
    ]
    importers = {
        module
        for module in modules
        if _internal_violations(SERVICE.name, [module], (SERVICE_LAYOUT.leaf_adapters,), internal)
    }
    assert importers == KNOWN_ADAPTER_IMPORTERS


def _root_adapter_offenders(adapters: Path, technologies: tuple[str, ...]) -> list[str]:
    """The adapter modules that do not live in a technology directory.

    Two offenders: a module directly on the adapters root (the old per-role
    layout), and a module under a directory the technology list does not
    name. ``__init__.py`` is the package's own marker, never an adapter.

    The retrieval service's ``tests/test_architecture.py`` carries the TWIN
    of this helper (same shape rule, one directory per technology there
    too) — change both together.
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


def test_every_adapter_module_lives_in_a_technology_directory() -> None:
    """The adapters' one axis is technology: every module under
    ``capabilities/adapters/`` sits in the directory of the technology it
    reaches (the fleet convention, the BFF's ``src/adapters/<tool>/``). An
    adapter module planted at the old root is the per-role layout and is
    refused. The check runs in BOTH directions: the tree carries no module
    outside a declared technology directory, and the declaration names no
    directory the tree has lost."""

    adapters = SERVICE / "capabilities" / "adapters"
    assert _root_adapter_offenders(adapters, TECHNOLOGY_DIRECTORIES) == []
    assert _missing_technology_directories(adapters, TECHNOLOGY_DIRECTORIES) == []


def _missing_technology_directories(adapters: Path, technologies: tuple[str, ...]) -> list[str]:
    """The declared technologies the tree has lost (the list→tree direction).

    A technology directory that is renamed or deleted leaves a phantom
    declaration: the shape rule then finds no offenders, and the C3
    pairwise rule over the phantom package holds vacuously. Each declared
    technology must be a real package (its ``__init__.py`` present).
    """

    return [tech for tech in technologies if not (adapters / tech / "__init__.py").is_file()]


def test_the_missing_technology_rule_refuses_a_phantom_declaration(tmp_path: Path) -> None:
    """The list→tree direction must be ABLE to fail — a declared technology
    whose package is gone is named."""

    adapters = tmp_path / "adapters"
    for tech in TECHNOLOGY_DIRECTORIES:
        if tech == "vllm":
            continue  # the declared technology whose package the tree "lost"
        (adapters / tech).mkdir(parents=True)
        (adapters / tech / "__init__.py").write_text("")
    assert _missing_technology_directories(adapters, TECHNOLOGY_DIRECTORIES) == ["vllm"]


def test_the_adapter_shape_rule_refuses_a_planted_root_module(tmp_path: Path) -> None:
    """The shape rule must be ABLE to fail — the rule's own capability, proven
    on a synthetic tree: the old per-role layout (a module on the adapters
    root) and an undeclared directory are both named."""

    adapters = tmp_path / "capabilities" / "adapters"
    _plant(tmp_path, "capabilities/adapters/__init__.py", "")
    _plant(tmp_path, "capabilities/adapters/lane.py", "")
    _plant(tmp_path, "capabilities/adapters/arangodb/lane.py", "")
    _plant(tmp_path, "capabilities/adapters/mystery/x.py", "")
    assert _root_adapter_offenders(adapters, TECHNOLOGY_DIRECTORIES) == ["lane.py", "mystery/x.py"]


def test_an_adapter_imports_no_other_technology(internal: EvaluableArchitecture) -> None:
    """C3 — an adapter never imports another technology's directory.

    The BFF's gate (gate C3): an adapter imports the ports, its own
    technology directory and its technology's own libraries — never another
    tool's directory. The one declared exception is the transport seam: the
    ``http/`` directory is the seam the other adapters ride (okf, docrepo,
    vllm and web_search speak HTTP through it), so a technology may import
    the seam, and the seam imports no other technology. The rule below is
    the pairwise complement: for every technology, importing any other
    technology's directory (the seam excepted) is a violation. The ports and
    the host's own modules are outside the rule — L1 and R2 already hold
    those edges.
    """

    violations = {
        (technology, other)
        for technology in TECHNOLOGY_DIRECTORIES
        for other in TECHNOLOGY_DIRECTORIES
        if other != technology and other != TRANSPORT_SEAM
        if _violated(
            _imports_no_module(SERVICE.name, f"capabilities.adapters.{technology}", f"capabilities.adapters.{other}"),
            internal,
        )
    }
    assert violations == set()


def test_the_confinement_rule_refuses_a_planted_cross_technology_import(tmp_path: Path) -> None:
    """C3 must be ABLE to fail — the planted refusal the issue names: an
    ``arangodb/`` module importing from ``okf/`` is reported, and the same
    import inside ONE technology directory is clean."""

    package = tmp_path / "fakepkg"
    root = package.name
    _plant(package, "__init__.py", "import fakepkg.adapters.arangodb.sneak\nimport fakepkg.adapters.okf.known\n")
    _plant(package, "adapters/__init__.py", "")
    _plant(package, "adapters/arangodb/__init__.py", "")
    _plant(package, "adapters/arangodb/sneak.py", "from fakepkg.adapters.okf.known import Thing\n")
    _plant(package, "adapters/okf/__init__.py", "")
    _plant(package, "adapters/okf/known.py", "")
    graph = _graph(package, with_libraries=False)
    assert _violated(_imports_no_module(root, "adapters.arangodb", "adapters.okf"), graph)

    # The repair proves the report came from the cross-technology import: the
    # same subject importing its OWN technology's module is clean.
    _plant(package, "adapters/arangodb/sneak.py", "from fakepkg.adapters.arangodb.lane import Thing\n")
    _plant(package, "adapters/arangodb/lane.py", "")
    graph = _graph(package, with_libraries=False)
    assert not _violated(_imports_no_module(root, "adapters.arangodb", "adapters.okf"), graph)


def test_the_measurement_layers_edges_are_declared(internal: EvaluableArchitecture) -> None:
    """The measurement layer reaches the host and the adapters BY DECISION.

    The probe drives the deployment (it calls the host's assembly) and the
    v06 harness drives the transport and the model client itself: a
    measurement surface assembles its own runtime, so those edges are
    legal. They are now LISTED — the layer used to be excluded from the
    adapter check, which made the edges legal by omission and left a new
    measurement import invisible.
    """

    measurement = _in_layers(_leaf_modules(_modules(internal, SERVICE.name)), ("measurement",), SERVICE_LAYOUT)
    edges = {
        (module, other)
        for module in measurement
        for other in (*SERVICE_LAYOUT.host, SERVICE_LAYOUT.leaf_adapters)
        if _violated(_imports_no_module(SERVICE.name, module, other), internal)
    }
    assert edges == KNOWN_MEASUREMENT_EDGES


def test_the_telemetry_sdk_is_imported_by_the_tracing_module_only(with_libraries: EvaluableArchitecture) -> None:
    modules = [module for module in _modules(with_libraries, SERVICE.name) if module != TELEMETRY_FACADE]
    assert _io_violations(SERVICE.name, modules, with_libraries, (TELEMETRY_SDK,)) == set()


@pytest.mark.parametrize(
    ("harness_libraries", "driver_module"),
    [
        pytest.param(("langchain", "langchain_core", "deepagents"), DEEP_AGENTS_DRIVER, id="deep-agents"),
        pytest.param(("pydantic_ai",), PYDANTIC_AI_DRIVER, id="pydantic-ai"),
    ],
)
def test_harness_libraries_are_imported_by_their_one_driver_only(
    with_libraries: EvaluableArchitecture, harness_libraries, driver_module
) -> None:
    """The whitelist's single-importer ratchet: ``CORE_ALLOWED_LIBRARIES``
    legalizes each harness's libraries so ITS driver can exist, but the
    whitelist alone would legalize them for EVERY core module — this pin
    names the one importer per harness, so a second core module reaching
    for a harness turns red (the same shape the telemetry single-importer
    pin above carries).

    The ratchet reads STATIC imports only: a dynamic ``importlib`` use of
    a harness library is INVISIBLE to it. The seam's one dynamic lookup is
    the registry's dependency probe (``agent/runtimes/__init__.py``'s
    ``_require_dependency``), which only PROBES for what
    ``RUNTIME_DEPENDENCIES`` names (``find_spec`` — it imports nothing);
    keep any dynamic import of a harness out of the core."""
    modules = [module for module in _leaf_modules(_modules(with_libraries, SERVICE.name)) if module != driver_module]
    assert _io_violations(SERVICE.name, modules, with_libraries, harness_libraries) == set()


def _is_docstring_statement(node: ast.stmt) -> bool:
    """True when the statement IS a docstring.

    One rule, one place: a docstring is a STRING constant statement — a
    module opening on ``42`` or ``None`` has no docstring
    (``ast.get_docstring`` returns ``None`` for those).
    """

    return isinstance(node, ast.Expr) and isinstance(node.value, ast.Constant) and isinstance(node.value.value, str)


def _docstring_lines(source: str) -> set[int]:
    """The lines the module's, classes' and functions' docstrings occupy.

    A docstring is documentation: it may NAME a platform to explain it. The
    rule reads code, so the docstrings' lines are excluded from the scan.
    """

    lines: set[int] = set()
    try:
        tree = ast.parse(source)
    except SyntaxError:
        return lines
    for node in ast.walk(tree):
        if not isinstance(node, (ast.Module, ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef)):
            continue
        body = getattr(node, "body", [])
        if not body:
            continue
        first = body[0]
        if _is_docstring_statement(first):
            lines.update(range(first.value.lineno, (first.value.end_lineno or first.value.lineno) + 1))
    return lines


def _code_text(path: Path, *, keep_docstrings: bool = False) -> str:
    """The module's CODE — its source, without the comments and the docstrings.

    The scan reads the source itself, not a re-joined token stream: an
    idiom like ``replace("_", " ")`` is spelled with spaces in the file,
    and a token stream would spell it differently. ``tokenize`` finds the
    comments (blanked in place) and the AST finds the docstrings (their
    lines blanked), so the text that remains is the code.

    ``keep_docstrings`` keeps the docstrings in the text — for the rules
    that read a CLAIM the code makes about a platform, which a docstring
    states as often as a message does.
    """

    # Lenient decode: a stray byte in a module must not abort the scan
    # (the replacement characters are scanned like any other text).
    source = path.read_text(encoding="utf-8", errors="replace")
    lines = source.splitlines(keepends=True)
    docstrings = _docstring_lines(source)
    try:
        tokens = list(tokenize.generate_tokens(iter(lines).__next__))
    except (tokenize.TokenError, IndentationError):
        return source
    for token in tokens:
        if token.type != tokenize.COMMENT:
            continue
        (row, column), (end_row, end_column) = token.start, token.end
        for index in range(row - 1, end_row):
            if index >= len(lines):
                continue
            line = lines[index]
            start = column if index == row - 1 else 0
            stop = end_column if index == end_row - 1 else len(line)
            lines[index] = line[:start] + " " * max(0, stop - start) + line[stop:]
    if not keep_docstrings:
        for number in docstrings:
            if 0 < number <= len(lines):
                lines[number - 1] = "\n"
    return "".join(lines)


def _platform_vocabulary_findings() -> set[tuple[str, str]]:
    """The (module, pattern) pairs the deciding modules carry."""

    findings: set[tuple[str, str]] = set()
    deciding = _in_layers(
        _leaf_modules(_modules(_graph(SERVICE, with_libraries=False), SERVICE.name)), DECIDING_LAYERS, SERVICE_LAYOUT
    )
    deciding = [module for module in deciding if module not in PORTS]
    for module in deciding:
        path = SERVICE / Path(*module.split(".")).with_suffix(".py")
        if not path.exists():
            continue
        code = _code_text(path)
        for name, patterns in PLATFORM_VOCABULARY.items():
            for pattern in patterns:
                if re.search(pattern, code):
                    findings.add((module, name))
    return findings


def test_the_core_carries_no_platform_vocabulary() -> None:
    """R4 — the core's TEXT names no platform (ADR agentic-009).

    The import rules (R1–R3, L1, L2) police the direction of the
    dependencies; this rule polices their CONTENT. A core module may hold
    a platform's name without importing a platform's module, and the
    import rules stay green — which is how the document-id form, the
    Arango collection names and the id-derived display name reached the
    core in the first place.
    """

    assert _platform_vocabulary_findings() == KNOWN_PLATFORM_VOCABULARY


def test_the_platform_vocabulary_rule_catches_the_shapes_it_catches() -> None:
    """R4 must be ABLE to fail — the rule's own capability, proven.

    The ratchet asserts an empty finding set; that assertion alone is
    satisfied by a rule that matches nothing. This test plants one
    instance of each vocabulary and asserts the rule reports it, so the
    empty set means "the core carries none of these", not "the rule reads
    nothing".
    """

    # The rule reads CODE, not prose: a docstring that names a platform is
    # documentation, and the shape only matters where it can change a
    # behaviour.
    code = (
        "ARANGO_HOST = 'x'\n"
        "GRAPH_SOURCE = 'y'\n"
        "path = '/api/files'\n"
        "dir = 'uploaded_files'\n"
        "label = value.replace('_', ' ')\n"
        'label = value.replace("_", " ")\n'
    )
    found = {name for name, patterns in PLATFORM_VOCABULARY.items() if any(re.search(p, code) for p in patterns)}
    assert found == set(PLATFORM_VOCABULARY)


# R6 — the core states no FOREIGN system's acceptance rules.
#
# R4 reads the deciding modules' code for a platform's NAMES, from an
# explicit list: a leak is named and a new one joins the list. R6 asks the
# generic question instead — does the core state what a system it does not
# implement ACCEPTS?
#
# A claim has a SHAPE: a subject and an acceptance verb ("ArangoDB accepts",
# "the corpus database allows", "Redis-safe"), and the subject of a claim
# about the outside is a proper noun. The rule reads every acceptance
# statement in the core's text and asks whether its subject is one of the
# core's OWN concepts. The allow-list below holds the core's vocabulary and
# NEVER a platform's name: a platform joins nothing, and a platform nobody
# has used yet (Redis, S3, the database of tomorrow) is caught by the shape
# alone.
#
# A claim is not documentation: the code's behaviour changes when the
# system's rules change, so the claim is a dependency no import rule can
# see, and it is the shape of the F1 defect — a guard that encodes a
# system's rules refuses what that system accepts.
#
# The scan KEEPS the docstrings: a claim's usual hiding place is the
# docstring of the very guard that enforces it, and the next module written
# from that docstring inherits the rule.
#
# The leaf adapters are the connectors: stating the platform's rules is
# their job, so they are out of scope.
CORE_VOCABULARY = frozenset(
    {
        "Agent",
        "Answer",
        "Capability",
        "Chunk",
        "Concept",
        "Connector",
        "Context",
        "Contract",
        "Corpus",
        "Database",
        "Deployment",
        "Document",
        "Error",
        "Graph",
        "Guard",
        "Identifier",
        "Label",
        "Leg",
        "Model",
        "Operation",
        "Operator",
        "Platform",
        "Port",
        "Prompt",
        "Query",
        "Refusal",
        "Request",
        "Response",
        "Result",
        "Run",
        "Search",
        "Service",
        "Source",
        "Token",
        "Value",
    }
)

# The shape of a claim about what a system accepts: a subject and an
# acceptance verb, or a "<name>-safe" compound.
ACCEPTANCE_CLAIM = re.compile(
    r"(?<![\w'])([A-Za-z][A-Za-z0-9'\-]*(?: [A-Za-z][A-Za-z0-9'\-]*){0,2})[ ]+"
    r"(?:accepts?|allows?|permits?|supports?|requires?|rejects?)\b"
    r"|(?<![\w])([A-Za-z][A-Za-z0-9'\-]*)-safe\b"
)


# The words that open a SENTENCE and are part of no subject: a
# determiner, a pronoun, an article. They are capitalised because the
# sentence starts with them, not because they name anything — so the
# first word of a multi-word subject is exempt ONLY when it is one of
# these. A first word that is a NAME ("Redis key accepts ...") is the
# platform the claim is about, and it is the word the rule must report.
SENTENCE_OPENERS = frozenset(
    {
        "A",
        "An",
        "Any",
        "Each",
        "Every",
        "Its",
        "No",
        "One",
        "Our",
        "Some",
        "That",
        "The",
        "Their",
        "This",
    }
)


def _is_a_name(word: str) -> bool:
    """Is this word a NAME rather than an ordinary word?

    A name is capitalised (``Redis``), all-caps (``TEI``), carries an
    internal capital (``vLLM``) or is a hyphenated compound
    (``okf-server``). An ordinary English word is none of those — which is
    what keeps "the datastore accepts" out of the findings: a datastore is
    a word, a system is a name.

    A SINGLE LETTER names nothing: the subject's own token class splits
    an abbreviation ("the I/O matrix requires" → the subject's first word
    is the ``O``), and a one-letter fragment is not a platform.
    """

    if len(word) < 2:
        return False
    return (
        word[:1].isupper()
        or word.isupper()
        or any(character.isupper() for character in word[1:])
        or "-" in word
        or "." in word
    )


def _foreign_claim_subjects(text: str) -> set[str]:
    """The foreign subjects the text claims an acceptance rule about.

    A word is a foreign subject when it is a NAME and is not one of the
    core's own concepts. The first word of a multi-word subject is exempt
    ONLY when it is an ordinary determiner or pronoun: a sentence
    capitalises those for the sentence, not because they name a system
    ("The guard accepts ..."). A first word that IS a name is not
    exempt — "Redis key accepts ..." and "S3 bucket names accept ..."
    are claims about a foreign system, and exempting the first word
    unconditionally hid exactly the phrasings a platform leads with.
    """

    subjects: set[str] = set()
    for match in ACCEPTANCE_CLAIM.finditer(text):
        subject = match.group(1) or match.group(2) or ""
        words = subject.split()
        if len(words) > 1 and words[0] in SENTENCE_OPENERS:
            words = words[1:]
        for word in words:
            if word not in CORE_VOCABULARY and _is_a_name(word):
                subjects.add(word)
    return subjects


# The foreign subjects the core still claims about. A fix removes one
# finding and shrinks this list in the same commit; a NEW claim adds one and
# turns the test red.
KNOWN_FOREIGN_CLAIMS: set[tuple[str, str]] = set()


def _foreign_claim_findings() -> set[tuple[str, str]]:
    """The (module, subject) pairs that state a foreign system's rules.

    The PORTS are excluded, exactly as R4 excludes them: a port names the
    vocabulary it expects from its connector, and that is the port's job
    (ADR agentic-009 — "the counterparty's vocabulary stays in the port").
    A rule that forbade in a port what the ADR permits there was
    forbidding the ports from declaring their own contract.
    """

    findings: set[tuple[str, str]] = set()
    modules = _leaf_modules(_modules(_graph(SERVICE, with_libraries=False), SERVICE.name))
    deciding = [module for module in _in_layers(modules, DECIDING_LAYERS, SERVICE_LAYOUT) if module not in PORTS]
    for module in deciding:
        path = SERVICE / Path(*module.split(".")).with_suffix(".py")
        if not path.exists():
            continue
        text = _code_text(path, keep_docstrings=True)
        for subject in _foreign_claim_subjects(text):
            findings.add((module, subject))
    return findings


def test_the_core_states_no_foreign_acceptance_rule() -> None:
    """R6 — the core states no foreign system's acceptance rules (ADR agentic-009).

    The core's guard is a guard on a TOKEN: a safe shape and a length. What
    the corpus database accepts is the database's own rule, and the core
    that encodes it refuses the deployment's corpus leg by a rule the
    deployment never wrote — the same defect as the document-id guard (F1),
    one layer up: a refusal the operator cannot act on, on the channel that
    says the caller is not allowed.
    """

    assert _foreign_claim_findings() == KNOWN_FOREIGN_CLAIMS


def test_the_foreign_claim_rule_catches_the_phrasings_it_claims_to_catch() -> None:
    """R6 must be ABLE to fail — the rule's own capability, proven.

    The ratchet asserts an empty finding set; that assertion alone is
    satisfied by a rule that matches nothing. This test plants the
    phrasings the ADR names and asserts the rule reports each platform,
    so the empty set means "the core states no foreign rule", not "the
    rule reads nothing".

    The platform LEADING the phrase is the case a sweep that drops the
    subject's first word misses — "Redis key accepts ..." becomes
    "key accepts ..." and nothing is found. The determiner-led phrasing
    ("The okf-server accepts ...") is the case the exemption exists for:
    the determiner is dropped and the platform is reported.
    """

    caught = {
        subject
        for text in (
            "Redis key accepts only alphanumerics.",
            "S3 bucket names accept only lowercase characters.",
            "vLLM endpoint rejects an over-long prompt.",
            "TEI endpoint requires a bearer token.",
            "okf-server accepts only uuid tokens.",
            "The okf-server accepts only uuid tokens.",
        )
        for subject in _foreign_claim_subjects(text)
    }
    assert caught == {"Redis", "S3", "vLLM", "TEI", "okf-server"}

    # An ordinary word is not a platform: the rule reports NAMES.
    assert _foreign_claim_subjects("The datastore accepts only lowercase.") == set()
    assert _foreign_claim_subjects("A guard accepts any safe token.") == set()


def test_no_identifier_guard_encodes_a_platform_form() -> None:
    """R5 — a guard encodes no platform's FORM (ADR agentic-009).

    A guard's charset is the core's only knowledge of the shape an
    identifier has where it was minted. The document repository mints
    ``<timestamp>_<uuid-prefix>``; the ArangoDB ``_key`` is bare digits; a
    guard that requires either refuses every identifier of the other, and
    the refusal is an authorization failure — indistinguishable from a
    permission refusal, on every document, silently.

    The core's guard therefore accepts the GENERAL token shape and refuses
    the unsafe characters. What an identifier looks like where it was
    minted belongs to the platform that resolves it: it refuses what it
    does not know.

    The rule SWEEPS the guards the port declares: a guard added tomorrow
    with a platform's charset is caught here without anyone remembering to
    name it — the document-id leak was never one named guard's fault; it
    was a charset chosen once.

    The sweep finds the guards by their SIGNATURE, not by a name prefix:
    a prefix is a naming convention, and a guard whose name does not carry
    it (``ensure_graph_name_config``) would never be swept — the sweep
    would then report "no guard encodes a form" over a port whose second
    guard was never looked at.
    """

    from capabilities import identifiers
    from capabilities.contract import AuthorizationError, OperationName

    guards = _identifier_guards(identifiers)
    assert guards, "the identifiers port declares no guard: the sweep would prove nothing"

    general_tokens = ("a", "a-b_c", "1795706154681_2f1d1fc5", "12345", "X" * 60)
    # The characters a guard MUST refuse: the ones that would change the
    # meaning of the URL or the query the identifier is bound to. The
    # sweep measures BOTH halves — a guard that accepts everything is as
    # broken as one that refuses everything, and only the first half was
    # measured. (A slash is NOT among them: a concept id is a path slug,
    # and its own pattern admits one.)
    unsafe_tokens = ("..", "a b", "a;b", "a%b", "a\\b")
    for name, guard in guards:
        # A guard that names the operation gets it: the refusal's channel
        # is part of what the guard is. One that does not (the
        # deployment-configuration guard) is called with the value alone.
        keywords = {"operation": OperationName.READ_SOURCE} if _takes_operation(guard) else {}
        for token in general_tokens:
            assert guard(token, **keywords) == token, (
                f"{name} refused a safe token: a guard that encodes a platform's form "
                "refuses the corpus the day the platform changes it"
            )
        for token in unsafe_tokens:
            with pytest.raises((AuthorizationError, ValueError)):
                guard(token, **keywords)


def _identifier_guards(module) -> list[tuple[str, object]]:
    """The port's public guards, found by SIGNATURE.

    A guard is a public function of the port that takes an identifier and
    returns it (or refuses it): one required positional parameter, and
    nothing else that a caller must supply but the operation it names.
    The module's own helpers are excluded by their leading underscore, and
    the names it imports are excluded because they are not defined there.
    """
    import inspect

    found = []
    for name in sorted(dir(module)):
        if name.startswith("_"):
            continue
        candidate = getattr(module, name)
        if not inspect.isfunction(candidate):
            continue
        if getattr(candidate, "__module__", None) != module.__name__:
            continue
        parameters = inspect.signature(candidate).parameters
        required = [
            parameter
            for parameter in parameters.values()
            if parameter.default is inspect.Parameter.empty
            and parameter.kind in (parameter.POSITIONAL_ONLY, parameter.POSITIONAL_OR_KEYWORD)
        ]
        if len(required) != 1:
            continue
        found.append((name, candidate))
    return found


def _takes_operation(guard) -> bool:
    """True when the guard names the operation it refuses on."""

    import inspect

    return "operation" in inspect.signature(guard).parameters


# The ONE module a pack may import from the kernel: the seam, where the
# types a tool source exchanges with the kernel live. A pack that reaches
# another kernel module imports the kernel's internals — the seam is what
# keeps a pack a capability rather than a second kernel.
_PACK_ALLOWED = ("agent.kernel_contracts",)


def _modules_under(roots: tuple[str, ...], graph: EvaluableArchitecture, root: str) -> list[str]:
    """The modules under the given package roots, relative to the tree's root.

    The roots are PACKAGE names (``packs``), and the graph's nodes carry the
    tree's own root in front of them (``agent-service.packs.pii.source``):
    the modules are therefore read off the tree's root and kept when they
    sit under one of the roots. Reading them under the package root
    directly finds nothing — the graph knows no node that starts with
    ``packs.`` — and a rule with no subject is green by looking at nothing.
    """

    return [module for module in _modules(graph, root) if any(_within(module, name) for name in roots)]


def _pack_import_violations(
    root: str,
    subjects: list[str],
    graph: EvaluableArchitecture,
    allowed: tuple[str, ...],
) -> set[tuple[str, str]]:
    """The (pack module, forbidden module) pairs — a pack reaches the
    kernel through the seam only.

    The rule reads the pack's import TARGETS: what the pack reaches. A
    rule that named the kernel's PACKAGES would name the seam too (the
    seam lives inside the kernel's package), and a rule that flags the
    seam can never be satisfied. The target is the module the import
    names — the seam, the pack layer's own files, and nothing else in
    the service.
    """

    permitted = {_named(root, name) for name in allowed} | {_named(root, module) for module in subjects}
    dependencies = graph.get_dependencies(
        dependents=[ModuleNameFilter(name=_named(root, module)) for module in subjects],
        dependent_upons=[ModuleNameFilter(name=root)],
    )
    return {
        (importer.identifier, importee.identifier)
        for pairs in dependencies.values()
        for importer, importee in pairs
        if importee.identifier not in permitted
    }


def test_a_kernel_module_imports_no_pack(internal: EvaluableArchitecture) -> None:
    """R7 — a kernel module imports no pack.

    A capability plugs in through the host's declared row, never through
    an import: a kernel module that reaches a pack would make the kernel
    depend on a capability it does not own, and the pack's own seam would
    stop being the only door.
    """

    kernel = _in_layers(_modules(internal, SERVICE.name), ("core", "capability", "leaf adapters"), SERVICE_LAYOUT)
    violations = _internal_violations(SERVICE.name, kernel, SERVICE_LAYOUT.packs, internal)
    assert violations == set()


def test_a_pack_imports_the_kernel_through_the_seam_only(internal: EvaluableArchitecture) -> None:
    """R8 — a pack imports the kernel through the seam only.

    The rule reads every module the pack REACHES: the host, the core,
    the capability, the adapters, the measurement surfaces — everything
    but the seam module and the pack's own files. A pack that reaches a
    kernel module imports the kernel's internals, and the seam stops
    being the contract.
    """

    pack_modules = _modules_under(SERVICE_LAYOUT.packs, internal, SERVICE.name)
    # The rule must INSPECT the packs: an empty subject list would make
    # it green by looking at nothing.
    assert pack_modules
    assert _pack_import_violations(SERVICE.name, pack_modules, internal, _PACK_ALLOWED) == set()


def test_the_seam_imports_no_pipeline_module(internal: EvaluableArchitecture) -> None:
    """The seam sits BELOW the pipeline vocabulary that moved into it
    (#2767): it declares the types, and imports no pipeline module back
    (nor ``agent.runtime``, the edge that closed the cycle before the
    move). A reverse edge would make a pack's single seam import drag the
    kernel's internals in."""

    assert not _violated(_imports_no_module(SERVICE.name, "agent.kernel_contracts", "pipelines"), internal)
    assert not _violated(_imports_no_module(SERVICE.name, "agent.kernel_contracts", "agent.runtime"), internal)


def test_leaf_adapters_access_only_the_ports(internal: EvaluableArchitecture) -> None:
    _accesses_only(SERVICE.name, "leaf adapters", ["ports"], LAYERS).assert_applies(internal)


def test_the_capability_accesses_only_ports(internal: EvaluableArchitecture) -> None:
    """L2 — the capability reaches the corpus through the ports only.

    The capability USED to build its own connectors: it imported the Arango
    retrieval adapter, the config that carries the knobs and the two TEI
    adapters, and assembled a connector per leg. The host injects the
    connector the capability drives now (ADR agentic-009, F2), so the rule
    tightens with the fix: the capability that DECIDES never imports the
    connector that REACHES.
    """

    _accesses_only(SERVICE.name, "capability", ["ports"], LAYERS).assert_applies(internal)


def _plant(package: Path, relative: str, source: str) -> None:
    path = package / relative
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(source, encoding="utf-8")


def test_the_rules_go_red_on_a_planted_violation(tmp_path: Path) -> None:
    """Each rule is checked on a synthetic package that breaks it, then repaired."""

    package = tmp_path / "fakepkg"
    root = package.name
    layout = Layout(
        host=("app", "tracing", "assembly"),
        core_packages=("core",),
        core_modules=("contract", "model"),
        leaf_adapters="adapters",
        capability="capability",
        measurement=("measure",),
    )
    layers = {"ports": ("contract", "model"), "leaf adapters": ("adapters",), "capability": ("capability",)}
    clean = {
        "app.py": "import fakepkg.adapters.x\nimport requests\n",
        "assembly.py": '"""The host assembly."""\n',
        "tracing.py": "import opentelemetry\n",
        "contract.py": "",
        "model.py": "",
        "core/__init__.py": "",
        "core/clean.py": "import fakepkg.contract\n",
        "core/leaky.py": "import fakepkg.adapters.x\nimport httpx\n",
        "adapters/__init__.py": "",
        "adapters/x.py": "import fakepkg.contract\n",
        "capability.py": "import fakepkg.adapters.x\nimport fakepkg.contract\n",
        "measure.py": "import fakepkg.adapters.x\n",
        "wiring.py": "import socket\n",
        ".venv/lib/python3.11/site-packages/hidden.py": "import ssl\n",
    }
    for relative, source in clean.items():
        _plant(package, relative, source)

    def modules(with_libraries: bool) -> list[str]:
        return _leaf_modules(_modules(_graph(package, with_libraries=with_libraries), root))

    def core_modules() -> list[str]:
        return _in_layers(modules(True), ("core",), layout)

    # An environment directory is not part of the architecture.
    assert "ssl" not in _graph(package, with_libraries=True).modules

    # C: the module outside every layer is named, and it is gone once deleted.
    assert [module for module in modules(True) if _layer_of(module, layout) is None] == ["wiring"]
    (package / "wiring.py").unlink()

    # R1: the planted import is reported by its file; the clean module and the host are not.
    assert _io_violations(root, core_modules(), _graph(package, with_libraries=True)) == {("core.leaky", "httpx")}

    # R2: the same for a core module that reaches another layer.
    assert _internal_violations(
        root, core_modules(), tuple(_other_layers(layout)), _graph(package, with_libraries=False)
    ) == {("core.leaky", "adapters")}

    # R3: the direct importers of the adapters are the listed ones.
    def adapter_importers() -> set[str]:
        subjects = [
            module
            for module in modules(False)
            if not _within(module, "adapters") and _layer_of(module, layout) != "measurement"
        ]
        return {
            module
            for module in subjects
            if _internal_violations(root, [module], ("adapters",), _graph(package, with_libraries=False))
        }

    assert adapter_importers() == {"app", "core.leaky", "capability"}

    # T: the SDK sits in the facade; any other module importing it is reported.
    def outside_facade() -> list[str]:
        return [module for module in modules(True) if module != "tracing"]

    assert _io_violations(root, outside_facade(), _graph(package, with_libraries=True), (TELEMETRY_SDK,)) == set()
    _plant(package, "app.py", clean["app.py"] + "import opentelemetry\n")
    assert _io_violations(root, outside_facade(), _graph(package, with_libraries=True), (TELEMETRY_SDK,)) == {
        ("app", "opentelemetry")
    }

    # L1 and L2: they hold, then a cross-layer import breaks each.
    _accesses_only(root, "leaf adapters", ["ports"], layers).assert_applies(_graph(package, with_libraries=False))
    _accesses_only(root, "capability", ["ports", "leaf adapters"], layers).assert_applies(
        _graph(package, with_libraries=False)
    )
    _plant(package, "adapters/x.py", clean["adapters/x.py"] + "import fakepkg.core.clean\n")
    with pytest.raises(AssertionError):
        _accesses_only(root, "leaf adapters", ["ports"], layers).assert_applies(_graph(package, with_libraries=False))
    _plant(package, "capability.py", clean["capability.py"] + "import fakepkg.core.clean\n")
    with pytest.raises(AssertionError):
        _accesses_only(root, "capability", ["ports", "leaf adapters"], layers).assert_applies(
            _graph(package, with_libraries=False)
        )

    # The pack layer: a pack reaches the kernel through the seam, and the
    # kernel reaches no pack. Both rules are checked on the synthetic tree:
    # a clean pack, then one that imports a kernel module, then a core
    # module that imports the pack.
    _plant(package, "kernel_contracts.py", "")
    _plant(package, "packs/__init__.py", "")
    _plant(package, "packs/demo/__init__.py", "")
    _plant(package, "packs/demo/clean.py", "import fakepkg.kernel_contracts\n")
    packed_layout = layout._replace(packs=("packs",))
    packed_graph = _graph(package, with_libraries=False)
    pack_modules = _modules_under(packed_layout.packs, packed_graph, root)
    assert pack_modules
    assert _pack_import_violations(root, pack_modules, packed_graph, ("kernel_contracts",)) == set()
    # The planted violation: a pack that reaches a kernel module. The
    # graph is read again — the planted file is a NEW module, and the
    # subject list is read off that graph (a rule that kept the list it
    # had would look at nothing).
    _plant(package, "packs/demo/leaky.py", "import fakepkg.core.clean\n")
    packed_graph = _graph(package, with_libraries=False)
    pack_modules = _modules_under(packed_layout.packs, packed_graph, root)
    assert _pack_import_violations(root, pack_modules, packed_graph, ("kernel_contracts",)) == {
        ("fakepkg.packs.demo.leaky", "fakepkg.core.clean")
    }
    # And the other direction: a kernel module that reaches the pack.
    _plant(package, "core/clean.py", "import fakepkg.packs.demo.clean\n")
    packed_graph = _graph(package, with_libraries=False)
    assert _internal_violations(root, core_modules(), packed_layout.packs, packed_graph) == {("core.clean", "packs")}

    # The ratchet releases: a repaired tree reports no violation at all.
    _plant(package, "core/leaky.py", clean["core/clean.py"])
    assert _io_violations(root, core_modules(), _graph(package, with_libraries=True)) == set()
    assert (
        _internal_violations(root, core_modules(), tuple(_other_layers(layout)), _graph(package, with_libraries=False))
        == set()
    )


# The corpus split's rule: the corpus adapters are gone and stay gone.
# A planted module importing one is reported (the ratchet's shape), and
# the real tree carries none of them.
_CORPUS_ADAPTERS = ("arango_retrieval", "tei_reranking", "tei_embedding", "query_instruction", "chunks")


def test_a_planted_import_of_a_deleted_corpus_adapter_is_reported(tmp_path: Path) -> None:
    package = tmp_path / "fakepkg"
    package.mkdir()
    _plant(package, "adapters/__init__.py", "")
    for name in _CORPUS_ADAPTERS:
        _plant(package, f"adapters/{name}.py", "")
    _plant(
        package,
        "adapters/sneak.py",
        "from fakepkg.adapters.arango_retrieval import ArangoRetrievalAdapter\n",
    )
    forbidden = tuple(f"adapters.{name}" for name in _CORPUS_ADAPTERS)
    assert _internal_violations(package.name, ["adapters.sneak"], forbidden, _graph(package, with_libraries=False)) == {
        ("adapters.sneak", "adapters.arango_retrieval")
    }
    # The repair proves the report came from the import: a clean module is clean.
    _plant(package, "adapters/sneak.py", "from fakepkg.adapters import x\n")
    _plant(package, "adapters/x.py", "")
    assert (
        _internal_violations(package.name, ["adapters.sneak"], forbidden, _graph(package, with_libraries=False))
        == set()
    )


def test_the_corpus_adapters_do_not_exist() -> None:
    for name in _CORPUS_ADAPTERS:
        assert not (SERVICE / "capabilities" / "adapters" / f"{name}.py").exists(), name


_LICENCE_HEADER = (
    "# Copyright (C) 2026 International Telecommunication Union (ITU)\n# SPDX-License-Identifier: Apache-2.0\n"
)
_LICENCE_HEADER_BYTES = _LICENCE_HEADER.encode("utf-8")
# The one documented exception (``CLAUDE.md``): the package opens on its
# docstring. An exception is valid only while its PREMISE holds: the path
# exists, the file opens on a docstring, and it does not open on the
# header (a file that gained the header follows the rule and no longer
# needs the exemption). A broken premise is reported — an exemption that
# outlives its premise hides the next regression on that path.
_HEADER_EXCEPTIONS = {"pipelines/__init__.py"}


def _component_modules(root: Path) -> list[Path]:
    """The component's own modules.

    The walk PRUNES as it goes: a hidden directory at ANY depth (a
    developer's ``.venv``) and a ``__pycache__`` are not the component's
    tree — a vendored module is not a module of the component, and
    reporting it would be red locally and green in CI for a reason
    unrelated to the code. Pruning (rather than filtering the results)
    keeps the walk off those trees entirely: they hold thousands of
    files.
    """

    found: list[Path] = []
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = [name for name in dirnames if not name.startswith(".") and name != "__pycache__"]
        found.extend(Path(dirpath) / name for name in filenames if name.endswith(".py"))
    return sorted(found)


def _opens_on_header(path: Path) -> bool:
    """True when the module opens on the licence header.

    The comparison is on the OPENING BYTES: the rule is about the first
    lines, so the file is never decoded — a stray byte later in the
    source cannot make the gate crash, and the gate never has to read a
    whole module to look at its head.
    """

    with path.open("rb") as handle:
        return handle.read(len(_LICENCE_HEADER_BYTES)).startswith(_LICENCE_HEADER_BYTES)


def _opens_on_docstring(path: Path) -> bool:
    """True when the module's first statement is its docstring."""

    try:
        tree = ast.parse(path.read_text(encoding="utf-8"))
    except (SyntaxError, UnicodeDecodeError):
        # A source the gate cannot read fails the premise CLOSED: the
        # exemption is reported, never kept on a file nobody can read.
        return False
    return ast.get_docstring(tree) is not None


def _header_offenders(root: Path, exceptions: set[str]) -> tuple[list[str], list[str]]:
    """The modules that do not open on the licence header, and the
    exemptions whose premise no longer holds.

    An exemption names a file that opens on its docstring INSTEAD of the
    header. It is valid only while that is still true: a file that gained
    the header no longer needs it, a file that stopped opening on its
    docstring no longer matches it, and a path that no longer exists
    pins nothing. Each of those is reported, so the exemption cannot
    silently hide the next regression on its path.
    """

    offenders: list[str] = []
    stale: list[str] = []
    seen_exceptions: set[str] = set()
    for path in _component_modules(root):
        relative = path.relative_to(root).as_posix()
        opens_on_header = _opens_on_header(path)
        if relative in exceptions:
            seen_exceptions.add(relative)
            if opens_on_header or not _opens_on_docstring(path):
                stale.append(relative)
            continue
        if not opens_on_header:
            offenders.append(relative)
    stale.extend(sorted(exceptions - seen_exceptions))
    return offenders, sorted(stale)


def test_every_module_opens_on_the_licence_header() -> None:
    """The component's naming convention: every ``.py`` file starts with the
    ITU copyright line and the SPDX identifier (``CLAUDE.md``; the one
    exception today is ``pipelines/__init__.py``, which opens on its
    docstring). A header-position gate or a reader scanning for the licence
    misses a module whose first line is an import.
    """

    offenders, stale = _header_offenders(SERVICE, _HEADER_EXCEPTIONS)
    assert offenders == []
    assert stale == [], "an exemption whose premise no longer holds must be dropped"


@pytest.mark.parametrize(
    ("content", "expected_stale"),
    [
        # The exempt file opens on its docstring: the premise holds.
        ('"""docstring first."""\n', False),
        # It gained the header: it follows the rule and no longer needs the
        # exemption.
        (_LICENCE_HEADER + '"""docstring first."""\n', True),
        # It stopped opening on its docstring: the premise is gone (the
        # file carries neither the header nor the docstring the exception
        # is for).
        ("import os\n", True),
        # A first statement that is a constant but NOT a string is not a
        # docstring (``ast.get_docstring`` returns ``None`` for it).
        ("42\n", True),
    ],
    ids=["docstring", "gained-the-header", "no-docstring", "constant-not-a-docstring"],
)
def test_the_header_rule_reports_an_exemption_whose_premise_lapsed(
    tmp_path: Path, content: str, expected_stale: bool
) -> None:
    """The rule must be ABLE to fail — proven on a synthetic tree, so the
    empty offender set above means "every module opens on the header", not
    "the rule reads nothing". An exemption whose premise lapsed is
    reported too: it would hide the next regression on that path."""

    _plant(tmp_path, "pkg/offender.py", "import copy\n")
    _plant(tmp_path, "pkg/good.py", _LICENCE_HEADER + "x = 1\n")
    _plant(tmp_path, "pkg/exempt.py", content)

    offenders, stale = _header_offenders(tmp_path, {"pkg/exempt.py"})
    assert offenders == ["pkg/offender.py"]
    assert stale == (["pkg/exempt.py"] if expected_stale else [])


def test_the_header_rule_reports_an_exemption_it_cannot_read(tmp_path: Path) -> None:
    """A source the gate cannot read fails the premise CLOSED: the
    exemption is reported, never kept on a file nobody can read."""

    (tmp_path / "pkg").mkdir()
    (tmp_path / "pkg" / "exempt.py").write_bytes(b'"""docstring."""\nx = "\xff"\n')

    offenders, stale = _header_offenders(tmp_path, {"pkg/exempt.py"})
    assert offenders == []
    assert stale == ["pkg/exempt.py"]


def test_the_header_rule_reports_an_exemption_whose_path_vanished(tmp_path: Path) -> None:
    """The exempt path no longer exists: the pin holds nothing and would
    hide whatever lands on that path later."""

    _plant(tmp_path, "pkg/offender.py", "import copy\n")

    offenders, stale = _header_offenders(tmp_path, {"pkg/exempt.py"})
    assert offenders == ["pkg/offender.py"]
    assert stale == ["pkg/exempt.py"]


def test_the_header_rule_ignores_a_vendored_tree_at_any_depth(tmp_path: Path) -> None:
    """A hidden directory at ANY depth is not the component's tree.

    A developer's ``.venv`` under the component must not turn every
    vendored module into an offender: that is red locally and green in CI
    for a reason unrelated to the code.
    """

    _plant(tmp_path, "pkg/.venv/lib/vendored.py", "import os\n")
    _plant(tmp_path, "pkg/keep.py", _LICENCE_HEADER + "x = 1\n")

    offenders, stale = _header_offenders(tmp_path, set())
    assert offenders == []
    assert stale == []


def test_the_header_rule_ignores_a_pycache_tree(tmp_path: Path) -> None:
    """A ``__pycache__`` is not the component's tree either: the tree walk
    skips the whole directory, whatever it holds."""

    _plant(tmp_path, "pkg/__pycache__/cached.py", "import os\n")

    offenders, stale = _header_offenders(tmp_path, set())
    assert offenders == []
    assert stale == []


def test_the_header_rule_reads_the_opening_not_the_whole_module(tmp_path: Path) -> None:
    """The rule is about the OPENING: the gate compares the first bytes,
    so a stray byte later in the source can neither crash it nor make it
    report a module that opens on the header."""

    (tmp_path / "compliant.py").write_bytes(_LICENCE_HEADER.encode("utf-8") + b"x = '\xff'\n")
    (tmp_path / "offender.py").write_bytes(b"x = '\xff'\n")

    offenders, stale = _header_offenders(tmp_path, set())
    assert offenders == ["offender.py"]
    assert stale == []


def test_the_code_text_read_survives_a_stray_byte(tmp_path: Path) -> None:
    """The file's other rules read the deciding modules' source: a stray
    byte must not abort the scan (it is scanned like any other text)."""

    path = tmp_path / "stray.py"
    path.write_bytes(b"x = '\xff'\n")

    text = _code_text(path)
    assert isinstance(text, str)
    assert "�" in text, "the stray byte is scanned as a replacement character, not dropped"
