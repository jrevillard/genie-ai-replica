# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The runtime registry — the seam's selection surface.

``AGENT_RUNTIME_ID`` names the driver the orchestrator serves; the name
resolves through :data:`RUNTIME_REGISTRY` at assembly, so a deployment
switches harness by configuration and an unknown name REFUSES at startup —
a typo must never boot the service into the default runtime the operator
did not choose (the same fail-closed shape the translation backend's
mandatory mode uses).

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

from collections.abc import Callable

from .orchestrator import default_runtime_factory
from .runtime import RuntimeDriver

DEFAULT_RUNTIME_ID = "custom-minimal-loop"

DEEP_AGENTS_RUNTIME_ID = "deep-agents"


def deep_agents_runtime_factory() -> RuntimeDriver:
    """The deep-agents driver, imported lazily: its langchain/deep-agents
    imports are heavy and optional — an environment that never selects
    this id never pays for them. One that selects it on an image without
    the package gets the refusal naming the knob and the missing
    dependency — a transitive ``ModuleNotFoundError`` naming neither is
    the failure an operator cannot act on."""
    try:
        from .deep_agents_driver import DeepAgentsLoop
    except ImportError as missing:
        raise ValueError(
            "AGENT_RUNTIME_ID='deep-agents' names a runtime this image does not carry "
            f"(harness dependency missing: {missing}) — the deployment refuses "
            "to boot into a runtime the operator did not choose"
        ) from missing
    return DeepAgentsLoop()


RUNTIME_REGISTRY: dict[str, Callable[[], RuntimeDriver]] = {
    DEFAULT_RUNTIME_ID: default_runtime_factory,
    DEEP_AGENTS_RUNTIME_ID: deep_agents_runtime_factory,
}


def runtime_factory_from_env(env):
    """The factory the deployment chose, or the default when the knob is
    unset or blank. An unknown name refuses naming what was asked and what
    is served."""
    requested = str(env.get("AGENT_RUNTIME_ID", "")).strip()
    if not requested:
        return RUNTIME_REGISTRY[DEFAULT_RUNTIME_ID]
    try:
        return RUNTIME_REGISTRY[requested]
    except KeyError:
        raise ValueError(
            f"AGENT_RUNTIME_ID={requested!r} names no runtime this image serves"
            f" ({', '.join(sorted(RUNTIME_REGISTRY))}) — the deployment refuses"
            " to boot into a runtime the operator did not choose"
        ) from None
