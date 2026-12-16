# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""Shared test doubles for the adapter suites.

The whole transport surface the HTTP adapters use: one GET, one tuple back.
Imported by the adapter test suites so a change to the fake's surface — say,
recording headers — lands once for every adapter.

The preparation suites share their own doubles here too: the async POST
transport seam (``PreparationFakeTransport``), the model-entry helper, the
The recorded locale samples and the detector-seeding fixture — one home, so a
surface or policy change lands once.
"""

import asyncio
import socket
import subprocess
import sys
import time
from dataclasses import replace
from pathlib import Path

import pytest
from langdetect import DetectorFactory

from agent.budget import RunBudget, RunBudgetMonitor
from agent.cancellation import CancellationToken
from agent.config import NoAgentConfig
from agent.continuation import serialize_continuation
from agent.events import EventEmitter
from agent.governance import governed_run
from agent.loop import AgentLoop
from agent.orchestrator import OrchestratorConfig
from agent.pause import mint_continuation, new_pause_id
from agent.pause_store import PAUSE_RECORD_GRACE_S, PauseCorrupt, PauseRecord, PauseUnavailable
from agent.registry import build_registry
from agent.runtime import build_run_inputs
from agent.scope import DerivedScope, ScopeMode
from agent.sources import DocumentToolSource
from agent.stream_sink import answer_stream_sink
from agent.verification import VerificationPipeline
from capabilities.adapters.http.http import TransportError
from capabilities.adapters.vllm.vllm import VllmModelConfig
from capabilities.contract import (
    WEB_SEARCH_SOURCE,
    CallerContext,
    OperationBudget,
    ReadSourceResult,
    SearchKnowledgeResult,
)
from capabilities.model import ModelTurn, ToolCallRequest
from measurement.probe import PROBE_OPERATION_BUDGET
from repo_layout import discover_repo_root


class FakeTransport:
    def __init__(self, status=200, body=None, error=None):
        self.status = status
        self.body = body if body is not None else {}
        self.error = error
        self.calls = []

    def get_json(self, url, bearer, timeout_s):
        self.calls.append({"url": url, "bearer": bearer, "timeout_s": timeout_s})
        if self.error is not None:
            raise TransportError(str(self.error))
        return self.status, self.body


class PreparationFakeTransport:
    """The preparation transport seam: canned (status, body) per URL prefix,
    recorded calls WITH their headers (the bearer contracts are asserted on
    the recorded headers, not taken on faith)."""

    def __init__(self, responses=None, error=None):
        self.responses = responses or {}
        self.error = error
        self.calls = []

    def _answer(self, url, headers=None, payload=None):
        self.calls.append({"url": url, "headers": headers, "payload": payload})
        if self.error is not None:
            raise self.error
        for prefix, answer in self.responses.items():
            if url.startswith(prefix):
                status, body = answer
                if callable(body) and payload is not None:
                    body = body(payload)
                return status, body
        raise AssertionError(f"no canned answer for {url}")

    async def get_json(self, url, headers, timeout_s):
        return self._answer(url, headers)

    async def post_json(self, url, headers, payload, timeout_s):
        return self._answer(url, headers, payload)


def preparation_model_entry(max_model_len=8192, model_id="test-model"):
    """A canned ``/v1/models`` answer shaped the way vLLM serves it."""
    return (
        200,
        {"data": [{"id": model_id, "max_model_len": max_model_len}]},
    )


# The vendored registry's path, resolved once for the suites that point a
# registry at it (the reader-contract and parity suites compute their own
# backend-source path locally).
VENDORED_REGISTRY_PATH = str(Path(__file__).resolve().parents[1] / "preparation" / "language-registry.json")


# The recorded locale sample family (shape reference, not exact wording — the
# detector is non-deterministic and the model sampled).
FRENCH_SAMPLE = (
    "Bonjour, comment la ville de Geneve gere-t-elle les services de "
    "transport public pour les habitants et les visiteurs ?"
)
ARABIC_SAMPLE = "كيف تدير مدينة دبي خدمات النقل العام للسكان والزوار خلال موسم الصيف؟"


@pytest.fixture(autouse=True)
def seeded_langdetect():
    """Deterministic detection for EVERY suite; production stays unseeded
    (the AST check in the detection suite pins that).

    AUTOLSE, because the detector is non-deterministic by construction:
    a suite that forgets to request the fixture detects whatever the
    detector's own randomness decides — and a test that asserts a
    preparation status then fails at random (the CI lane caught one:
    "grid outage report" detected as a foreign language on one run and
    as English on the next). The production module stays unseeded — the
    deployed parity is the point — so the seeding lives HERE, in the
    test tree.
    """
    DetectorFactory.seed = 0
    yield


@pytest.fixture(autouse=True)
def the_deployment_names_a_runtime(monkeypatch):
    """The runtime the deployment serves is NAMED in every deployment: the
    knob is required, so the suite's environment carries the row the
    shipped base image serves. A test that wants the refusal deletes it
    (the readiness suite does).

    AUTOLSE because the requirement is a property of the DEPLOYMENT, not
    of a suite: a suite that forgets the row would otherwise fail on the
    runtime's refusal instead of on what it means to prove.
    """
    monkeypatch.setenv("AGENT_RUNTIME_ID", "custom-minimal-loop")


def assert_module_aql_fakes_faithful(module_path: Path) -> None:
    """Every test double named ``execute`` that carries a ``bind_vars``
    parameter must take it where the real driver defines it, and every
    ``add_ttl_index`` double must take ``fields`` / ``expiry_time`` the
    same way.

    python-arango's ``AQL.execute`` signature is ``(query, count,
    batch_size, ttl, bind_vars, ...)``: a positional bind dict binds to
    ``count`` and the payload ships no ``bindVars`` at all. A double whose
    second parameter is ``bind_vars`` would accept that same positional
    dict as bind-vars — the exact production defect class the chunk-adapter
    fix closed (a positional call looked correct in tests and broke on the
    first real read) — and stay green. The same class bites the
    collection-admin surface: the real ``Collection.add_ttl_index`` takes
    ``(fields, expiry_time)``, and a double shaped after an older driver
    (``field`` / ``expireAfter``) accepts the adapter's wrong keyword call
    and masks a TypeError on the first real bootstrap. The real signatures
    themselves are anchored: a driver release that reorders these
    parameters reddens every suite that calls this helper, forcing a
    re-check of both sides.
    """
    import ast
    import inspect

    from arango.aql import AQL
    from arango.collection import Collection

    real = list(inspect.signature(AQL.execute).parameters)[1:6]
    assert real == ["query", "count", "batch_size", "ttl", "bind_vars"], (
        "the pinned driver's AQL.execute parameter order changed — re-check "
        "every fake aql double against the new signature before proceeding"
    )
    real_ttl = list(inspect.signature(Collection.add_ttl_index).parameters)[1:3]
    assert real_ttl == ["fields", "expiry_time"], (
        "the pinned driver's Collection.add_ttl_index parameter order changed — "
        "re-check every fake add_ttl_index double against the new signature before proceeding"
    )
    unfaithful = []

    def _positional(node):
        """The double's parameter names, self/cls stripped."""
        args = [a.arg for a in node.args.args]
        return args[1:] if args and args[0] in ("self", "cls") else args

    for node in ast.walk(ast.parse(module_path.read_text(encoding="utf-8"))):
        if not isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            continue
        if node.name == "execute":
            args = _positional(node)
            if "bind_vars" not in args:
                continue  # not an AQL double carrying bind vars
            if args[:5] != ["query", "count", "batch_size", "ttl", "bind_vars"]:
                unfaithful.append(f"line {node.lineno}: {args}")
        if node.name == "add_ttl_index":
            args = _positional(node)
            if args[:2] != ["fields", "expiry_time"]:
                unfaithful.append(f"line {node.lineno}: add_ttl_index {args}")
    assert not unfaithful, f"fake driver double(s) would mask a call-shape regression: {'; '.join(unfaithful)}"


def assert_no_positional_aql_execute(package_dir: Path) -> None:
    """Every production ``.aql.execute`` call must pass bind vars by keyword.

    python-arango's ``AQL.execute`` binds its second positional parameter to
    ``count`` (the payload then ships no ``bindVars`` at all), so a
    positional bind dict is a server-side rejection on the first real read.
    The sweep covers both call shapes the component uses: the direct
    ``db.aql.execute(query, bind_vars={...})`` and the ``asyncio.to_thread``
    form, where the bound method rides as an argument and the query is the
    next positional.
    """
    import ast

    offenders = []
    for py in sorted(package_dir.rglob("*.py")):
        tree = ast.parse(py.read_text(encoding="utf-8"))
        for node in ast.walk(tree):
            if not isinstance(node, ast.Call):
                continue
            func = node.func
            if (
                isinstance(func, ast.Attribute)
                and func.attr == "execute"
                and isinstance(func.value, ast.Attribute)
                and func.value.attr == "aql"
                and len(node.args) >= 2
            ):
                offenders.append(f"{py.name}:{node.lineno} (direct call)")
            for idx, arg in enumerate(node.args):
                if (
                    isinstance(arg, ast.Attribute)
                    and arg.attr == "execute"
                    and isinstance(arg.value, ast.Attribute)
                    and arg.value.attr == "aql"
                    and len(node.args) - (idx + 1) >= 2
                ):
                    offenders.append(f"{py.name}:{node.lineno} (to_thread form)")
    assert not offenders, (
        "positional bind dict to aql.execute would bind to the driver's count "
        f"parameter (bind_vars must be passed by keyword): {'; '.join(offenders)}"
    )


# -----------------------------------------------------------------------
# The agent loop / probe doubles: the same one-home rule — a
# surface change to the scripted model or the fake port lands once for the
# loop and probe suites together.
# -----------------------------------------------------------------------

ENDPOINT = "http://llm.invalid"
"""The fake model endpoint the model-consuming suites point at."""


def verifier_config(**overrides) -> "VllmModelConfig":
    """The verification model config over ``ENDPOINT``: the served
    model id by default, the caller's env overrides on top. One home for
    the probe and verification suites (the config builders were verbatim
    copies before this promotion)."""
    values = {"VLLM_LLM_ENDPOINT": ENDPOINT, "VLLM_LLM_MODEL_ID": "served-model"}
    return NoAgentConfig.load(env={**values, **overrides}).model_config()


GOVERNED_CONTEXT = CallerContext(authorized_graph_names=("GRAPH",))
"""The one caller context the governed-answer-path suites share."""

CALLER_IDENTITY = "u-1"


def stored_pause(store, **overrides) -> str:
    """Mint one "simple" approval continuation over the book_slot call and
    SAVE it into the test's store — the resume body's handle is the
    pause_id it answers (ADR-017 D3: the request names the pause, never
    the blob). ``minted_at`` shifts the stored record's clock (the expiry
    pin); ``user_binding``/``user_id`` rebinds it (the binding pin);
    ``question``, ``pipeline`` and ``step_outputs`` shape the mint."""
    values = {
        "pipeline": "simple",
        "step_index": 0,
        "pending_calls": (("book_slot", {"slot_id": "s9"}),),
        "question": "book the slot",
        "user_id": CALLER_IDENTITY,
        "lifetime_s": 3600,
    }
    values.update(overrides)
    binding = values.get("user_binding", values["user_id"])
    values.pop("user_binding", None)
    minted_at = values.pop("minted_at", None)
    nonce = values.pop("nonce", "n" * 32)
    continuation = mint_continuation(**values, nonce=nonce)
    if minted_at is not None:
        continuation = continuation.model_copy(update={"minted_at": minted_at})
    pause_id = new_pause_id()
    record = PauseRecord(
        pause_id=pause_id,
        blob=serialize_continuation(continuation),
        nonce=nonce,
        user_binding=binding,
        minted_at=continuation.minted_at,
        lifetime_s=continuation.lifetime_s,
        expires_at=continuation.minted_at + continuation.lifetime_s + PAUSE_RECORD_GRACE_S,
    )
    asyncio.run(store.save(record))
    return pause_id


"""The stand-in for the identity field the ingress derives (#2502); the
orchestrator-level suites carry it on their requests, and the
request-level suites mint the real iss#sub composite from the auth
harness."""


class LoopRunner:
    """The loop over the runtime port, with the run's inputs built per call.

    The suites drive ``run(question)``: the port's inputs carry the run's
    machinery, and this wrapper builds them per call so a suite can change
    the question without rebuilding the run. The machinery stays reachable
    by name — a suite cancels ``runner.token`` or asserts on the requests
    ``runner.model`` recorded.
    """

    def __init__(
        self,
        loop,
        *,
        model,
        registry,
        monitor,
        token,
        emitter,
        verifier=None,
        instruction="the system prompt",
        execution_versions: dict | None = None,
        turns: tuple[dict, ...] = (),
        stream_sink=None,
    ) -> None:
        self.loop = loop
        self.model = model
        self.registry = registry
        self.monitor = monitor
        self.token = token
        self.emitter = emitter
        self.verifier = verifier
        self._instruction = instruction
        self._execution_versions = execution_versions
        self._turns = turns
        self._stream_sink = stream_sink

    async def run(self, question: str):
        """One governed run over the port's inputs."""

        # The run's inputs are assembled by the OWN builder
        # (agent.runtime.build_run_inputs) — a hand-assembly here is a
        # second copy of the wiring, and a copy that drifts: a production
        # change to the builder (the verifier dropped, the bound changed)
        # leaves this fixture green.
        inputs = build_run_inputs(
            question=question,
            instruction=self._instruction,
            registry=self.registry,
            monitor=self.monitor,
            token=self.token,
            emitter=self.emitter,
            model_client=self.model,
            verifier=self.verifier,
            turns=self._turns,
            stream_sink=self._stream_sink,
        )
        return await governed_run(
            self.loop,
            inputs,
            verifier=self.verifier,
            execution_versions=self._execution_versions,
            stream_sink=self._stream_sink,
        )


def _governed_loop(
    model,
    port,
    judge_model=None,
    authorized_repos=(),
    budget=None,
    execution_versions=None,
    runtime=None,
    with_verifier=True,
    metadata_source=None,
    concept_source=None,
    bearer=None,
    stream=False,
):
    """The governed answer path over fakes — one home for the suites that
    drive the loop WITH the verification pipeline wired (the orchestrator's
    own wiring shape): loop + verifier + monitor over the document source
    a shared caller context and the smoke operation budget.

    ``judge_model`` (a ``LoopModelClient`` double) defaults to the scripted
    strict grounded reply; ``authorized_repos`` passes through to the
    pipeline (the caller's repo set); ``execution_versions`` rides the loop
    (the run-start handshake, ``None`` keeps the probe shape); ``runtime``
    replaces the default runtime (the seam's plug-in point — a suite that
    drives the core's guarantees against a runtime of its own);
    ``with_verifier=False`` runs WITHOUT the verification pipeline (the
    ledger is optional in the runtime). Returns
    ``(runner, collector, monitor, verifier)`` — the runner drives the
    governed run, the collector carries every seam event, the monitor the
    run's counts, the verifier its ledger for finding assertions (``None``
    when the pipeline is not wired).
    """
    collector: list = []
    monitor = RunBudgetMonitor(budget or run_budget())
    # ``with_verifier=False`` wires the run WITHOUT the verification
    # pipeline: the ledger is optional in the runtime, and a suite that
    # drives the run without one must not rebuild the wiring to do it.
    # The registry is the DECLARATION authority (the kind, the approval
    # fact and the text fields): it is built BEFORE the pipeline so the
    # ledger reads the same declaration the dispatcher scans with.
    registry = document_registry(port, GOVERNED_CONTEXT, PROBE_OPERATION_BUDGET)
    verifier = (
        VerificationPipeline(
            policy="verdict-marked",
            judge_timeout_ms=5000,
            judge_model_client=judge_model
            if judge_model is not None
            else ScriptedLoopModel((ModelTurn(content='{"verdict": "grounded"}'),)),
            monitor=monitor,
            authorized_repos=authorized_repos,
            metadata_source=metadata_source if metadata_source is not None else FakeMetadataSource(),
            concept_source=concept_source if concept_source is not None else FakeConceptSource(),
            bearer=bearer,
            text_fields_of=registry.text_fields_of,
        )
        if with_verifier
        else None
    )
    token = CancellationToken()
    emitter = EventEmitter(run_id="run-1", sink=collector.append)
    # The streaming wiring mirrors the orchestrator's: an armed run builds
    # the sink through the ONE factory (the gate-selection rule lives
    # there) and rides both seams with it (the builder's stream_sink and
    # the governed run's).
    stream_sink = answer_stream_sink(emitter, verifier) if stream else None
    runner = LoopRunner(
        runtime if runtime is not None else AgentLoop(),
        model=model,
        registry=registry,
        monitor=monitor,
        token=token,
        emitter=emitter,
        verifier=verifier,
        instruction="the production prompt",
        execution_versions=execution_versions,
        stream_sink=stream_sink,
    )
    return runner, collector, monitor, verifier


class FakeMetadataSource:
    """The document repository's port, over a fixed record set.

    The records carry the document repository's own fields: the document's
    name, its labels, its author and the URL of a crawled page. A file id
    listed in ``unresolved`` does NOT resolve — which is what makes the D1
    rule observable (a source without a resolved record is not surfaced). A
    file id the fake was given no record for resolves with a SYNTHESISED
    one, so a suite that does not care about the record's content still
    gets a resolved source; a suite that does care passes the records.
    """

    def __init__(self, records: dict | None = None, unresolved: tuple = ()):
        self.records = records if records is not None else {}
        self.unresolved = set(unresolved)
        self.requested: list[tuple[str, str | None]] = []

    async def fetch_metadata(self, file_id: str, bearer: str | None):
        self.requested.append((file_id, bearer))
        if file_id in self.unresolved:
            return None
        return self.records.get(file_id, {"file_name": f"{file_id} resolved.md", "labels": []})


def resolved_metadata_source(*file_ids: str) -> FakeMetadataSource:
    """A metadata source that resolves the given file ids."""
    return FakeMetadataSource({file_id: {"file_name": f"{file_id} resolved.md", "labels": []} for file_id in file_ids})


class FakeConceptSource:
    """The OKF server's port, over a fixed card set.

    The cards carry the OKF server's own fields: the concept's TITLE (its
    name — the value the citation card carries), its labels and its
    identity. A concept the fake was given no card for does NOT resolve —
    the port's own contract (``fetch_concept`` answers ``None`` when the
    concept does not resolve), and what makes the D1 rule observable on the
    OKF branch too: a concept whose card did not resolve is not surfaced.
    """

    def __init__(self, cards: dict | None = None, unresolved: tuple = ()):
        self.cards = cards if cards is not None else {}
        self.unresolved = set(unresolved)
        self.requested: list[tuple[str, str, str | None]] = []

    async def fetch_concept(self, repo_id: str, concept_id: str, bearer: str | None):
        self.requested.append((repo_id, concept_id, bearer))
        if (repo_id, concept_id) in self.unresolved:
            return None
        return self.cards.get((repo_id, concept_id))


class AgentFakePort:
    """The ``DocumentCapabilityPort`` double: canned results, recorded calls.

    An exception instance as a canned result makes the port raise it, so a
    suite can drive the port's raised carriers; any other value (``None``
    included) is returned as-is. ``sink_reason`` (optional) makes the port
    fire the caller's ``abstention_sink`` with that typed reason on every
    search — the inner capability's recording behavior, mirrored the way
    the noagent pipeline's fake mirrors it (it fires ONLY when the caller
    supplied a sink, which is the contract).
    """

    def __init__(
        self,
        search_result: SearchKnowledgeResult | None = None,
        read_result: ReadSourceResult | None = None,
        sink_reason: str | None = None,
    ):
        self.search_result = search_result
        self.read_result = read_result
        self.sink_reason = sink_reason
        self.search_calls: list[dict] = []
        self.read_calls: list[dict] = []

    async def search_knowledge(self, context, request, budget, abstention_sink=None) -> SearchKnowledgeResult:
        self.search_calls.append(
            {"context": context, "request": request, "budget": budget, "abstention_sink": abstention_sink}
        )
        if isinstance(self.search_result, Exception):
            raise self.search_result
        if self.sink_reason is not None and abstention_sink is not None:
            abstention_sink(self.sink_reason)
        return self.search_result

    async def read_source(self, context, request, budget) -> ReadSourceResult:
        self.read_calls.append({"context": context, "request": request, "budget": budget})
        if isinstance(self.read_result, Exception):
            raise self.read_result
        return self.read_result


class FakeWebSearchPort:
    """The ``WebSearchPort`` double: a canned result dict, recorded calls."""

    def __init__(self, result=None):
        self.result = result
        self.calls: list[dict] = []

    async def search(self, query, budget):
        self.calls.append({"query": query, "budget": budget})
        return self.result


class FakeMemoryStore:
    """The ``MemoryStore`` double: a canned recall, recorded writes and
    recall calls. The budget's timeout rides every record — the memory
    leg's own budget is a pin target. ``fail_recall`` / ``fail_write``
    drive the outage pins."""

    def __init__(self, items=()):
        self.items = tuple(items)
        self.written: list = []
        self.recall_calls: list[tuple] = []
        self.write_timeouts: list[int] = []
        self.fail_recall = False
        self.fail_write = False

    async def recall(self, user_id, limit, budget):
        self.recall_calls.append((user_id, limit, budget.timeout_ms))
        if self.fail_recall:
            raise RuntimeError("the store is down")
        return self.items[:limit]

    async def write(self, items, budget):
        self.write_timeouts.append(budget.timeout_ms)
        if self.fail_write:
            raise RuntimeError("the store is down")
        self.written.extend(items)


def canned_web_result():
    """One canned web-search result: the adapter's success shape, two hits."""
    return {
        "outcome": "success",
        "hits": (
            {
                "text": "the snippet the meta-search served",
                "provenance": {"source": WEB_SEARCH_SOURCE, "url": "https://example.invalid/page", "title": "The Page"},
                "score": 1.2,
            },
        ),
        "truncated": False,
    }


class ScriptedLoopModel:
    """The ``LoopModelClient`` double: canned turns in order, recorded requests.

    Each request is recorded with a copy of the message list, the
    ``max_output_tokens`` bound and the ``response_format`` the caller
    handed it, so a suite can assert what the caller fed the model without
    the live list mutating under it.
    """

    def __init__(self, turns):
        self._turns = list(turns)
        self.requests: list[dict] = []

    async def complete(self, messages, tool_definitions, *, max_output_tokens, response_format=None, on_delta=None):
        self.requests.append(
            {
                "messages": [dict(message) for message in messages],
                "tool_definitions": tool_definitions,
                "max_output_tokens": max_output_tokens,
                "response_format": response_format,
            }
        )
        if not self._turns:
            raise AssertionError("the scripted model ran out of turns")
        return self._turns.pop(0)


# -----------------------------------------------------------------------
# The cancellation doubles: one home for the hang shape and the
# fire-when-running helper, so a change to the recording convention lands
# once for the cancellation, loop and probe suites together.
# -----------------------------------------------------------------------


def hang_until_cancelled(recorder: dict):
    """A coroutine that hangs until cancelled and records that the
    cancellation REACHED it (it was cancelled, not abandoned)."""

    async def work():
        recorder["started"] = True
        try:
            await asyncio.Event().wait()  # forever
        except asyncio.CancelledError:
            recorder["cancelled_in_flight"] = True
            raise

    return work()


def slow_unwind_until_released(recorder: dict):
    """A coroutine that hangs until cancelled and unwinds across a
    controlled window: on cancellation it records ``unwinding``, stays
    suspended on ``recorder["release_unwind"]`` until the test opens it,
    records ``unwound`` and re-raises — the caller's exit can be observed
    WHILE the cancelled work is still aborting."""

    async def work():
        recorder["started"] = True
        try:
            await asyncio.Event().wait()  # forever
        except asyncio.CancelledError:
            recorder["unwinding"] = True
            await recorder["release_unwind"].wait()
            recorder["unwound"] = True
            raise

    return work()


class HangingLoopModel:
    """A ``LoopModelClient`` double whose completion hangs until cancelled."""

    def __init__(self, recorder: dict):
        self._recorder = recorder

    async def complete(self, messages, tool_definitions, *, max_output_tokens, response_format=None, on_delta=None):
        await hang_until_cancelled(self._recorder)  # never returns


class SlowUnwindLoopModel:
    """A ``LoopModelClient`` double whose completion hangs until cancelled
    and whose cancellation unwinds across the controlled window of
    :func:`slow_unwind_until_released` — the test observes the lane slot's
    state WHILE the cancelled run is still unwinding."""

    def __init__(self, recorder: dict):
        self._recorder = recorder

    async def complete(self, messages, tool_definitions, *, max_output_tokens, response_format=None, on_delta=None):
        await slow_unwind_until_released(self._recorder)


class ThreadBackedLoopModel:
    """A ``LoopModelClient`` double whose completion awaits an executor
    thread — the sync-SDK shape an ``asyncio.to_thread``/``run_in_executor``
    call produces. The asyncio-layer await is PROMPTLY cancellable (the
    thread is orphaned, its result lands discarded); what the double pins
    is the teardown discipline: a teardown that JOINS the orphaned call
    holds the admission slot for the thread's whole runtime, and these
    bounds go red on exactly that regression. (The measured venue zombie's
    fifteen-second park was a different stretch entirely — the drivers'
    synchronous graph build — pinned by the driver tests.)"""

    def __init__(self, recorder: dict):
        self._recorder = recorder

    async def complete(self, messages, tool_definitions, *, max_output_tokens, response_format=None, on_delta=None):
        self._recorder["started"] = True
        loop = asyncio.get_running_loop()
        await loop.run_in_executor(None, self._thread_work)

    def _thread_work(self) -> None:
        self._recorder["thread_started"] = True
        # The abandoned stretch: a sync call a thread runs to its end.
        # One and a half seconds — long against the bounds the tests
        # assert (sub-second), short for the suite's wall clock.
        time.sleep(1.5)
        self._recorder["thread_done"] = True


def cancel_when_started(recorder: dict, token, key: str = "started"):
    """A coroutine that fires the token once the recorded work has started;
    hand it to ``create_task``."""

    async def fire():
        while key not in recorder:
            await asyncio.sleep(0)
        token.cancel()

    return fire()


# -----------------------------------------------------------------------
# The canned-result builders: one home for the scripted search → read →
# answer shapes the loop and probe suites drive over ``AgentFakePort``.
# -----------------------------------------------------------------------


def canned_search_result(*, hits=None, outcome=None, concept=False):
    """A successful search by default; ``concept=True`` swaps the hit's
    provenance to an OKF concept."""
    from capabilities.contract import (
        LegacyFileProvenance,
        OkfConceptProvenance,
        OutcomeCode,
        QueryPreparationStatus,
        SearchHit,
    )

    if hits is None:
        provenance = (
            OkfConceptProvenance(concept_id="c-1", repo_id="r-1", bundle_version=3)
            if concept
            else LegacyFileProvenance(file_id="f-1")
        )
        hits = (SearchHit(provenance=provenance, text="the passage", score=0.9),)
    return SearchKnowledgeResult(
        outcome=outcome or OutcomeCode.SUCCESS,
        hits=hits,
        query_preparation_status=QueryPreparationStatus.PASSTHROUGH_ENGLISH,
    )


def canned_read_result(content="the content"):
    from capabilities.contract import LegacyFileProvenance, OutcomeCode

    return ReadSourceResult(
        outcome=OutcomeCode.SUCCESS,
        provenance=LegacyFileProvenance(file_id="f-1"),
        content=content,
    )


def multihop_turns(answer="the answer", judge_reply=None):
    """The probe's script: search → read_source → final answer.

    ``judge_reply`` appends the grounding judge's turn — a strict JSON
    verdict — for the suites that run through the orchestrator (the
    governed wiring always builds the verification pipeline, and the judge
    is one aux model call the script must cover). The direct-loop suites
    (no pipeline) keep the three-turn script.
    """

    turns = [
        ModelTurn(tool_calls=(ToolCallRequest(call_id="call-1", name="search_knowledge", arguments={"query": "q"}),)),
        ModelTurn(
            tool_calls=(
                ToolCallRequest(call_id="call-2", name="read_source", arguments={"target": {"file_id": "f-1"}}),
            )
        ),
        ModelTurn(content=answer),
    ]
    if judge_reply is not None:
        turns.append(ModelTurn(content=judge_reply))
    return tuple(turns)


# -----------------------------------------------------------------------
# The run-budget builders: one home for the default smoke numbers the
# loop / orchestrator / run-surface suites share — a suite overrides
# exactly the dimension its test pins.
# -----------------------------------------------------------------------

REQUIRED_KNOBS = (
    "AGENT_RUN_MAX_STEPS",
    "AGENT_RUN_MAX_MODEL_CALLS",
    "AGENT_RUN_MAX_TOOL_CALLS",
    "AGENT_RUN_MAX_TOTAL_TOKENS",
    "AGENT_RUN_MAX_EVIDENCE_BYTES",
    "AGENT_RUN_MAX_WALL_CLOCK_SECONDS",
    "AGENT_TOOL_TIMEOUT_MS",
    "AGENT_TOOL_MAX_RESULTS",
    "AGENT_TOOL_MAX_RESULT_BYTES",
    "AGENT_VERDICT_JUDGE_TIMEOUT_MS",
    "AGENT_AUDIT_KEY",
)
"""The REQUIRED run-budget knobs the orchestrator reads fail-closed — one
home for the suites that pin the fail-closed surface."""

PAUSE_SECRET = "the-tests-pause-at-rest-secret"
"""The suites' pause secret — the value the default orchestrator config
carries and the at-rest key the suites derive the stored blobs with, so
every mint→resume round-trip the suites exercise verifies end to end. One
home: a suite importing the constant instead of restating the string
cannot drift from the config it runs under."""


class FakePauseStore:
    """The ``PauseStore`` double: recorded saves and consumes over an
    in-memory row set. ``fail_save`` drives the outage pin; the rows are
    the tests' read surface (the records were saved with)."""

    def __init__(self):
        self.rows: dict[str, PauseRecord] = {}
        self.consumed: set[str] = set()
        self.save_calls: list[str] = []
        self.fail_save = False
        self.fail_load = False
        self.corrupt_load = False
        self.lose_consume = False

    def require_provisioned(self) -> None:
        return None

    async def save(self, record):
        self.save_calls.append(record.pause_id)
        if self.fail_save:
            raise PauseUnavailable("the store is down")
        self.rows[record.pause_id] = record

    async def load(self, pause_id):
        if self.fail_load:
            raise PauseUnavailable("the store is down")
        if self.corrupt_load:
            raise PauseCorrupt("the stored blob does not decrypt")
        record = self.rows.get(pause_id)
        if record is None:
            return None
        return replace(record, consumed=pause_id in self.consumed)

    async def consume(self, pause_id, nonce):
        record = self.rows.get(pause_id)
        # ``lose_consume`` drives the race pin: the store answers the
        # conditional write with nothing matched (another caller consumed
        # it first) even though the record is live and the nonce is right.
        if record is None or pause_id in self.consumed or self.lose_consume:
            return False
        if record.nonce != nonce:
            return False
        self.consumed.add(pause_id)
        return True

    async def unconsume(self, pause_id, nonce):
        # The cancellation re-arm: only the mint's own nonce re-arms a
        # consumed pause (the same conditional shape as ``consume``).
        record = self.rows.get(pause_id)
        if record is None or record.nonce != nonce or pause_id not in self.consumed:
            return False
        self.consumed.discard(pause_id)
        return True


def run_budget(**overrides) -> RunBudget:
    """The default run budget of the loop/orchestrator suites."""
    values = {
        "max_steps": 6,
        "max_model_calls": 6,
        "max_tool_calls": 6,
        "max_total_tokens": 10000,
        "max_evidence_bytes": 1000000,
        "wall_clock_seconds": 30.0,
    }
    return RunBudget(**{**values, **overrides})


def orchestrator_config(**overrides) -> OrchestratorConfig:
    """The default orchestrator config of the orchestrator/run-surface suites."""
    values = dict(
        max_steps=6,
        max_model_calls=6,
        max_tool_calls=6,
        max_total_tokens=10000,
        max_evidence_bytes=1000000,
        wall_clock_ceiling_seconds=30.0,
        operation_budget=OperationBudget(timeout_ms=1000, max_results=8, max_result_bytes=65536),
        system_prompt="the system prompt",
        verdict_policy="verdict-marked",
        judge_timeout_ms=5000,
        turns_max_messages=8,
        turns_max_chars=12000,
        # The suites' at-rest secret: every mint→resume round-trip the
        # suites exercise encrypts against the SAME value the suites
        # serialize with (tests/test_continuation.py carries the same
        # constant). The unset-secret refusals override it with "".
        pause_secret=PAUSE_SECRET,
    )
    return OrchestratorConfig(**{**values, **overrides})


# The suite's out-of-component peers, resolved through the component's
# ONE layout discovery (repo_layout.py — the measurement harness reads
# the same rule): a component-only checkout has no root, the peers
# resolve to None, and the suites that read them skip.
REPO_ROOT = discover_repo_root(Path(__file__).resolve().parents[1])

SHIPPED_CATALOG = REPO_ROOT / "configs" / "agent" / "tool-catalog.json" if REPO_ROOT is not None else None

# The baselines fixture file the recorded-contract suites read (the docs
# tree, a repository peer). A component-only checkout has none; the suites
# that read it skip on their own guard.
BASELINES_FIXTURES = (
    REPO_ROOT / "docs" / "baselines" / "v02-opea-query-path-contract.fixtures.json" if REPO_ROOT is not None else None
)


def peer_missing(peer: Path | None) -> bool:
    """Whether an out-of-component peer is ABSENT from this checkout —
    the ONE skip predicate every peer guard reads (#2309). ``None`` (the
    discovered root itself was missing) and a missing path are the same
    fact. A path of the WRONG KIND is not "absent" — it exists and the
    guard passes; the failure surfaces loudly at the read (or the spawn),
    and a guard that genuinely needs type strictness keeps its own
    ``is_file()``/``is_dir()`` check instead of reaching for this one."""
    return peer is None or not peer.exists()


def document_registry(port, context, budget=None, **wiring):
    """The registry the document source offers, over one port.

    ONE helper for the suites: the source builds its pairs per call and
    the registry is the authorization surface. The budget defaults to the
    orchestrator's own; a suite that runs under another budget passes it.
    """
    budget = budget if budget is not None else orchestrator_config().operation_budget
    source = DocumentToolSource(lambda _context, _bearer: port, budget, **wiring)
    return build_registry(source.tools(context, None))


def document_source_factory(port_factory):
    """The per-request factory that offers the document source.

    The core asks the declared sources for their tools per request; this
    is the suite's declaration. It is the host's factory's SHAPE, not its
    wiring — and it is deliberately NOT a ``DeclaredSource``: the host's
    ``build_tool_source_factory`` hands the catalog's per-tool budgets to
    every declared source MECHANICALLY (``build(bundle, budgets=...)``), so a
    declared source cannot forget the override map. This helper bypasses
    that hand-off — it forwards none, so a suite-built orchestrator runs
    under the ceiling — which is the FORGETTING path the mechanical
    signature closed, kept alive here as the suite's demonstration of it.
    The catalog's per-tool budget is exercised by the catalog's own pins,
    which declare their source and let the factory hand the budgets.
    """

    def factory(bundle):
        return DocumentToolSource.from_bundle(port_factory, bundle).tools(bundle.context, bundle.bearer)

    return factory


def fake_port() -> AgentFakePort:
    """The canned port: one successful search and one successful read."""
    return AgentFakePort(search_result=canned_search_result(), read_result=canned_read_result())


class FakeScopeResolver:
    """The scope resolver the composition-root suites patch over.

    It answers the LEGACY mode's authority — the deployment's declared
    corpus — so a run's derived scope is the declared graph and the
    request's ceiling narrows it. The suites that exercise the OKF mode
    (or a refusal) inject their own resolver instead.
    """

    mode = ScopeMode.LEGACY

    def __init__(self, graph_names=("GRAPH",), repos=()):
        self._graph_names = tuple(graph_names)
        self._repos = tuple(repos)

    async def resolve(self, key, bearer):
        return DerivedScope(graph_names=self._graph_names, repos=self._repos)


def adapters_stub(*, executor=None, memory_store=None, scope_resolver=None):
    """The stateless-adapters stub the assembly suites patch over the real
    ``build_stateless_adapters``: the keys the composition root reads, with
    the executor binding's answer, the memory store and the scope resolver
    as the per-test knobs. The real ``StatelessAdapters`` dataclass carries
    two fields the run surface never reads and the stub omits on purpose —
    ``chunks`` and ``search_port`` (the per-request executor binding IS
    their half); a future ``app.py`` read of either fails here with
    AttributeError naming the stub, which is the signal to extend it. The
    patch lambdas keep the
    ONE-parameter call shape the real function serves
    (``build_stateless_adapters(env=None)`` — the app passes ``env``
    positionally), so a wrong call shape fails here instead of hiding
    behind a lambda that absorbs extra arguments."""
    return type(
        "Adapters",
        (),
        {
            "bind_executor": staticmethod(lambda context, bearer: executor),
            "docrepo": FakeMetadataSource(),
            "okf": FakeConceptSource(),
            "legacy_graph_name": "GRAPH",
            "memory_store": memory_store,
            "scope_resolver": scope_resolver if scope_resolver is not None else FakeScopeResolver(),
        },
    )()


# --- the mock-scheduler wire fixture (shared: the source suite and the
# assembly suite both boot the same subprocess; the mock component's own
# suite keeps its copy — separate component, separate CI lane) ----------

COMPONENT_DIR = REPO_ROOT / "components" / "mock-scheduler" if REPO_ROOT is not None else None
SERVER_PATH = COMPONENT_DIR / "server.py" if COMPONENT_DIR is not None else None


@pytest.fixture()
def scheduler_server():
    """The scheduler mock as a subprocess on a free port, readiness bounded,
    teardown unconditional — the mock's own wire fixture."""
    if peer_missing(SERVER_PATH):
        pytest.skip("the mock-scheduler component is absent from this checkout (component-only layout)")
    with socket.socket() as picker:
        picker.bind(("127.0.0.1", 0))
        port = picker.getsockname()[1]
    proc = subprocess.Popen(
        [sys.executable, str(SERVER_PATH), "--host", "127.0.0.1", "--port", str(port)],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        cwd=str(COMPONENT_DIR),
    )
    try:
        for _ in range(30):
            try:
                socket.create_connection(("127.0.0.1", port), timeout=0.2).close()
                break
            except OSError:
                time.sleep(0.2)
        else:
            raise AssertionError("mock scheduler never accepted a connection")
        yield f"http://127.0.0.1:{port}/mcp"
    finally:
        proc.terminate()
        proc.wait(timeout=10)


async def wait_for_record(recorder, key, timeout=5.0):
    """A test's poll for a recorded event is BOUNDED: a key that never
    lands fails at the deadline with the recorder's actual content — an
    unbounded poll hangs the suite on the very defect it was written to
    catch. The 5 s ceiling towers over the helpers' real settle times
    (tens of milliseconds) while staying far under a CI hang."""
    loop = asyncio.get_running_loop()
    deadline = loop.time() + timeout
    while key not in recorder:
        if loop.time() > deadline:
            pytest.fail(f"the recorded key {key!r} never landed within {timeout}s (recorder: {sorted(recorder)})")
        await asyncio.sleep(0.01)


# ---------------------------------------------------------------------------
# The run ingress's authentication harness (#2369)
#
# The validator's own tests drive it (a session RSA keypair signs every
# token, the JWKS document built from its public numbers is what the
# patched round trip serves). The app-level suites bypass the gate through
# the `service_auth_bypass` fixture — the real door stays wired in app.py.
# ---------------------------------------------------------------------------

_USER_AUTH_PUBLIC_BASE = "https://kc.example/auth"
_USER_AUTH_INTERNAL_BASE = "http://keycloak:8080/auth"
_USER_AUTH_REALM = "genie"
_USER_AUTH_SUBJECT = "b3f1c0de-6a1b-4f2e-9a55-0f4a2b6c7d81"
# The composite the ingress derives from the validated claims (#2502) — the
# same iss#sub form the backend stores as the user's identity.
_USER_AUTH_IDENTITY = f"{_USER_AUTH_PUBLIC_BASE}/realms/{_USER_AUTH_REALM}#{_USER_AUTH_SUBJECT}"


@pytest.fixture(scope="session")
def service_keypair():
    """The session RSA keypair and the JWKS document built from its public
    numbers — what the patched Keycloak round trip serves."""
    from cryptography.hazmat.primitives import serialization
    from cryptography.hazmat.primitives.asymmetric import rsa

    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    pem = key.private_bytes(
        serialization.Encoding.PEM,
        serialization.PrivateFormat.PKCS8,
        serialization.NoEncryption(),
    ).decode("ascii")

    import jwt

    # PyJWT's own JWK encoder, not a hand-rolled base64url of n/e.
    jwk = jwt.algorithms.RSAAlgorithm.to_jwk(key.public_key(), as_dict=True)
    jwks = {"keys": [{**jwk, "use": "sig", "alg": "RS256", "kid": "test-key"}]}
    return pem, jwks


@pytest.fixture(scope="session")
def second_keypair():
    """A SECOND RSA keypair (the PEM to sign with, the JWK to publish) —
    what a realm's ROTATED key looks like: the key the cached set never
    carried, and the key the recovered document carries. The recipe's one
    home, beside ``service_keypair``."""
    import jwt
    from cryptography.hazmat.primitives import serialization
    from cryptography.hazmat.primitives.asymmetric import rsa

    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    pem = key.private_bytes(
        serialization.Encoding.PEM,
        serialization.PrivateFormat.PKCS8,
        serialization.NoEncryption(),
    ).decode("ascii")
    jwk = jwt.algorithms.RSAAlgorithm.to_jwk(key.public_key(), as_dict=True)
    return pem, jwk


class UserAuthHarness:
    """What an ingress-auth test drives: settled env, the patched Keycloak
    round trip serving the session JWKS, and the mint helper."""

    def __init__(self, mint, keys):
        self._mint = mint
        self._keys = keys

    @staticmethod
    def public_issuer() -> str:
        return f"{_USER_AUTH_PUBLIC_BASE}/realms/{_USER_AUTH_REALM}"

    @staticmethod
    def internal_issuer() -> str:
        return f"{_USER_AUTH_INTERNAL_BASE}/realms/{_USER_AUTH_REALM}"

    @staticmethod
    def subject() -> str:
        return _USER_AUTH_SUBJECT

    @staticmethod
    def identity() -> str:
        """The iss#sub composite the ingress derives from the validated
        claims (#2502) — the identity every downstream consumer reads."""
        return _USER_AUTH_IDENTITY

    def mint(self, claims: dict, *, kid: str = "test-key") -> str:
        return self._mint(claims, kid=kid)

    def keys(self) -> list:
        """The session JWKS keys (what the patched Keycloak round trip serves)."""
        return self._keys()

    def claims(self, **overrides) -> dict:
        """The default valid-claims shape (public issuer, a user subject,
        fresh exp) — ONE home for both auth test files."""
        claims = {
            "iss": self.public_issuer(),
            "sub": self.subject(),
            "exp": int(time.time()) + 60,
            "iat": int(time.time()),
        }
        claims.update(overrides)
        return claims


async def unusable_jwks_fetch():
    """The Keycloak round trip replaced by a document NO key can be read
    from: no modulus, so ``RSAAlgorithm.from_jwk`` raises on it. The realm
    ANSWERS — the shape the empty-document rule generalizes to (#2508).
    One home for both auth suites: the unit case at the branch site and
    the route case that answers it."""
    return [{"kid": "test-key", "kty": "RSA", "e": "AQAB"}]


async def empty_jwks_fetch():
    """The Keycloak round trip replaced by an EMPTY document — the realm
    mid-import shape (#2528). Shared home with
    ``unusable_jwks_fetch``."""
    return []


async def broken_jwks_fetch():
    """The Keycloak round trip replaced by a transport failure — the realm
    never answers. Shared home with ``unusable_jwks_fetch``."""
    raise ConnectionError("keycloak unreachable")


@pytest.fixture
def service_auth(monkeypatch, service_keypair):
    """The validator's world: lazy env settled, fresh cache, the Keycloak
    round trip replaced by the session JWKS. Yields the harness (mint +
    the deployment's constants)."""
    import jwt

    import auth as auth_module

    pem, jwks = service_keypair
    monkeypatch.setenv("KEYCLOAK_URL", _USER_AUTH_PUBLIC_BASE)
    monkeypatch.setenv("KEYCLOAK_INTERNAL_URL", _USER_AUTH_INTERNAL_BASE)
    monkeypatch.setenv("KC_REALM", _USER_AUTH_REALM)

    async def _fetch_http():
        return jwks["keys"]

    monkeypatch.setattr(auth_module, "_fetch_jwks_http", _fetch_http)
    auth_module._reset_for_testing()
    yield UserAuthHarness(
        lambda claims, kid="test-key": jwt.encode(claims, pem, algorithm="RS256", headers={"kid": kid}),
        lambda: jwks["keys"],
    )
    auth_module._reset_for_testing()


@pytest.fixture
def service_auth_bypass(monkeypatch):
    """The app-level run suites exercise the run machinery, not the #2369
    ingress: the real door stays wired in app.py, this override stands in
    for a presented user bearer. The gate is an ASGI middleware-free
    module-level call in app.py, so the patch target is the app module's
    imported name. The door's own behaviors live in test_auth.py and
    test_app_runs_user_auth.py."""

    async def _admitted(_bearer_header):
        return {"iss": UserAuthHarness.public_issuer(), "sub": _USER_AUTH_SUBJECT}

    import app as app_module

    monkeypatch.setattr(app_module, "require_run_caller", _admitted)
    yield


class FakeRunStore:
    """The ``RunStore`` double (ADR-017 D4+D5, #2409): recorded start/
    finish/usage/audit writes over in-memory rows. ``fail_start`` /
    ``fail_finish`` drive the outage pins; the rows are the tests' read
    surface."""

    def __init__(self, fail_start=None, fail_finish=None):
        self.runs: dict[str, dict] = {}
        self.usage: list[dict] = []
        self.audit_rows: list = []
        self.fail_start = fail_start
        self.fail_finish = fail_finish
        self._finalized: set[str] = set()

    def require_provisioned(self):
        return None

    async def start_run(self, record):
        if self.fail_start is not None:
            raise self.fail_start
        self.runs[record.run_id] = {
            "started_at": record.started_at,
            "pipeline": record.pipeline,
            "execution_versions": record.execution_versions,
            "expires_at": record.expires_at,
        }

    async def finish_run(self, run_id, *, outcome, finished_at, last_seq, execution_versions, audit_call_count):
        if self.fail_finish is not None:
            raise self.fail_finish
        self.runs.setdefault(run_id, {}).update(
            {
                "outcome": outcome,
                "finished_at": finished_at,
                "last_seq": last_seq,
                "execution_versions": execution_versions,
                "audit_call_count": audit_call_count,
            }
        )

    async def record_usage(self, entry):
        self.usage.append(
            {
                "run_id": entry.run_id,
                "outcome": entry.outcome,
                "usage": dict(entry.usage),
                "expires_at": entry.expires_at,
            }
        )

    async def record_tool_call(self, entry):
        if self.fail_start is not None:
            raise self.fail_start
        self.audit_rows.append(entry)
        return len(self.audit_rows) - 1

    async def finalize_audit(self, run_id):
        """The adapter's pop semantics: one finalize per run; a second
        answers 0 (the count is on the run record)."""
        if run_id in self._finalized:
            return 0
        self._finalized.add(run_id)
        return len(self.audit_rows)

    async def verify_run_audit(self, run_id):
        from agent.run_store import AuditVerdict

        return AuditVerdict(run_id=run_id, expected_count=0, rows_checked=0, failures=())
