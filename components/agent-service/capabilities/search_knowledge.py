# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The ``search_knowledge`` operation: the OPEA-free port of the recorded query path.

Implements the contract's ``DocumentCapabilityPort.search_knowledge`` on top
of the retrieval-service port. The behavior is frozen to the recorded
query-path contract (``docs/baselines/v02-opea-query-path-contract.md``); the
structure is free (clean-slate).

The recorded pipeline, as executed here:

1. the caller context is validated (at least one authorized graph - nothing
   authorized means nothing searchable, an authorization failure);
2. one retrieve call to retrieval-service carries the prepared query, the
   authorized graphs, the caller's repository ceiling and the result budget
   - the service owns the embed/BM25/fusion/rerank chain the agent used to
   run itself (ADR agentic-018 T5);
3. the outcomes map onto the contract: every recorded empty case
   (``no_documents_retrieved``, ``reranker_input_too_long``) is an
   ``insufficient_evidence`` ANSWER with its recorded reason kept distinct
   on the log surface (``abstained.reason``), never silently merged; a
   degraded channel with hits is a ``degraded_availability`` answer;
   transport and protocol failures raise ``TransientError`` - there is no
   fallback to the retrieval order.

The operation never calls vLLM and never prepares a query: preparation is
the loop's business, and the contract refuses non-prepared
input before this code runs.

Cancellation propagates unchanged: ``asyncio.CancelledError`` is never
caught in this module (the contract's cancellation declaration - a cancelled
operation is neither a failure nor an insufficiency).
"""

import logging
from collections.abc import Callable

from pydantic import ValidationError

from agent.scope import OKF_GRAPH_PREFIX

from .contract import (
    RERANKER_INPUT_TOO_LONG_ABSTENTION_TEXT,
    AuthorizationError,
    CallerContext,
    LegacyFileProvenance,
    OkfConceptProvenance,
    OperationBudget,
    OperationName,
    OutcomeCode,
    SearchHit,
    SearchKnowledgeInput,
    SearchKnowledgeResult,
    TransientError,
    run_within_deadline,
)
from .identifiers import validate_graph_name
from .retrieval import RerankerInputTooLongError, RetrievalServiceSource

logger = logging.getLogger(__name__)


class SearchKnowledgeCapability:
    """The port implementation the agent loop talks to.

    Everything the capability reaches the corpus through is constructor-
    injected: the retrieval-service source. The host builds the connector
    and injects it - the capability that DECIDES never builds the connector
    that REACHES (ADR agentic-009, F2). The service builds this during
    the runtime assembly, which the host runs lazily on the first
    request: a misconfigured knob raises there, and the host refuses
    every agentic run with a 503 naming the knob until the value is
    fixed (no crash-loop - the pod boots and stays up).
    """

    name = OperationName.SEARCH_KNOWLEDGE

    @property
    def score_calibrator(self):
        """The confidence-time score calibrator (see ``score_calibration``).

        The capability itself never calibrates - calibration is a
        confidence-time concern, never a selection one; the no-agent
        pipeline reads this narrow surface and applies it to the scores it
        surfaces, nothing else."""
        return self._score_calibrator

    def __init__(self, retrieval: RetrievalServiceSource, score_calibrator=None):
        self._retrieval = retrieval
        # The calibrator is injected by the host (capabilities.score_calibration
        # is a core module, not a port - the capability may not import it).
        # The default is the no-op: the raw score passes through.
        self._score_calibrator = score_calibrator or (lambda score: score)

    async def search_knowledge(
        self,
        context: CallerContext,
        request: SearchKnowledgeInput,
        budget: OperationBudget,
        abstention_sink: "Callable[[str], None] | None" = None,
    ) -> SearchKnowledgeResult:
        """Search the authorized corpus and report what was found.

        ``abstention_sink`` is an OPTIONAL per-call hook (default None): when
        the search ends in one of the recorded insufficiencies, the exact
        reason string (``no_documents_retrieved``, ``reranker_input_too_long``,
        ``result_budget_exhausted``, ``no_resolvable_candidates``) is handed
        to it AFTER the log line, so a caller can surface the reason without
        scraping logs. It is pipeline-orchestration plumbing, not contract
        surface — the reason stays off the result type (the contract is
        accepted at ``1.0``; adding a field there is a major change), and it
        travels WITH the call, never on shared state, so concurrent runs are
        safe. The DECLARED protocol carries the optional kwarg (the executor
        threads it through when a caller supplies one); the executor itself
        never mints a sink of its own.
        """
        if not context.authorized_graph_names:
            raise AuthorizationError(
                "the caller context authorizes no graph: there is nothing to search",
                operation=OperationName.SEARCH_KNOWLEDGE,
            )
        for graph_name in context.authorized_graph_names:
            # The context's graph names are caller-supplied: the charset
            # guard refuses them on the authorization channel, before any
            # resolution — a malformed name and an unauthorized one are
            # indistinguishable from the caller's side.
            validate_graph_name(graph_name, operation=OperationName.SEARCH_KNOWLEDGE)
        # The deadline rides the contract's ONE owner (run_within_deadline):
        # the capability keeps its own carrier — the mapping to a
        # TransientError(operation=SEARCH_KNOWLEDGE) stays at the call, the
        # derivation of the deadline no longer exists here.
        try:
            return await run_within_deadline(lambda: self._run(context, request, budget, abstention_sink), budget)
        except TimeoutError as e:
            raise TransientError(
                f"search_knowledge exceeded the operation budget ({budget.timeout_ms} ms)",
                operation=OperationName.SEARCH_KNOWLEDGE,
            ) from e

    async def _run(
        self,
        context: CallerContext,
        request: SearchKnowledgeInput,
        budget: OperationBudget,
        abstention_sink: "Callable[[str], None] | None" = None,
    ) -> SearchKnowledgeResult:
        labels = list(context.requested_labels)
        # The caller's repository ceiling: the derived scope's repo ids, the
        # EMPTY set included. [] fences out every attributed chunk (the caller
        # holds no repository) while unattributable rows still pass, so the
        # legacy corpus is never narrowed away; None would name no fence at
        # all and serve attributed chunks the caller has no repository for
        # (#2978). The service may narrow this set, never widen it.
        allowed = sorted(context.authorized_identities.repo_ids)
        try:
            answer = await self._retrieval.retrieve(
                query=request.query.text,
                graph_names=list(context.authorized_graph_names),
                allowed_repos=allowed,
                # None: the service's pool size (RETRIEVER_ARANGO_K) decides
                # what the reranker sees; the budget caps the hits below.
                k=None,
                labels=labels,
            )
        except RerankerInputTooLongError:
            # The recorded abstention: the reranker rejected the input.
            logger.warning("abstained.reason=reranker_input_too_long")
            logger.info(RERANKER_INPUT_TOO_LONG_ABSTENTION_TEXT)
            return self._insufficient(request, "reranker_input_too_long", abstention_sink)
        except Exception as e:
            # No fallback to the retrieval order: a transport or protocol
            # failure fails the turn.
            raise TransientError(f"the retrieval stage failed: {e}", operation=OperationName.SEARCH_KNOWLEDGE) from e
        if not answer.rows:
            # The recorded distinct abstention: the service returned nothing.
            # This is also where a reranker that selected nothing now lands
            # (the service owns the selection; an empty reranked set is empty
            # rows) - the former reranker_selected_nothing case.
            logger.warning("abstained.reason=no_documents_retrieved")
            return self._insufficient(request, "no_documents_retrieved", abstention_sink)

        # A row whose identity did not resolve is skipped, never cited with
        # an empty identity: the deployed end-to-end path drops the
        # unresolvable source at citation assembly (chatqna warns and skips
        # it), and an empty ``concept_id``/``file_id`` would reach the BFF's
        # ``source_documents`` unresolvable and collapse the no-agent dedup.
        hits = []
        for row in answer.rows:
            if not row.file_ids:
                logger.warning(
                    f"skipped candidate with no resolvable file_id: key={row.chunk_key!r} graph={row.graph_name}"
                )
                continue
            if row.repo_id is None and row.graph_name.startswith(OKF_GRAPH_PREFIX):
                # An OKF graph served this row but its identity did not
                # resolve (the join was unconfigured or degraded): minting
                # LegacyFileProvenance would hand the executor's legacy rule
                # a citation it admits whenever the legacy graph is also
                # authorized - a foreign concept dressed as a legacy file.
                logger.warning(
                    "skipped candidate whose OKF identity did not resolve: "
                    f"key={row.chunk_key!r} graph={row.graph_name}"
                )
                continue
            try:
                if row.repo_id:
                    provenance = OkfConceptProvenance(
                        concept_id=row.file_ids[0],
                        repo_id=row.repo_id,
                        bundle_version=row.bundle_version,
                    )
                else:
                    provenance = LegacyFileProvenance(file_id=row.file_ids[0])
                hit = SearchHit(provenance=provenance, text=row.text, score=row.score)
            except ValidationError as error:
                # The hit comes from the corpus, not from the caller: a
                # payload that does not match the contract (an identity or
                # a text field of the wrong type) is a transient defect of
                # the enrichment, never a raw validation error.
                raise TransientError(
                    f"the corpus served a hit that does not match the contract: {error}",
                    operation=OperationName.SEARCH_KNOWLEDGE,
                ) from error
            hits.append(hit)

        if not hits:
            # Every selected candidate was unresolvable: nothing citable
            # survived. Its own reason — the budget cut nothing and the
            # retrieval was not empty.
            logger.warning("abstained.reason=no_resolvable_candidates")
            return self._insufficient(request, "no_resolvable_candidates", abstention_sink)

        truncated = self._apply_result_budget(hits, budget)
        if not hits:
            # A budget tighter than one hit empties the result: an empty
            # SUCCESS is a contract violation, so the answer is an
            # insufficiency (the size breach is the reason, not a retrieval
            # failure).
            logger.warning("abstained.reason=result_budget_exhausted")
            return self._insufficient(request, "result_budget_exhausted", abstention_sink, truncated=True)
        outcome_code = OutcomeCode.DEGRADED_AVAILABILITY if answer.degraded else OutcomeCode.SUCCESS
        return SearchKnowledgeResult(
            outcome=outcome_code,
            hits=tuple(hits),
            truncated=truncated,
            query_preparation_status=request.query.preparation_status,
        )

    def _insufficient(
        self,
        request: SearchKnowledgeInput,
        reason: str,
        abstention_sink: "Callable[[str], None] | None" = None,
        truncated: bool = False,
    ) -> SearchKnowledgeResult:
        """One constructor for every insufficiency answer: empty hits, the
        query's preparation status echoed, the truncation flag only when the
        result budget caused it. The recorded reasons stay on the log surface
        at each call site — never merged here. When the caller passed an
        abstention sink, the exact reason travels to it (after the log line;
        a sink that raises fails the turn — a silently swallowed reason is
        the drift this hook exists to prevent)."""
        if abstention_sink is not None:
            abstention_sink(reason)
        return SearchKnowledgeResult(
            outcome=OutcomeCode.INSUFFICIENT_EVIDENCE,
            hits=(),
            truncated=truncated,
            query_preparation_status=request.query.preparation_status,
        )

    def _apply_result_budget(self, hits: list[SearchHit], budget: OperationBudget) -> bool:
        """Truncate the hits to the caller's result budget; flag when cut.

        The contract's result_size declaration: a breach truncates and flags,
        it never silently drops.
        """
        truncated = False
        if len(hits) > budget.max_results:
            hits[:] = hits[: budget.max_results]
            truncated = True
        total_bytes = 0
        cut_at = len(hits)
        for index, hit in enumerate(hits):
            total_bytes += len(hit.text.encode("utf-8")) + len(hit.provenance.model_dump_json().encode("utf-8"))
            if total_bytes > budget.max_result_bytes:
                cut_at = index
                break
        if cut_at < len(hits):
            hits[:] = hits[:cut_at]
            truncated = True
        return truncated
