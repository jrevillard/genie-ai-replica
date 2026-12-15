# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The tool-source port — where a run's tools come from.

A source is a set of tools the deployment DECLARES. The core does not
compose them: the host names the sources a deployment runs and how they
are configured, and the core asks each of them for the tools it may
offer to ONE request.

The port's shape is the design's (§4.3), verbatim — the core's contract
with a source is ONE method:

    class ToolSource(Protocol):
        def tools(self, context, bearer) -> Sequence[tuple[ToolDefinition, ToolExecutor]]: ...

The deployment's facts about a source are DECLARED ON THE CORE'S CLASS
(``source_id``, ``served_tool_names`` — below), because this source is
the core's own product and its identity is stable; the PORT (the
protocol below) carries neither — a second source (``web_search``,
S3-plan-2) declares its own facts on its own class, and the port stays
source-agnostic. The HOST reads them off the concrete class when it
fills ``tool_catalog.DeclaredSource`` (§4.4): one WRITER of the facts
(the class that owns them), one READER (the host's record) — not two
homes that can disagree.

The identity travels with the CALL, never with the construction: the
source is built per request (the budget, the preparation leg and the
insufficiency recorder are the run's), and the caller's context and
bearer arrive with ``tools()``. The executor captures them there — the
narrowing travels in the context, never in the arguments, so nothing the
model contributes can widen the scope.
"""

import asyncio
import json
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from typing import Annotated, Literal, Protocol

from pydantic import StringConstraints, TypeAdapter

from capabilities.contract import (
    WEB_SEARCH_SOURCE,
    CallerContext,
    DocumentCapabilityPort,
    OperationBudget,
    OperationName,
    OutcomeCode,
    PreparedQuery,
    QueryPreparationStatus,
    ReadSourceInput,
    SearchKnowledgeInput,
    SearchKnowledgeResult,
    SourceRef,
    TransientError,
    WebSearchPort,
    byte_truncate,
)
from preparation.detection import detect_language
from preparation.prepare import QueryPreparer
from preparation.translation import TranslationInputTooLongError

from .continuation import canonical_json
from .registry import ToolDefinition, ToolExecutor
from .run_filesystem import RunFilesystem

# The search query argument, validated on BOTH executor paths (probe and
# prepared): a missing, non-string or blank query is an argument the
# contract refuses — the SAME structured ``ValidationError`` the read
# executor's target validation raises, which the loop feeds back as the
# structured tool result instead of killing the run.
_QUERY_TEXT = TypeAdapter(Annotated[str, StringConstraints(strip_whitespace=True, min_length=1)])

# The query argument's schema, declared ONCE: the corpus search and the
# web search take the SAME argument, and two copies of one schema are two
# contracts the model can be told differently by — a description or a type
# change applied to one tool would leave the other advertising a different
# shape for the same argument.
_QUERY_PARAMETERS = {
    "type": "object",
    "properties": {
        "query": {"type": "string", "description": "The English search query."},
    },
    "required": ["query"],
}

# The egress classes a source may DECLARE it implements (ADR
# agentic-018 T7): where a tool's call leaves the deployment. ``internal``
# stays inside, ``open_web`` leaves through the web (the query passes the
# pii-service first — the Server-Side Tools rule), ``external`` leaves for
# a named third party — a class no pack declares yet, so the loader
# refuses it outright. ONE home: the sources declare their classes here
# and the host's loader reads the same vocabulary.
EGRESS_INTERNAL = "internal"
EGRESS_OPEN_WEB = "open_web"
EGRESS_EXTERNAL = "external"


SEARCH_KNOWLEDGE_DEFINITION = ToolDefinition(
    name="search_knowledge",
    description=(
        "Search the authorized knowledge corpus. Returns ranked passages with their provenance, "
        "or an explicit insufficient-evidence outcome."
    ),
    parameters=_QUERY_PARAMETERS,
    kind="retrieval",
    # Where the result's scannable text lives: the hits' passage texts
    # (the retrieval channel reads the declared field, never the tool's
    # name).
    text_fields=("hits",),
)

READ_SOURCE_DEFINITION = ToolDefinition(
    name="read_source",
    description=(
        "Read one source the search results pointed at. A legacy document is addressed by its "
        'file_id ("target": {"file_id": ...}); an OKF concept by repo_id and concept_id '
        '("target": {"repo_id": ..., "concept_id": ...}).'
    ),
    parameters={
        "type": "object",
        "properties": {
            "target": {
                "type": "object",
                "description": 'Either {"file_id": ...} or {"repo_id": ..., "concept_id": ...}.',
            },
        },
        "required": ["target"],
    },
    kind="retrieval",
    # The resolved source's content — the read's own text, beside the
    # resolved provenance.
    text_fields=("content",),
)

# The read target, validated the same way on every request: the adapter is
# stateless, so it is built ONCE beside the definitions — a per-request
# construction buys nothing.
_SOURCE_REF = TypeAdapter(SourceRef)

WEB_SEARCH_DEFINITION = ToolDefinition(
    name="web_search",
    description=(
        "Search the public web through the deployment's meta-search service. Returns ranked "
        "web results (title, URL, snippet) as reference material."
    ),
    parameters=_QUERY_PARAMETERS,
    kind="retrieval",
    # The web results' snippets — the same hits shape the corpus search
    # serves, and the same retrieval channel.
    text_fields=("hits",),
)


@dataclass(frozen=True)
class ToolSourceContext:
    """What one request hands the sources it builds.

    The core owns the bundle: the caller's identity, the operation
    budget, the run's preparation entry and the run's two sinks (the
    preparation status and the insufficiency reason) are all the core's.
    The host builds the sources FROM the bundle — the host declares
    WHICH sources and HOW, the core owns WHAT one request carries.

    ``idempotency_keys`` is the resume's carry (ADR agentic-006 §5): per
    call, not per tool name (#2288), and per sibling — the keys LISTED
    per dispatch identity in pending order (#2307). The shape, and the
    resolution at the executor binding, live on
    ``ResumedSegment.idempotency_keys`` (agent.orchestrator). Unset on
    every non-resume run.
    """

    context: CallerContext
    bearer: str | None
    operation_budget: OperationBudget
    preparer: QueryPreparer | None = None
    on_preparation_status: Callable[[str], None] | None = None
    abstention_sink: list[str] | None = None
    idempotency_keys: dict[str, dict[str, list[str]]] | None = None


class ToolSource(Protocol):
    """One declared source of tools.

    The design's §4.3 protocol, verbatim: ONE method, and the core reads
    only that method. The deployment's facts about a source — the id the
    catalog names it by, the tools it serves — are the HOST's (the host
    holds the catalog, and the host discovers a source's tools at
    startup), so the port does not declare them.
    """

    def tools(self, context: CallerContext, bearer: str | None) -> Sequence[tuple[ToolDefinition, ToolExecutor]]: ...


class DocumentToolSource:
    """The document source: the two document tools, unchanged.

    The two document tools, unchanged — the same definitions, the same
    executors, the same preparation leg and the same insufficiency
    recorder. What changes is WHERE the caller's
    identity enters: it arrives with ``tools()``, so the executor
    captures the context and the bearer of the CALL rather than the ones
    the source happened to be built with.

    ``budgets`` carries per-tool BOUND OVERRIDES — keyed by tool name,
    each one TIGHTENS the ceiling the source was built with (an
    override may never widen a bound); a tool without an override runs
    under ``operation_budget``. The core does not know where the map
    comes from — the host derives it (the source factory) and hands it in.
    """

    source_id = "document"
    served_tool_names = frozenset({"search_knowledge", "read_source"})
    # The egress classes this source implements: the corpus reads stay
    # inside the deployment.
    egress_classes = frozenset({EGRESS_INTERNAL})

    def __init__(
        self,
        port_factory: Callable[[CallerContext, str | None], DocumentCapabilityPort],
        operation_budget: OperationBudget,
        *,
        budgets: dict[str, OperationBudget] | None = None,
        preparer: QueryPreparer | None = None,
        on_preparation_status: Callable[[str], None] | None = None,
        abstention_sink: list[str] | None = None,
    ) -> None:
        self._port_factory = port_factory
        self._operation_budget = operation_budget
        self._budgets = budgets or {}
        self._preparer = preparer
        self._on_preparation_status = on_preparation_status
        self._abstention_sink = abstention_sink

    def _budget_for(self, name: str) -> OperationBudget:
        """One tool's bound: the catalog's override when it declares one,
        the deployment's ceiling otherwise."""
        return self._budgets.get(name, self._operation_budget)

    @classmethod
    def from_bundle(
        cls,
        port_factory: Callable[[CallerContext, str | None], DocumentCapabilityPort],
        bundle: ToolSourceContext,
        *,
        budgets: dict[str, OperationBudget] | None = None,
    ) -> "DocumentToolSource":
        """One construction home for a per-request build: the bundle's run
        wiring forwarded (the preparation leg, the two sinks), the catalog's
        budget map handed through. The host's ``DeclaredSource.build`` and
        the suites' factories all land HERE, so a new bundle field is a
        one-site edit PER SOURCE, not a sweep over forwarding lambdas."""
        return cls(
            port_factory,
            bundle.operation_budget,
            budgets=budgets,
            preparer=bundle.preparer,
            on_preparation_status=bundle.on_preparation_status,
            abstention_sink=bundle.abstention_sink,
        )

    def tools(self, context: CallerContext, bearer: str | None) -> Sequence[tuple[ToolDefinition, ToolExecutor]]:
        """The two document tools, bound to THIS request's identity."""
        port = self._port_factory(context, bearer)
        return (
            (
                SEARCH_KNOWLEDGE_DEFINITION,
                _make_search_executor(
                    port,
                    context,
                    self._budget_for("search_knowledge"),
                    self._preparer,
                    self._on_preparation_status,
                    self._abstention_sink,
                ),
            ),
            (
                READ_SOURCE_DEFINITION,
                _make_read_executor(port, context, self._budget_for("read_source")),
            ),
        )


class WebSearchToolSource:
    """The web-search source: the query redacted before anything leaves.

    The ``DocumentToolSource`` shape: the deployment's facts ON THE CLASS
    (the id the catalog names it by, the one tool it serves), the port
    built per request by the injected factory, the per-tool budget
    override map. What differs is what the port does — the LEAF adapter
    (``capabilities/adapters/web_search/web_search.py``) runs the outbound pass and
    the search, and this source does no I/O of its own (R1: the core
    names the port, the adapter reaches). There is no preparation leg
    here: the schema asks the model for an English query, and the text
    that leaves is the outbound pass's redacted one — never the model's
    raw query.
    """

    source_id = WEB_SEARCH_SOURCE
    served_tool_names = frozenset({"web_search"})
    # The source DECLARES the egress classes it implements — here the
    # open-web one, and with it the PII egress path that class carries:
    # the query passes the pii-service, or the call fails closed. The
    # catalog carries an open-web entry only for a source that declares
    # it.
    egress_classes = frozenset({EGRESS_OPEN_WEB})

    def __init__(
        self,
        port_factory: Callable[[CallerContext, str | None], WebSearchPort],
        operation_budget: OperationBudget,
        *,
        budgets: dict[str, OperationBudget] | None = None,
    ) -> None:
        self._port_factory = port_factory
        self._operation_budget = operation_budget
        self._budgets = budgets or {}

    def _budget_for(self, name: str) -> OperationBudget:
        """One tool's bound: the catalog's override when it declares one,
        the deployment's ceiling otherwise (the document source's rule)."""
        return self._budgets.get(name, self._operation_budget)

    @classmethod
    def from_bundle(
        cls,
        port_factory: Callable[[CallerContext, str | None], WebSearchPort],
        bundle: ToolSourceContext,
        *,
        budgets: dict[str, OperationBudget] | None = None,
    ) -> "WebSearchToolSource":
        """The same one construction home, for this source's wiring: the
        bundle carries no preparation leg here — the web query is searched
        as the model wrote it, redacted."""
        return cls(port_factory, bundle.operation_budget, budgets=budgets)

    def tools(self, context: CallerContext, bearer: str | None) -> Sequence[tuple[ToolDefinition, ToolExecutor]]:
        """The one web tool, bound to THIS request's identity."""
        port = self._port_factory(context, bearer)
        return (
            (
                WEB_SEARCH_DEFINITION,
                _make_web_search_executor(port, self._budget_for("web_search")),
            ),
        )


def _make_web_search_executor(port: WebSearchPort, budget: OperationBudget):
    async def execute(arguments: dict) -> dict:
        # The SAME argument validation the document search runs (the
        # structured ``ValidationError`` the loop feeds back as tool data —
        # never a TypeError that would kill the run, never a port call).
        query_text = _QUERY_TEXT.validate_python(arguments.get("query"))
        return await port.search(query_text, budget)

    return execute


class McpToolAdapter(Protocol):
    """The face of the leaf adapter a binding holds.

    The MCP adapter (``capabilities/adapters/mcp/mcp.py``) is the leaf that
    imports the ``mcp`` SDK; this protocol is what the source sees of it —
    one call, the served tool's name, the model's arguments and the bound
    in seconds. ``meta`` is the request's ``_meta`` pass-through (the
    resume's idempotency key rides it; ``None`` sends none). The source
    imports no ``mcp`` symbol.
    """

    async def call(self, tool_name: str, arguments: dict, timeout: float, *, meta: dict | None = None) -> dict: ...


@dataclass(frozen=True)
class McpToolBinding:
    """One catalog-declared MCP tool, resolved against its server's
    discovery: the model-facing definition (the exposed name, the served
    description and schema), the SERVED tool name on the server, and the
    adapter that reaches it.

    ``requires_approval`` carries the catalog entry's approval fact: the
    host passes the loaded entry's declared value into every binding, and
    the host's assembly derives the registry's approval set from these
    bindings — the dispatcher's interception (before the started event)
    is what enforces the fact. ``risk`` rides the SAME chain (the
    catalog entry's declared value): the pause's display item shows it,
    so an approval-marked read never displays as a write.
    """

    definition: ToolDefinition
    tool: str
    adapter: McpToolAdapter
    requires_approval: bool = False
    risk: Literal["read", "write"] = "read"


class McpToolSource:
    """The MCP source: the catalog's door to the discovered MCP servers.

    The ``WebSearchToolSource`` shape: the deployment's fact ON THE CLASS
    (the id the catalog names it by), the per-tool budget override map, no
    preparation leg. What differs is where the tools come from: the
    bindings are RESOLVED, not static — the host discovers the servers at
    startup, resolves the catalog's server-scoped entries against the
    discovery, and hands this source the factory that yields the resolved
    bindings. The served names are discovered per deployment, so the class
    carries no ``served_tool_names`` (the host's ``DeclaredSource`` record
    carries them).

    The adapter carries no caller identity (the call passes the arguments
    and the bound, nothing else — ``context`` and ``bearer`` arrive with
    ``tools()`` like every sibling and are not forwarded), and the served
    schema IS the arguments' contract: a model that ignores it gets the
    server's refusal mapped onto the structured error envelope, and reacts.
    """

    source_id = "mcp"
    # The egress classes this source implements: the MCP servers a
    # deployment runs sit inside it. The class is STATIC — the source
    # cannot see the server's URL, so it cannot tell an inside server
    # from an outside one; what the loader refuses is an ``external``
    # DECLARATION, and no deployment declares it (no pack declares that
    # class yet).
    egress_classes = frozenset({EGRESS_INTERNAL})

    def __init__(
        self,
        adapter_factory: Callable[[], Sequence[McpToolBinding]],
        operation_budget: OperationBudget,
        *,
        budgets: dict[str, OperationBudget] | None = None,
        idempotency_keys: dict[str, dict[str, list[str]]] | None = None,
    ) -> None:
        self._adapter_factory = adapter_factory
        self._operation_budget = operation_budget
        self._budgets = budgets or {}
        self._idempotency_keys = idempotency_keys

    def _budget_for(self, name: str) -> OperationBudget:
        """One tool's bound: the catalog's override when it declares one,
        the deployment's ceiling otherwise (the siblings' rule)."""
        return self._budgets.get(name, self._operation_budget)

    @classmethod
    def from_bundle(
        cls,
        adapter_factory: Callable[[], Sequence[McpToolBinding]],
        bundle: ToolSourceContext,
        *,
        budgets: dict[str, OperationBudget] | None = None,
    ) -> "McpToolSource":
        """The siblings' one construction home: the factory positional
        first (the host's ``DeclaredSource.build`` pre-binds it with
        ``partial``), the bundle's ceiling, the catalog's budget map on the
        keyword. The bundle carries no preparation leg and no sinks here —
        an MCP tool is called as the model wrote it, bounded by the
        budget. The bundle's idempotency keys (a resume's carry) forward:
        the executors for those names resolve the carried key per call."""
        return cls(adapter_factory, bundle.operation_budget, budgets=budgets, idempotency_keys=bundle.idempotency_keys)

    def tools(self, context: CallerContext, bearer: str | None) -> Sequence[tuple[ToolDefinition, ToolExecutor]]:
        """The resolved bindings, bound to THIS request's budget — and to
        the bundle's idempotency keys when the run is a resume (the
        carried keys ride the executor closure; the key RESOLVES from the
        dispatch arguments — per call, never per name; the carry's shape:
        ``ResumedSegment.idempotency_keys``)."""
        bindings = tuple(self._adapter_factory())
        keys = self._idempotency_keys or {}
        return tuple(
            (
                binding.definition,
                _make_mcp_executor(
                    binding,
                    self._budget_for(binding.definition.name),
                    idempotency_keys=keys.get(binding.definition.name, {}),
                ),
            )
            for binding in bindings
        )


def _make_mcp_executor(
    binding: McpToolBinding, budget: OperationBudget, *, idempotency_keys: dict[str, list[str]] | None = None
):
    # One dispatch identity's read-call-consume is serialized on THIS
    # lock (#2310): the positional carry resolution (#2307) assumes
    # sequential pending-order dispatch, and a concurrent resume runtime
    # would interleave two identical dispatches' READS before either
    # consumes — both riding the first sibling's key, the second write
    # deduping against the first with no error anywhere. The lock makes
    # the CONSUMER enforce the order instead of trusting every producer
    # forever: the first dispatch holds it through its wire call, the
    # concurrent sibling reads the NEW head after the success-point
    # consumption, and the two keys go out in order. Identical calls
    # carry no parallel value (they are the same write twice); different
    # identities never contend (one lock per identity, built beside the
    # sibling map).
    identity_locks: dict[str, asyncio.Lock] = {}

    async def execute(arguments: dict) -> dict:
        # The bound is the budget's: the wire call cannot outlive the
        # dispatch's timeout (ADR agentic-005 §4). The arguments are the
        # model's, validated by the SERVED schema on the server — its
        # refusal comes back as the structured transient envelope. A
        # carried idempotency key (the resume's carry, per call) resolves
        # from the dispatch arguments' canonical form and rides the
        # request's ``_meta`` — the mock's dedupe contract reads it there.
        # A miss (an unbound run, or a re-emitted call whose arguments
        # changed) sends no ``_meta`` at all: a call never rides ANOTHER
        # call's key.
        idempotency_key = None
        siblings = None
        identity = None
        if idempotency_keys:
            identity = canonical_json(arguments)
            siblings = idempotency_keys.get(identity)
            if siblings:
                idempotency_key = siblings[0]
        if idempotency_key is None:
            payload = await binding.adapter.call(binding.tool, arguments, budget.timeout_ms / 1000)
        else:
            # The identity's lock spans READ through CONSUMPTION: a
            # concurrent identical dispatch waits for the in-flight one,
            # then reads the head the consumption left (the two keys go
            # out in order, never one key twice).
            lock = identity_locks.setdefault(identity, asyncio.Lock())
            async with lock:
                idempotency_key = siblings[0] if siblings else None
                payload = await binding.adapter.call(
                    binding.tool, arguments, budget.timeout_ms / 1000, meta={"idempotency_key": idempotency_key}
                )
                if siblings is not None and len(siblings) > 1:
                    # Positional consumption (#2307), ON SUCCESS: two
                    # identical same-tool siblings share one dispatch
                    # identity, so the FIRST SUCCESSFUL dispatch takes the
                    # FIRST sibling's key and the next takes the next —
                    # both resume paths dispatch the pending calls in
                    # pending order, so the list order IS the contract (the
                    # lock above extends that order to a concurrent
                    # runtime, #2310). A FAILED dispatch consumes nothing:
                    # the retry of that write rides the SAME key and the
                    # server's dedupe absorbs it (§8.4) — consuming before
                    # the wire call would let one failed attempt move the
                    # siblings over, and the retry would land under the
                    # NEXT sibling's key while the committed write rode the
                    # first. The LAST key stays after the list drains: a
                    # later dispatch of the same arguments is a re-emission
                    # of the pause's write, and it dedupes against the last
                    # sibling's key — never a keyless second write. (The
                    # clamp below cannot raise for the MCP adapter — the
                    # payload is parsed JSON — so the consume happens at
                    # the one success point this call has.)
                    del siblings[0]
        # The clamp rides ``contract.byte_truncate`` — the same
        # bytes-in-message discipline as the web adapter (the loop puts
        # ``json.dumps(result)`` into the tool message verbatim, so an
        # unclamped payload would ride past the evidence budget the run
        # reserved). The envelope flip marks the truncation honestly.
        serialized = json.dumps(payload)
        if len(serialized.encode("utf-8")) <= budget.max_result_bytes:
            return payload
        return {"payload": byte_truncate(serialized, budget.max_result_bytes), "truncated": True}

    return execute


def _make_search_executor(
    port: DocumentCapabilityPort,
    context: CallerContext,
    budget: OperationBudget,
    preparer=None,
    on_preparation_status=None,
    abstention_sink=None,
):
    def _unprepared_envelope(status: QueryPreparationStatus) -> dict:
        """The contract's insufficiency answer for a query that could not be
        prepared (a fallback status, or the preparation bound timing out) —
        built through SearchKnowledgeResult, whose fields this mirrors field
        for field, so a contract change cannot leave this shape behind.
        model_construct (validation bypassed) is required for one field
        only: the contract narrows ``query_preparation_status`` to the
        PREPARED statuses (a SERVED result always had a prepared query),
        and this result carries the fallback status that says WHY nothing
        was served. The ledger classifies it as citing nothing, and the
        model sees an insufficiency it can react to."""
        if on_preparation_status is not None:
            on_preparation_status(status.value)
        return SearchKnowledgeResult.model_construct(
            outcome=OutcomeCode.INSUFFICIENT_EVIDENCE,
            hits=(),
            truncated=False,
            query_preparation_status=status,
        ).model_dump(mode="json")

    async def execute(arguments: dict) -> dict:
        # The run's abstention state is THIS dispatch's from its FIRST
        # gate (#2287): cleared at entry — before validation and
        # preparation, so a hop that fails before the port (a rejected
        # argument, an unprepared preparation, a timeout, a port raise)
        # supersedes what an earlier hop recorded, and the terminal
        # record never carries a reason that no longer describes the
        # run's last state.
        if abstention_sink is not None:
            abstention_sink.clear()
        # BOTH paths validate the argument the same way, BEFORE anything
        # runs: a missing, non-string or blank query raises the structured
        # ``ValidationError`` the loop feeds back as tool data — never a
        # TypeError that would kill the whole run.
        query_text = _QUERY_TEXT.validate_python(arguments.get("query"))
        if preparer is None:
            # No preparation wired (the probe path): the question is English
            # by construction, so no preparation call is needed.
            prepared = PreparedQuery(text=query_text, preparation_status=QueryPreparationStatus.PASSTHROUGH_ENGLISH)
        else:
            # The string IS the retrieval query (the preparation module's
            # single-message shape — every query the model writes is
            # prepared the same way). The QUERY's own language decides, not
            # the conversation's locale: the schema asks the model for an
            # English query, and a foreign-language hint would send that
            # English query through a translation pass that can reword it.
            # A model that echoes the user's language is translated. When
            # the detector cannot classify the query at all, the request's
            # locale (the preparer's own default) speaks for it — the
            # search the caller can still have (an English locale answers
            # passthrough_english: the locale establishes the English);
            # with no locale anywhere, the module's own unknown-language
            # status refuses it — no English is claimed that nothing
            # established, whose raw text would be embedded into the
            # English-only space with a prepared label.
            query_language = detect_language(query_text)
            # The call is BOUNDED at the dispatch's operation budget — its
            # own pieces only know the translation service's generous
            # timeout, and the run's wall clock is checked only BETWEEN
            # dispatches, so an unbounded preparation would stall this
            # dispatch (and the admission lane with it) for minutes on a
            # slow-but-alive endpoint.
            try:
                preparation = await asyncio.wait_for(
                    preparer.prepare(query_text, query_language), timeout=budget.timeout_ms / 1000
                )
            except TimeoutError:
                # Bounded, not dead: the honest tool answer is the fallback
                # insufficiency — the model can react (retry, reword), and
                # the run stays inside its budget.
                return _unprepared_envelope(QueryPreparationStatus.FALLBACK_TIMEOUT)
            except TranslationInputTooLongError as over_budget:
                # Same mistake surface as any other refused argument: a
                # structured CapabilityError the loop feeds back as tool
                # data (transient — retryable with a shorter query), never
                # a run-killing escape past the executor's catch.
                raise TransientError(
                    f"the query exceeds the translation budget ({over_budget})",
                    operation=OperationName.SEARCH_KNOWLEDGE,
                ) from over_budget
            if not preparation.prepared:
                return _unprepared_envelope(preparation.status)
            if on_preparation_status is not None:
                on_preparation_status(preparation.status.value)
            prepared = preparation.query
        # The dispatch records into a FRESH per-call list (the noagent
        # pipeline's exact shape); when the search reaches the port and
        # records, the run's list is kept at THIS dispatch's reasons. A
        # later successful search after an insufficient hop records no
        # reason, and the record never misattributes an earlier hop's
        # insufficiency onto a run that answered from later evidence. The
        # capability fires at most one reason per call.
        sink_reasons: list[str] = []
        result = await port.search_knowledge(
            context,
            SearchKnowledgeInput(query=prepared),
            budget,
            abstention_sink=sink_reasons.append if abstention_sink is not None else None,
        )
        if abstention_sink is not None:
            abstention_sink.extend(sink_reasons)
        return result.model_dump(mode="json")

    return execute


def _make_read_executor(port: DocumentCapabilityPort, context: CallerContext, budget: OperationBudget):
    async def execute(arguments: dict) -> dict:
        target = _SOURCE_REF.validate_python(arguments.get("target"))
        result = await port.read_source(context, ReadSourceInput(target=target), budget)
        return result.model_dump(mode="json")

    return execute


_RUNFS_TEXT = TypeAdapter(Annotated[str, StringConstraints(min_length=0)])


_RUNFS_WRITE_DEFINITION = ToolDefinition(
    name="runfs_write",
    description=(
        "Create or replace a scratch file in THIS run's workspace. The workspace is the run's own "
        "in-memory state — it dies with the run. Use it for notes, drafts and intermediate results "
        "you want to refer back to."
    ),
    parameters={
        "type": "object",
        "properties": {
            "path": {"type": "string", "description": "The file's virtual POSIX path (e.g. notes/todo.md)."},
            "content": {"type": "string", "description": "The full file content (the write replaces the whole file)."},
        },
        "required": ["path", "content"],
    },
    kind="scratch",
)

_RUNFS_READ_DEFINITION = ToolDefinition(
    name="runfs_read",
    description=(
        "Read one scratch file of THIS run's workspace back, whole. A file you wrote earlier in the "
        "run keeps its content."
    ),
    parameters={
        "type": "object",
        "properties": {
            "path": {"type": "string", "description": "The file's virtual POSIX path."},
        },
        "required": ["path"],
    },
    kind="scratch",
)

_RUNFS_LS_DEFINITION = ToolDefinition(
    name="runfs_ls",
    description="List the scratch files THIS run's workspace carries (names only, sorted).",
    parameters={"type": "object", "properties": {}},
    kind="scratch",
)

_RUNFS_GLOB_DEFINITION = ToolDefinition(
    name="runfs_glob",
    description=(
        "List the scratch files whose path matches a glob pattern. `*` and `?` stay inside one path "
        "segment (`*.md` matches the workspace root's files only — it does not walk the tree); a "
        "bracket expression (`[ab]`, `[a-z]`, `[!a]`, `[:alpha:]`) names a set of characters, never "
        "a `/`, a literal `[` is written `[[]` and a literal `*` or `?` as `[*]`/`[?]`; an inverted "
        "range (`[z-a]`) is dropped (`[z-a]` names no character, `[!z-a]` excludes none); `**` as a whole "
        "segment walks the tree (`notes/**` is every file below `notes`)."
    ),
    parameters={
        "type": "object",
        "properties": {
            "pattern": {"type": "string", "description": "The glob pattern (e.g. notes/*.md)."},
        },
        "required": ["pattern"],
    },
    kind="scratch",
)

_RUNFS_GREP_DEFINITION = ToolDefinition(
    name="runfs_grep",
    description="Search every scratch file for a substring. Returns the matching file names and lines.",
    parameters={
        "type": "object",
        "properties": {
            "needle": {"type": "string", "description": "The exact substring to find."},
        },
        "required": ["needle"],
    },
    kind="scratch",
)

_RUNFS_EDIT_DEFINITION = ToolDefinition(
    name="runfs_edit",
    description=(
        "Replace one exact occurrence of old_text with new_text inside a scratch file. The old text "
        "must exist verbatim — a targeted edit, not a rewrite."
    ),
    parameters={
        "type": "object",
        "properties": {
            "path": {"type": "string", "description": "The file's virtual POSIX path."},
            "old_text": {"type": "string", "description": "The exact text to replace (must exist in the file)."},
            "new_text": {"type": "string", "description": "The replacement text."},
        },
        "required": ["path", "old_text", "new_text"],
    },
    kind="scratch",
)

_RUNFS_DELETE_DEFINITION = ToolDefinition(
    name="runfs_delete",
    description="Delete one scratch file from THIS run's workspace.",
    parameters={
        "type": "object",
        "properties": {
            "path": {"type": "string", "description": "The file's virtual POSIX path."},
        },
        "required": ["path"],
    },
    kind="scratch",
)


_RUNFS_DEFINITIONS = {
    definition.name: definition
    for definition in (
        _RUNFS_WRITE_DEFINITION,
        _RUNFS_READ_DEFINITION,
        _RUNFS_LS_DEFINITION,
        _RUNFS_GLOB_DEFINITION,
        _RUNFS_GREP_DEFINITION,
        _RUNFS_EDIT_DEFINITION,
        _RUNFS_DELETE_DEFINITION,
    )
}
"""The module's declared tools, once — `tools()` binds the per-run state,
the definitions rebuild nothing."""


def _make_runfs_executor(operation, budget: OperationBudget):
    """One fs executor: the operation runs against the source's OWN state,
    its refusal surface mapped to structured tool data (the loop feeds the
    message to the model — a limit hit or a missing file is never a crash
    out of the dispatcher), and the serialized RESULT clamped to the
    tool's budget like every sibling executor — the scratch's grep can
    match a state the model must not swallow whole."""

    async def execute(arguments: dict) -> dict:
        try:
            result = operation(arguments)
        except (ValueError, KeyError) as refusal:
            return {"error": str(refusal)}
        encoded = json.dumps(result, ensure_ascii=False)
        if len(encoded.encode("utf-8")) > budget.max_result_bytes:
            # The MCP executor's exact clamp shape — one truncation
            # envelope across the sources, never a second one.
            return {"payload": byte_truncate(encoded, budget.max_result_bytes), "truncated": True}
        return result

    return execute


class RunFilesystemToolSource:
    """The run filesystem source: the run's scratch surface, declared.

    The ``WebSearchToolSource`` shape with NO port and NO I/O: the backend
    is the per-instance :class:`RunFilesystem` — built with the source,
    which the host builds PER RUN, so the state is the run's own and dies
    with it (R1: the core names what it reaches; here it reaches its own
    in-memory state, nothing else). The seven tools work that state; every
    limit refusal rides the result as structured data.
    """

    source_id = "run_fs"
    # The run's own scratch surface stays inside the deployment.
    egress_classes = frozenset({EGRESS_INTERNAL})
    served_tool_names = frozenset(
        {
            "runfs_write",
            "runfs_read",
            "runfs_ls",
            "runfs_glob",
            "runfs_grep",
            "runfs_edit",
            "runfs_delete",
        }
    )

    def __init__(
        self,
        operation_budget: OperationBudget,
        *,
        budgets: dict[str, OperationBudget] | None = None,
        max_file_chars: int | None = None,
        max_total_chars: int | None = None,
        max_files: int | None = None,
    ) -> None:
        self._operation_budget = operation_budget
        self._budgets = budgets or {}
        limits = {}
        if max_file_chars is not None:
            limits["max_file_chars"] = max_file_chars
        if max_total_chars is not None:
            limits["max_total_chars"] = max_total_chars
        if max_files is not None:
            limits["max_files"] = max_files
        self._state = RunFilesystem(**limits)

    def _budget_for(self, name: str) -> OperationBudget:
        """One tool's bound: the catalog's override when it declares one,
        the deployment's ceiling otherwise (the other sources' rule)."""
        return self._budgets.get(name, self._operation_budget)

    @classmethod
    def from_bundle(
        cls,
        bundle: ToolSourceContext,
        *,
        budgets: dict[str, OperationBudget] | None = None,
    ) -> "RunFilesystemToolSource":
        """The one construction home for a per-request build (the other
        sources' rule — the host's ``DeclaredSource.build`` lands here).
        No port factory: the source reaches its own state, nothing else."""
        return cls(bundle.operation_budget, budgets=budgets)

    def tools(self, context: CallerContext, bearer: str | None) -> Sequence[tuple[ToolDefinition, ToolExecutor]]:
        """The seven filesystem tools, bound to THIS instance's state (the
        context and bearer are accepted and unused: the state is the run's
        own, no caller identity reaches outside it). The operations bind
        the state here; the DEFINITIONS are the module's constants —
        rebuilt per call by nothing."""
        state = self._state
        operations = {
            "runfs_write": lambda arguments: {
                "written": state.write(
                    _RUNFS_TEXT.validate_python(arguments.get("path")),
                    _RUNFS_TEXT.validate_python(arguments.get("content")),
                )
            },
            "runfs_read": lambda arguments: {"content": state.read(_RUNFS_TEXT.validate_python(arguments.get("path")))},
            "runfs_ls": lambda _arguments: {"files": state.ls()},
            "runfs_glob": lambda arguments: {
                "matches": state.glob(_RUNFS_TEXT.validate_python(arguments.get("pattern")))
            },
            "runfs_grep": lambda arguments: {
                "hits": [list(hit) for hit in state.grep(_RUNFS_TEXT.validate_python(arguments.get("needle")))]
            },
            "runfs_edit": lambda arguments: {
                "edited": state.edit(
                    _RUNFS_TEXT.validate_python(arguments.get("path")),
                    _RUNFS_TEXT.validate_python(arguments.get("old_text")),
                    _RUNFS_TEXT.validate_python(arguments.get("new_text")),
                )
            },
            "runfs_delete": lambda arguments: {
                "deleted": state.delete(_RUNFS_TEXT.validate_python(arguments.get("path")))
            },
        }
        return tuple(
            (_RUNFS_DEFINITIONS[name], _make_runfs_executor(operation, self._budget_for(name)))
            for name, operation in operations.items()
        )
