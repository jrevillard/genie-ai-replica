# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The agent's memory port (ADR agentic-011): the typed memory item, the
store protocol and the read-time scope predicate.

The store is owned by the agent-service and reached through THIS port; the
implementation lives in the leaves (``capabilities.adapters.memory``). The
core imports no storage client — the architecture test binds it unchanged.

The write and read disciplines are the ADR's §5 and §6; this module
declares the shapes and the ONE predicate the read discipline runs. The
enforcement sites are the core's (``agent.memory``): the store answers for
ONE user, and the scope filter runs on the consumer side — the same
fail-closed direction as the executor's post-filter (what the caller may
read is decided where the caller's set is known, never by the connector).

The per-call budget travels with the call (the ``WebSearchPort`` shape):
the same ``OperationBudget`` vocabulary every tool runs under bounds the
call's DEADLINE. The volume bounds are per method, not the budget's
result-count reading: ``recall`` serves at most the ``limit`` its caller
names, ``write`` at most ``budget.max_results`` items.
"""

from enum import StrEnum
from typing import Protocol

from pydantic import BaseModel, ConfigDict, Field

from capabilities.contract import AuthorizedIdentities, OperationBudget


class MemoryKind(StrEnum):
    """The ADR's two-layer model. There is NO procedural layer (ADR §4):
    procedure lives in deployed content, not in the memory."""

    EPISODIC = "episodic"
    SEMANTIC = "semantic"


class MemoryProvenance(BaseModel):
    """Where a memory item came from: the run that wrote it, the side
    effects it spent, and the identities it cited.

    ``citations`` carries the stable identity pairs exactly as
    ``provenance_identity`` produces them — ``(repo_id, concept_id)`` for a
    concept, ``(None, file_id)`` for a legacy file, the web marker and the
    url for a web result. ``tool_calls`` is the run's dispatch COUNT (the
    monitor's counter): the per-call names live in the run's events, not in
    the memory item.
    """

    model_config = ConfigDict(extra="forbid")

    run_id: str
    tool_calls: int = Field(ge=0)
    citations: tuple[tuple[str | None, str | None], ...] = ()


class MemoryScope(BaseModel):
    """Who a memory belongs to, and which corpus compartments it names.

    ``user_id`` is the compartment the store partitions and the deployment
    caps (a memory is read back only for the user whose run wrote it).
    The corpus compartments are NAMED: ``repo_ids`` carries the OKF
    repository ids the item derives from, ``graph_names`` the legacy
    graph for a legacy-cited episode — a compartment is checked against
    its OWN namespace at read time, so a repository id that spells a
    graph name admits nothing across the boundary (ADR §6: a memory
    naming a compartment the caller may not read is not returned).

    The fields were renamed from the pre-adoption single ``repos`` tuple
    (which mixed the two namespaces and forced the read-time union —
    the leak this shape closes). No deployment carried memories under
    the old shape: a doc that still carries ``repos`` fails the item
    validation and skips by the adapter's drifted-doc rule, which is
    belt-and-suspenders for stores that predate no deployment.
    """

    model_config = ConfigDict(extra="forbid")

    user_id: str
    repo_ids: tuple[str, ...] = ()
    graph_names: tuple[str, ...] = ()


class MemoryItem(BaseModel):
    """One typed memory: its kind, its text, its provenance, its scope."""

    model_config = ConfigDict(extra="forbid")

    kind: MemoryKind
    text: str = Field(min_length=1)
    provenance: MemoryProvenance
    scope: MemoryScope


class MemoryStore(Protocol):
    """The store the agent-service owns (ADR §2).

    ``recall`` answers the items of ONE user, newest first, never more
    than ``limit`` — the storage-side partition. ``write`` persists the
    service's items (at most ``budget.max_results`` of them); the adapter
    enforces the TTL and the per-user cap there. The budget bounds each
    call's deadline (the same vocabulary the tools run under); the volume
    bounds are the method's own (``limit`` for recall, ``max_results``
    for write).
    """

    async def recall(self, user_id: str, limit: int, budget: OperationBudget) -> tuple[MemoryItem, ...]: ...

    async def write(self, items: tuple[MemoryItem, ...], budget: OperationBudget) -> None: ...


def scope_admits(item: MemoryItem, authorized: AuthorizedIdentities) -> bool:
    """The read-time scope predicate (ADR §6): the item is admitted only
    when every compartment it names is inside the caller's authorized
    set OF ITS OWN NAMESPACE — ``repo_ids`` against the authorized
    repositories, ``graph_names`` against the authorized graphs. Neither
    namespace answers for the other: the string a repository id and a
    graph name share admits nothing across the boundary (the same split
    the retrieval executor enforces by provenance type). Denial by
    default — an entry a namespace does not name refuses the whole item
    — and an item naming no compartment is admitted on this axis (its
    user binding still applies)."""

    return all(entry in authorized.repo_ids for entry in item.scope.repo_ids) and all(
        entry in authorized.graph_names for entry in item.scope.graph_names
    )
