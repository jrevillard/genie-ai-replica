# The corpus split (agent reads behind retrieval-service) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The agent stops reading the corpus itself: `search_knowledge` and the legacy read call retrieval-service's versioned `POST /v1/retrieve` / `POST /v1/read` through a thin HTTP client behind the unchanged `DocumentCapabilityPort`; the five corpus adapters, the lazy `<GRAPH>_BM25_VIEW` creation and the interim per-repo fence are deleted, the agent's corpus Arango grant is revoked, and the `RETRIEVER_*`/`RERANKING_*` parity manifest becomes retrieval-service's.

**Architecture:** The agent keeps deciding (`search_knowledge.py` keeps its outcome mapping, abstention reasons, budget cuts and per-hit fence), and the reaching moves behind one new leaf adapter, `capabilities/adapters/retrieval_service.py`, which speaks the retrieval-service contract over the existing `ModelTransport` seam (`post_json`). The retriever's knobs (`k`, `score_threshold`, strategy, hybrid weights, TEI endpoints) stop being agent env: they are the service's deployment configuration, the agent sends only what is per-call (query, graphs, allowed repos, k, labels, filter strategy). The confidence-time calibrator stays on the agent (the service deliberately does not carry it), re-homed into a small pure module so config B's `score_calibrator` surface survives the adapter deletion.

**Tech Stack:** Python 3.11 + pydantic v2 (contract shapes), FastAPI (retrieval-service surface, untouched), pytest (agent-service + retrieval-service + config-validator suites), Jest (config-validator), Helm 4 (chart render gates), docker-compose.

**Spec:** GitLab issue #2464 (body + the orchestrator scope directive), `docs/adr/agentic-018-agentic-platform-target.md` (T5, the keep/lose/gain table), `docs/adr/agentic-017-data-ownership-and-autonomy.md` (D9, D11, D12, D19).

## Global Constraints

- English only for every shared artifact: code, comments, commit messages, the MR body.
- KISS/LEAN: the smallest change that satisfies the issue; no speculative abstractions, no scope expansion. If the honest fix needs a migration or protocol change beyond this scope, escalate instead.
- Do not widen the diff: anything else noticed becomes a new issue (`status::backlog`), never an edit here.
- The legacy retriever (`genie-ai-overlay/retriever/**`) is NOT touched.
- Never push to `main` or `release/*`; never merge, never enable auto-merge.
- Every new env knob on both deployment surfaces: compose row (agent/service block) + chart row + parity allowlist entry, or `chart:parity` fails.
- One task = one commit; each task ends green (its test command passes).
- Keep the `DocumentCapabilityPort` surface (`search_knowledge`, `read_source`) unchanged.
- Authorization is derived once on the agent: the per-row fence stays in the executor, `allowed_repos` is the ceiling handed to the service.

## Review Focus

- **Service outage / non-200 answers** (503 `service_unconfigured`, 422 `reranker_input_too_long`, 500, connection refused): the agent maps them onto its existing outcomes (transient failure, or the recorded abstention) instead of crashing or silently emptying.
- **Empty rows but a degraded channel** (`degraded: {"bm25": [...]}`): must map to `degraded_availability` only when hits exist, exactly the recorded rule.
- **A row with no `file_ids`** (unresolvable chunk): skipped with a warning, never cited with an empty identity; all-selected-unresolvable is `no_resolvable_candidates`.
- **A caller whose `allowed_repos` is empty** (legacy corpus, no OKF repos): the request must not send an empty ceiling that would narrow the legacy corpus away — the ceiling is only sent when the caller's scope actually carries repository rows.
- **A foreign repository in the response** (the service narrowed wrongly, or a proxy widened): the executor's per-hit fence drops it; the capability itself must not re-admit it.
- Timeouts: the retrieve/read call runs under the operation budget (`run_within_deadline`), never with its own unbounded timeout.
- **A multi-graph caller**: the service runs a Level-2 RRF merge and truncates the merged pool to `k` before reranking, where the old agent reranked the union of every graph's top-k. With one graph the pools are identical; with several, the reranked pool is smaller and the selected documents may differ. Verify against the equivalence fixture on a fixed corpus and record the delta in the MR if it is observable.
- **More than 64 authorized graphs**: the service's contract caps `graph_names` at 64. The client slices into batches and merges the rows by descending score, so a large OKF scope still answers.

---

### Task 1: Re-home the embedding-instruction contract and the score calibrator into the agent's own core modules

**Files:**
- Create: `components/agent-service/capabilities/embedding_instruction.py`
- Create: `components/agent-service/capabilities/score_calibration.py`
- Delete: `components/agent-service/capabilities/adapters/query_instruction.py`
- Modify: `components/agent-service/capabilities/search_knowledge.py:91-98` (the `score_calibrator` property)
- Modify: `components/agent-service/measurement/noagent/pipeline.py:290-320` (the `create` docstring + `capability.score_calibrator` argument)
- Test: `components/agent-service/tests/test_query_instruction.py` (re-point), `components/agent-service/tests/test_reranking_strategies.py` (the two calibration tests move to the new module)

**Interfaces:**
- Consumes: nothing (pure modules).
- Produces:
  - `capabilities/embedding_instruction.py`: `DEFAULT_EMBED_MODEL: str`, `get_query_instruction(model_id: str, overrides_raw: str | None = None) -> str`, `resolve_embed_model(env=None) -> str` (reads `TEI_EMBED_MODEL`, `EMBEDDING_QUERY_INSTRUCTIONS`).
  - `capabilities/score_calibration.py`: `class ScoreCalibrator` with `@classmethod from_env(cls, env=None) -> "ScoreCalibrator"` (reads `RERANKER_SCORE_CALIBRATION`, `RERANKER_SCORE_TEMPERATURE`) and `__call__(self, score: float) -> float`.
  - `SearchKnowledgeCapability.__init__(..., score_calibrator: ScoreCalibrator | None = None)`; `score_calibrator` property returns the injected instance (or a no-op calibrator).

- [ ] **Step 1: Write the failing tests**

```python
# components/agent-service/tests/test_query_instruction.py (header unchanged, import re-pointed)
from capabilities.embedding_instruction import (
    DEFAULT_EMBED_MODEL,
    get_query_instruction,
    resolve_embed_model,
)

def test_resolve_embed_model_reads_the_env_knob(monkeypatch):
    monkeypatch.setenv("TEI_EMBED_MODEL", "BAAI/bge-large-en-v1.5")
    assert resolve_embed_model() == "BAAI/bge-large-en-v1.5"

def test_resolve_embed_model_falls_back_to_the_recorded_default(monkeypatch):
    monkeypatch.delenv("TEI_EMBED_MODEL", raising=False)
    assert resolve_embed_model() == DEFAULT_EMBED_MODEL

def test_deployer_override_wins_over_the_table():
    assert get_query_instruction("BAAI/bge-large-en-v1.5", "bge-large=CUSTOM") == "CUSTOM"
```

```python
# components/agent-service/tests/test_score_calibration.py (new file)
import math
import pytest
from capabilities.score_calibration import ScoreCalibrator

def test_none_calibration_returns_the_raw_score():
    calibrate = ScoreCalibrator.from_env({"RERANKER_SCORE_CALIBRATION": "none"})
    assert calibrate(0.674801) == 0.674801

def test_sigmoid_calibration_maps_for_confidence():
    calibrate = ScoreCalibrator.from_env({"RERANKER_SCORE_CALIBRATION": "sigmoid", "RERANKER_SCORE_TEMPERATURE": "1.0"})
    assert calibrate(0.0) == pytest.approx(0.5)
    assert calibrate(-10000.0) == pytest.approx(0.0)
    assert calibrate(10000.0) == pytest.approx(1.0)

def test_temperature_scales_the_sigmoid():
    warm = ScoreCalibrator.from_env({"RERANKER_SCORE_CALIBRATION": "sigmoid", "RERANKER_SCORE_TEMPERATURE": "2.0"})
    assert warm(1.0) == pytest.approx(1 / (1 + math.exp(-0.5)))
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `cd components/agent-service && python -m pytest tests/test_query_instruction.py tests/test_score_calibration.py -q`
Expected: FAIL with `ModuleNotFoundError: No module named 'capabilities.embedding_instruction'` (and `capabilities.score_calibration`).

- [ ] **Step 3: Create the two modules**

```python
# capabilities/embedding_instruction.py
# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The embedding query-instruction contract, ported from the recorded query path.

The recorded contract is MODEL-SPECIFIC: many embedding models are
trained contrastively or with task-specific instructions, so queries and
passages sit on opposite sides of the vector space at inference. The model
card specifies that queries must be prefixed with a specific string while
passages MUST NOT receive it. The prefix applies to the query only -
passages are embedded raw at ingestion.

Resolution order (first match wins):

1. the deployer overrides (``EMBEDDING_QUERY_INSTRUCTIONS``, comma-separated
   ``substring=instruction`` pairs);
2. the built-in table (substring match; most-specific entries declared first).

A model with no entry gets NO prefix: the query is embedded raw. The table
and the resolution semantics are the recorded ones
(``genie-ai-overlay/core/embedding_query_prefix.py``); the query embedding
is now computed by retrieval-service, which carries this same contract.
"""

import os

DEFAULT_EMBED_MODEL = "BAAI/bge-large-en-v1.5"

_INSTRUCTIONS = (
    ("bge-large", "Represent this sentence for searching relevant passages: "),
)

def get_query_instruction(model_id: str, overrides_raw: str | None = None) -> str:
    """The instruction prefix for ``model_id`` under the recorded resolution order."""
    if overrides_raw is None:
        overrides_raw = os.getenv("EMBEDDING_QUERY_INSTRUCTIONS", "").strip()
    for pair in (p.strip() for p in overrides_raw.split(",") if p.strip()):
        substring, _, instruction = pair.partition("=")
        if substring and substring in model_id:
            return instruction
    for substring, instruction in _INSTRUCTIONS:
        if substring in model_id:
            return instruction
    return ""

def resolve_embed_model(env=None) -> str:
    """The active embedding model id: ``TEI_EMBED_MODEL`` or the code default."""
    source = os.environ if env is None else env
    return str(source.get("TEI_EMBED_MODEL", DEFAULT_EMBED_MODEL))
```

(The table in `_INSTRUCTIONS` is copied VERBATIM from `adapters/query_instruction.py` before deleting it; the excerpt above shows the shape, the implementer copies every entry.)

```python
# capabilities/score_calibration.py
# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The confidence-time score calibration, as the recorded query path measured it.

`RERANKER_SCORE_CALIBRATION` maps a raw reranker score for CONFIDENCE use
only - never for selection comparisons or ordering, which the retrieval
service owns. `none` (the deployed default) keeps the raw score;
`sigmoid` maps it through `1/(1+exp(-score/temperature))` with overflow
saturation.

The retrieval-service deliberately does not carry this: no consumer in
that component computes a confidence. The agent is the consumer (config B's
source_documents scores and the retrieval confidence aggregate), so the
contract lives here, in the agent's own core.
"""

import math
import os

class ScoreCalibrator:
    """A calibrated view of one score, built once per assembly from the env."""

    def __init__(self, calibration: str = "none", temperature: float = 1.0):
        self._calibration = (calibration or "none").strip().lower()
        self._temperature = temperature or 1.0

    @classmethod
    def from_env(cls, env=None) -> "ScoreCalibrator":
        source = os.environ if env is None else env
        return cls(
            calibration=str(source.get("RERANKER_SCORE_CALIBRATION", "none")),
            temperature=float(source.get("RERANKER_SCORE_TEMPERATURE", "1.0") or "1.0"),
        )

    def __call__(self, score: float) -> float:
        try:
            score = float(score)
        except (TypeError, ValueError):
            return 0.0
        if self._calibration != "sigmoid":
            return score
        try:
            return 1.0 / (1.0 + math.exp(-score / self._temperature))
        except OverflowError:
            return 0.0 if score < 0 else 1.0
```

- [ ] **Step 4: Re-wire the capability and the pipeline**

In `capabilities/search_knowledge.py`, replace the constructor and the property:

```python
    @property
    def score_calibrator(self):
        """The confidence-time score calibrator (see ``score_calibration``).

        The capability itself never calibrates - calibration is a
        confidence-time concern, never a selection one; the no-agent
        pipeline reads this narrow surface and applies it to the scores it
        surfaces, nothing else."""
        return self._score_calibrator

    def __init__(
        self,
        retrieval: "RetrievalServiceSource",
        score_calibrator=None,
    ):
        self._retrieval = retrieval
        self._score_calibrator = score_calibrator or ScoreCalibrator()
```

and in the body use `retrieval` (Task 2 re-wires `_run`; this task only moves the calibrator and the instruction module, keeping the existing adapter-driven body compiling until Task 2).

In `measurement/noagent/pipeline.py`, keep `capability.score_calibrator` as the one reader (the pipeline must not read the calibration knobs a second time) and update the `create` docstring: the capability's INJECTED calibrator (`capabilities.score_calibration.ScoreCalibrator`) is the single owner, not a reranking adapter.

- [ ] **Step 5: Delete the instruction adapter**

`git rm components/agent-service/capabilities/adapters/query_instruction.py`. Nothing else imports it (verified: `env_config.py` docstring mentions it only).

- [ ] **Step 6: Run the tests to verify they pass**

Run: `cd components/agent-service && python -m pytest tests/test_query_instruction.py tests/test_score_calibration.py tests/test_measurement_noagent_pipeline.py -q`
Expected: PASS.

Note (ruling): `test_the_prefix_applies_to_the_query_only` exercises `TeiEmbeddingAdapter`, a corpus adapter Task 4 deletes, so it moves out of `test_query_instruction.py` and goes with the adapter in Task 4's suite deletion. The re-pointed file keeps the table/parser/resolution cases against the new module.

`capabilities/embedding_instruction.py` is a core module of the boundary (like `citations.py`), not a port: it is declared in `SERVICE_LAYOUT.core_modules` (`tests/test_architecture.py`) in this task, or R1 flags it as an unclassified internal module. `env_config.py`'s docstring pointer to `adapters/query_instruction.py` is re-pointed to the new module in the same commit.

- [ ] **Step 7: Commit**

```bash
git add -A components/agent-service/capabilities components/agent-service/measurement components/agent-service/tests
git commit -m "refactor(agent): the instruction contract and the confidence calibrator live in the agent's own core"
```

---

### Task 2: The retrieval-service client port and adapter, and `search_knowledge` on top of it

**Files:**
- Modify: `components/agent-service/capabilities/retrieval.py` (replace the embedding/reranking/leg-retriever protocols with the retrieval-service port; keep `RerankerInputTooLongError`)
- Create: `components/agent-service/capabilities/adapters/retrieval_service.py`
- Modify: `components/agent-service/capabilities/search_knowledge.py` (`_run` drives the port)
- Modify: `components/agent-service/capabilities/adapters/env_config.py` (drop `ArangoConfig`'s corpus fields + `k`/`score_threshold`/`num_centroids`/`search_*`/`distance_strategy`/`use_approx_search`/`filter_strategy`, drop `EmbeddingConfig`; keep the retrieval-service URL knob)
- Test: `components/agent-service/tests/test_search_knowledge.py` (fixtures re-pointed), `components/agent-service/tests/test_adapters_env_config.py`

**Interfaces:**
- Consumes: Task 1's `ScoreCalibrator`.
- Produces:
  - `capabilities/retrieval.py`:
    ```python
    class RerankerInputTooLongError(Exception): ...
    @dataclass(frozen=True)
    class RetrievedRow:
        chunk_key: str; text: str; score: float
        chunk_labels: list = field(default_factory=list)
        file_ids: list = field(default_factory=list)
        graph_name: str = ""
        repo_id: str | None = None
        bundle_version: int | None = None
        chunk_embedding: list | None = None
        query_embedding: list | None = None
    @dataclass(frozen=True)
    class RetrieveAnswer:
        rows: tuple[RetrievedRow, ...]
        degraded: tuple[str, ...] = ()
    @runtime_checkable
    class RetrievalServiceSource(Protocol):
        async def retrieve(self, *, query: str, graph_names: list[str], allowed_repos: list[str] | None, k: int, labels: list[str], filter_strategy: str | None = None) -> RetrieveAnswer: ...
        async def read(self, *, graph_name: str, file_id: str, max_chunks: int, allowed_repos: list[str] | None = None) -> tuple[str, bool]: ...
    ```
  - `capabilities/adapters/retrieval_service.py`: `class RetrievalServiceAdapter` implementing the port over `ModelTransport.post_json`, constructor `(base_url: str, transport, timeout_s: float)`; raises `RerankerInputTooLongError` on the 422 `reranker_input_too_long` body, `TransientError` on every other non-200 or transport failure.
  - `env_config.py`: `class RetrievalServiceConfig` with `base_url` read from `AGENT_RETRIEVAL_SERVICE_URL` (no default; empty = unconfigured, refused at assembly like the other base URLs).

- [ ] **Step 1: Write the failing tests**

The equivalence rule first: same documents, same order. Assert that the payload the client sends is exactly the pool the old adapter reranked: `k` is the operation budget's `max_results`, `rerank: true` rides every request (the agent always reranked, the service's default is false), and `allowed_repos` is the caller's repo ids or omitted.

```python
# components/agent-service/tests/test_adapters_retrieval_service.py (new)
import asyncio
import pytest
from capabilities.adapters.retrieval_service import RetrievalServiceAdapter
from capabilities.contract import TransientError
from capabilities.retrieval import RerankerInputTooLongError

class FakeTransport:
    def __init__(self, status=200, body=None):
        self.status, self.body, self.calls = status, body, []
    async def post_json(self, url, headers, payload, timeout_s):
        self.calls.append((url, payload))
        return self.status, self.body

def test_retrieve_posts_the_contract_and_reads_the_rows():
    transport = FakeTransport(body={"results": [
        {"chunk_key": "c1", "text": "t", "score": 0.9, "chunk_labels": [], "file_ids": ["f1"],
         "graph_name": "GRAPH", "concept_id": "f1", "repo_id": "r1", "bundle_version": 3,
         "chunk_embedding": None, "query_embedding": [0.1]},
    ], "degraded": {"bm25": ["GRAPH"]}})
    adapter = RetrievalServiceAdapter("http://retrieval.invalid", transport, timeout_s=5)
    answer = asyncio.run(adapter.retrieve(query="q", graph_names=["GRAPH"], allowed_repos=["r1"], k=20, labels=[]))
    url, payload = transport.calls[0]
    assert url == "http://retrieval.invalid/v1/retrieve"
    assert payload == {
        "query": "q", "graph_names": ["GRAPH"], "allowed_repos": ["r1"],
        "k": 20, "labels": [], "rerank": True,
    }  # filter_strategy is omitted when the caller passes none (the service default applies)
    assert answer.rows[0].repo_id == "r1" and answer.degraded == ("bm25",)

def test_allowed_repos_none_is_omitted_not_sent_empty():
    transport = FakeTransport(body={"results": [], "degraded": {}})
    adapter = RetrievalServiceAdapter("http://retrieval.invalid", transport, timeout_s=5)
    asyncio.run(adapter.retrieve(query="q", graph_names=["GRAPH"], allowed_repos=None, k=20, labels=[]))
    assert "allowed_repos" not in transport.calls[0][1]

def test_reranker_input_too_long_422_is_the_recorded_abstention_type():
    transport = FakeTransport(status=422, body={"error": "reranker_input_too_long", "message": "x"})
    adapter = RetrievalServiceAdapter("http://retrieval.invalid", transport, timeout_s=5)
    with pytest.raises(RerankerInputTooLongError):
        asyncio.run(adapter.retrieve(query="q", graph_names=["GRAPH"], allowed_repos=None, k=20, labels=[]))

def test_unconfigured_503_is_transient_naming_the_error():
    transport = FakeTransport(status=503, body={"error": "service_unconfigured", "missing": ["TEI_EMBEDDING_ENDPOINT"]})
    adapter = RetrievalServiceAdapter("http://retrieval.invalid", transport, timeout_s=5)
    with pytest.raises(TransientError, match="service_unconfigured"):
        asyncio.run(adapter.retrieve(query="q", graph_names=["GRAPH"], allowed_repos=None, k=20, labels=[]))

def test_read_posts_the_read_contract_and_returns_content_and_truncation():
    transport = FakeTransport(body={"graph_name": "GRAPH", "file_id": "f1", "content": "a\n\nb", "truncated": True, "chunk_count": 3})
    adapter = RetrievalServiceAdapter("http://retrieval.invalid", transport, timeout_s=5)
    assert asyncio.run(adapter.read(graph_name="GRAPH", file_id="f1", max_chunks=2)) == ("a\n\nb", True)
    assert transport.calls[0][0] == "http://retrieval.invalid/v1/read"

def test_read_refusal_404_maps_to_the_reader_contract():
    transport = FakeTransport(status=404, body={"error": "read_refused"})
    adapter = RetrievalServiceAdapter("http://retrieval.invalid", transport, timeout_s=5)
    assert asyncio.run(adapter.read(graph_name="GRAPH", file_id="f1", max_chunks=5)) == ("", False)
```

- [ ] **Step 2: Run to verify failure**

Run: `cd components/agent-service && python -m pytest tests/test_adapters_retrieval_service.py -q`
Expected: FAIL, `ModuleNotFoundError: No module named 'capabilities.adapters.retrieval_service'`.

- [ ] **Step 3: Write the port and the adapter**

`capabilities/retrieval.py` keeps only the shapes above (the docstring rewritten: the ports the search capability drives retrieval-service through). `capabilities/adapters/retrieval_service.py`:

```python
# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The retrieval-service adapter: the agent's one door to the corpus.

Reaches retrieval-service's versioned contract (ADR agentic-018 T5) over the
shared HTTP transport seam: ``POST /v1/retrieve`` and ``POST /v1/read``. The
service holds the deployment's corpus credential - this client carries none,
and the caller's derived scope travels only as the ``allowed_repos`` ceiling.
"""

from capabilities.contract import OperationName, TransientError
from capabilities.retrieval import RerankerInputTooLongError, RetrieveAnswer, RetrievedRow


class RetrievalServiceAdapter:
    def __init__(self, base_url: str, transport, timeout_s: float):
        self._base_url = base_url.rstrip("/")
        self._transport = transport
        self._timeout_s = timeout_s

    async def retrieve(self, *, query, graph_names, allowed_repos, k, labels, filter_strategy=None) -> RetrieveAnswer:
        payload = {"query": query, "graph_names": list(graph_names), "k": k, "labels": list(labels), "rerank": True}
        if allowed_repos is not None:
            payload["allowed_repos"] = list(allowed_repos)
        if filter_strategy is not None:
            payload["filter_strategy"] = filter_strategy
        rows: list[RetrievedRow] = []
        degraded: set[str] = set()
        # The contract caps graph_names at 64; a wider scope is sliced and
        # the batches merged by descending score (the reranked scores are
        # comparable across batches - one reranker served them all). A
        # single batch keeps the service's own order untouched.
        graph_list = list(graph_names)
        batches = [graph_list[start : start + 64] for start in range(0, len(graph_list), 64)]
        for batch_graphs in batches:
            batch = dict(payload, graph_names=batch_graphs)
            status, body = await self._transport.post_json(f"{self._base_url}/v1/retrieve", {}, batch, self._timeout_s)
            if status == 422 and isinstance(body, dict) and body.get("error") == "reranker_input_too_long":
                raise RerankerInputTooLongError(str(body.get("message", "")))
            if status != 200:
                raise TransientError(
                    f"retrieval-service answered {status}: {body}",
                    operation=OperationName.SEARCH_KNOWLEDGE,
                )
            rows.extend(RetrievedRow(**row) for row in body.get("results", []))
            degraded.update((body.get("degraded") or {}).keys())
        if len(batches) > 1:
            rows.sort(key=lambda row: row.score, reverse=True)
        return RetrieveAnswer(rows=tuple(rows), degraded=tuple(sorted(degraded)))

    async def read(self, *, graph_name, file_id, max_chunks, allowed_repos=None) -> tuple[str, bool]:
        payload = {"graph_name": graph_name, "file_id": file_id, "max_chunks": max_chunks}
        if allowed_repos is not None:
            payload["allowed_repos"] = list(allowed_repos)
        status, body = await self._transport.post_json(
            f"{self._base_url}/v1/read", {}, payload, self._timeout_s
        )
        if status == 404:
            # A ceiling refusal is indistinguishable from a missing read
            # (the service's anti-oracle rule): the reader contract answers
            # empty, and the executor's empty_is_degradation decides.
            return "", False
        if status != 200:
            raise TransientError(f"retrieval-service read answered {status}: {body}", operation=OperationName.READ_SOURCE)
        return str(body.get("content") or ""), bool(body.get("truncated"))
```

(`RetrievedRow(**row)` tolerates the service's extra `concept_id` field only if the dataclass carries it — add `concept_id: str | None = None` to the dataclass, mirroring the contract.)

- [ ] **Step 4: Re-wire `search_knowledge._run` on the port**

Replace the embedding/leg loop/rerank body with one retrieve call (the outcome mapping stays as it is today):

```python
        labels = list(context.requested_labels)
        allowed = sorted(context.authorized_identities.repo_ids) or None
        try:
            answer = await self._retrieval.retrieve(
                query=request.query.text,
                graph_names=list(context.authorized_graph_names),
                allowed_repos=allowed,
                k=budget.max_results,
                labels=labels,
            )
        except RerankerInputTooLongError:
            logger.warning("abstained.reason=reranker_input_too_long")
            logger.info(RERANKER_INPUT_TOO_LONG_ABSTENTION_TEXT)
            return self._insufficient(request, "reranker_input_too_long", abstention_sink)
        except Exception as e:
            raise TransientError(f"the retrieval stage failed: {e}", operation=OperationName.SEARCH_KNOWLEDGE) from e
        if not answer.rows:
            logger.warning("abstained.reason=no_documents_retrieved")
            return self._insufficient(request, "no_documents_retrieved", abstention_sink)
        degraded = bool(answer.degraded)
        hits = []
        for row in answer.rows:
            if not row.file_ids:
                logger.warning(f"skipped candidate with no resolvable file_id: key={row.chunk_key!r} graph={row.graph_name}")
                continue
            try:
                if row.repo_id:
                    provenance = OkfConceptProvenance(concept_id=row.file_ids[0], repo_id=row.repo_id, bundle_version=row.bundle_version)
                else:
                    provenance = LegacyFileProvenance(file_id=row.file_ids[0])
                hits.append(SearchHit(provenance=provenance, text=row.text, score=row.score))
            except ValidationError as error:
                raise TransientError(f"the corpus served a hit that does not match the contract: {error}", operation=OperationName.SEARCH_KNOWLEDGE) from error
        if not hits:
            logger.warning("abstained.reason=no_resolvable_candidates")
            return self._insufficient(request, "no_resolvable_candidates", abstention_sink)
        truncated = self._apply_result_budget(hits, budget)
        ...
```

Note: the service's own default is `rerank: false`, so the client sends `rerank: true` on every request — the agent's recorded path ALWAYS reranked, and the equivalence the issue demands ("the same documents as before the split") needs the reranked pool. The `k` the client sends is the operation budget's `max_results`: the old agent's reranked pool was `max(k, 3)` candidates with `k = 20`, and the budget's `max_results` is the ceiling the caller asked for. Keep the recorded reason strings that remain reachable; the `reranker_selected_nothing` case (a reranker that selected nothing) now surfaces as empty rows → `no_documents_retrieved`, so the dead branch goes with a comment naming where it moved.

- [ ] **Step 5: Shrink `env_config.py`**

`ArangoConfig` loses every corpus field: it becomes the STORE config only (`url`, `username`, `password`, `database`) plus the posture flag the assembly still needs:

```python
@dataclass(frozen=True)
class ArangoConfig:
    """The agent's OWN run store (ADR-017 D2): connection, credential, database.

    The corpus reads no longer happen here - they go through
    retrieval-service (`AGENT_RETRIEVAL_SERVICE_URL`), which owns the corpus
    credential and the `RETRIEVER_*` knob family."""

    url: str
    username: str
    password: str | None
    database: str
    graph_name: str
    okf_identity_enabled: bool

    @classmethod
    def load(cls, env=None) -> "ArangoConfig":
        source = os.environ if env is None else env
        return cls(
            url=str(source.get("ARANGO_URL", "http://localhost:8529")),
            username=str(source.get("ARANGO_USERNAME", "root")),
            password=source.get("ARANGO_PASSWORD"),
            database=str(source.get("ARANGO_DB", "genie-ai")),
            # Not a corpus read: the executor's legacy-corpus rule compares it
            # against the authorized set, and the memory scope filters on it.
            graph_name=str(source.get("ARANGO_GRAPH_NAME", "GRAPH")),
            okf_identity_enabled=str(source.get("OKF_ENABLED", "0")).strip() == "1",
        )
```

Keep `HybridConfig`/`RerankingConfig`/`AdaptiveConfig`/`ModelEndpointConfig` OUT of the agent only if nothing else in the agent reads them (the assembly will stop; the tests are rewritten). `EmbeddingConfig` is deleted. Add:

```python
@dataclass(frozen=True)
class RetrievalServiceConfig:
    """The retrieval-service the agent reads the corpus behind (ADR agentic-018 T5)."""

    base_url: str
    timeout_seconds: float

    @classmethod
    def load(cls, env=None) -> "RetrievalServiceConfig":
        source = os.environ if env is None else env
        return cls(
            base_url=str(source.get("AGENT_RETRIEVAL_SERVICE_URL", "")).strip(),
            timeout_seconds=float(source.get("AGENT_RETRIEVAL_TIMEOUT_SECONDS", "120")),
        )
```

- [ ] **Step 6: Update the test fixtures**

`tests/test_search_knowledge.py`: replace `FakeEmbedding`/`FakeReranking`/`FakeDbFactory`/`_split_db`/`make_capability` with one `FakeRetrievalService` recording calls and answering a scripted `RetrieveAnswer`/`(content, truncated)`; the tests keep their names and their asserted outcomes (empty → `no_documents_retrieved`; degraded channel with hits → `degraded_availability`; row without `file_ids` skipped; all-unresolvable → `no_resolvable_candidates`; budget truncation flags; contract-invalid row → `TransientError`). Delete the tests whose subject was an adapter being deleted (BM25 view creation, per-leg fan-out, embedding prefix) and keep a comment-free final state (no "removed in #2464" markers in the code; the issue records the history).

- [ ] **Step 7: Run the suites**

Run: `cd components/agent-service && python -m pytest tests/test_search_knowledge.py tests/test_adapters_env_config.py tests/test_adapters_retrieval_service.py -q`
Expected: PASS.

- [ ] **Step 8: Commit**

```bash
git add -A components/agent-service
git commit -m "feat(agent): the corpus reads go behind retrieval-service's versioned contract (ADR-018 T5)"
```

---

### Task 3: `read_source` behind `POST /v1/read`, and the executor's chunk port replaced

**Files:**
- Modify: `components/agent-service/capabilities/sources.py` (`ChunkReader` stays the port NAME; its docstring now names the retrieval-service read)
- Modify: `components/agent-service/capabilities/executor.py:191-218` (the legacy read path passes `allowed_repos`)
- Modify: `components/agent-service/assembly.py` (`chunks=LegacyChunkAdapter(...)` → `chunks=self.retrieval` or the retrieval adapter instance)
- Delete: `components/agent-service/capabilities/adapters/chunks.py`
- Test: `components/agent-service/tests/test_adapters_chunks.py` (delete; its subject moves), `components/agent-service/tests/test_sources.py` (pairs updated), `components/agent-service/tests/test_executor.py` (read path)

**Interfaces:**
- Consumes: Task 2's `RetrievalServiceAdapter.read(graph_name, file_id, max_chunks, allowed_repos=None)`.
- Produces: `ChunkReader.read_chunks(graph_name: str, file_id: str, max_chunks: int, allowed_repos: list[str] | None = None) -> tuple[str, bool]` (the extra keyword is optional so the executor threads the caller's ceiling without changing the port's other implementers' call shape).

- [ ] **Step 1: Write the failing test**

```python
# components/agent-service/tests/test_executor.py (added case)
def test_the_legacy_read_threads_the_callers_repository_ceiling():
    seen = {}
    class Chunks:
        async def read_chunks(self, graph_name, file_id, max_chunks, allowed_repos=None):
            seen["allowed_repos"] = allowed_repos
            return "text", False
    context = CallerContext(
        authorized_graph_names=("GRAPH",),
        authorized_repos=(AuthorizedRepo(repo_id="r1", graph_name="GRAPH"),),
    )
    executor = AuthorizedExecutor(context, bearer=None, legacy_graph_name="GRAPH",
        docrepo=resolved_metadata_source("f1"), okf=object(), chunks=Chunks(), search_port=object())
    asyncio.run(executor.read_source(context, ReadSourceInput(target=LegacyFileRef(file_id="f1")),
        OperationBudget(timeout_ms=5000, max_results=5, max_result_bytes=1000)))
    assert seen["allowed_repos"] == ["r1"]
```

- [ ] **Step 2: Run to verify it fails**

Run: `cd components/agent-service && python -m pytest tests/test_executor.py -q -k ceiling`
Expected: FAIL (`TypeError: read_chunks() got an unexpected keyword argument` or `KeyError: 'allowed_repos'`).

- [ ] **Step 3: Implement**

In `executor.py`, the legacy read leg:

```python
                chunks_task = group.create_task(
                    self._chunks.read_chunks(
                        self._legacy_graph_name, file_id, budget.max_results, allowed_repos=allowed
                    )
                )
```

with `allowed = sorted(self._authorized_repos) or None` computed once beside the authorized sets (the ceiling the agent derived; the service may narrow, never widen).

In `sources.py`, the port docstring: "Reads one legacy file's chunks through retrieval-service's `POST /v1/read` (the corpus credential is the service's; the caller's ceiling rides `allowed_repos`)."

In `assembly.py`, `chunks` is the retrieval adapter instance (the same one the search capability drives): one client, one door.

- [ ] **Step 4: Run to verify it passes**

Run: `cd components/agent-service && python -m pytest tests/test_executor.py tests/test_sources.py -q`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add -A components/agent-service
git commit -m "feat(agent): the legacy source read goes through retrieval-service's /v1/read"
```

---

### Task 4: Delete the corpus adapters, the lazy BM25 view creation and the interim fence; re-wire the assembly

**Files:**
- Delete: `components/agent-service/capabilities/adapters/{arango_retrieval,tei_reranking,tei_embedding}.py`
- Modify: `components/agent-service/assembly.py` (`build_search_capability`, `build_stateless_adapters`, `_LegRetrieverFactory`, `_arango_db_factory`'s corpus branch)
- Modify: `components/agent-service/tests/test_architecture.py` (`KNOWN_ADAPTER_IMPORTERS` shrinks to what remains)
- Delete/replace tests: `tests/test_retrieval_semantics.py`, `tests/test_reranking_strategies.py`, `tests/test_adapters_tei_bearer.py`, `tests/test_equivalence_v02.py`'s adapter cases (keep the preparation ones), `tests/test_aql_call_shapes.py` (its sweep over `capabilities/` still runs; the doubles go with the suites)
- Test: `components/agent-service/tests/test_architecture.py`

**Interfaces:**
- Consumes: Tasks 2–3.
- Produces: `assembly.build_search_capability(env=None)` returning `SearchKnowledgeCapability(RetrievalServiceAdapter(...), ScoreCalibrator.from_env(env))`; a planted-violation architecture test proving the deleted modules cannot be imported back.

- [ ] **Step 1: Write the failing architecture test**

```python
def test_the_agent_tree_carries_no_corpus_adapter(tmp_path: Path) -> None:
    """The split's rule: the corpus adapters are gone and stay gone. A planted
    module importing any of them is reported."""
    planted = tmp_path / "capabilities" / "adapters"
    planted.mkdir(parents=True)
    (planted / "sneak.py").write_text("from capabilities.adapters.arango_retrieval import ArangoRetrievalAdapter\n")
    violations = _internal_violations(
        SERVICE.name, ["capabilities.adapters.sneak"], (SERVICE_LAYOUT.leaf_adapters,), _graph_from(tmp_path)
    )
    assert violations
```

plus the direct assertion over the real tree:

```python
def test_the_corpus_adapters_do_not_exist() -> None:
    for name in ("arango_retrieval", "tei_reranking", "tei_embedding", "query_instruction", "chunks"):
        assert not (SERVICE / "capabilities" / "adapters" / f"{name}.py").exists()
```

- [ ] **Step 2: Run to verify it fails**

Run: `cd components/agent-service && python -m pytest tests/test_architecture.py -q -k corpus_adapters`
Expected: FAIL (the files still exist).

- [ ] **Step 3: Delete the adapters and re-wire the assembly**

```bash
git rm components/agent-service/capabilities/adapters/arango_retrieval.py \
       components/agent-service/capabilities/adapters/tei_reranking.py \
       components/agent-service/capabilities/adapters/tei_embedding.py
```

In `assembly.py`:

```python
def build_search_capability(env=None, transport=None):
    """The search capability's wiring: the retrieval-service client and the
    confidence calibrator. The corpus credential, the TEI endpoints and the
    RETRIEVER_* family are the SERVICE's deployment configuration now."""
    source = os.environ if env is None else env
    service = RetrievalServiceConfig.load(source)
    if not service.base_url:
        raise ValueError(
            "AGENT_RETRIEVAL_SERVICE_URL must be set: the corpus reads go through retrieval-service"
        )
    if transport is None:
        transport = HttpxTransport(ModelEndpointConfig.load(source).tls_verify)
    return SearchKnowledgeCapability(
        RetrievalServiceAdapter(service.base_url, transport, service.timeout_seconds),
        ScoreCalibrator.from_env(source),
    )
```

and `build_stateless_adapters` drops the corpus factory: one `_arango_db_factory(arango_config, request_timeout=...)` for the store, `chunks=<the same retrieval adapter>` (build it once and hand both), and `legacy_graph_name` stays (the executor's legacy-corpus rule still compares it against the authorized set).

- [ ] **Step 4: Delete the adapter-only test suites**

`git rm tests/test_retrieval_semantics.py tests/test_reranking_strategies.py tests/test_adapters_tei_bearer.py tests/test_adapters_chunks.py`; from `tests/test_equivalence_v02.py`, delete the cases whose subject is a deleted adapter and keep the preparation cases (the file's docstring shrinks accordingly). Any helper those files shared with the kept suites moves into the kept suite that uses it.

- [ ] **Step 5: Run the full agent suite**

Run: `cd components/agent-service && python -m pytest tests/ -q`
Expected: PASS (architecture, aql-shape, executor, app, probe, runtimes suites green).

- [ ] **Step 6: Commit**

```bash
git add -A components/agent-service
git commit -m "refactor(agent): delete the corpus adapters, the lazy BM25 view creation and the interim fence (D11/D19)"
```

---

### Task 5: Revoke the agent's corpus grant in the run-store migration

**Files:**
- Modify: `components/gov-chat-backend/scripts/run-store/000-provision-agent-store.js` (drop the `corpusDatabase` grant)
- Test: `components/gov-chat-backend/__tests__/scripts/run-store-migration.test.js`

**Interfaces:**
- Consumes: nothing new.
- Produces: `wantedGrants(manifest, env)` returns only the store's grants; the corrective sweep clears any corpus-level grant left by an older deployment.

- [ ] **Step 1: Update the test (it changes an assertion, so it fails against today's code)**

```js
    // The corpus interim grant is REVOKED (ADR-017 D19, the corpus split):
    // the agent's credential holds nothing outside its own store.
    expect(db.calls.filter((call) => call === 'grant:genie-ai:*:ro')).toEqual([]);
    expect(db.grants['genie-ai']).toBeUndefined();
```

and in the stale-grant test, seed `'genie-ai': { permission: 'ro', collections: {} }` and assert `clear:genie-ai:*` ran.

- [ ] **Step 2: Run to verify it fails**

Run: `cd components/gov-chat-backend && npx jest __tests__/scripts/run-store-migration.test.js -t "provisions the store"`
Expected: FAIL (`grant:genie-ai:*:ro` was made).

- [ ] **Step 3: Implement**

```js
/** The wanted grants: [{database, collection|null, grant}]. A null
 * collection is the database-level grant. The corpus database is NOT
 * among them: the corpus reads go through retrieval-service since the
 * corpus split (ADR-017 D19 - no foreign grants), and the corrective
 * sweep below clears any interim grant an older deployment left. */
function wantedGrants(manifest) {
  return [
    { database: manifest.database, collection: null, grant: 'ro' },
    ...manifest.agentCollections.map((collection) => ({
      database: manifest.database,
      collection,
      grant: 'rw'
    }))
  ];
}
```

Caller: `const grants = wantedGrants(manifest);` and `ARANGO_DB` is no longer read by the script (drop it from the run-store Job's env in Task 6).

- [ ] **Step 4: Run to verify it passes**

Run: `cd components/gov-chat-backend && npx jest __tests__/scripts/run-store-migration.test.js`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add -A components/gov-chat-backend
git commit -m "feat(run-store): revoke the agent's corpus grant - no foreign grants (ADR-017 D19)"
```

---

### Task 6: The deployment surfaces — compose, chart, ansible, allowlist

**Files:**
- Modify: `docker-compose.yaml` (agent block: drop the corpus rows; retrieval block: add `RETRIEVER_ARANGO_K`, `RETRIEVER_ARANGO_SCORE_THRESHOLD`; agent runtime row `AGENT_RETRIEVAL_SERVICE_URL`)
- Modify: `charts/genieai-umbrella/templates/services/agent-service.yaml` (drop corpus rows + the value sweep over them; add the URL row + the agent→retrieval NetworkPolicy egress row)
- Modify: `charts/genieai-umbrella/templates/services/retrieval-service.yaml` (ingress admits agent-service; add the two knob rows)
- Modify: `charts/genieai-umbrella/templates/migrate/run-store-migrations-job.yaml` (drop the ARANGO_DB env row)
- Modify: `charts/genieai-umbrella/Chart.yaml` (version + appVersion bump) and `genie-ai-deploy` overlay version if a checkout is present (it is not in this worktree: skip and note it)
- Modify: `deploy/ansible/templates/env.j2` (agent section: add `AGENT_RETRIEVAL_SERVICE_URL={{ agent_retrieval_service_url | default('http://retrieval-service:7010') }}`)
- Modify: `env` (documented rows), `scripts/ci/config-parity-allowlist.json` (agent: drop `CORPUS_ARANGO_DB`, `TEI_*_ENDPOINT` rows that no longer apply if they leave compose; add `AGENT_RETRIEVAL_SERVICE_URL` mayDiffer; retrieval: add the two knob rows if they differ)
- Modify: `.gitlab-ci.yml` (re-measure `--min-compared`)

**Interfaces:**
- Consumes: Tasks 2–5's knob names.
- Produces: the surfaces carrying exactly what the code reads.

- [ ] **Step 1: Render before**

Run: `helm dependency update charts/genieai-umbrella && rtk proxy helm template test charts/genieai-umbrella -n genieai --kube-version $(cat charts/ci/kube-version) $(cat charts/ci/render-base-flags) --set opea.enabled=true --set opea.legacyQuery.enabled=true --set okf.enabled=true --set agent.enabled=true --set agent.webSearch.enabled=true $(cat charts/ci/render-agent-flags) --set opea.gpu.nodeHost=https://gpu.ci-render.local:444 > /tmp/before.yaml` and keep it.

- [ ] **Step 2: Edit the compose agent block**

Delete the rows `TEI_EMBEDDING_ENDPOINT`, `TEI_RERANKING_ENDPOINT`, `CORPUS_ARANGO_DB`, and the whole retrieval/rerank family block (`RETRIEVER_*` … `EMBEDDING_QUERY_INSTRUCTIONS`). Add:

```yaml
      # The retrieval-service the corpus reads go behind (ADR agentic-018 T5):
      # the service holds the corpus credential, the agent holds only its own
      # store's. Unset = the run surface refuses (503 naming the knob).
      - AGENT_RETRIEVAL_SERVICE_URL=${AGENT_RETRIEVAL_SERVICE_URL:-}
```

Add to the retrieval-service block, beside the other forwarded family rows:

```yaml
      - RETRIEVER_ARANGO_K=${RETRIEVER_ARANGO_K:-20}
      - RETRIEVER_ARANGO_SCORE_THRESHOLD=${RETRIEVER_ARANGO_SCORE_THRESHOLD:-0.2}
```

- [ ] **Step 3: Edit the chart templates**

`agent-service.yaml`: delete the family rows from `$knobEnv` and the four-value sweep; delete `CORPUS_ARANGO_DB`, `TEI_EMBEDDING_ENDPOINT`, `TEI_RERANKING_ENDPOINT` from `$addressEnv`; add:

```hcl
    (dict "name" "AGENT_RETRIEVAL_SERVICE_URL" "value" (include "genieai-umbrella.serviceURL" (dict "root" . "name" "retrieval-service" "port" 7010)))
```

and in the agent NetworkPolicy egress:

```yaml
    # The retrieval-service (AGENT_RETRIEVAL_SERVICE_URL): the corpus reads.
    # Peer half of that service's ingress row - one without the other passes
    # every render gate and silently drops the traffic.
    - to:
        - podSelector:
            matchLabels:
              genieai.io/component: retrieval-service
      ports:
        - protocol: TCP
          port: 7010
```

`retrieval-service.yaml`: replace `ingress: []` with the agent-service peer and add the two rows (`RETRIEVER_ARANGO_K`, `RETRIEVER_ARANGO_SCORE_THRESHOLD`) from the same values keys the agent template used.

- [ ] **Step 4: Bump the chart version**

`Chart.yaml`: `version: 0.2.N+1`, `appVersion` mirrors it. (Read the current values first; the tip is 0.2.243 or higher.)

- [ ] **Step 5: Render after and inspect**

Run the same command into `/tmp/after.yaml`, then `diff /tmp/before.yaml /tmp/after.yaml`. Classify every line before proceeding: the agent loses the family rows, gains the URL; retrieval gains the ingress row and two rows.

- [ ] **Step 6: Run the parity gates and re-measure the floor**

Run: `python3 scripts/ci/config-parity-check.py /tmp/after.yaml --min-compared=423` and `python3 scripts/ci/agent-knob-parity.py /tmp/after.yaml`.
Expected: the second re-points at retrieval-service (Task 7) and passes there; the first reports the measured count (adjust the documented floor and its comment to the measured number once, with the delta explained).

- [ ] **Step 7: Commit**

```bash
git add -A docker-compose.yaml charts .gitlab-ci.yml scripts/ci/config-parity-allowlist.json deploy/ansible/templates/env.j2 env
git commit -m "feat(deploy): the agent reads the corpus behind retrieval-service (chart 0.2.N+1)"
```

---

### Task 7: The parity manifest becomes retrieval-service's

**Files:**
- Modify: `tests/config-validator/parity-manifest.json` (the family rows' `source` → retrieval-service config, `consumers` lose `"agent"` where the agent no longer reads; the agent keeps only what it still reads: `RERANKER_SCORE_CALIBRATION`, `RERANKER_SCORE_TEMPERATURE`; `TEI_EMBED_MODEL`/`EMBEDDING_QUERY_INSTRUCTIONS` move with the service)
- Modify: `tests/config-validator/validators/validate-agent-parity-manifest.js` (`ENV_CONFIG_FILE` → `components/retrieval-service/retrieval_service/config.py` + `.../adapters/query_instruction.py`; `AGENT_COMPOSE_SERVICE` stays for the calibration rows, a second service constant for retrieval)
- Modify: `tests/config-validator/__tests__/agent-parity-manifest.test.js` (fixtures re-pointed)
- Modify: `scripts/ci/agent-knob-parity.py` (judge the rendered retrieval-service workload for rows whose consumers include `"retriever"` or `"retrieval-service"`; the agent workload for the two calibration rows)
- Modify: `components/agent-service/CLAUDE.md`, `components/agent-service/capabilities/CLAUDE.md`, `components/retrieval-service/README.md` (the manifest's owner is now the service), `docker-compose.yaml` (the family comment)

**Interfaces:**
- Consumes: Task 6's rendered surfaces.
- Produces: the manifest naming retrieval-service as the reader of the family; the three gates re-pointed and green.

- [ ] **Step 1: Update the test fixtures first**

`agent-parity-manifest.test.js`: the fixture tree copies `components/retrieval-service/retrieval_service/config.py` (and its `adapters/query_instruction.py`) instead of the agent's `env_config.py` where the test is about the family; the calibration rows keep the agent fixture. Run it red:
`cd tests/config-validator && npx jest __tests__/agent-parity-manifest.test.js`

- [ ] **Step 2: Move the rows**

For each family row the agent no longer reads, set `consumers` without `"agent"` and `source` to `components/retrieval-service/retrieval_service/config.py` (or `.../adapters/query_instruction.py` for the instruction pair). `RERANKER_SCORE_CALIBRATION`/`RERANKER_SCORE_TEMPERATURE` keep `"agent"` and their `source` becomes `components/agent-service/capabilities/score_calibration.py`.

- [ ] **Step 3: Re-point the validator**

```js
const ENV_CONFIG_FILE = 'components/retrieval-service/retrieval_service/config.py';
const QUERY_INSTRUCTION_FILE = 'components/retrieval-service/retrieval_service/adapters/query_instruction.py';
const RETRIEVAL_COMPOSE_SERVICE = 'retrieval-service';
```

Gate (b) sweeps the service files for the family rows and the agent's `score_calibration.py` for the two calibration rows (the source field already routes each row's file). Gate (a)'s agent half applies only to rows whose consumers include `"agent"` (the two calibration rows); the retriever half is unchanged; a new retrieval-service half checks the family rows in the compose retrieval block.

- [ ] **Step 4: Re-point the chart gate**

`agent-knob-parity.py`: generalize `agent_workload` into `workload_for(docs, component)`; judge the retrieval-service workload (`genieai.io/component: retrieval-service`) for rows consumed by `retriever`/`retrieval-service`, and the agent workload for the calibration rows.

- [ ] **Step 5: Run the gates**

Run: `cd tests/config-validator && npx jest __tests__/agent-parity-manifest.test.js` then with the render: `python3 scripts/ci/agent-knob-parity.py /tmp/after.yaml`.
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add -A tests/config-validator scripts/ci components/agent-service/CLAUDE.md components/agent-service/capabilities/CLAUDE.md components/retrieval-service/README.md docker-compose.yaml
git commit -m "feat(parity): the RETRIEVER_*/RERANKING_* manifest is retrieval-service's"
```

---

### Task 8: Documentation and changelog

**Files:**
- Modify: `CHANGELOG.md` (one entry under Unreleased)
- Modify: `components/retrieval-service/README.md` ("the agent keeps its own adapters until #2464" is no longer true)
- Modify: `components/agent-service/CLAUDE.md`, `components/agent-service/capabilities/CLAUDE.md` (the adapter table)
- Modify: `docs/adr/agentic-018-agentic-platform-target.md`? NO — the ADR is a decision record; it is not edited for status.

- [ ] **Step 1: CHANGELOG**

```markdown
### Changed

- **The agent reads the corpus behind retrieval-service.** The agentic tier no longer connects to the corpus database itself: its search and source reads go through retrieval-service's versioned `POST /v1/retrieve` and `POST /v1/read`, the corpus credential stays with the service, and the agent's database grant is now scoped to its own run store (`RETRIEVER_*`/`RERANKING_*` tuning moves to the retrieval-service deployment). Deployers: agent deployments must carry `AGENT_RETRIEVAL_SERVICE_URL` and run the retrieval-service; the agent's Arango user no longer needs the corpus grant.
```

(Read `RELEASE.md`'s rules before writing: user-facing only, deployer actions kept.)

- [ ] **Step 2: The CLAUDE.md tables**

`components/agent-service/CLAUDE.md`: the adapters line loses the five deleted modules and names `retrieval_service.py`; the env-knob paragraph now says the family is retrieval-service's and the agent reads only the retrieval-client URL and the calibration pair.

- [ ] **Step 3: Commit**

```bash
git add -A CHANGELOG.md components/agent-service/CLAUDE.md components/agent-service/capabilities/CLAUDE.md components/retrieval-service/README.md
git commit -m "docs(agent): the corpus split - changelog and component guides"
```

---

### Task 9: The final battery

- [ ] **Step 1: The agent suite**

Run: `cd components/agent-service && python -m pytest tests/ -q`
Expected: PASS.

- [ ] **Step 2: The retrieval-service suite**

Run: `cd components/retrieval-service && python -m pytest tests/ -q`
Expected: PASS.

- [ ] **Step 3: The config-validator suite**

Run: `cd tests/config-validator && npm test`
Expected: PASS.

- [ ] **Step 4: The backend run-store suite**

Run: `cd components/gov-chat-backend && npx jest __tests__/scripts/`
Expected: PASS.

- [ ] **Step 5: The chart render + parity gates**

Run the Task 6 render and both gates.
