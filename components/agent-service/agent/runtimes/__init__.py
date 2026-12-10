# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The runtime registry — the seam's selection surface.

``AGENT_RUNTIME_ID`` names the driver the orchestrator serves; the name
resolves through :data:`RUNTIME_REGISTRY`, so a deployment switches harness
by configuration and an unknown name REFUSES — a typo must never serve a
runtime the operator did not choose (the same fail-closed shape the
translation backend's mandatory mode uses).

The knob is REQUIRED: an unset or blank value REFUSES, naming the knob and
the runtimes this image serves. There is no default runtime to fall back to
— a deployment that serves the agent names the runtime it serves, and the
base loop is named like any other.

WHEN the selection happens is the service's own: the runtime is RESOLVED at
startup, where the readiness gate refuses the deployment that names none (or
names one this image cannot carry), so the refusal lands BEFORE the pod
reports itself ready and long before any run executes. The orchestrator
itself stays lazily built, on the first run request — the resolution is
cheap (a name and a presence probe), the build is not.

The harness drivers live in this package — one module per harness
(:mod:`agent.runtimes.deep_agents`, :mod:`agent.runtimes.pydantic_ai`) —
so a reader of the tree sees where the harnesses are.

A runtime that needs a THIRD-PARTY dependency declares it in
:data:`RUNTIME_DEPENDENCIES`, and the selection refuses its ABSENCE — for
every runtime that declares one, by the same mechanism
(:func:`_require_dependency`). The base image does not install either
harness's dependency — the operator ruling of 2026-12-03 keeps the base
image's weight untouched — so a base image asked for either runtime
refuses at the SELECTION, naming the dependency it does not carry. The
check PROBES for the package (``importlib.util.find_spec``) and does not
import it: an environment that never selects a harness never pays for its
imports, and the fresh-interpreter laziness each driver's suite pins stays
true.

A dependency that is PRESENT but BROKEN (a transitive that raises at
import, a bad wheel) passes the probe and refuses at the FACTORY, when the
driver is built: the factory's lazy import is the second line, and its
refusal names the cause. The fail-closed contract descends from the
runtime id to the dependency; both lines refuse, and each names what it
did not get.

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

import importlib.util
from collections.abc import Callable

from ..orchestrator import default_runtime_factory
from ..runtime import RuntimeDriver

BASE_RUNTIME_ID = "custom-minimal-loop"
DEEP_AGENTS_RUNTIME_ID = "deep-agents"
PYDANTIC_AI_RUNTIME_ID = "pydantic-ai"


def deep_agents_runtime_factory() -> RuntimeDriver:
    """The deep-agents driver, imported lazily: its langchain/deep-agents
    imports are heavy and optional — an environment that never selects
    this id never pays for them. A dependency that is present but BROKEN
    (it passed the selection's presence probe and fails to import) gets
    the refusal naming the knob and the failing import — a transitive
    ``ModuleNotFoundError`` naming neither is the failure an operator
    cannot act on."""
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
    every image. A dependency that is present but BROKEN (it passed the
    selection's presence probe and fails to import) gets the refusal
    naming the knob and the failing import, the same shape the deep-agents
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
    BASE_RUNTIME_ID: default_runtime_factory,
    DEEP_AGENTS_RUNTIME_ID: deep_agents_runtime_factory,
    PYDANTIC_AI_RUNTIME_ID: pydantic_ai_runtime_factory,
}

# The importable module a runtime needs, per runtime id. A runtime with no
# entry needs nothing beyond the base tree. The SELECTION probes each
# declared dependency for presence (never importing it — the heavy imports
# are paid only by a deployment that asked for the harness); the FACTORY
# owns the import, so a present-but-broken dependency refuses there, with
# the cause named.
RUNTIME_DEPENDENCIES: dict[str, str] = {
    DEEP_AGENTS_RUNTIME_ID: "deepagents",
    PYDANTIC_AI_RUNTIME_ID: "pydantic_ai",
}


def _require_dependency(runtime_id: str) -> None:
    """Refuse a runtime whose dependency this image does not carry.

    The check PROBES for the package (``importlib.util.find_spec``) and
    does NOT import it: absence refuses here — naming the dependency
    instead of surfacing a bare ImportError from deep inside the driver —
    while the heavy imports stay paid only by a deployment that selected
    the harness (the laziness each driver's suite pins).
    """

    module = RUNTIME_DEPENDENCIES.get(runtime_id)
    if module is None:
        return
    try:
        present = importlib.util.find_spec(module) is not None
    except (ImportError, AttributeError, ValueError):
        # A sys.modules entry that is not a module (a None sentinel, a
        # broken parent package) is absence for this purpose: the probe
        # refuses rather than guessing.
        present = False
    if not present:
        raise ValueError(
            f"AGENT_RUNTIME_ID={runtime_id!r} needs the {module!r} package, which"
            " this image does not install — the runtime cannot be served here"
        )


def runtime_factory_from_env(env):
    """The factory the deployment chose. The knob is REQUIRED: an unset or
    blank value refuses, naming the knob and the runtimes this image serves
    — there is no default runtime to fall back to, so a deployment that
    serves the agent names the runtime it serves. An unknown name refuses
    naming what was asked and what is served; a runtime whose dependency
    this image lacks refuses naming the dependency."""
    requested = str(env.get("AGENT_RUNTIME_ID", "")).strip()
    if not requested:
        raise ValueError(
            "AGENT_RUNTIME_ID is not set: the deployment must name the runtime it "
            f"serves ({', '.join(sorted(RUNTIME_REGISTRY))}) — there is no default "
            "runtime to fall back to"
        )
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
