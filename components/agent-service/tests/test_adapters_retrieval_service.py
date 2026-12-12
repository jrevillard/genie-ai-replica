# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The retrieval-service client: the agent's one door to the corpus.

The contract shapes are the service's versioned ones (ADR agentic-018 T5):
``POST /v1/retrieve`` and ``POST /v1/read``. The tests pin the payload the
client sends (the per-call fields only - the deployment's tuning stays on
the service), the response mapping, and the failure classes the capability
maps onto its recorded outcomes.
"""

import asyncio

import pytest

from capabilities.adapters.retrieval_service import RetrievalServiceAdapter
from capabilities.contract import TransientError
from capabilities.retrieval import RerankerInputTooLongError


class FakeTransport:
    def __init__(self, status=200, body=None):
        self.status, self.body, self.calls = status, body, []

    async def post_json(self, url, headers, payload, timeout_s):
        self.calls.append((url, headers, payload, timeout_s))
        return self.status, self.body


def adapter(transport):
    return RetrievalServiceAdapter("http://retrieval.invalid", transport, timeout_s=5)


def test_retrieve_posts_the_contract_and_reads_the_rows():
    transport = FakeTransport(
        body={
            "results": [
                {
                    "chunk_key": "c1",
                    "text": "t",
                    "score": 0.9,
                    "chunk_labels": [],
                    "file_ids": ["f1"],
                    "graph_name": "GRAPH",
                    "concept_id": "f1",
                    "repo_id": "r1",
                    "bundle_version": 3,
                    "chunk_embedding": None,
                    "query_embedding": [0.1],
                },
            ],
            "degraded": {"bm25": ["GRAPH"]},
        }
    )
    answer = asyncio.run(
        adapter(transport).retrieve(
            query="q", graph_names=["GRAPH"], allowed_repos=["r1"], k=20, labels=[]
        )
    )
    url, headers, payload, timeout_s = transport.calls[0]
    assert url == "http://retrieval.invalid/v1/retrieve"
    assert payload == {
        "query": "q",
        "graph_names": ["GRAPH"],
        "allowed_repos": ["r1"],
        "k": 20,
        "labels": [],
        "rerank": True,
    }
    assert timeout_s == 5
    assert answer.rows[0].repo_id == "r1" and answer.rows[0].concept_id == "f1"
    assert answer.degraded == ("bm25",)


def test_allowed_repos_none_is_omitted_not_sent_empty():
    transport = FakeTransport(body={"results": [], "degraded": {}})
    asyncio.run(
        adapter(transport).retrieve(
            query="q", graph_names=["GRAPH"], allowed_repos=None, k=20, labels=[]
        )
    )
    assert "allowed_repos" not in transport.calls[0][2]


def test_k_none_is_omitted_so_the_service_pool_stays_its_deployment_value():
    """The operation budget caps the RESULT, never the candidate pool: sending
    it as ``k`` would shrink the dense top-k, the fusion cut and the rerank
    input to the hit cap, silently changing which documents the reranker can
    promote."""
    transport = FakeTransport(body={"results": [], "degraded": {}})
    asyncio.run(
        adapter(transport).retrieve(
            query="q", graph_names=["GRAPH"], allowed_repos=None, k=None, labels=[]
        )
    )
    assert "k" not in transport.calls[0][2]


def test_filter_strategy_rides_only_when_given():
    transport = FakeTransport(body={"results": [], "degraded": {}})
    client = adapter(transport)
    asyncio.run(
        client.retrieve(
            query="q", graph_names=["GRAPH"], allowed_repos=None, k=5, labels=[], filter_strategy="AND"
        )
    )
    assert transport.calls[0][2]["filter_strategy"] == "AND"
    asyncio.run(
        client.retrieve(query="q", graph_names=["GRAPH"], allowed_repos=None, k=5, labels=[])
    )
    assert "filter_strategy" not in transport.calls[1][2]


def test_reranker_input_too_long_422_is_the_recorded_abstention_type():
    transport = FakeTransport(status=422, body={"error": "reranker_input_too_long", "message": "x"})
    with pytest.raises(RerankerInputTooLongError):
        asyncio.run(
            adapter(transport).retrieve(
                query="q", graph_names=["GRAPH"], allowed_repos=None, k=20, labels=[]
            )
        )


def test_unconfigured_503_is_transient_naming_the_error():
    transport = FakeTransport(
        status=503, body={"error": "service_unconfigured", "missing": ["TEI_EMBEDDING_ENDPOINT"]}
    )
    with pytest.raises(TransientError, match="service_unconfigured"):
        asyncio.run(
            adapter(transport).retrieve(
                query="q", graph_names=["GRAPH"], allowed_repos=None, k=20, labels=[]
            )
        )


def test_a_wider_graph_scope_is_batched_at_the_contract_cap():
    """The service's contract caps graph_names at 64: a wider scope is sliced,
    and the batches' rows merge by descending score."""
    graphs = [f"G{index:03d}" for index in range(65)]
    bodies = [
        {"results": [{"chunk_key": "a", "text": "a", "score": 0.1, "graph_name": "G000"}], "degraded": {}},
        {
            "results": [{"chunk_key": "b", "text": "b", "score": 0.9, "graph_name": "G064"}],
            "degraded": {"bm25": ["G064"]},
        },
    ]

    class BatchedTransport:
        def __init__(self):
            self.calls = []

        async def post_json(self, url, headers, payload, timeout_s):
            self.calls.append(payload)
            return 200, bodies[len(self.calls) - 1]

    transport = BatchedTransport()
    answer = asyncio.run(
        adapter(transport).retrieve(
            query="q", graph_names=graphs, allowed_repos=None, k=5, labels=[]
        )
    )
    assert len(transport.calls) == 2
    assert len(transport.calls[0]["graph_names"]) == 64
    assert transport.calls[1]["graph_names"] == ["G064"]
    assert [row.chunk_key for row in answer.rows] == ["b", "a"]
    assert answer.degraded == ("bm25",)


def test_read_posts_the_read_contract_and_returns_content_and_truncation():
    transport = FakeTransport(
        body={"graph_name": "GRAPH", "file_id": "f1", "content": "a\n\nb", "truncated": True, "chunk_count": 3}
    )
    result = asyncio.run(
        adapter(transport).read(graph_name="GRAPH", file_id="f1", max_chunks=2)
    )
    assert result == ("a\n\nb", True)
    url, _headers, payload, _timeout = transport.calls[0]
    assert url == "http://retrieval.invalid/v1/read"
    assert payload == {"graph_name": "GRAPH", "file_id": "f1", "max_chunks": 2}


def test_read_threads_the_ceiling_when_given():
    transport = FakeTransport(body={"content": "x", "truncated": False})
    asyncio.run(
        adapter(transport).read(graph_name="GRAPH", file_id="f1", max_chunks=2, allowed_repos=["r1"])
    )
    assert transport.calls[0][2]["allowed_repos"] == ["r1"]


def test_read_refusal_404_maps_to_the_reader_contract():
    transport = FakeTransport(status=404, body={"error": "read_refused"})
    assert asyncio.run(
        adapter(transport).read(graph_name="GRAPH", file_id="f1", max_chunks=5)
    ) == ("", False)


def test_read_non_200_is_transient():
    transport = FakeTransport(status=500, body={"error": "boom"})
    with pytest.raises(TransientError):
        asyncio.run(adapter(transport).read(graph_name="GRAPH", file_id="f1", max_chunks=5))


class _ConnDown:
    async def post_json(self, url, headers, payload, timeout_s):
        raise ConnectionError("All connection attempts failed")


class _TimesOut:
    async def post_json(self, url, headers, payload, timeout_s):
        raise TimeoutError("timed out")


@pytest.mark.parametrize("transport", [_ConnDown(), _TimesOut()], ids=["connect", "timeout"])
def test_a_transport_failure_is_transient_on_both_paths(transport):
    """The one door to the corpus: a down or slow service must be the
    contract's transient failure, never a raw driver exception that escapes
    the dispatcher's mapping and kills the run."""
    with pytest.raises(TransientError):
        asyncio.run(
            adapter(transport).retrieve(query="q", graph_names=["GRAPH"], allowed_repos=None, k=None, labels=[])
        )
    with pytest.raises(TransientError):
        asyncio.run(adapter(transport).read(graph_name="GRAPH", file_id="f1", max_chunks=5))


def test_a_200_with_a_non_json_object_body_is_transient_not_an_attribute_error():
    transport = FakeTransport(status=200, body=None)
    with pytest.raises(TransientError):
        asyncio.run(
            adapter(transport).retrieve(query="q", graph_names=["GRAPH"], allowed_repos=None, k=None, labels=[])
        )
    with pytest.raises(TransientError):
        asyncio.run(adapter(transport).read(graph_name="GRAPH", file_id="f1", max_chunks=5))
