# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The v1 contract: unknown fields refused, graph names AQL-safe, bounds enforced,
the D11 row shape serializing."""

import pytest
from pydantic import ValidationError

from retrieval_service.contract import ReadRequest, RetrievedRow, RetrieveRequest, RetrieveResponse


def _retrieve(**overrides):
    body = {"query": "q", "graph_names": ["GRAPH"]}
    body.update(overrides)
    return RetrieveRequest.model_validate(body)


def test_extra_field_is_refused_not_compared():
    # P9/T12: a body that carries an identity-shaped field is refused as an
    # unknown field, never read.
    with pytest.raises(ValidationError, match="user_id"):
        _retrieve(user_id="someone")


def test_bad_graph_name_character_refused():
    with pytest.raises(ValidationError, match="Invalid graph name"):
        _retrieve(graph_names=['GRAPH"}'])


def test_empty_query_refused():
    with pytest.raises(ValidationError):
        _retrieve(query="")


def test_k_bounds_enforced():
    with pytest.raises(ValidationError):
        _retrieve(k=0)
    with pytest.raises(ValidationError):
        _retrieve(k=101)


def test_empty_graph_names_refused():
    with pytest.raises(ValidationError):
        _retrieve(graph_names=[])


def test_blank_allowed_repos_entry_refused():
    with pytest.raises(ValidationError, match="non-empty"):
        _retrieve(allowed_repos=["repo-a", "  "])


def test_empty_allowed_repos_set_survives_as_empty():
    # [] is a fence to nothing (apply_ceiling narrows to zero), NOT the
    # no-fence None: the validator must not conflate the two (#2837).
    assert _retrieve(allowed_repos=[]).allowed_repos == []


def test_defaults_carry_the_ported_shape():
    req = _retrieve()
    assert req.k == 10
    assert req.labels == []
    assert req.rerank is False
    assert req.embedding is None
    assert req.filter_strategy is None
    assert req.allowed_repos is None


def test_row_serializes_the_d11_shape():
    row = RetrievedRow(
        chunk_key="k1",
        text="t",
        score=0.9,
        chunk_labels=["health"],
        file_ids=["f1"],
        graph_name="GRAPH",
        concept_id="f1",
        repo_id="repo-1",
        bundle_version=7,
    )
    payload = row.model_dump()
    assert payload["file_ids"] == ["f1"]
    assert payload["chunk_labels"] == ["health"]
    assert payload["chunk_embedding"] is None
    assert payload["query_embedding"] is None


def test_response_degraded_report_defaults_empty():
    assert RetrieveResponse(results=[]).degraded == {}


def test_read_request_bounds_and_graph_guard():
    req = ReadRequest.model_validate({"graph_name": "OKF_a_v1", "file_id": "f1"})
    assert req.max_chunks == 40
    with pytest.raises(ValidationError, match="Invalid graph name"):
        ReadRequest.model_validate({"graph_name": "OKF_a_v1`", "file_id": "f1"})
    with pytest.raises(ValidationError):
        ReadRequest.model_validate({"graph_name": "OKF_a_v1", "file_id": "f1", "user_id": "x"})
