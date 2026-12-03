# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The runtime registry — the seam's selection surface.

``AGENT_RUNTIME_ID`` names the driver the orchestrator serves; the name
resolves through :data:`RUNTIME_REGISTRY` at assembly, so a deployment
switches harness by configuration and an unknown name REFUSES at that
assembly — a typo must never serve the default runtime the operator did
not choose (the same fail-closed shape the translation backend's mandatory
mode uses).

WHEN that assembly happens is the service's own: the orchestrator is built
lazily, on the first run request (the infra-only surface — /health,
/ready — never needs it), so a refusal lands on that request, BEFORE any
run executes. It is not a boot-time refusal, and nothing here claims it
is.

The harness drivers live in this package — one module per harness
(:mod:`agent.runtimes.deep_agents`, :mod:`agent.runtimes.pydantic_ai`) —
so a reader of the tree sees where the harnesses are.

A runtime that needs a THIRD-PARTY dependency declares it in
:data:`RUNTIME_DEPENDENCIES`. The base image does not install the
pydantic-ai runtime's dependency — the operator ruling of 2026-12-03 keeps
the base image's weight untouched — so a base image asked for that runtime
refuses at the SELECTION, naming the dependency it does not carry. The
fail-closed contract descends from the runtime id to the dependency: both
refuse, and each names what it did not get.

The deep-agents harness keeps its OWN refusal shape (its landing's): the
driver is imported lazily, and an image without the harness packages
refuses with the missing dependency named when the driver is BUILT — inside
the run, where the core turns the wiring failure into the run's honest
error terminal. The two shapes differ in WHEN they fire — the pydantic-ai
check fires at the selection, the deep-agents one when its driver is
BUILT — and neither fires in a deployment that never selects that harness:
the heavy imports are paid only by the deployment that asked for them.

An adapter lands here only with the evidence the port demands (the wire
contract's byte-identical stream gate, the budget/cancellation hooks, the
tool-calling matrix on the venue's model server) — the registry carries
exactly the runtimes that satisfied it.

THE PAUSE/RESUME FINE PRINT (the carry contract every registering
runtime accepts): a run that pauses with pending calls resumes through a
carry whose idempotency keys resolve POSITIONALLY at the consumer — the
first successful dispatch of an identity takes the first sibling's key,
the next takes the next (§8.4), and the executor serializes one
identity's read-call-consume so the keys go out in order even under a
concurrent dispatcher. The runtime-side half of the contract: each
pending call is dispatched EXACTLY ONCE per resume — a runtime that
re-emits a pending call beyond a retry of its own failure rides the
then-current head key by design — once the legitimate dispatches drain
the list, that is the last sibling's, and the re-emission dedupes
against it — and a runtime that drops a pending call leaves a key
unconsumed (harmless, but the write the caller approved never happened).
"""

import importlib
from collections.abc import Callable

from ..orchestrator import default_runtime_factory
from ..runtime import RuntimeDriver

DEFAULT_RUNTIME_ID = "custom-minimal-loop"
DEEP_AGENTS_RUNTIME_ID = "deep-agents"
PYDANTIC_AI_RUNTIME_ID = "pydantic-ai"


def deep_agents_runtime_factory() -> RuntimeDriver:
    """The deep-agents driver, imported lazily: its langchain/deep-agents
    imports are heavy and optional — an environment that never selects
    this id never pays for them. One that selects it on an image without
    the package gets the refusal naming the knob and the missing
    dependency — a transitive ``ModuleNotFoundError`` naming neither is
    the failure an operator cannot act on."""
    try:
        from .deep_agents import DeepAgentsLoop
    except ImportError as missing:
        raise ValueError(
            "AGENT_RUNTIME_ID='deep-agents' names a runtime this image does not carry "
            f"(harness dependency missing: {missing}) — the deployment refuses "
            "to boot into a runtime the operator did not choose"
        ) from missing
    return DeepAgentsLoop()


def pydantic_ai_runtime_factory() -> RuntimeDriver:
    """The pydantic-ai driver.

    The dependency is imported HERE and not at this module's top: the base
    image does not install it, so importing the driver eagerly would be
    what breaks a base image — and the registry must import cleanly on
    every image. An image without the package gets the refusal naming the
    knob and the missing dependency, the same shape the deep-agents
    factory refuses with — a bare ``ModuleNotFoundError`` naming neither
    is the failure an operator cannot act on.
    """

    try:
        from .pydantic_ai import PydanticAiLoop
    except ImportError as missing:
        raise ValueError(
            "AGENT_RUNTIME_ID='pydantic-ai' names a runtime this image does not carry "
            f"(harness dependency missing: {missing}) — the deployment refuses "
            "to boot into a runtime the operator did not choose"
        ) from missing
    return PydanticAiLoop()


RUNTIME_REGISTRY: dict[str, Callable[[], RuntimeDriver]] = {
    DEFAULT_RUNTIME_ID: default_runtime_factory,
    DEEP_AGENTS_RUNTIME_ID: deep_agents_runtime_factory,
    PYDANTIC_AI_RUNTIME_ID: pydantic_ai_runtime_factory,
}

# The importable module a runtime needs, per runtime id. A runtime with no
# entry needs nothing beyond the base tree.
RUNTIME_DEPENDENCIES: dict[str, str] = {
    PYDANTIC_AI_RUNTIME_ID: "pydantic_ai",
}


def _require_dependency(runtime_id: str) -> None:
    """Refuse a runtime whose dependency this image does not carry.

    The check IMPORTS the dependency rather than asking the package
    metadata: an image that does not install it raises here, and the
    refusal names the dependency instead of surfacing a bare ImportError
    from deep inside the driver.
    """

    module = RUNTIME_DEPENDENCIES.get(runtime_id)
    if module is None:
        return
    try:
        importlib.import_module(module)
    except Exception as error:
        # The CAUSE is kept, and ANY import-time failure is a refusal, not
        # a crash: a package that is missing raises ImportError, one that
        # is installed but BROKEN (a transitive that raises at import,
        # a bad wheel) raises whatever it raises — the operator must see
        # WHY the runtime cannot be served in both cases.
        raise ValueError(
            f"AGENT_RUNTIME_ID={runtime_id!r} needs the {module!r} package, which"
            " this image does not install — the runtime cannot be served here"
        ) from error


def runtime_factory_from_env(env):
    """The factory the deployment chose, or the default when the knob is
    unset or blank. An unknown name refuses naming what was asked and what
    is served; a runtime whose dependency this image lacks refuses naming
    the dependency."""
    requested = str(env.get("AGENT_RUNTIME_ID", "")).strip()
    if not requested:
        return RUNTIME_REGISTRY[DEFAULT_RUNTIME_ID]
    try:
        factory = RUNTIME_REGISTRY[requested]
    except KeyError:
        raise ValueError(
            f"AGENT_RUNTIME_ID={requested!r} names no runtime this image serves"
            f" ({', '.join(sorted(RUNTIME_REGISTRY))}) — the deployment refuses"
            " to boot into a runtime the operator did not choose"
        ) from None
    _require_dependency(requested)
    return factory
