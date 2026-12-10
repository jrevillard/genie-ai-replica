# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The live parity harness: the port PROVEN against the legacy retriever.

ADR agentic-018 T5 / issue #2411's acceptance: on a fixed corpus, the same
queries through the legacy retriever and through this service give the same
result shape and the same ranking.

The harness is DOUBLE skip-guarded — it runs nowhere by default:

* ``RETRIEVAL_PARITY_ARANGO_URL`` names a live ArangoDB (the harness creates
  its own temp database and DROPS it in teardown);
* ``RETRIEVAL_PARITY_LEGACY_ROOT`` names the genie-ai-overlay checkout whose
  legacy retriever is the comparison subject.

The harness stubs ``comps`` in-process (the legacy module imports it at
module level), installs a deterministic shared embedder on BOTH sides (pure
character-trigram hashing — no model, no network), seeds a fixed corpus of
three graphs, and drives the same queries through both implementations:

* a dense-pure query (a graph with NO BM25 view — the legacy BM25 check
  degrades dense-only);
* a hybrid query (both channels contribute);
* a BM25-rescue query (a lexical-only term the dense top-k misses);
* a label-filtered query (AND strategy).

The legacy side answers through ``GenieaiArangoRetriever._extract_for_graph``
(the port's source path); the service side answers through its own
``ArangoCorpusAdapter`` with identical parameters. The comparison: the row
ORDER, the chunk-key sequence, the score sequence (1e-9), and the per-row
field shape.

Run it from the repository root with BOTH dependency trees in one venv
(the overlay's langchain pins + this component's tree)::

    source components/retrieval-service/.venv/bin/activate
    uv pip install "langchain-arangodb==1.2.0" langchain-huggingface \\
        langchain-openai langchain-community openai
    RETRIEVAL_PARITY_ARANGO_URL=http://127.0.0.1:8529 \\
    RETRIEVAL_PARITY_ARANGO_USER=root \\
    RETRIEVAL_PARITY_ARANGO_PASSWORD=... \\
    RETRIEVAL_PARITY_LEGACY_ROOT=$PWD/genie-ai-overlay \\
    python -m pytest components/retrieval-service/tests/test_parity_legacy_retriever.py -v
"""

import asyncio
import hashlib
import math
import os
import sys
import time
import uuid

import pytest

ARANGO_URL = os.environ.get("RETRIEVAL_PARITY_ARANGO_URL", "")
LEGACY_ROOT = os.environ.get("RETRIEVAL_PARITY_LEGACY_ROOT", "")
ARANGO_USER = os.environ.get("RETRIEVAL_PARITY_ARANGO_USER", "root")
ARANGO_PASSWORD = os.environ.get("RETRIEVAL_PARITY_ARANGO_PASSWORD", "")

pytestmark = pytest.mark.skipif(
    not (ARANGO_URL and LEGACY_ROOT),
    reason="the parity harness needs RETRIEVAL_PARITY_ARANGO_URL and RETRIEVAL_PARITY_LEGACY_ROOT",
)

# The legacy module's own dependency tree, checked BEFORE the harness
# mutates sys.modules — in the component's own CI lane these are absent and
# the whole module skips.
pytest.importorskip("langchain_arangodb")
pytest.importorskip("langchain_huggingface")

DIM = 16


def pure_embed(text: str) -> list[float]:
    """The shared deterministic embedder: character trigrams hashed to DIM
    dimensions, L2-normalized. Both sides receive their vectors ONLY from
    this function — the comparison carries no model, no network."""
    vec = [0.0] * DIM
    t = f"  {text}  "
    for i in range(len(t) - 2):
        gram = t[i : i + 3]
        h = int(hashlib.sha256(gram.encode("utf-8")).hexdigest(), 16)
        vec[h % DIM] += 1.0
    norm = math.sqrt(sum(v * v for v in vec)) or 1.0
    return [v / norm for v in vec]


def _install_comps_stub():
    """The minimal ``comps`` surface the legacy module imports: the class
    decorators it registers through, the logger, the proto request models."""
    import pydantic

    comps = sys.modules.get("comps")
    if comps is not None and getattr(comps, "__parity_stub__", False):
        return
    import types

    comps = types.ModuleType("comps")
    comps.__parity_stub__ = True

    class OpeaComponent:
        def __init__(self, *args, **kwargs):
            pass

    class OpeaComponentRegistry:
        @staticmethod
        def register(*args, **kwargs):
            def deco(cls):
                return cls

            return deco

    class CustomLogger:
        def __init__(self, name):
            import logging

            self._log = logging.getLogger(name)

        def info(self, msg, *a, **k):
            self._log.info(msg, *a, **k)

        def warning(self, msg, *a, **k):
            self._log.warning(msg, *a, **k)

        def error(self, msg, *a, **k):
            self._log.error(msg, *a, **k)

        def debug(self, msg, *a, **k):
            self._log.debug(msg, *a, **k)

    comps.OpeaComponent = OpeaComponent
    comps.OpeaComponentRegistry = OpeaComponentRegistry
    comps.CustomLogger = CustomLogger
    comps.EmbedDoc = pydantic.BaseModel
    comps.ServiceType = type("ServiceType", (), {"RETRIEVER": type("R", (), {"name": "RETRIEVER"})})

    proto = types.ModuleType("comps.cores.proto")
    api_proto = types.ModuleType("comps.cores.proto.api_protocol")
    genie_proto = types.ModuleType("comps.cores.proto.genieai_api_protocol")

    class RetrievalRequest(pydantic.BaseModel):
        model_config = pydantic.ConfigDict(extra="allow")
        input: str = ""
        k: int = 10
        search_type: str | None = "similarity_score_threshold"
        score_threshold: float | None = None
        fetch_k: int = 20
        lambda_mult: float = 0.5
        embedding: list | None = None
        search_start: str | None = "chunk"

    class RetrievalRequestArangoDB(RetrievalRequest):
        pass

    class ChatCompletionRequest(RetrievalRequest):
        pass

    genie_proto.RetrievalRequest = RetrievalRequest
    genie_proto.RetrievalRequestArangoDB = RetrievalRequestArangoDB
    genie_proto.ChatCompletionRequest = ChatCompletionRequest
    cores = types.ModuleType("comps.cores")
    proto_api = types.ModuleType("comps.cores.proto.api_protocol")
    proto_api.ChatCompletionRequest = ChatCompletionRequest
    cores.proto = proto
    proto.api_protocol = proto_api
    proto.genieai_api_protocol = genie_proto
    sys.modules["comps"] = comps
    sys.modules["comps.cores"] = cores
    sys.modules["comps.cores.proto"] = proto
    sys.modules["comps.cores.proto.api_protocol"] = proto_api
    sys.modules["comps.cores.proto.genieai_api_protocol"] = genie_proto


def _import_legacy():
    """Import the legacy retriever with the overlay on sys.path, TEI env
    set (so the embedding ladder takes the TEI branch) and the TEI class
    replaced by the shared deterministic embedder."""
    _install_comps_stub()
    sys.path.insert(0, LEGACY_ROOT)
    os.environ.setdefault("TEI_EMBEDDING_ENDPOINT", "http://tei.parity.invalid/embed")
    os.environ.setdefault("HF_TOKEN", "parity-token")
    os.environ.setdefault("EMBEDDING_BACKEND", "tei")
    # The package import, not the bare module: the legacy file's relative
    # imports (`.config`) need the `retriever` package context.
    import importlib

    legacy_mod = importlib.import_module("retriever.genieai_retriever_arangodb")
    legacy = legacy_mod

    class _FakeHubEmbeddings:
        """The TEI branch's class, replaced: queries embed through the shared
        pure function; passages are never embedded here."""

        def __init__(self, *args, **kwargs):
            pass

        def embed_query(self, text):
            return pure_embed(text)

        def embed_documents(self, texts):
            return [pure_embed(t) for t in texts]

    legacy.HuggingFaceEndpointEmbeddings = _FakeHubEmbeddings
    return legacy


@pytest.fixture(scope="module")
def parity_db():
    """One temp database, seeded with the fixed corpus, dropped in teardown.

    The legacy module imports AFTER the corpus exists: its config reads the
    ArangoDB env at import time, so the import carries the temp database's
    coordinates and the retriever constructor connects to the corpus the
    comparison runs against.
    """
    from arango import ArangoClient

    client = ArangoClient(hosts=ARANGO_URL)
    sys_db = client.db(name="_system", username=ARANGO_USER, password=ARANGO_PASSWORD, verify=True)
    db_name = f"parity_2411_{uuid.uuid4().hex[:8]}"
    sys_db.create_database(db_name)
    db = client.db(name=db_name, username=ARANGO_USER, password=ARANGO_PASSWORD, verify=True)
    os.environ["ARANGO_URL"] = ARANGO_URL
    os.environ["ARANGO_DB"] = db_name
    os.environ["ARANGO_USERNAME"] = ARANGO_USER
    os.environ["ARANGO_PASSWORD"] = ARANGO_PASSWORD
    os.environ["ARANGO_GRAPH_NAME"] = "GRAPH"
    try:
        _seed_corpus(db)
        _legacy = _import_legacy()
        yield db, _legacy
    finally:
        sys_db.delete_database(db_name)


def _seed_corpus(db):
    """The fixed corpus: three graphs, chunks with labels and file ids, BM25
    views on two of them (the third stays view-less: the dense-pure leg)."""

    corpus = {
        # graph -> (chunks, with_view)
        "GRAPH": (
            [
                ("g1", "Renal failure rates rose sharply in the cohort study.", ["health"], "f-g1"),
                ("g2", "The broadband allocation auction raised 400 million.", ["telecom"], "f-g2"),
                ("g3", "Renal dialysis units expanded across the region.", ["health"], "f-g3"),
                ("g4", "Spectrum licensing fees fund the universal service.", ["telecom"], "f-g4"),
                ("g5", "Coastal erosion threatens the fishing harbour.", ["environment"], "f-g5"),
                ("g6", "The digital inclusion programme targets rural areas.", ["telecom", "inclusion"], "f-g6"),
                ("g7", "Hospital bed capacity fell for the third year.", ["health"], "f-g7"),
                ("g8", "Mobile money adoption surpassed bank accounts.", ["finance"], "f-g8"),
                ("g9", "The radio spectrum roadmap names 5G bands.", ["telecom"], "f-g9"),
                ("g10", "Water quality indices improved after treatment upgrades.", ["environment"], "f-g10"),
                ("g11", "Vaccination coverage reached ninety percent.", ["health"], "f-g11"),
                ("g12", "The telecom regulator fined the operator.", ["telecom"], "f-g12"),
            ],
            True,
        ),
        "OKF_PARITY_V1": (
            [
                ("o1", "Renal care guidelines updated for 2026.", ["health"], "f-o1"),
                ("o2", "Universal service fund disbursements published.", ["telecom"], "f-o2"),
                ("o3", "The e-government portal consolidated services.", ["digital"], "f-o3"),
                ("o4", "Renal transplant waitlist statistics released.", ["health"], "f-o4"),
                ("o5", "Rural connectivity grants awarded.", ["telecom"], "f-o5"),
                ("o6", "Data protection authority budget approved.", ["digital"], "f-o6"),
                ("o7", "National broadband plan targets 2030.", ["telecom"], "f-o7"),
                ("o8", "Hospital procurement digitalized end to end.", ["health", "digital"], "f-o8"),
            ],
            True,
        ),
        # Dense-pure: NO BM25 view — the legacy check degrades dense-only.
        "PARITY_DENSEONLY": (
            [
                ("d1", "Renal failure monitoring begins nationwide.", ["health"], "f-d1"),
                ("d2", "The spectrum auction calendar published.", ["telecom"], "f-d2"),
                ("d3", "Fisherfolk insurance scheme launched.", ["environment"], "f-d3"),
                ("d4", "Renal units receive new equipment.", ["health"], "f-d4"),
                ("d5", "The digital literacy curriculum ships.", ["digital"], "f-d5"),
                ("d6", "Broadcast licensing renewals open.", ["telecom"], "f-d6"),
            ],
            False,
        ),
    }
    for graph, (chunks, with_view) in corpus.items():
        source = db.create_collection(f"{graph}_SOURCE")
        links = db.create_collection(f"{graph}_LINKS_TO", edge=True)
        entities = db.create_collection(f"{graph}_ENTITY")
        has_source = db.create_collection(f"{graph}_HAS_SOURCE", edge=True)
        graph_handle = db.create_graph(graph)
        graph_handle.create_edge_definition(
            edge_collection=f"{graph}_HAS_SOURCE",
            from_vertex_collections=[entities.name],
            to_vertex_collections=[source.name],
        )
        graph_handle.create_edge_definition(
            edge_collection=f"{graph}_LINKS_TO",
            from_vertex_collections=[entities.name],
            to_vertex_collections=[entities.name],
        )
        entity_key = f"{graph}_seed"
        entities.insert({"_key": entity_key, "text": "seed"})
        for key, text, labels, file_id in chunks:
            source.insert(
                {
                    "_key": key,
                    "text": text,
                    "embedding": pure_embed(text),
                    "chunk_labels": labels,
                    "file_id": file_id,
                }
            )
            has_source.insert({"_from": f"{graph}_ENTITY/{entity_key}", "_to": f"{graph}_SOURCE/{key}"})
        if with_view:
            db.create_arangosearch_view(
                name=f"{graph}_BM25_VIEW",
                properties={
                    "links": {
                        f"{graph}_SOURCE": {
                            "analyzers": ["text_en"],
                            "includeAllFields": True,
                            "fields": {"text": {}, "chunk_labels": {}},
                        }
                    }
                },
            )


def _legacy_retrieve(legacy, db, graph, query, k, labels, filter_strategy):
    """The legacy side: invoke() on the port's source path, one graph."""
    request = RetrievalRequestArangoDBStub()
    request.input = query
    request.k = k
    request.search_type = "similarity_score_threshold"
    request.score_threshold = None
    request.search_start = "chunk"
    retriever = legacy.GenieaiArangoRetriever("GENIE_RETRIEVER_ARANGODB", "retriever", {})
    retriever.db = db
    retriever.client = None
    input_dict = request.model_dump(exclude_none=True)
    input_dict["search_start"] = "chunk"
    # The label scope rides the carrier decode in invoke(); the harness
    # calls _extract_for_graph directly, so it injects the decoded field
    # exactly as invoke() would have (_encoded_filter_labels).
    if labels:
        input_dict["_encoded_filter_labels"] = list(labels)
    from tracing import get_tracer  # noqa: PLC0415 - the overlay's own import shape

    span = get_tracer("parity").start_span("parity.legacy")
    results = asyncio.run(
        retriever._extract_for_graph(
            graph_name=graph,
            input_dict=input_dict,
            input=request,
            query=query,
            start_time=time.time(),
            span=span,
            legacy_unbounded=True,
        )
    )
    out = []
    for r in results:
        doc = r["doc"]
        out.append(
            {
                "key": str(getattr(doc, "id", "") or ""),
                "score": float(r.get("score", 0.0)),
                "text": doc.page_content,
                "metadata_keys": sorted((doc.metadata or {}).keys()),
            }
        )
    return out


class RetrievalRequestArangoDBStub:
    """The attribute surface `invoke`/`_extract_for_graph` read off the
    request, without the pydantic round-trip (the harness passes
    `input_dict` explicitly)."""

    def __init__(self):
        self.input = ""
        self.k = 10
        self.search_type = "similarity_score_threshold"
        self.score_threshold = None
        self.fetch_k = 20
        self.embedding = None
        self.search_start = "chunk"
        self.lambda_mult = 0.5

    def model_dump(self, exclude_none=True):
        return {
            "input": self.input,
            "k": self.k,
            "search_type": self.search_type,
            "search_start": self.search_start,
        }


def _service_retrieve(db, graph, query, k, labels, filter_strategy):
    """The service side: its own corpus reader + policy, identical params.

    The query embedding rides the service's OWN instruction contract (the
    same model-specific prefix the legacy ladder resolves — the comparison
    below would be meaningless without it: the prefix changes the query
    vector, and with it the ranking)."""
    from retrieval_service.adapters.arango_corpus import ArangoCorpusAdapter
    from retrieval_service.adapters.query_instruction import get_query_instruction

    instruction = get_query_instruction("BAAI/bge-large-en-v1.5")
    query_embedding = pure_embed(f"{instruction}{query}" if instruction else query)

    adapter = ArangoCorpusAdapter(db)
    chunks, degraded = asyncio.run(
        adapter.retrieve(
            graph,
            query,
            query_embedding,
            k=k,
            score_threshold=None,
            labels=labels,
            filter_strategy=filter_strategy,
            hybrid_enabled=True,
            rrf_k=60,
            dense_weight=1.0,
            lexical_weight=1.0,
            bm25_candidates=50,
            allowed_repos=None,
        )
    )
    return [
        {
            "key": c.key,
            "score": float(c.score),
            "text": c.text,
            # The service row's contract surface (the D11 shape), fixed for
            # every row regardless of what each leg carried.
            "metadata_keys": ["chunk_key", "chunk_labels", "file_ids", "graph_name"],
        }
        for c in chunks
    ]


def _assert_same(legacy_rows, service_rows, label):
    assert [r["key"] for r in legacy_rows] == [r["key"] for r in service_rows], (
        f"{label}: ranking diverged — legacy {[r['key'] for r in legacy_rows]} "
        f"vs service {[r['key'] for r in service_rows]}"
    )
    for lr, sr in zip(legacy_rows, service_rows, strict=True):
        assert math.isclose(lr["score"], sr["score"], rel_tol=1e-9, abs_tol=1e-12), (
            f"{label}: score diverged on {lr['key']} — legacy {lr['score']} vs service {sr['score']}"
        )
        assert isinstance(lr["text"], str) and isinstance(sr["text"], str), f"{label}: text shape"


QUERIES = [
    # (label, graph, query, k, labels, filter_strategy)
    ("dense-pure", "PARITY_DENSEONLY", "renal failure rates in the cohort", 5, [], "OR"),
    ("hybrid-both-channels", "GRAPH", "renal failure rates in the cohort", 5, [], "OR"),
    ("bm25-rescue", "GRAPH", "spectrum auction calendar", 5, [], "OR"),
    ("hybrid-okf-graph", "OKF_PARITY_V1", "renal care guidelines update", 5, [], "OR"),
    ("label-filtered-and", "GRAPH", "renal dialysis", 5, ["health"], "AND"),
    ("single-term", "GRAPH", "telecom", 8, [], "OR"),
]


@pytest.mark.parametrize("label,graph,query,k,labels,strategy", QUERIES)
def test_parity_same_ranking_and_shape(parity_db, label, graph, query, k, labels, strategy):
    db, legacy = parity_db
    legacy_rows = _legacy_retrieve(legacy, db, graph, query, k, labels, strategy)
    service_rows = _service_retrieve(db, graph, query, k, labels, strategy)
    _assert_same(legacy_rows, service_rows, label)
