# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The agent service's document capability port.

The public surface of the contract — the types the agent loop and the corpus
adapters exchange — plus its enforcement point. `contract` holds the
semantics and the reasoning, and the shared rules its readers need (the
budget's deadline, which the core and the memory adapter both run under; the
caller's authorized identities, which the core reads); `executor` enforces the
caller context; the `adapters` reach the corpus.
"""

from .contract import (
    COMPATIBILITY,
    CONTRACT_VERSION,
    OPERATION_SPECS,
    OUTCOME_POLICIES,
    AuthorizationError,
    AuthorizedIdentities,
    AuthorizedRepo,
    CallerContext,
    CapabilityError,
    DocumentCapabilityPort,
    FallbackPolicy,
    LegacyFileProvenance,
    LegacyFileRef,
    LimitBreach,
    LimitDeclaration,
    LimitScope,
    OkfConceptProvenance,
    OkfConceptRef,
    OperationBudget,
    OperationName,
    OperationSpec,
    OutcomeCarrier,
    OutcomeCode,
    OutcomePolicy,
    PreparedQuery,
    PreparedStatus,
    Provenance,
    QueryPreparationStatus,
    ReadSourceInput,
    ReadSourceResult,
    ResultOutcome,
    SearchHit,
    SearchKnowledgeInput,
    SearchKnowledgeResult,
    SourceRef,
    TransientError,
    is_compatible,
)
from .executor import AuthorizedExecutor

__all__ = [
    "COMPATIBILITY",
    "CONTRACT_VERSION",
    "OPERATION_SPECS",
    "OUTCOME_POLICIES",
    "AuthorizedExecutor",
    "AuthorizedIdentities",
    "AuthorizedRepo",
    "AuthorizationError",
    "CallerContext",
    "CapabilityError",
    "DocumentCapabilityPort",
    "FallbackPolicy",
    "LegacyFileProvenance",
    "LegacyFileRef",
    "LimitBreach",
    "LimitDeclaration",
    "LimitScope",
    "OkfConceptProvenance",
    "OkfConceptRef",
    "OperationBudget",
    "OperationName",
    "OperationSpec",
    "OutcomeCarrier",
    "OutcomeCode",
    "OutcomePolicy",
    "PreparedQuery",
    "PreparedStatus",
    "Provenance",
    "QueryPreparationStatus",
    "ReadSourceInput",
    "ReadSourceResult",
    "ResultOutcome",
    "SearchHit",
    "SearchKnowledgeInput",
    "SearchKnowledgeResult",
    "SourceRef",
    "TransientError",
    "is_compatible",
]
