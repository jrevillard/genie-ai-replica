# Copyright (c) 2024-2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""Contract test — the vendored graph transformer's budget is NOT ours to set.

The dataprep service runs the vendored comps graph transformer in-process, and
that transformer reads ``VLLM_TIMEOUT``. Injecting it looked like a free win —
bound the slowest phase of an ingest with no override patch — and it is not.

comps takes the value verbatim from ``os.getenv``, so an injected value arrives
as a string. httpx 0.28 does not coerce a string timeout:

    httpx.Timeout("5").connect                          -> "5"
    httpx.Client(timeout=httpx.Timeout("5")).get(...)   -> TypeError
    socket.create_connection(("host", 1), "600")        -> TypeError

``_process_batch`` swallows that. Every batch would fail graph extraction and
the document would still report "Ingested" with an empty knowledge graph —
silently, on every deployment including the default one. So ``docker-compose``
deliberately does not inject the key, and the phase keeps comps' own ``int``
600 s default, which is also the right value: it is the one phase here with no
degradation path.

This file pins that decision from both sides. In ``contract:unit`` (repo-side)
the compose assertions run for real and re-adding the key fails. The ``comps``
assertion skips there — no vendored library outside the image — and runs in the
in-image contract jobs, where it checks that the reader still exists so the debt
record's "closing this needs a patch" stays an accurate description rather than a
guess.

The file's other half is the graph call's retry ladder: the vendored
construction is scanned (in-image, where the vendored ``comps`` exists) and a
client built WITHOUT a ladder of its own is built and read (wherever the SDKs
are installed — in-image that is the pinned stack the deployment ships; a dev
venv carrying a different langchain-openai judges that venv, not the image) to
see the retry count such a client ends up with. The scan's own behaviour — the
argument forms it has to see through, or refuse to see — is pure logic and
runs in both venues.

It runs in CI via ``contract:unit``; wiring matters as much as the code here,
because ``pytest.ini`` sets ``testpaths = tests`` and a file in this directory
that no job names is a suite that never runs.
"""

from __future__ import annotations

import ast
import importlib
import inspect
import re
from pathlib import Path
from typing import NamedTuple


def _overlay_root() -> Path:
    return Path(__file__).resolve().parents[1]


def _repo_root() -> Path:
    """The repo root, or None when this suite is mounted without one.

    The in-image contract jobs copy ``contracts/`` to ``/contracts``, so
    ``parents[1]`` is ``/`` there and the compose file does not exist. The
    assertions that need it skip rather than failing, so the same file is safe
    in either venue instead of only in the one it was written for.
    """
    root = _overlay_root().parent
    return root if (root / "docker-compose.yaml").is_file() else None


def _require_repo_root():
    root = _repo_root()
    if root is None:
        import pytest

        pytest.skip("repo tree not mounted — the compose assertions run repo-side in contract:unit")
    return root


def _referenced_names(node) -> set[str]:
    """Every name an expression mentions, attribute access included.

    ``cfg.VLLM_TIMEOUT`` mentions an ATTRIBUTE, not a bare name, so a detector
    that reads only the bare names cannot see it — and two detectors that
    read the same variable have to read it the same way, or one of them
    reports a movement the other cannot see.
    """
    names = {n.id for n in ast.walk(node) if isinstance(n, ast.Name)}
    names |= {n.attr for n in ast.walk(node) if isinstance(n, ast.Attribute)}
    return names


def _carries_vllm_timeout(call: ast.Call) -> bool:
    """True if *call* passes ``VLLM_TIMEOUT`` as its request timeout.

    One predicate, two readers: the module-level check that the budget reader
    still reaches a client, and the scan that recognises the graph phase's
    construction (comps builds it with ``timeout=VLLM_TIMEOUT``, its own 600 s).
    Two copies of this rule drifted apart once already.

    ``request_timeout`` is langchain's own field name — ``timeout`` is its
    alias — so a constructor using either spelling passes the same timeout.
    A ``**`` spread of a mapping LITERAL carrying the timeout is read too:
    ``**{'timeout': VLLM_TIMEOUT}`` passes the same timeout, and calling the
    construction moved when it only changed spelling would send a maintainer
    hunting a movement that did not happen.
    """
    for kw in call.keywords:
        if kw.arg in ("timeout", "request_timeout"):
            if "VLLM_TIMEOUT" in _referenced_names(kw.value):
                return True
        elif kw.arg is None and _spread_carries_vllm_timeout(kw.value):
            return True
    return False


def _spread_carries_vllm_timeout(expr) -> bool:
    """True if a mapping-literal spread carries ``VLLM_TIMEOUT`` as its timeout."""
    if not isinstance(expr, ast.Dict):
        return False
    for key, value in zip(expr.keys, expr.values, strict=True):
        if isinstance(key, ast.Constant) and key.value in ("timeout", "request_timeout"):
            if "VLLM_TIMEOUT" in _referenced_names(value):
                return True
        elif key is None and _spread_carries_vllm_timeout(value):
            return True
    return False


def _vllm_timeout_is_a_client_timeout(module) -> bool:
    """True if ``VLLM_TIMEOUT`` reaches a client's ``timeout=``/``request_timeout=``.

    Parsed rather than substring-matched so a mention in a docstring or a
    comment cannot satisfy it — that mistake would read as "the budget applies"
    when the variable is read and then dropped.
    """
    tree = ast.parse(inspect.getsource(module))
    return any(_carries_vllm_timeout(n) for n in ast.walk(tree) if isinstance(n, ast.Call))


def _bindings_of(source: str, name: str) -> list[tuple[type, ast.expr | None]]:
    """Every binding of *name* in *source*: (node class, value) per occurrence.

    Every shape that can change the effective value, not only ``X = ...``:
    a plain or annotated assignment (``X = v`` / ``X: t = v``, the latter with
    ``None`` for a value-less annotation), an augmented one (``X *= 1.5``), a
    loop target, a ``with ... as X``, a walrus, and an unpacking target
    (``A, X = ...``) all rebind the name, and a scan that collects only
    ``ast.Assign`` certifies the first literal while the module runs at another
    value. Nested scopes are walked too: a binding under a module-level
    ``if``/``try`` is still executed at import.
    """
    found: list[tuple[type, ast.expr | None]] = []
    for node in ast.walk(ast.parse(source)):
        if isinstance(node, ast.Assign):
            targets, value = node.targets, node.value
        elif isinstance(node, (ast.AnnAssign, ast.AugAssign, ast.NamedExpr)):
            targets, value = [node.target], node.value
        elif isinstance(node, (ast.For, ast.AsyncFor)):
            targets, value = [node.target], None
        elif isinstance(node, ast.withitem):
            targets, value = [node.optional_vars] if node.optional_vars is not None else [], None
        else:
            continue
        if name in _target_names(targets):
            found.append((type(node), value))
    return found


def _only_binding(source: str, name: str):
    """The value of *name*'s single plain ``X = <value>`` binding, or a marker.

    Exactly one binding of any shape must exist, and it must be a plain
    ``ast.Assign``: the effective value is the LAST executed binding, and a
    source scan cannot order conditional ones, so anything else is reported
    rather than certified.
    """
    bindings = _bindings_of(source, name)
    if len(bindings) != 1:
        shapes = ", ".join(node_class.__name__ for node_class, _ in bindings) or "none"
        return f"<{len(bindings)} binding(s) of {name} ({shapes}), expected exactly one plain assignment>"
    node_class, value = bindings[0]
    if node_class is not ast.Assign:
        # Only a non-Assign shape can carry no value (a value-less annotation),
        # so this one refusal covers both: the class is the whole test.
        shape = ast.unparse(value) if value else "no value"
        return f"<{name} bound by {node_class.__name__} ({shape}), not a plain assignment>"
    return value


def _vendored_vllm_timeout_default(source: str):
    """The literal default comps' ``VLLM_TIMEOUT`` binding carries, or a marker.

    The SECOND ``os.getenv`` argument, read out of the assignment AST: the value
    the graph phase runs at when the deployment sets nothing, and the number the
    worst-case derivation in ``genieai_dataprep_arangodb`` mirrors as
    ``_GRAPH_CALL_ATTEMPT_SECONDS``. A non-literal default (a name, an
    expression), a value-less annotation, or ANY other binding shape comes
    back as an ``<unreadable ...>`` marker, and the assertion consuming this
    FAILS on a marker: the derivation can only be tied to a number the source
    states.

    More than one binding is a marker too, not the first one: the effective
    value is the LAST executed, and a source scan cannot order conditional
    re-bindings.
    """
    value = _only_binding(source, "VLLM_TIMEOUT")
    if not isinstance(value, ast.expr):
        return value
    if (
        isinstance(value, ast.Call)
        and _callee_names(value.func) & {"getenv"}
        and len(value.args) == 2
        and isinstance(value.args[0], ast.Constant)
        and value.args[0].value == "VLLM_TIMEOUT"
    ):
        return _literal_value(value.args[1])
    return f"<unreadable assignment: {ast.unparse(value)}>"


def _overlay_graph_call_attempt_seconds(source: str):
    """The literal ``_GRAPH_CALL_ATTEMPT_SECONDS`` the dataprep entry point assigns.

    Parsed, not regex-matched: a prefix pattern certifies a mirror that does not
    exist when the assignment's leading literal is only part of an expression
    (``600.0 * 1.5`` captures 600.0 while the derivation runs at 900 s), and it
    can read a line quoted inside a docstring above the real assignment. A
    non-literal value, or any binding shape but one plain assignment, comes back
    as an ``<unreadable ...>`` marker (see ``_only_binding``).
    """
    value = _only_binding(source, "_GRAPH_CALL_ATTEMPT_SECONDS")
    if not isinstance(value, ast.expr):
        return value
    return _literal_value(value)


def test_the_vendored_graph_transformer_reads_vllm_timeout(comps):
    """The reader still exists, so the debt record's "needs a patch" is accurate.

    Not a claim that the phase CAN be bounded by env var — it cannot, because
    comps takes the value verbatim from ``os.getenv`` and httpx 0.28 rejects a
    string timeout (the module docstring, and
    ``test_compose_does_not_inject_vllm_timeout_into_the_dataprep_service``).
    What this pins is the other half of that statement: that the variable and
    its binding survive in the vendored source, so "closing this needs a patch
    to comps" describes a real change rather than a variable an OPEA bump has
    since renamed away — which would make OVERRIDES.yaml's prescription stale.

    It also pins the VALUE the binding defaults to against the derivation that
    mirrors it (#2778): the graph phase's worst case is
    ``(1 + DEFAULT_MAX_RETRIES) x VLLM_TIMEOUT`` with the default read from the
    vendored assignment — a comps bump that changes the literal leaves every
    other pin here green (``hasattr``, the timeout binding, the retry count)
    while one dead graph call costs the NEW default x the ladder against a
    ceiling derived for the old number. So the literal default is compared with
    ``_GRAPH_CALL_ATTEMPT_SECONDS`` in the dataprep entry point, read the same
    way the composed-ladder test reads ``_GRAPH_CALL_RETRIES``.
    """
    module = importlib.import_module("comps.dataprep.src.integrations.arangodb")
    assert hasattr(module, "VLLM_TIMEOUT"), (
        "the vendored comps dataprep no longer defines VLLM_TIMEOUT — OVERRIDES.yaml records "
        "that closing this entry requires a patch to the vendored source, and such a patch "
        "would have nothing to bind if the variable is gone"
    )
    assert _vllm_timeout_is_a_client_timeout(module), (
        "VLLM_TIMEOUT exists in the vendored dataprep but is no longer passed to any client's "
        "timeout= — defining it is not the same as honouring it, and the binding is what makes "
        "OVERRIDES.yaml's 'patch comps to coerce the env string' a route rather than a guess"
    )
    default = _vendored_vllm_timeout_default(inspect.getsource(module))
    assert isinstance(default, (int, float)), (
        f"the vendored VLLM_TIMEOUT default is no longer a literal number ({default}) — the "
        "graph phase's worst-case derivation mirrors the hardcoded per-attempt seconds "
        "(_GRAPH_CALL_ATTEMPT_SECONDS in genieai_dataprep_arangodb.py), and a default the "
        "source does not state as a number cannot be tied to it: read what the assignment "
        "now resolves to and re-derive the derivation against it"
    )
    source = _overlay_dataprep_source()
    mirrored = _overlay_graph_call_attempt_seconds(source) if source else "<not mounted>"
    assert isinstance(mirrored, (int, float)), (
        "the dataprep entry point is not readable in this venue, or its "
        f"_GRAPH_CALL_ATTEMPT_SECONDS is not one literal assignment ({mirrored}) — the vendored "
        "default can be read but not compared with the derivation that mirrors it, which is the "
        "comparison that catches the ceiling drifting away from what comps actually runs at"
    )
    assert float(default) == float(mirrored), (
        f"comps' VLLM_TIMEOUT default moved to {default} s but the graph phase's worst-case "
        f"derivation still mirrors {mirrored} s per attempt (_GRAPH_CALL_ATTEMPT_SECONDS "
        "in genieai_dataprep_arangodb.py) — every other pin stays green while one dead graph call "
        f"costs (1 + 2) x {default} s against a ceiling derived for the old number, and the "
        "derived DATAPREP_GRAPH_PHASE_TIMEOUT_SECONDS budget rides on that ceiling: re-derive "
        "the attempt seconds and everything derived from them together"
    )


def _callee_names(node) -> set[str]:
    """The name a callee expression resolves to: a bare Name or an Attribute's attr.

    Not every name anywhere in the expression: ``ChatOpenAI(...).with_config()``
    is a call on a client, not a construction, and matching it would read the
    method's arguments as constructor arguments.
    """
    if isinstance(node, ast.Name):
        return {node.id}
    if isinstance(node, ast.Attribute):
        return {node.attr}
    return set()


def _target_names(targets) -> list[str]:
    """Every name a binding target binds, through tuple unpacking."""
    names: list[str] = []
    for target in targets:
        if isinstance(target, ast.Name):
            names.append(target.id)
        elif isinstance(target, ast.Attribute):
            names.append(target.attr)
        elif isinstance(target, (ast.Tuple, ast.List)):
            names.extend(_target_names(target.elts))
    return names


def _binding_checks(targets, value) -> list[tuple[str, ast.expr]]:
    """(name, source) pairs a binding offers to the alias follower.

    A tuple unpack pairs element with element — ``A, B = ChatOpenAI, object``
    binds only A to the constructor — and any other shape binds every name to
    the whole value.
    """
    if (
        isinstance(value, (ast.Tuple, ast.List))
        and len(targets) == 1
        and isinstance(targets[0], (ast.Tuple, ast.List))
        and len(targets[0].elts) == len(value.elts)
    ):
        checks: list[tuple[str, ast.expr]] = []
        for element, source in zip(targets[0].elts, value.elts, strict=False):
            if isinstance(element, ast.Name):
                checks.append((element.id, source))
            elif isinstance(element, ast.Attribute):
                checks.append((element.attr, source))
        return checks
    return [(name, value) for name in _target_names(targets)]


def _exotic_alias_bindings(tree: ast.Module, aliases: set[str]) -> list[str]:
    """Markers for binding shapes the alias follower cannot turn into names.

    A parameter default on a ``def``, an ``async def`` or a ``lambda``
    (``def build(cls=ChatOpenAI): ...``, ``f = lambda cls=ChatOpenAI: ...``), a
    walrus, a ``for`` target, a subscript container and a container literal
    (``FACTORY = [ChatOpenAI]``) all bind the constructor under a name this
    scan cannot follow — but a construction through such a binding is exactly
    the movement the guard exists to catch, so each shape is reported instead
    of silently certified.
    """
    markers: list[str] = []
    for node in ast.walk(tree):
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda)):
            defaults = list(node.args.defaults) + [d for d in node.args.kw_defaults if d is not None]
            if any(_callee_names(default) & aliases for default in defaults):
                if isinstance(node, ast.Lambda):
                    markers.append("lambda: a parameter default binds the constructor")
                else:
                    prefix = "async " if isinstance(node, ast.AsyncFunctionDef) else ""
                    markers.append(f"{prefix}def {node.name}(...): a parameter default binds the constructor")
        elif isinstance(node, ast.NamedExpr) and (_referenced_names(node.value) & aliases):
            markers.append(f"{ast.unparse(node.target)} := ... binds the constructor")
        elif isinstance(node, (ast.For, ast.AsyncFor)) and (_referenced_names(node.iter) & aliases):
            prefix = "async " if isinstance(node, ast.AsyncFor) else ""
            markers.append(f"{prefix}for ... in {ast.unparse(node.iter)}: binds the constructor")
        elif isinstance(node, (ast.Assign, ast.AnnAssign)):
            targets = node.targets if isinstance(node, ast.Assign) else [node.target]
            value = node.value
            if value is not None and _referenced_names(value) & aliases:
                # The binding reports unless the follower RESOLVES it: a
                # value that IS an alias callee under Name/Attribute targets
                # (``LLM = ChatOpenAI``) becomes an alias upstream, and a
                # tuple unpack the follower pairs element-with-element is
                # resolved the same way. Everything else that mentions the
                # constructor — a container literal (``FACTORY =
                # [ChatOpenAI]``, derived spellings included: ``[ChatOpenAI]
                # * 3``), an unreadable call (``X = build(ChatOpenAI)``), a
                # subscript or attribute target, a chained assignment once
                # per target — is a binding the scan cannot turn into a
                # name, so it is reported.
                paired_unpack = (
                    isinstance(value, (ast.Tuple, ast.List))
                    and len(targets) == 1
                    and isinstance(targets[0], (ast.Tuple, ast.List))
                    and len(targets[0].elts) == len(value.elts)
                )
                # The callee a construction value resolves to lives INSIDE
                # the Call node — ``llm = ChatOpenAI(...)`` resolves through
                # ``value.func`` — which is why the plain ``_callee_names``
                # of a Call reads empty.
                value_callee = value.func if isinstance(value, ast.Call) else value
                # A Call value is covered by a more specific report at the
                # call level — a construction the walk reads (``llm =
                # ChatOpenAI(...)``) or one that PASSES the constructor
                # (``make_llm = functools.partial(ChatOpenAI, ...)``); the
                # binding marker would only duplicate those. A Lambda value
                # whose parameter DEFAULTS mention the constructor is
                # covered by the parameter-default arm; a lambda carrying
                # the constructor only in its BODY (``f = lambda:
                # ChatOpenAI``) is NOT — it reports here.
                covered_elsewhere = isinstance(value, ast.Call) or (
                    isinstance(value, ast.Lambda)
                    and any(
                        _callee_names(default) & aliases
                        for default in list(value.args.defaults) + [d for d in value.args.kw_defaults if d is not None]
                    )
                )
                # Each target resolves INDEPENDENTLY, mirroring the
                # follower: in ``LLM = CACHE[0] = ChatOpenAI`` the name LLM
                # resolves and stays clean while CACHE[0] — a target the
                # follower can never turn into a name — reports.
                for target in targets:
                    if not isinstance(target, (ast.Name, ast.Attribute, ast.Subscript)):
                        continue
                    resolves = (
                        not paired_unpack
                        and isinstance(target, (ast.Name, ast.Attribute))
                        and bool(_callee_names(value_callee) & aliases)
                    )
                    if resolves or covered_elsewhere:
                        continue
                    markers.append(f"{ast.unparse(target)} = ... binds the constructor")
    return markers


def _chatopenai_aliases(tree: ast.Module) -> tuple[set[str], list[str]]:
    """Local names bound to langchain-openai's ``ChatOpenAI``, renames included.

    A scan that recognises only the literal name is defeated by a rename:
    ``from langchain_openai import ChatOpenAI as _C`` makes every construction
    invisible to it, and a guard that a rename can switch off is not a guard.
    The import map is the fix, and it is cheap. A name bound to an alias
    (``LLM = ChatOpenAI``, ``self.factory = ChatOpenAI``, a tuple unpack that
    pairs an element with it) or a subclass of one
    (``class MyChat(ChatOpenAI)``) builds the same client under another name,
    so it is followed too.

    Returns ``(aliases, opaque)``: the names, and the markers for a SUBCLASS
    that carries its own retry state — a class-level ``max_retries`` default
    or a custom ``__init__``. A clean subclass is followed like any other
    alias. The bindings the follower cannot turn into names are collected
    separately, by ``_exotic_alias_bindings``, and extended onto the scan's
    opaque list in ``_chatopenai_retry_ladder`` — they do NOT flow through
    this return.
    """
    aliases = {"ChatOpenAI"}
    opaque: list[str] = []
    for node in ast.walk(tree):
        if not isinstance(node, ast.ImportFrom):
            continue
        module = node.module or ""
        if module != "langchain_openai" and not module.startswith("langchain_openai."):
            continue
        for alias in node.names:
            if alias.name == "ChatOpenAI":
                aliases.add(alias.asname or alias.name)
    changed = True
    while changed:
        changed = False
        for node in ast.walk(tree):
            if isinstance(node, ast.ClassDef):
                if any(_callee_names(base) & aliases for base in node.bases):
                    if _subclass_carries_retry_state(node):
                        marker = f"{node.name}: a ChatOpenAI subclass carrying its own retry state"
                        if marker not in opaque:
                            opaque.append(marker)
                    if node.name not in aliases:
                        aliases.add(node.name)
                        changed = True
                continue
            checks: list[tuple[str, ast.expr]] = []
            if isinstance(node, ast.Assign):
                checks = _binding_checks(node.targets, node.value)
            elif isinstance(node, ast.AnnAssign) and node.value is not None:
                checks = _binding_checks([node.target], node.value)
            for name, source in checks:
                if name not in aliases and _callee_names(source) & aliases:
                    aliases.add(name)
                    changed = True
    return aliases, opaque


def _subclass_carries_retry_state(node: ast.ClassDef) -> bool:
    """True if a ChatOpenAI subclass sets a retry-relevant field or an ``__init__``.

    A class-level default (``max_retries: int = 5``) or a constructor that
    nudges the kwargs gives every construction through that subclass a ladder
    the call site never mentions.
    """
    for stmt in ast.walk(node):
        if isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef)) and stmt.name == "__init__":
            return True
        if isinstance(stmt, ast.Assign):
            targets: list = list(stmt.targets)
        elif isinstance(stmt, ast.AnnAssign):
            targets = [stmt.target]
        else:
            continue
        for target in targets:
            name = target.id if isinstance(target, ast.Name) else getattr(target, "attr", None)
            if name in _RETRY_FIELD_NAMES:
                return True
    return False


def _literal_value(node) -> object:
    """The value of *node*, or a marker when it is not a literal."""
    try:
        return ast.literal_eval(node)
    except (ValueError, TypeError):
        return f"<non-literal: {ast.unparse(node)}>"


def _mapping_retry_values(expr, label: str) -> tuple[list, list]:
    """(ladder values, opaque markers) for a mapping *expr* passed as *label*.

    A mapping LITERAL is read, and its keys are dispatched the same way a
    constructor's named keywords are: a ``max_retries`` key is the ladder, a
    prebuilt-client key brings a ladder of its own, and a nested ``model_kwargs``
    key is read one level down — langchain lifts field names out of
    ``model_kwargs``, including the prebuilt-client ones (verified against
    langchain-openai 0.3.23). Anything else is reported under *label*: the
    mapping it points at can be rebound in a nested scope, shadowed by a
    parameter, mutated in place (``K.update(...)``, ``K['max_retries'] = 5``),
    merged (``K |= {...}``) or built at runtime, and no scan of the source
    rules those out — resolving the declaration would certify a ladder the
    module may never pass.
    """
    if isinstance(expr, ast.Dict):
        values: list = []
        opaque: list = []
        for key, value in zip(expr.keys, expr.values, strict=True):
            if key is None:
                # A further spread inside the mapping — the same question, one level down.
                inner_values, inner_opaque = _mapping_retry_values(value, label)
                values.extend(inner_values)
                opaque.extend(inner_opaque)
            elif isinstance(key, ast.Constant) and isinstance(key.value, str):
                if key.value == "max_retries":
                    ladder = _literal_value(value)
                    if ladder is not None:
                        values.append(ladder)
                elif key.value in _PREBUILT_CLIENT_KWARGS:
                    if not _is_none_literal(value):
                        opaque.append(f"{label}{key.value}={ast.unparse(value)}")
                elif key.value in _MAPPING_KWARGS:
                    inner_values, inner_opaque = _mapping_retry_values(value, f"{label}{key.value}=")
                    values.extend(inner_values)
                    opaque.extend(inner_opaque)
            else:
                # A key the scan cannot read (``{K: 5}``) might BE ``max_retries``.
                opaque.append(f"{label}{{{ast.unparse(key)}: ...}}")
        return values, opaque
    return [], [f"{label}{ast.unparse(expr)}"]


# Constructor kwargs that carry a retry ladder the scan cannot read from the
# call: a prebuilt client brings its own, and langchain lifts ``max_retries``
# out of ``model_kwargs`` into the client it builds (verified against
# langchain-openai 0.3.23: ``model_kwargs={'max_retries': 5}`` ends on a
# client with ``max_retries == 5``). Passing ``None`` for a PREBUILT client is
# the default — langchain builds its client and the SDK default applies. It is
# not the default for ``model_kwargs``: `ChatOpenAI(model_kwargs=None)` raises
# TypeError during construction, so it is not certified here.
_PREBUILT_CLIENT_KWARGS = ("client", "root_client", "async_client", "root_async_client")
_MAPPING_KWARGS = ("model_kwargs",)
# Runnable methods that wrap a client in an application-level retry ladder on
# top of the SDK's own — langchain composes them, so the phase's true worst
# case is the product of the two.
_RETRY_WRAPPER_METHODS = {"with_retry", "with_fallbacks"}
# Runnable methods that only re-wrap the call — documented clean above, and
# excluded from the unfollowed-construction reader so a method call on a
# client instance (``llm.bind(...)`` — the instance is not an alias) does not
# read as a construction the scan does not follow. An Attribute callee only:
# a bare module function named ``bind`` still reports.
_CLEAN_REWRAP_METHODS = {"bind", "with_config"}
# Fields a ChatOpenAI subclass can set that give its constructions a ladder
# the call site never mentions.
_RETRY_FIELD_NAMES = ("max_retries", "model_kwargs") + _PREBUILT_CLIENT_KWARGS
# The marker for a construction through a name the scan does not follow
# (#2798): the callee is not a recognised alias — a subclass imported from a
# sibling vendored module is the live case — and the call carries an
# unreadable retry kwarg or spread. The wording claims no ladder it has not
# read: a spread's contents are unknown, so the marker names a form that CAN
# carry one, not one that does — and "calls", not "builds": the widened arm
# fires on receivers it cannot attribute (``Document(**meta)``), which may
# not construct anything. A template shared by the scan and the table below
# so the two cannot drift.
UNFOLLOWED_CONSTRUCTION = (
    "{callee}(...) calls through a name this scan does not follow, in a form that can carry a retry kwarg"
)


class _RetryLadder(NamedTuple):
    """What a scan of the ChatOpenAI constructions in a source found.

    ``values`` and ``opaque`` cover EVERY construction in the source, not only
    the graph phase's: any ladder in the file is a movement the derivation
    mirrors, and a ladder on the other branch is still a ladder someone has
    to look at. ``graph_constructions`` is how many of the constructions are
    the GRAPH phase's — the one built with comps' ``timeout=VLLM_TIMEOUT``,
    whose 600 s attempt and retry ladder the worst-case derivation mirrors.
    The module may hold other constructions (the OpenAI branch holds one), so
    the graph one is counted on its own: a refactor that moves THAT
    construction out leaves the others in place, and a count of the whole
    module would miss it.
    """

    values: list
    opaque: list
    graph_constructions: int


def _is_none_literal(node) -> bool:
    """True for a literal ``None`` and nothing else."""
    return isinstance(node, ast.Constant) and node.value is None


def _spread_hides_retry(value) -> bool:
    """True if a ``**`` spread can hide a retry kwarg from this scan.

    A DICT LITERAL is read like the followed path reads one: a spread whose
    every key is a literal string outside the retry vocabulary carries
    nothing the scan could miss, so it stays clean; a spread carrying a
    retry-relevant key — or one the scan cannot read at all (a name, a
    call, a non-literal key, a nested spread) — hides.
    """
    if not isinstance(value, ast.Dict):
        return True
    return any(
        not (isinstance(key, ast.Constant) and isinstance(key.value, str)) or key.value in _RETRY_FIELD_NAMES
        for key in value.keys
    )


def _carries_unreadable_retry_kwargs(keywords) -> bool:
    """True if *keywords* hold a ladder the unfollowed-construction reader cannot read.

    One named keyword from the retry vocabulary — a ``None`` prebuilt client
    is langchain's own default and stays clean, mirrored from the followed
    path — or a ``**`` spread that hides one, the same unreadable kwargs one
    spelling apart.
    """
    return any(
        kw.arg is None
        and _spread_hides_retry(kw.value)
        or (kw.arg in _RETRY_FIELD_NAMES and not (kw.arg in _PREBUILT_CLIENT_KWARGS and _is_none_literal(kw.value)))
        for kw in keywords
    )


def _chatopenai_retry_ladder(source: str) -> _RetryLadder:
    """Scan *source* for the retry ladder its ``ChatOpenAI(...)`` calls carry.

    Parsed, not substring-matched, for the same reason
    ``_vllm_timeout_is_a_client_timeout`` is: a mention in a comment or
    docstring is not a constructor argument. What each field means — and why
    an unreadable argument is reported instead of guessed at — is on
    ``_RetryLadder``.
    """
    tree = ast.parse(source)
    aliases, subclass_opaque = _chatopenai_aliases(tree)
    values: list = []
    opaque: list = list(subclass_opaque)
    opaque.extend(_exotic_alias_bindings(tree, aliases))
    graph_constructions = 0
    for node in ast.walk(tree):
        if not isinstance(node, ast.Call):
            continue
        methods = _callee_names(node.func)
        if not (methods & aliases):
            # Not a construction — but a call that PASSES the constructor
            # (``functools.partial(ChatOpenAI, max_retries=5)``, a factory
            # taking the class) carries its retry settings somewhere this
            # scan cannot read, so it is reported instead of skipped.
            # isinstance/issubclass only LOOK at the class; they cannot build
            # a client, so a legitimate ``isinstance(cfg, ChatOpenAI)`` must
            # not read as a hidden ladder.
            argument_names: set[str] = set()
            for arg in node.args:
                argument_names |= _referenced_names(arg)
            for kw in node.keywords:
                argument_names |= _referenced_names(kw.value)
            if argument_names & aliases and not (methods & {"isinstance", "issubclass"}):
                opaque.append(f"{ast.unparse(node.func)}(...) passes the constructor")
            # A chained RETRY wrapper on a construction —
            # ``ChatOpenAI(...).with_retry(stop_after_attempt=3)`` — is an
            # application-level ladder on top of the client's own, and
            # langchain composes them. ANY wrapper-method call reports: the
            # two-line spelling (``llm = ChatOpenAI(...)`` then
            # ``llm.with_retry(...)``) wraps the same hidden ladder, and a
            # name bound from a Call is never an alias, so requiring an
            # alias reference in the callee expression would let the
            # common spelling through. ``with_config``/``bind`` only
            # re-wrap the call, so they stay clean.
            elif methods & _RETRY_WRAPPER_METHODS:
                # Hedged wording: the widened arm fires on any
                # wrapper-method call, including receivers the scan cannot
                # attribute (``cache.with_fallbacks(other)``) — the marker
                # names a form that carries an application-level ladder,
                # not one it has read.
                opaque.append(f"{ast.unparse(node.func)}(...) wraps a call in a retry ladder")
            # A construction through a name this scan does not follow,
            # carrying an unreadable retry kwarg (#2798): a ChatOpenAI
            # subclass imported from a sibling vendored module — ``from
            # helpers import GraphLLM`` — is neither an alias here nor
            # followable from this one file, and its construction with
            # ``max_retries=`` reads as "no ladder" while carrying one.
            # Reported, never certified for the KWARGS the call carries —
            # a ladder hiding at class level in the sibling module, behind
            # a clean-kwargs construction, stays outside one file's reach
            # (only the graph construction's own disappearance, via
            # ``graph_constructions == 0``, is loud for the move itself).
            # The exclusion is the documented re-wrap methods on an
            # Attribute callee, and nothing else — one vocabulary for both
            # spellings, so ``ChatOpenAI(...).invoke(**cfg)`` and its
            # two-line sibling ``llm.invoke(**cfg)`` read the same, and a
            # class-level accessor (``ChatOpenAI.model_validate(...)``) is
            # NOT excluded: the alias itself builds there, and the arm must
            # catch it. A bare function named ``bind`` still reports.
            elif not (
                isinstance(node.func, ast.Attribute) and node.func.attr in _CLEAN_REWRAP_METHODS
            ) and _carries_unreadable_retry_kwargs(node.keywords):
                opaque.append(UNFOLLOWED_CONSTRUCTION.format(callee=ast.unparse(node.func)))
            continue
        if _carries_vllm_timeout(node):
            graph_constructions += 1
        for arg in node.args:
            # A positional argument cannot be attributed to a named parameter
            # by a source scan, starred or not — the ladder it may carry is
            # not visible here.
            prefix = "*" if isinstance(arg, ast.Starred) else ""
            expr = arg.value if isinstance(arg, ast.Starred) else arg
            opaque.append(f"{prefix}{ast.unparse(expr)}")
        for kw in node.keywords:
            if kw.arg == "max_retries":
                ladder = _literal_value(kw.value)
                if ladder is not None:
                    values.append(ladder)
            elif kw.arg is None:
                spread_values, spread_opaque = _mapping_retry_values(kw.value, "**")
                values.extend(spread_values)
                opaque.extend(spread_opaque)
            elif kw.arg in _PREBUILT_CLIENT_KWARGS:
                if not _is_none_literal(kw.value):
                    opaque.append(f"{kw.arg}={ast.unparse(kw.value)}")
            elif kw.arg in _MAPPING_KWARGS:
                mapping_values, mapping_opaque = _mapping_retry_values(kw.value, f"{kw.arg}=")
                values.extend(mapping_values)
                opaque.extend(mapping_opaque)
    # Identical entries collapse on both lists: two lambdas with the same
    # default, two call sites the scan reads the same way, two constructions
    # with the same literal ladder — one movement, one report. The dedup is
    # equality-based, not hash-based: ``_literal_value`` can return a list
    # or dict (``max_retries=[1, 2]`` is a readable but degenerate ladder),
    # and ``dict.fromkeys`` would crash the whole scan on it instead of
    # reporting.
    deduped: list = []
    for group in (values, opaque):
        unique: list = []
        for item in group:
            if item not in unique:
                unique.append(item)
        deduped.append(unique)
    return _RetryLadder(deduped[0], deduped[1], graph_constructions)


def test_the_vendored_chatopenai_carries_no_explicit_retry_ladder(comps):
    """The graph call's retry ladder is the openai SDK's default, mirrored above.

    ``genieai_dataprep_arangodb`` derives the graph phase's worst case from
    ``(1 + DEFAULT_MAX_RETRIES) x VLLM_TIMEOUT`` — comps' hardcoded 600 s per
    attempt multiplied by the retry count the client ends up with. comps
    builds its ``ChatOpenAI`` with NO ``max_retries`` kwarg (this test),
    langchain-openai passes nothing to the client when the field is ``None``
    (``test_the_composed_graph_call_retry_ladder_is_the_sdk_default``), and
    the openai SDK then applies its own ``DEFAULT_MAX_RETRIES = 2`` (which
    retries timeouts and connection errors — the dead-GPU case the derivation
    exists for). If an OPEA bump adds an explicit ladder, hides one in a
    ``**`` spread, or the SDK's default moves, the derived 675,000 s default
    (the SDK ladder x the resilient retry attempts x the forward + r1 + r2
    rounds, #2809) no longer describes the phase — this file is where that
    surfaces, because the mocked suite cannot see vendored comps.
    """
    module = importlib.import_module("comps.dataprep.src.integrations.arangodb")
    scan = _chatopenai_retry_ladder(inspect.getsource(module))
    assert scan.graph_constructions, (
        "the graph phase's ChatOpenAI — the one built with timeout=VLLM_TIMEOUT — is no longer "
        "recognisable in comps.dataprep.src.integrations.arangodb: either the construction moved to "
        "another module (re-point the scan at the module that builds it) or its timeout now travels "
        "in an argument form this scan cannot read (check for positional or starred arguments) — "
        "either way 'no ladder found' now means 'no ladder read', and the graph phase's worst-case "
        "derivation mirrors the ladder of a client this test never looked at"
    )
    assert not scan.values, (
        f"the vendored comps dataprep now sets an explicit ChatOpenAI retry ladder "
        f"({scan.values}) — the graph phase's worst-case derivation in "
        "genieai_dataprep_arangodb.py mirrors the openai SDK DEFAULT (2 retries x "
        "the 600 s VLLM_TIMEOUT) and must be re-derived against what comps now passes"
    )
    assert not scan.opaque, (
        f"the vendored comps dataprep now builds its ChatOpenAI through an argument this scan "
        f"cannot read ({scan.opaque}) — the graph phase's worst-case derivation mirrors the openai "
        "SDK default, and a ladder hidden in an argument is a ladder nobody pinned: re-derive it "
        "against what comps now passes"
    )
    try:
        import openai

        default_retries = openai.DEFAULT_MAX_RETRIES
    except ImportError:
        import pytest

        pytest.skip("the openai SDK is not installed in this venue — the default-ladder half runs in-image")
    assert default_retries == 2, (
        f"the openai SDK's DEFAULT_MAX_RETRIES moved to {default_retries} — the graph phase's "
        "worst-case derivation assumes 2 retries on top of comps' 600 s attempt, and the "
        "derived default moves with it"
    )


def _effective_client_retries(llm) -> int | None:
    """The retry count the openai client under *llm* actually ended up with.

    langchain-openai exposes that client in more than one shape across
    versions (the ``openai.OpenAI`` client itself, a resource wrapping it),
    so the probe takes the first candidate carrying an integer ``max_retries``
    — the openai SDK's own attribute, and the one the derivation mirrors.
    """
    for name in ("root_client", "client", "async_client", "root_async_client"):
        candidate = getattr(llm, name, None)
        if candidate is None:
            continue
        for holder in (candidate, getattr(candidate, "_client", None)):
            retries = getattr(holder, "max_retries", None)
            if isinstance(retries, int) and not isinstance(retries, bool):
                return retries
    return None


def test_the_composed_graph_call_retry_ladder_is_the_sdk_default():
    """The MIDDLE leg of the retry chain, pinned by behaviour instead of prose.

    The chain has three layers and the derivation in ``genieai_dataprep_arangodb``
    mirrors all three: comps builds its ``ChatOpenAI`` with no ``max_retries``
    (``test_the_vendored_chatopenai_carries_no_explicit_retry_ladder``),
    langchain-openai forwards ``max_retries`` to the openai client only when
    its own field is not ``None``, and the openai SDK applies its
    ``DEFAULT_MAX_RETRIES`` when the client is built with no ladder of its own.

    The middle layer used to be evidenced by a COMMENT — "langchain-openai
    0.3.23 passes nothing when it is None" — and a comment is not a pin: a
    langchain-openai bump that turned ``None`` into an explicit larger ladder
    would leave the derivation under-counting the phase's worst case with
    nothing red anywhere, which is the exact silent-movement class #2522 was.
    This test builds the client the way comps builds it and reads the retry
    count the client actually ends up with, so the composed chain is observed
    rather than asserted in prose.
    """
    try:
        import openai
        from langchain_openai import ChatOpenAI
    except ImportError:
        import pytest

        pytest.skip(
            "the openai SDK or langchain-openai is not installed in this venue — "
            "the composed-ladder half runs wherever the SDKs are installed"
        )
    llm = ChatOpenAI(
        openai_api_key="contract-probe-not-a-real-key",
        openai_api_base="http://127.0.0.1:1/v1",
        model="contract-probe",
        temperature=0.0,
        max_tokens=16,
        top_p=1.0,
        timeout=600,
    )
    effective = _effective_client_retries(llm)
    assert effective is not None, (
        "the langchain-openai client no longer exposes the retry count it ended up with — the "
        "graph phase's worst-case derivation cannot be checked against what the client does"
    )
    assert effective == openai.DEFAULT_MAX_RETRIES, (
        f"the composed retry ladder moved: a ChatOpenAI built with no max_retries ends up retrying "
        f"{effective} times, not the openai SDK's default {openai.DEFAULT_MAX_RETRIES} — "
        "langchain-openai now forwards a ladder of its own, so the graph phase's worst-case "
        "derivation (genieai_dataprep_arangodb.py) must be re-derived against what is installed"
    )
    assert effective == 2, (
        f"the composed retry ladder is {effective}, not the 2 retries the graph phase's worst-case "
        "derivation mirrors (_GRAPH_CALL_RETRIES in genieai_dataprep_arangodb.py) — re-derive the "
        "phase's ceiling against what is installed, and pin the number here too: the SDK's own "
        "default can only be compared with itself"
    )
    source = _overlay_dataprep_source()
    assert source, (
        "the dataprep entry point is not readable in this venue — the composed ladder can be "
        "observed but not compared with the derivation it mirrors, which is the comparison that "
        "catches the derivation drifting away from the client"
    )
    mirrored = re.search(r"(?m)^_GRAPH_CALL_RETRIES\s*=\s*(\d+)", source)
    assert mirrored, (
        "the dataprep entry point no longer names _GRAPH_CALL_RETRIES — the graph phase's "
        "worst-case derivation is spelled differently, and this contract can no longer tell "
        "whether it still mirrors the client it builds"
    )
    assert int(mirrored.group(1)) == effective, (
        f"the derivation mirrors {mirrored.group(1)} retries but the client ends up with {effective} "
        "— the graph phase's worst-case ceiling no longer describes the phase, and neither number "
        "is wrong on its own: re-derive them together"
    )


def test_the_binding_reader_refuses_every_shape_it_cannot_order():
    """The mutation gate for the readers that tie the vendored default to the mirror.

    Against the real sources each reader sees exactly ONE plain assignment, so
    a branch that stopped returning a marker would leave every in-image
    assertion green: the pin would certify the first literal while the module
    runs at another value. The synthetic sources here are the mutation cases,
    one per shape that can rebind the name or hide an expression behind a
    leading literal, and each must come back as a marker, never a number.
    """
    plain = "_X = 600.0\n"
    # (label, source, expected) for `_only_binding`: `None` means a marker
    # instead of a value. A single plain binding returns its expression as
    # written (refusing a non-literal is the CONSUMER's check, downstream).
    shapes = [
        ("the plain assignment", plain, "600.0"),
        ("no assignment at all", "pass\n", None),
        ("annotated, no value", "_X: float\n", None),
        ("annotated re-assignment", plain + "_X: float = 900.0\n", None),
        ("a single annotated binding", "_X: float = 900.0\n", None),
        ("a single augmented binding", "_X *= 1.5\n", None),
        ("nested in a module-level if", plain + "if True:\n    _X = 900.0\n", None),
        ("for-loop target", plain + "for _X in [900.0]:\n    pass\n", None),
        ("walrus", plain + "if (_X := 900.0):\n    pass\n", None),
        ("with ... as", plain + "with open(__file__) as _X:\n    pass\n", None),
        ("unpacking target", plain + "_A, _X = 1, 900.0\n", None),
        ("an expression, still one plain binding", "_X = 600.0 * 1.5\n", "600.0 * 1.5"),
        # An attribute target binds the name too (`_target_names` reads it,
        # consistent with `_referenced_names`), so a READABLE row gates that
        # branch from both sides.
        ("an attribute target", "obj._X = 600.0\n", "600.0"),
    ]
    for label, source, expected in shapes:
        value = _only_binding(source, "_X")
        if expected is None:
            assert value is not None and not isinstance(value, ast.expr), (
                f"_only_binding certified {ast.unparse(value)} for '{label}' — "
                "a shape it cannot order must come back as a marker"
            )
        else:
            assert ast.unparse(value) == expected, f"_only_binding read {ast.unparse(value)} for '{label}'"
    # `_vendored_vllm_timeout_default` shares that reader and then demands the
    # getenv shape: the same refusals, plus a plain binding that is not a
    # getenv call, and the readable default taken from the SECOND argument.
    default = 'VLLM_TIMEOUT = os.getenv("VLLM_TIMEOUT", 600)\n'
    cases = [
        (label, default + source.replace("_X", "VLLM_TIMEOUT"), False)
        for label, source, expected in shapes
        if expected is None and "_X" in source
    ]
    cases.append(("the getenv default", default, 600))
    cases.append(("a plain binding that is not a getenv call", "VLLM_TIMEOUT = 600\n", False))
    cases.append(("another variable's getenv", 'VLLM_TIMEOUT = os.getenv("OTHER", 600)\n', False))
    # Each getenv-shape guard, one row: the callee, the two-argument arity, the
    # literal key first argument.
    cases.append(("not the getenv callee", 'VLLM_TIMEOUT = os.environ.get("VLLM_TIMEOUT", 600)\n', False))
    cases.append(("one argument only", 'VLLM_TIMEOUT = os.getenv("VLLM_TIMEOUT")\n', False))
    cases.append(("a non-literal key", "VLLM_TIMEOUT = os.getenv(KEY, 600)\n", False))
    for label, source, expected in cases:
        value = _vendored_vllm_timeout_default(source)
        if expected is False:
            assert not isinstance(value, (int, float)), (
                f"_vendored_vllm_timeout_default certified {value} for '{label}'"
            )
        else:
            assert value == expected, f"_vendored_vllm_timeout_default read {value} for '{label}'"


def test_the_retry_ladder_scan_reads_the_spread_forms_too():
    """The scan has to see a ladder hidden in an argument it cannot read.

    A scan that reads only the named keywords passes unseen on
    ``ChatOpenAI(**kwargs)`` — the shape an upstream refactor reaches for
    first — so the guard would certify a ladder it never read. The same goes
    for every other spelling of "the ladder is not in a named keyword": a
    starred argument, a mapping key that is not a literal, a name rebound to
    something the scan cannot resolve, a ladder routed through
    ``model_kwargs`` (langchain lifts ``max_retries`` out of it into the
    client) or through a prebuilt ``client=``. The synthetic sources here are
    the mutation gate: each one is a construction the scan has to catch, and a
    scan that stopped catching one fails here rather than in a deployment.
    """
    cases = [
        ("a named keyword", "ChatOpenAI(model='m', max_retries=5)", [5], []),
        (
            "a dict literal spread",
            "ChatOpenAI(**{'max_retries': 5})",
            [5],
            [],
        ),
        (
            "a module-level mapping spread",
            "KWARGS = {'max_retries': 5}\nChatOpenAI(**KWARGS)",
            [],
            ["**KWARGS"],
        ),
        (
            "an aliased import",
            "from langchain_openai import ChatOpenAI as _C\n_C(model='m', max_retries=5)",
            [5],
            [],
        ),
        (
            "a mapping carrying another spread",
            "ChatOpenAI(**{'model': 'm', **build_kwargs()})",
            [],
            ["**build_kwargs()"],
        ),
        (
            "an unreadable spread",
            "ChatOpenAI(**build_kwargs())",
            [],
            ["**build_kwargs()"],
        ),
        (
            "a starred argument",
            "ChatOpenAI(*llm_args)",
            [],
            ["*llm_args"],
        ),
        (
            "a mapping key that is not a literal",
            "ChatOpenAI(**{KEY: 5})",
            [],
            ["**{KEY: ...}"],
        ),
        (
            "a name rebound to something unreadable",
            "KWARGS = {'max_retries': 5}\nKWARGS = build_kwargs()\nChatOpenAI(**KWARGS)",
            [],
            ["**KWARGS"],
        ),
        (
            "a name merged into",
            "KWARGS = {'model': 'm'}\nKWARGS |= {'max_retries': 5}\nChatOpenAI(**KWARGS)",
            [],
            ["**KWARGS"],
        ),
        (
            "a ladder carried in model_kwargs",
            "ChatOpenAI(model='m', timeout=VLLM_TIMEOUT, model_kwargs={'max_retries': 5})",
            [5],
            [],
        ),
        (
            "an unreadable model_kwargs mapping",
            "ChatOpenAI(model_kwargs=KWARGS)",
            [],
            ["model_kwargs=KWARGS"],
        ),
        (
            "a model_kwargs mapping with no ladder",
            "ChatOpenAI(model='m', model_kwargs={'temperature': 0})",
            [],
            [],
        ),
        (
            "a prebuilt client",
            "ChatOpenAI(client=openai.OpenAI(max_retries=5))",
            [],
            [
                "client=openai.OpenAI(max_retries=5)",
                UNFOLLOWED_CONSTRUCTION.format(callee="openai.OpenAI"),
            ],
        ),
        (
            "a prebuilt root_client",
            "ChatOpenAI(root_client=openai.OpenAI(max_retries=5))",
            [],
            [
                "root_client=openai.OpenAI(max_retries=5)",
                UNFOLLOWED_CONSTRUCTION.format(callee="openai.OpenAI"),
            ],
        ),
        (
            "a prebuilt async_client",
            "ChatOpenAI(async_client=openai.AsyncOpenAI(max_retries=5))",
            [],
            [
                "async_client=openai.AsyncOpenAI(max_retries=5)",
                UNFOLLOWED_CONSTRUCTION.format(callee="openai.AsyncOpenAI"),
            ],
        ),
        (
            "a prebuilt root_async_client",
            "ChatOpenAI(root_async_client=openai.AsyncOpenAI(max_retries=5))",
            [],
            [
                "root_async_client=openai.AsyncOpenAI(max_retries=5)",
                UNFOLLOWED_CONSTRUCTION.format(callee="openai.AsyncOpenAI"),
            ],
        ),
        ("a client=None default", "ChatOpenAI(client=None)", [], []),
        (
            "a name bound to the constructor",
            "LLM = ChatOpenAI\nLLM(model='m', max_retries=5)",
            [5],
            [],
        ),
        (
            "a subclass of the constructor",
            "class MyChat(ChatOpenAI):\n    pass\nMyChat(model='m', max_retries=5)",
            [5],
            [],
        ),
        (
            "a chained call on a client is not a construction",
            "ChatOpenAI(model='m').with_config(**cfg)",
            [],
            [],
        ),
        (
            "a model_kwargs nested in a spread",
            "ChatOpenAI(**{'model_kwargs': {'max_retries': 5}})",
            [5],
            [],
        ),
        (
            "a prebuilt client nested in model_kwargs",
            "ChatOpenAI(model_kwargs={'client': openai.OpenAI(max_retries=5)})",
            [],
            [
                "model_kwargs=client=openai.OpenAI(max_retries=5)",
                UNFOLLOWED_CONSTRUCTION.format(callee="openai.OpenAI"),
            ],
        ),
        (
            "a subclass carrying its own retry state",
            "class GraphChat(ChatOpenAI):\n    max_retries: int = 5\nGraphChat(model='m')",
            [],
            ["GraphChat: a ChatOpenAI subclass carrying its own retry state"],
        ),
        (
            "a construction through a name imported from another module",
            "from helpers import GraphLLM\nGraphLLM(model='m', max_retries=5)",
            [],
            [UNFOLLOWED_CONSTRUCTION.format(callee="GraphLLM")],
        ),
        (
            "a class-level accessor on the alias itself is not an instance method",
            "ChatOpenAI.model_validate(**{'max_retries': 5})",
            [],
            [UNFOLLOWED_CONSTRUCTION.format(callee="ChatOpenAI.model_validate")],
        ),
        (
            "a chained call whose method is not a documented re-wrap",
            "ChatOpenAI(model='m').invoke(**cfg)",
            [],
            [UNFOLLOWED_CONSTRUCTION.format(callee="ChatOpenAI(model='m').invoke")],
        ),
        (
            "a readable dict-literal spread with no retry key through an unfollowed name",
            "GraphLLM(**{'model': 'm'})",
            [],
            [],
        ),
        (
            "an unhashable literal ladder",
            "ChatOpenAI(**{'max_retries': [1, 2]})",
            [[1, 2]],
            [],
        ),
        (
            "a container literal bound by a walrus",
            "if (FACTORY := [ChatOpenAI]):\n    pass",
            [],
            ["FACTORY := ... binds the constructor"],
        ),
        (
            "a mixed chained assignment resolves each target independently",
            "LLM = CACHE[0] = ChatOpenAI",
            [],
            ["CACHE[0] = ... binds the constructor"],
        ),
        (
            "two identical laddered constructions read one ladder",
            "ChatOpenAI(model='m', max_retries=5)\nChatOpenAI(model='n', max_retries=5)",
            [5],
            [],
        ),
        (
            "a spread through a name imported from another module",
            "from helpers import GraphLLM\nKWARGS = {'model': 'm'}\nKWARGS['max_retries'] = 5\nGraphLLM(**KWARGS)",
            [],
            [UNFOLLOWED_CONSTRUCTION.format(callee="GraphLLM")],
        ),
        (
            "a None prebuilt client through a name the scan does not follow",
            "GraphLLM(client=None)",
            [],
            [],
        ),
        (
            "a method of a followed construction is not an unfollowed callee",
            "llm = ChatOpenAI(model='m')\nllm.bind(model_kwargs={'max_retries': 5})",
            [],
            [],
        ),
        (
            "a constructor bound by a chained container-literal assignment",
            "FACTORY = BACKUP = [ChatOpenAI]\nBACKUP[0](model='m', max_retries=5)",
            [],
            [
                "FACTORY = ... binds the constructor",
                "BACKUP = ... binds the constructor",
                UNFOLLOWED_CONSTRUCTION.format(callee="BACKUP[0]"),
            ],
        ),
        (
            "an annotated subscript container binding",
            "X[0]: type = [ChatOpenAI]\nX[0](model='m', max_retries=5)",
            [],
            [
                "X[0] = ... binds the constructor",
                UNFOLLOWED_CONSTRUCTION.format(callee="X[0]"),
            ],
        ),
        (
            "two identical lambda defaults report once",
            "f = lambda cls=ChatOpenAI: cls(max_retries=5)\ng = lambda cls=ChatOpenAI: cls(max_retries=5)",
            [],
            [
                "lambda: a parameter default binds the constructor",
                UNFOLLOWED_CONSTRUCTION.format(callee="cls"),
            ],
        ),
        (
            "a constructor inside a derived container",
            "FACTORY = [ChatOpenAI] * 3\nFACTORY[0](model='m', max_retries=5)",
            [],
            [
                "FACTORY = ... binds the constructor",
                UNFOLLOWED_CONSTRUCTION.format(callee="FACTORY[0]"),
            ],
        ),
        (
            "a bare function named like a re-wrap method still reports",
            "bind(max_retries=5)",
            [],
            [UNFOLLOWED_CONSTRUCTION.format(callee="bind")],
        ),
        (
            "a constructor bound to an attribute",
            "self._llm_cls = ChatOpenAI\nself._llm_cls(model='m', max_retries=5)",
            [5],
            [],
        ),
        (
            "a factory binding the constructor",
            "make_llm = functools.partial(ChatOpenAI, max_retries=5)",
            [],
            ["functools.partial(...) passes the constructor"],
        ),
        (
            "a type check only looking at the constructor",
            "if not isinstance(cfg, ChatOpenAI):\n    pass",
            [],
            [],
        ),
        (
            "a constructor bound by tuple unpack",
            "GRAPH_LLM, PLAIN_LLM = ChatOpenAI, object\nGRAPH_LLM(model='m', max_retries=5)",
            [5],
            [],
        ),
        (
            "a constructor bound as a parameter default",
            "def build(cls=ChatOpenAI):\n    return cls(max_retries=5)",
            [],
            [
                "def build(...): a parameter default binds the constructor",
                UNFOLLOWED_CONSTRUCTION.format(callee="cls"),
            ],
        ),
        (
            "a constructor bound as an async function's parameter default",
            "async def build(cls=ChatOpenAI):\n    return cls(max_retries=5)",
            [],
            [
                "async def build(...): a parameter default binds the constructor",
                UNFOLLOWED_CONSTRUCTION.format(callee="cls"),
            ],
        ),
        (
            "a constructor bound as a lambda parameter default",
            "f = lambda cls=ChatOpenAI: cls(max_retries=5)",
            [],
            [
                "lambda: a parameter default binds the constructor",
                UNFOLLOWED_CONSTRUCTION.format(callee="cls"),
            ],
        ),
        (
            "a constructor inside a container literal",
            "FACTORY = [ChatOpenAI]\nFACTORY[0](model='m', max_retries=5)",
            [],
            [
                "FACTORY = ... binds the constructor",
                UNFOLLOWED_CONSTRUCTION.format(callee="FACTORY[0]"),
            ],
        ),
        (
            "a constructor bound by an async for target",
            "async for cls in (ChatOpenAI,):\n    pass",
            [],
            ["async for ... in (ChatOpenAI,): binds the constructor"],
        ),
        (
            "a chained retry wrapper on a construction",
            "ChatOpenAI(model='m', timeout=VLLM_TIMEOUT).with_retry(stop_after_attempt=3)",
            [],
            ["ChatOpenAI(model='m', timeout=VLLM_TIMEOUT).with_retry(...) wraps a call in a retry ladder"],
        ),
        (
            "a retry wrapper on a bound instance, the two-line spelling",
            "llm = ChatOpenAI(model='m')\nllm.with_retry(stop_after_attempt=3)",
            [],
            ["llm.with_retry(...) wraps a call in a retry ladder"],
        ),
        (
            "a retry wrapper with an unreadable spread on a bound instance",
            "llm = ChatOpenAI(model='m')\nllm.with_retry(**cfg)",
            [],
            ["llm.with_retry(...) wraps a call in a retry ladder"],
        ),
        (
            "a lambda carrying the constructor only in its body",
            "f = lambda: ChatOpenAI\nf()(model='m', max_retries=5)",
            [],
            [
                "f = ... binds the constructor",
                UNFOLLOWED_CONSTRUCTION.format(callee="f()"),
            ],
        ),
        (
            "a constructor bound by a walrus",
            "if (LLM := ChatOpenAI):\n    pass",
            [],
            ["LLM := ... binds the constructor"],
        ),
        (
            "a constructor bound in a for target",
            "for cls in (ChatOpenAI,):\n    pass",
            [],
            ["for ... in (ChatOpenAI,): binds the constructor"],
        ),
        (
            "a positional argument",
            "ChatOpenAI(some_client)",
            [],
            ["some_client"],
        ),
        (
            "model_kwargs=None is not a default",
            "ChatOpenAI(model_kwargs=None)",
            [],
            ["model_kwargs=None"],
        ),
        ("max_retries=None forwarding nothing", "ChatOpenAI(model='m', max_retries=None)", [], []),
        (
            "a spread whose max_retries is None",
            "ChatOpenAI(**{'max_retries': None})",
            [],
            [],
        ),
        (
            "a model_kwargs whose max_retries is None",
            "ChatOpenAI(model='m', model_kwargs={'max_retries': None})",
            [],
            [],
        ),
        (
            "a mapping written through a subscript",
            "KWARGS = {'model': 'm'}\nKWARGS['max_retries'] = 5\nChatOpenAI(**KWARGS)",
            [],
            ["**KWARGS"],
        ),
        (
            "a mapping mutated in place",
            "KWARGS = {'model': 'm'}\nKWARGS.update({'max_retries': 5})\nChatOpenAI(**KWARGS)",
            [],
            ["**KWARGS"],
        ),
        (
            "a name bound in a nested scope",
            "KWARGS = {'model': 'm'}\nif FLAG:\n    KWARGS = {'max_retries': 5}\nChatOpenAI(**KWARGS)",
            [],
            ["**KWARGS"],
        ),
        (
            "a name shadowed by a local",
            "KWARGS = {'model': 'm'}\ndef build():\n    KWARGS = {'max_retries': 5}\n    return ChatOpenAI(**KWARGS)",
            [],
            ["**KWARGS"],
        ),
        (
            "a name shadowed by a parameter",
            "KWARGS = {'model': 'm'}\ndef build(KWARGS):\n    return ChatOpenAI(**KWARGS)",
            [],
            ["**KWARGS"],
        ),
        (
            "a construction with no ladder",
            "ChatOpenAI(model='m', timeout=600)",
            [],
            [],
        ),
        (
            "a mention in a comment",
            "ChatOpenAI(model='m')  # max_retries=9",
            [],
            [],
        ),
    ]
    for label, source, expected_values, expected_opaque in cases:
        scan = _chatopenai_retry_ladder(source)
        assert scan.values == expected_values, (
            f"the scan reads {scan.values} for {label} — it should read {expected_values}"
        )
        assert scan.opaque == expected_opaque, (
            f"the scan reports {scan.opaque} as unreadable for {label} — it should report {expected_opaque}"
        )


def test_the_retry_ladder_scan_counts_the_constructions_it_saw():
    """A scan that found nothing has to say so.

    "No ladder found" and "no construction found" are different answers, and
    only the first one means the client has no ladder. A module that stopped
    building the graph phase's ChatOpenAI — the construction moved to another
    file — reads as the first answer, and the guard would certify a client it
    never looked at.

    The GRAPH phase's construction is the one counted: the module also builds
    a client for comps' OpenAI branch, so a count of the whole module stays
    positive when the graph client alone moves out.
    """
    counts = [
        ("no construction", "x = 1\n", 0),
        ("a construction without the graph timeout", "ChatOpenAI(model='m')", 0),
        ("a construction with another timeout", "ChatOpenAI(model='m', timeout=600)", 0),
        ("a construction with another request_timeout", "ChatOpenAI(model='m', request_timeout=600)", 0),
        ("the graph construction", "ChatOpenAI(model='m', timeout=VLLM_TIMEOUT)", 1),
        (
            "the graph construction through a spread",
            "ChatOpenAI(model='m', **{'timeout': VLLM_TIMEOUT})",
            1,
        ),
        (
            "the graph construction through langchain's own field name",
            "ChatOpenAI(model='m', request_timeout=VLLM_TIMEOUT)",
            1,
        ),
        ("the graph construction in a function", "def build():\n    return ChatOpenAI(timeout=VLLM_TIMEOUT)", 1),
        (
            "two constructions, one of them the graph phase's",
            "ChatOpenAI(model='m')\nChatOpenAI(model='n', timeout=VLLM_TIMEOUT)",
            1,
        ),
    ]
    for label, source, expected_graph in counts:
        scan = _chatopenai_retry_ladder(source)
        assert scan.graph_constructions == expected_graph, (
            f"the scan counts {scan.graph_constructions} graph constructions for {label} — "
            f"it should count {expected_graph}"
        )


def _overlay_dataprep_source() -> str:
    """The dataprep entry point, whether or not a repo tree is mounted.

    In-image the suite is copied to ``/contracts`` and the service lands at
    ``/app/comps/dataprep/src/integrations/``; repo-side it is the source tree.
    Returns "" when neither is there, and what a caller does with that is its
    own business: ``test_the_overlay_runs_that_module_in_process`` skips, while
    the composed-ladder assertion FAILS LOUDLY, because a comparison it cannot
    make is a comparison it must not silently drop. The compose assertions
    above already establish that no `environment:` entry carries VLLM_TIMEOUT,
    so this cannot rescue a regression on its own, but the file must not raise
    FileNotFoundError in a venue it was not written for.
    """
    candidates = [
        _overlay_root() / "dataprep" / "genieai_dataprep_arangodb.py",
        Path("/app/comps/dataprep/src/integrations/genieai_dataprep_arangodb.py"),
    ]
    for path in candidates:
        if path.is_file():
            return path.read_text(encoding="utf-8")
    return ""


def test_the_overlay_runs_that_module_in_process():
    """The var has to reach the process that builds the transformer.

    Without this, the reader could exist in comps and the dataprep image could
    still get its graph phase from a remote service — in which case nothing
    injected into this container would bound it.
    """
    source = _overlay_dataprep_source()
    if not source:
        import pytest

        pytest.skip("dataprep entry point not mounted here")
    assert re.search(r"from\s+comps\.dataprep[.\w]*\s+import|import\s+comps\.dataprep", source), (
        "the overlay no longer imports comps.dataprep directly — if the graph transformer moved "
        "to a remote service, the vendored VLLM_TIMEOUT reader in this container is inert"
    )


# ``[:=]`` because the two spellings separate the key from its value with
# different characters — a mapping entry writes ``KEY: value``, a sequence
# entry ``- KEY=value`` — and anchoring on ``:`` alone misses every sequence
# entry, which is the half of the hole that matters.
_ABSENT_PATTERN = r"^\s*(?:-\s*)?VLLM_TIMEOUT\s*[:=]"
_PRESENT_PATTERN = r"^\s*(?:-\s*)?MODEL_LLM_TIMEOUT_SECONDS\s*[:=]"


def test_the_compose_guards_see_both_environment_spellings():
    """A guard that only reads one spelling of an env entry guards nothing.

    Compose accepts a service's environment as a mapping or as a sequence, and
    this repo uses both: the dataprep block writes ``KEY: value`` while the
    reranker block writes ``- KEY=value``. A pattern anchored on ``KEY:``
    alone reads the dataprep block correctly and reports the reranker block as
    clean no matter what it contains — so the guard passes on the exact
    regression it was written to catch, and does so silently.

    Both patterns are exercised here against synthetic blocks rather than the
    real file, because the real file currently contains only the form each one
    was written for; a mutation to either pattern has to fail here, not in a
    deployment.
    """
    sequence_form = """  dataprep-arango-service:
    environment:
      - VLLM_TIMEOUT=${VLLM_TIMEOUT:-600}
"""
    mapping_form = """  dataprep-arango-service:
    environment:
      VLLM_TIMEOUT: ${VLLM_TIMEOUT:-600}
"""
    for form, label in ((sequence_form, "sequence"), (mapping_form, "mapping")):
        block = _service_block(form, "dataprep-arango-service")
        assert block, f"the {label} form did not parse out of the block"
        assert re.search(_ABSENT_PATTERN, block, re.M), (
            f"the {label} spelling of an environment entry evades the VLLM_TIMEOUT guard"
        )
        assert not re.search(
            _ABSENT_PATTERN,
            _service_block(form.replace("VLLM_TIMEOUT", "VLLM_DEADLINE"), "dataprep-arango-service"),
            re.M,
        ), f"the {label} guard fires on a different variable — it is matching nothing useful"
    # And the converse, for the guard that REQUIRES a key: its block is the one
    # carrying the shared name, in the sequence spelling.
    present_seq = _service_block(
        sequence_form.replace("VLLM_TIMEOUT", "MODEL_LLM_TIMEOUT_SECONDS"), "dataprep-arango-service"
    )
    assert re.search(_PRESENT_PATTERN, present_seq, re.M), (
        "the present guard misses the sequence spelling, so dropping the key from a "
        "sequence-style environment block would go unnoticed"
    )


def test_compose_does_not_inject_vllm_timeout_into_the_dataprep_service():
    """The regression this guards, stated as an absence.

    The vendored comps reads VLLM_TIMEOUT with a bare ``os.getenv``, so an
    injected value arrives as the STRING "600". httpx 0.28 stopped coercing a
    string timeout and ``socket.create_connection`` rejects it outright, so the
    request dies with ``TypeError: 'str' object cannot be interpreted as an
    integer`` instead of timing out. ``_process_batch`` swallows that: every
    batch would fail graph extraction and the document would still report
    "Ingested" with an empty knowledge graph — silently, on every deployment
    including the default one.

    So the dataprep block must not carry the key. The graph phase keeps comps'
    own int 600 s default, which is also the right value for the one phase here
    with no degradation path. Changing it needs a patch to the vendored source
    (OVERRIDES.yaml), not a compose line.
    """
    root = _require_repo_root()
    block = _service_block((root / "docker-compose.yaml").read_text(encoding="utf-8"), "dataprep-arango-service")
    assert block, "no dataprep-arango-service block found in docker-compose.yaml"
    assert not re.search(_ABSENT_PATTERN, block, re.M), (
        "the dataprep service injects VLLM_TIMEOUT. The vendored comps reads it with a bare "
        "os.getenv, so it reaches httpx as a string; httpx 0.28 does not coerce it and the "
        "client raises TypeError instead of timing out. _process_batch swallows that, so graph "
        "extraction fails silently and the document still reports Ingested"
    )


def test_the_dataprep_block_still_exposes_its_own_budget_knob():
    """The operator's knob must reach the container the overlay actually runs in.

    ``MODEL_LLM_TIMEOUT_SECONDS`` is the budget dataprep's own vLLM client reads
    (``core/model_http_policy.py``) — which is the one gap still open here, so
    today the line is carried rather than consumed. Drop the compose line and
    nothing raises: the policy falls back to its 180 s default, and every
    ``.env`` an operator edits becomes inert for this one service with no error
    anywhere. That is the same class of silent no-op as injecting the key in the
    first place, so it is worth its own assertion.

    Deliberately NOT asserted here: that the graph transformer keeps comps' own
    600 s. Nothing this MR writes can move it — there is no shared key left to
    chain, which is the point of the withdrawal asserted above.
    """
    root = _require_repo_root()
    block = _service_block((root / "docker-compose.yaml").read_text(encoding="utf-8"), "dataprep-arango-service")
    assert block, "no dataprep-arango-service block found in docker-compose.yaml"
    assert re.search(_PRESENT_PATTERN, block, re.M), (
        "the dataprep service no longer injects MODEL_LLM_TIMEOUT_SECONDS — the policy then "
        "falls back to its built-in 180 s default and MODEL_LLM_TIMEOUT_SECONDS in the operator's "
        ".env becomes inert for this service, silently"
    )


def _service_block(compose: str, service: str) -> str:
    """The *effective* text of the ``service:`` block, comments stripped.

    Comments are removed because this block argues at length about which
    variable is deliberately NOT injected, and a check that reads raw text
    finds the name it mentions in its own explanation of why it is absent.
    """
    lines = compose.split("\n")
    start = None
    for i, line in enumerate(lines):
        if re.match(rf"^  {re.escape(service)}:\s*$", line):
            start = i + 1
            break
    if start is None:
        return ""
    out = []
    for line in lines[start:]:
        if line.strip() and not line.startswith("   "):
            break
        stripped = line.strip()
        if stripped.startswith("#"):
            continue
        out.append(line.split(" #", 1)[0].rstrip())
    return "\n".join(out)
