# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""Unit tests for protocol/manifest.py — the run-manifest builder.

Every run's manifest records corpus fingerprint, set digests, resolved
configuration, model ids, prompt digests and the evaluator-instructions
digest, with no credentials anywhere in the record.
"""

import json
from pathlib import Path

import pytest

from protocol import manifest as mf
from protocol import pairs as pairs_mod

EVALUATOR_INSTRUCTIONS = Path(__file__).resolve().parent / "protocol" / "evaluator-instructions.md"


def _corpus(fingerprint="f" * 64):
    return {"source_collection": "GRAPH_TEST_SOURCE", "arango_graph_name": "GRAPH_TEST", "fingerprint": fingerprint}


def _sets(set_sha="a" * 64):
    return {"assessment": {"path": "sets/assessment.json", "sha256": set_sha}}


def _configuration(**overrides):
    entry = {
        "resolved_env": {"RERANKER_TOP_N": "3", "RERANKING_STRATEGY": "slice"},
        "model_ids": {"llm": "granite-4.1-8b"},
        "prompt_digests": {"system": "d" * 64},
    }
    entry.update(overrides)
    return {"A": entry}


def _build_reference(**kw):
    args = dict(
        kind="reference",
        config="A",
        corpus=_corpus(),
        sets=_sets(),
        configuration=_configuration(),
        evaluator_instructions_path=EVALUATOR_INSTRUCTIONS,
        created_utc="2026-11-22T00:00:00+00:00",
    )
    args.update(kw)
    return mf.build_manifest(**args)


def test_reference_manifest_carries_every_version_record():
    m = _build_reference()
    assert m["artifact"] == "run-manifest"
    assert m["kind"] == "reference"
    assert m["config"] == "A"
    assert m["corpus"]["fingerprint"] == "f" * 64
    assert m["sets"]["assessment"]["sha256"] == "a" * 64
    assert m["configuration"]["A"]["model_ids"] == {"llm": "granite-4.1-8b"}
    assert m["configuration"]["A"]["prompt_digests"] == {"system": "d" * 64}
    assert m["evaluator_instructions"]["sha256"] == mf.sha256_file(EVALUATOR_INSTRUCTIONS)


def test_manifest_is_deterministic_for_identical_inputs():
    assert _build_reference() == _build_reference()


def test_gated_manifest_requires_lineage():
    with pytest.raises(mf.ManifestError) as failed:
        _build_reference(kind="gated", config="B")
    assert "lineage" in str(failed.value)


def test_reference_manifest_refuses_a_lineage():
    with pytest.raises(mf.ManifestError):
        _build_reference(lineage={"reference_manifest_sha256": "x", "thresholds_sha256": "y"})


def test_gated_manifest_chains_lineage():
    lineage = {"reference_manifest_sha256": "r" * 64, "thresholds_sha256": "t" * 64}
    m = _build_reference(kind="gated", config="C", lineage=lineage)
    assert m["lineage"] == lineage
    assert m["kind"] == "gated"


def test_unknown_kind_and_config_refused():
    with pytest.raises(mf.ManifestError):
        _build_reference(kind="other")
    with pytest.raises(mf.ManifestError):
        _build_reference(config="D")


def test_credentials_never_reach_the_record():
    """Every credential-named env key is dropped before recording."""
    configuration = _configuration(
        resolved_env={
            "RERANKER_TOP_N": "3",
            "KEYCLOAK_ADMIN_PASSWORD": "hunter2",
            "VLLM_API_KEY": "sk-secret",
            "E2E_BEARER_TOKEN": "tok",
            "ARANGO_PASSWORD": "pw",
            "KC_OKF_ACCESS_CLIENT_SECRET": "s",
        }
    )
    m = _build_reference(configuration=configuration)
    recorded = m["configuration"]["A"]["resolved_env"]
    assert recorded == {"RERANKER_TOP_N": "3"}
    joined = json.dumps(m)
    for secret in ("hunter2", "sk-secret", "tok", "pw"):
        assert secret not in joined


def test_non_secret_keys_survive_redaction():
    assert mf.redact({"RETRIES": "3", "graph_name": "G"}) == {"RETRIES": "3", "graph_name": "G"}


def test_manifest_redacts_a_credential_named_key_nested_in_model_ids():
    """A credential-named key nested one level down (a provider block) must
    not reach the committed manifest — a top-level scan never saw it."""
    configuration = _configuration(
        model_ids={"llm": "granite-4.1-8b", "provider": {"api_key": "sk-nested", "name": "granite"}},
    )
    m = _build_reference(configuration=configuration)
    model_ids = m["configuration"]["A"]["model_ids"]
    assert "api_key" not in model_ids["provider"]
    # The benign fields of the nested block and of the map itself survive.
    assert model_ids["provider"]["name"] == "granite"
    assert model_ids["llm"] == "granite-4.1-8b"
    assert "sk-nested" not in json.dumps(m)


def test_manifest_redacts_a_credential_named_key_nested_in_prompt_digests():
    configuration = _configuration(
        prompt_digests={"system": "d" * 64, "surface": {"client_secret": "s3cret-value", "sha256": "e" * 64}},
    )
    m = _build_reference(configuration=configuration)
    surface = m["configuration"]["A"]["prompt_digests"]["surface"]
    assert "client_secret" not in surface
    assert surface["sha256"] == "e" * 64
    assert m["configuration"]["A"]["prompt_digests"]["system"] == "d" * 64
    assert "s3cret-value" not in json.dumps(m)


def test_manifest_redacts_a_credential_named_key_nested_in_the_resolved_env():
    configuration = _configuration(
        resolved_env={"RERANKER_TOP_N": "3", "PROBE": {"access_token": "tok-nested-value", "url": "u"}},
    )
    m = _build_reference(configuration=configuration)
    probe = m["configuration"]["A"]["resolved_env"]["PROBE"]
    assert "access_token" not in probe
    assert probe["url"] == "u"
    assert "tok-nested-value" not in json.dumps(m)


def test_manifest_redaction_is_the_shared_rule():
    """The manifest and the comparison reports write through ONE rule — the
    shared one in protocol/redaction.py. Asserting the equality pins the
    vocabulary: every credential name the shared list knows (its markers and
    its auth-word forms) reaches the manifest's rule too, so the two surfaces
    cannot state two different things about the same key name."""
    from protocol.redaction import redact_deep as shared_redact_deep

    sample = {
        "retries": "3",
        "api_key": "sk",
        "authorization": "Bearer",
        "authheader": "Bearer",
        "chunk_key": "k",
        "nested": {"session_id": "s", "name": "n"},
    }
    assert mf.redact(sample) == shared_redact_deep(sample)


def test_fingerprint_corpus_deterministic_and_order_insensitive():
    a = mf.fingerprint_corpus("COLL", ["h1", "h2", "h3"])
    b = mf.fingerprint_corpus("COLL", ["h3", "h1", "h2"])
    assert a == b
    assert a != mf.fingerprint_corpus("COLL", ["h1", "h2"])
    assert a != mf.fingerprint_corpus("OTHER", ["h1", "h2", "h3"])


def test_sha256_json_is_canonical():
    assert mf.sha256_json({"a": 1, "b": 2}) == mf.sha256_json({"b": 2, "a": 1})
    assert mf.sha256_json({"a": 1}) != mf.sha256_json({"a": 2})


def test_manifest_digest_stable_and_discriminating():
    assert mf.manifest_digest(_build_reference()) == mf.manifest_digest(_build_reference())
    assert mf.manifest_digest(_build_reference()) != mf.manifest_digest(_build_reference(corpus=_corpus("e" * 64)))


def test_manifest_stamps_the_pair_conditions():
    m = _build_reference(pair="E01")
    assert m["pair"] == pairs_mod.PAIR_CONDITIONS["E01"]


# --- pairs.py — the shipped pair conditions, checkable against run manifests


def test_pair_conditions_record_held_fixed_and_differences():
    e01 = pairs_mod.pair_conditions("E01")
    assert e01["compares"] == ["A", "B"]
    assert e01["held_fixed"] == ["corpus", "evaluation_set", "execution_conditions", "model_services"]
    assert e01["intentional_difference"] == "retrieval_backend"
    e02 = pairs_mod.pair_conditions("E02")
    assert e02["compares"] == ["B", "C"]
    assert e02["held_fixed"] == ["retrieval_backend", "preparation", "admission_policy"]
    assert e02["intentional_difference"] == "orchestration"


def test_pair_conditions_returns_a_copy():
    stamped = pairs_mod.pair_conditions("E01")
    stamped["held_fixed"] = []
    assert pairs_mod.PAIR_CONDITIONS["E01"]["held_fixed"] != []


def test_pair_conditions_copy_is_deep():
    """A DEEP copy: mutating a returned NESTED list must not touch the
    shipped manifest (a shallow copy shares the lists)."""
    stamped = pairs_mod.pair_conditions("E01")
    stamped["held_fixed"].append("tampered")
    stamped["compares"].clear()
    shipped = pairs_mod.PAIR_CONDITIONS["E01"]
    assert shipped["held_fixed"] == ["corpus", "evaluation_set", "execution_conditions", "model_services"]
    assert shipped["compares"] == ["A", "B"]


def test_check_run_against_pair_accepts_a_correctly_stamped_manifest():
    m = _build_reference(pair="E01")
    assert pairs_mod.check_run_against_pair(m) == []


def test_check_run_against_pair_names_a_missing_stamp():
    m = _build_reference()
    errors = pairs_mod.check_run_against_pair(m)
    assert errors and "no pair stamp" in errors[0] and "E01" in errors[0]


def test_check_run_against_pair_names_a_wrong_pair_for_the_config():
    m = _build_reference(
        config="C", kind="gated", lineage={"reference_manifest_sha256": "r", "thresholds_sha256": "t"}, pair="E01"
    )
    errors = pairs_mod.check_run_against_pair(m)
    assert errors and "E02" in errors[0]


def test_check_run_against_pair_detects_mutated_conditions():
    m = _build_reference(pair="E01")
    m["pair"]["held_fixed"] = ["corpus"]
    errors = pairs_mod.check_run_against_pair(m)
    assert any("held_fixed" in e for e in errors)


def test_unknown_pair_refused():
    with pytest.raises(pairs_mod.PairError):
        pairs_mod.pair_conditions("E03")


def test_corpus_record_stamps_the_identity_layer(monkeypatch):
    """The manifest's corpus record names the identity layer the fingerprint
    was hashed over: two runs with different ARANGO_TEXT_FIELD values
    produce fingerprints over different layers, and cross-run
    comparability is only checkable when the layer travels with the
    fingerprint."""
    import argparse
    import sys

    from protocol import run_protocol

    stub = type(sys)("run_eval")
    stub.TEXT_FIELD = "chunk_text"
    stub.corpus_source_collection = lambda: "GRAPH_TEST_SOURCE"
    monkeypatch.setitem(sys.modules, "run_eval", stub)
    args = argparse.Namespace(corpus_collection="GRAPH_TEST_SOURCE", corpus_graph="GRAPH_TEST")
    record = run_protocol._corpus_record(args, "f" * 64, "computed", "GRAPH_TEST_SOURCE")
    assert record["identity_text_field"] == "chunk_text"


# ---------------------------------------------------------------------
# The corpus collection: measured, never merely declared
# ---------------------------------------------------------------------


def _corpus_args(**overrides):
    import argparse

    args = {
        "corpus_collection": "GRAPH_TEST_SOURCE",
        "corpus_graph": "GRAPH_TEST",
        "corpus_fingerprint": None,
        "compute_fingerprint": True,
    }
    args.update(overrides)
    return argparse.Namespace(**args)


def _stub_run_eval(monkeypatch, *, collection="GRAPH_TEST_SOURCE", text_field="chunk_text", hashes=("h1", "h2")):
    import sys
    import types

    stub = types.ModuleType("run_eval")
    stub.TEXT_FIELD = text_field
    stub.corpus_source_collection = lambda: collection
    stub.build_key_to_content_hash = lambda: {"k1": hashes[0], "k2": hashes[1]}
    monkeypatch.setitem(sys.modules, "run_eval", stub)
    return stub


def test_the_computed_fingerprint_refuses_a_collection_it_was_not_measured_over(monkeypatch):
    """The corpus identity names the collection the content came from. The
    operator's declaration is CHECKED against the measured collection: a
    mismatch would name one collection and hash another's content — and the
    record would carry the declaration as if it were the measurement. The
    refusal names the lever (GRAPH_SOURCE) — its likeliest cause is the
    export the operator forgot, not a wrong declaration to re-type."""
    from protocol import run_protocol

    _stub_run_eval(monkeypatch, collection="GRAPH_TEST_SOURCE")
    args = _corpus_args(corpus_collection="GRAPH_OTHER_SOURCE")

    with pytest.raises(run_protocol.CorpusRefusal) as refused:
        run_protocol._corpus_fingerprint(args)

    assert "GRAPH_OTHER_SOURCE" in str(refused.value)
    assert "GRAPH_TEST_SOURCE" in str(refused.value)
    assert "GRAPH_SOURCE" in str(refused.value)


def test_the_computed_fingerprint_hashes_the_measured_collection(monkeypatch):
    """A correct declaration changes no byte of the digest — the byte-compat
    the signed artifacts rely on. (That the input IS the measured one is
    pinned by the refusal above: a declaration naming another collection
    never reaches the hash.)"""
    from protocol import run_protocol

    _stub_run_eval(monkeypatch, collection="GRAPH_TEST_SOURCE")
    args = _corpus_args()

    fingerprint, source, collection = run_protocol._corpus_fingerprint(args)

    assert source == "computed"
    assert collection == "GRAPH_TEST_SOURCE"
    assert fingerprint == mf.fingerprint_corpus("GRAPH_TEST_SOURCE", ["h1", "h2"])


def test_the_corpus_record_says_whether_the_collection_was_measured(monkeypatch):
    """The record stamps the collection its CALLER passed — the one the
    fingerprint hashed — not the args declaration. The computed path can
    only produce measured == declared (the refusal guarantees it), so the
    measured case is driven with a differing declaration to prove the
    record carries the measured name regardless. ``fingerprint_source`` is
    the drivers' vocabulary and governs every measured-flavoured field:
    pinned means the collection AND the identity-text layer are this
    process's declarations, not measurements."""
    from protocol import run_protocol

    _stub_run_eval(monkeypatch, collection="GRAPH_TEST_SOURCE")

    # Computed: the caller passes the MEASURED collection while the args
    # carry a declaration — the record must carry the measured name.
    measured = run_protocol._corpus_record(
        _corpus_args(corpus_collection="GRAPH_DECLARED_SOURCE"),
        "f" * 64,
        "computed",
        "GRAPH_TEST_SOURCE",
    )
    assert measured["source_collection"] == "GRAPH_TEST_SOURCE"
    assert measured["fingerprint_source"] == "computed"
    assert measured["identity_text_field_basis"] == "computed"

    # Pinned: nothing was measured, so the collection is the DECLARATION —
    # and the text-layer basis says the same, one marker for the caveat.
    declared = run_protocol._corpus_record(
        _corpus_args(corpus_collection="GRAPH_DECLARED_SOURCE"),
        "f" * 64,
        "pinned",
        "GRAPH_DECLARED_SOURCE",
    )
    assert declared["source_collection"] == "GRAPH_DECLARED_SOURCE"
    assert declared["fingerprint_source"] == "pinned"
    assert declared["identity_text_field_basis"] == "pinned"
