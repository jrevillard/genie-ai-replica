# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The TEI embedding adapter: the prefixed query, the [[floats]] shape, the
honest failure on a non-200 or misshaped body."""

import asyncio
import json

import httpx
import pytest

from retrieval_service.adapters.tei.query_instruction import get_query_instruction
from retrieval_service.adapters.tei.tei_embedding import TeiEmbeddingAdapter


@pytest.fixture(autouse=True)
def _pin_default_embed_model(monkeypatch):
    # The instruction table keys on the ACTIVE model id, read from the env:
    # pin the recorded default so the assertions cannot drift with the CI
    # environment's own TEI_EMBED_MODEL / override rows.
    monkeypatch.delenv("TEI_EMBED_MODEL", raising=False)
    monkeypatch.delenv("EMBEDDING_QUERY_INSTRUCTIONS", raising=False)


def _run_embed(handler, bearer=""):
    adapter = TeiEmbeddingAdapter("http://tei.test/embed", transport=httpx.MockTransport(handler), bearer=bearer)
    return asyncio.run(adapter.embed_query("renal failure rates"))


def test_bge_model_resolves_the_built_in_instruction():
    assert get_query_instruction("BAAI/bge-large-en-v1.5") == (
        "Represent this sentence for searching relevant passages: "
    )


def test_instructionless_model_embeds_raw():
    assert get_query_instruction("BAAI/bge-m3") is None


def test_user_override_wins_over_the_built_in_table():
    # Ported behavior, not the module docstring's claim: the entry-level
    # strip() eats a trailing space in the INSTRUCTION too ("bge-large=Custom: "
    # resolves to "Custom:"). The agent twin behaves identically.
    assert get_query_instruction("BAAI/bge-large-en-v1.5", overrides_raw="bge-large=Custom: ") == "Custom:"


def test_prefixed_text_is_what_reaches_tei():
    captured = {}

    def handler(request: httpx.Request) -> httpx.Response:
        captured["body"] = json.loads(request.content)
        return httpx.Response(200, json=[[0.1, 0.2, 0.3]])

    result = _run_embed(handler)
    assert captured["body"] == {
        "inputs": ["Represent this sentence for searching relevant passages: renal failure rates"]
    }
    assert result.raw_text == "renal failure rates"
    assert result.prefixed_text.startswith("Represent this sentence")
    assert result.embedding == [0.1, 0.2, 0.3]


def test_no_bearer_no_authorization_header():
    captured = {}

    def handler(request: httpx.Request) -> httpx.Response:
        captured["headers"] = dict(request.headers)
        return httpx.Response(200, json=[[0.1]])

    _run_embed(handler)
    assert "authorization" not in {k.lower() for k in captured["headers"]}


def test_bearer_rides_the_header():
    captured = {}

    def handler(request: httpx.Request) -> httpx.Response:
        captured["headers"] = dict(request.headers)
        return httpx.Response(200, json=[[0.1]])

    _run_embed(handler, bearer="gw")
    assert captured["headers"].get("authorization") == "Bearer gw"


def test_non_200_raises_naming_status_and_endpoint():
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(503, text="busy")

    with pytest.raises(RuntimeError, match="HTTP 503"):
        _run_embed(handler)


def test_misshaped_body_raises_not_empty_embedding():
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={"embeddings": [[0.1]]})

    with pytest.raises(RuntimeError, match="unexpected response shape"):
        _run_embed(handler)
