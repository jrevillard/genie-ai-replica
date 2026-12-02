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
"""

from collections.abc import Callable
from typing import Protocol

from .orchestrator import default_runtime_factory
from .runtime import RuntimeDriver


class RuntimeFactory(Protocol):
    """One per-run factory — the orchestrator calls it per run and asks the
    port whether the product satisfies :class:`RuntimeDriver` before it
    drives it."""

    def __call__(self) -> RuntimeDriver: ...


RUNTIME_REGISTRY: dict[str, Callable[[], RuntimeDriver]] = {
    "custom-minimal-loop": default_runtime_factory,
}


def runtime_factory_from_env(env: dict) -> RuntimeFactory:
    """The factory the deployment chose, or the default when the knob is
    unset or blank. An unknown name refuses naming what was asked and what
    is served."""
    requested = str(env.get("AGENT_RUNTIME_ID", "")).strip()
    if not requested:
        return RUNTIME_REGISTRY["custom-minimal-loop"]
    try:
        return RUNTIME_REGISTRY[requested]
    except KeyError:
        raise ValueError(
            f"AGENT_RUNTIME_ID={requested!r} names no runtime this image serves"
            f" ({', '.join(sorted(RUNTIME_REGISTRY))}) — the deployment refuses"
            " to boot into a runtime the operator did not choose"
        ) from None
