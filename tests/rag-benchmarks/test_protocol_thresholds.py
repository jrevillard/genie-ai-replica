# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""Unit tests for protocol/thresholds.py (+ the thresholds CLI wiring).

Every registry/promotion row of the module's matrix through fixtures — temp
registries, fake reference manifests, no live venue:

* the shipped registry loads, carries the operator's SIGNED retrieval-quality
  bounds (M-1) with their basis, reports every other measured dimension as
  EXPLICITLY absent with its reason, and BLOCKS the promotion —
  no value is defaulted and no threshold is invented;
* the gate sign-off owner is exposed, and a missing or unsigned sign-off
  blocks promotion exactly like an absent threshold;
* an incomplete registry, a malformed one, an unknown dimension and a registry
  without an owner are refused with a typed reason;
* a blocked registry produces NO signed artifact (the report records the
  blocking reasons), and a complete one derives a gate-compatible signed
  thresholds file the partial-order gate accepts.
"""

import argparse
import copy
import json
import re
import sys
from pathlib import Path

import pytest
import yaml

from protocol import gate
from protocol import thresholds as thresholds_mod
from protocol.manifest import build_manifest, manifest_digest, sha256_json
from protocol.run_protocol import cmd_thresholds, main

REGISTRY = Path(__file__).resolve().parent / "protocol" / "thresholds.yaml"
EVALUATOR_INSTRUCTIONS = Path(__file__).resolve().parent / "protocol" / "evaluator-instructions.md"
CORPUS = "c" * 64
SET_SHA = "a" * 64
CREATED = "2026-11-23T00:00:00+00:00"
OWNER = "jrevillard (ITU)"


# ---------------------------------------------------------------------------
# Fixtures — the shipped registry + synthetic registries and manifests
# ---------------------------------------------------------------------------


def _dimension(code: str, *, status: str, value, absent_reason: str | None = None) -> dict:
    """One fixture dimension entry: the shape the registry contract asks for,
    written once."""
    return {
        "dimension": thresholds_mod.M_DIMENSIONS[code],
        "surface": "the fixture measurement surface",
        "status": status,
        "value": value,
        "absent_reason": absent_reason,
        "rationale": "the fixture rationale",
        "agreement_date": None if status == thresholds_mod.STATUS_ABSENT else "2026-11-23",
    }


def _agreed_dimension(code: str, value) -> dict:
    return _dimension(code, status=thresholds_mod.STATUS_AGREED, value=value)


def _registry(*, signed: bool = True, owner: str = OWNER, absent: tuple = ()) -> dict:
    """A synthetic registry: every dimension agreed, unless it is named in
    ``absent`` (then it carries an explicit absence with its reason)."""
    dimensions = {
        code: _agreed_dimension(code, 0.5) for code in thresholds_mod.MEASURED_DIMENSIONS
    }
    for code in absent:
        dimensions[code] = _dimension(
            code,
            status=thresholds_mod.STATUS_ABSENT,
            value=None,
            absent_reason="the fixture reason: the measured reference is pending",
        )
    return {
        "registry_version": thresholds_mod.THRESHOLD_REGISTRY_VERSION,
        "artifact": thresholds_mod.THRESHOLD_REGISTRY_ARTIFACT,
        "description": "the fixture registry",
        "sign_off": {
            "owner": owner,
            "signed": signed,
            "agreed_on": "2026-11-23",
            "signed_on": "2026-11-23" if signed else None,
            "note": "the fixture note",
        },
        "dimensions": dimensions,
    }


def _write_registry(tmp_path, registry: dict, name: str = "registry.yaml") -> Path:
    path = tmp_path / name
    path.write_text(yaml.safe_dump(registry, sort_keys=False), encoding="utf-8")
    return path


def _reference_manifest() -> dict:
    return build_manifest(
        kind="reference",
        config="A",
        corpus={"source_collection": "COLL", "arango_graph_name": "G", "fingerprint": CORPUS},
        sets={"assessment": {"path": "sets/assessment.json", "sha256": SET_SHA}},
        configuration={"A": {"resolved_env": {}, "model_ids": {}, "prompt_digests": {}}},
        evaluator_instructions_path=EVALUATOR_INSTRUCTIONS,
        created_utc=CREATED,
    )


def _write_reference(tmp_path, manifest: dict) -> Path:
    path = tmp_path / "reference.manifest.json"
    path.write_text(json.dumps(manifest), encoding="utf-8")
    return path


def _args(registry: Path, **overrides) -> argparse.Namespace:
    args = argparse.Namespace(
        registry=str(registry),
        reference_manifest=None,
        out=None,
        report=None,
        created_utc=CREATED,
    )
    for key, value in overrides.items():
        setattr(args, key, value)
    return args


# ---------------------------------------------------------------------------
# The shipped registry — M-1 signed, the others absent, the promotion blocked
# ---------------------------------------------------------------------------

# The operator's signed bounds (issue #1980, the operator's approval of
# 2026-11-23 against the measured A reference of issue #2118 / MR !1056).
SIGNED_RETRIEVAL_BOUNDS = {
    "retrieval_recall": {"operator": ">=", "threshold": 0.95},
    "recall_at_10": {"operator": ">=", "threshold": 0.95},
    "ndcg_at_10": {"operator": ">=", "threshold": 0.90},
    "passage_recall": {"operator": ">=", "threshold": 0.95},
    "noise": {"operator": "<=", "threshold": 0.80},
}

# The scope the signature covers — the chunk/passage-level anchor metrics of
# config A (config B measures the doc-level sources: the surfaces differ).
SIGNED_SCOPE = "config A — the chunk/passage-level anchor metrics"

# The reference the signature is bound to: the corpus fingerprint and the
# assessment-set digest of the raw-identity re-measurement
# (e01-rerun-2026-12-01) the operator's 2026-12-01 re-signature re-anchored
# the bounds onto (the 11-24 basis fingerprint had proved unreproducible by
# re-ingest). The registry's basis is the single home of that history — the
# pins live here so a typo in either digest goes red instead of shipping as
# free prose.
SIGNED_CORPUS_FINGERPRINT = "7e452c8df115f57feec122f080db52e43caaa58dd2f9154c601b49fe4451f72f"
SIGNED_ASSESSMENT_SET_SHA256 = "f4a2f60ca87e8f221dbcef84b16d026f27101c82170d7a940ba8fc55f4573504"
SIGNED_ON = "2026-12-01"

# The consolidated 2026-11-24 signature (issue #2167) added M-2..M-5; the
# 2026-12-01 raw-identity re-signature re-anchored them onto the new basis
# (M-2's measured line 0.733 → 0.711, M-3 reproduced identically) and moved
# M-4's bound to the re-derived 17000 ms. The pins move with the signature
# so a typo in any bound goes red.
SIGNED_GROUNDING_BOUNDS = {
    "ungrounded_or_partial_rate": {"operator": "<=", "threshold": 0.80},
}
SIGNED_ABSTENTION_BOUNDS = {
    "excessive_abstention_rate": {"operator": "<=", "threshold": 0.25},
    "unanswerable_honest_abstention_rate": {"operator": ">=", "threshold": 0.95},
}
SIGNED_LATENCY_BOUNDS = {
    "wall_ms": {"operator": "<=", "threshold": 17000},
}
SIGNED_RESOURCE_BOUNDS = {
    "total_tokens_per_case": {"operator": "<=", "threshold": 30000},
}


def test_the_shipped_registry_carries_the_signed_retrieval_thresholds():
    """M-1 carries exactly the operator's signed bounds — no more, no less."""
    registry = thresholds_mod.load_registry(REGISTRY)
    decision = thresholds_mod.promotion_decision(registry)
    record = decision["dimensions"]["M-1"]
    assert record["status"] == thresholds_mod.STATUS_AGREED
    assert record["value"]["metrics"] == SIGNED_RETRIEVAL_BOUNDS
    assert record["agreement_date"] == "2026-11-23"


def test_the_shipped_registry_pins_the_shape_of_the_signed_value():
    """The loader takes any non-null value, so the SHIPPED value's shape is
    pinned here: the scope it applies to, and each metric entry — an operator
    and a threshold. A typo in a key or an operator goes red."""
    registry = thresholds_mod.load_registry(REGISTRY)
    value = registry["dimensions"]["M-1"]["value"]
    assert set(value) == {"scope", "metrics"}
    assert value["scope"] == SIGNED_SCOPE
    for name, bound in value["metrics"].items():
        assert set(bound) == {"operator", "threshold"}, name
        assert bound["operator"] in (">=", "<="), name
        assert isinstance(bound["threshold"], (int, float)), name
        assert not isinstance(bound["threshold"], bool), name


def test_the_shipped_registry_binds_the_signature_to_the_measured_reference():
    """The signature names the reference it is bound to: the corpus
    fingerprint and the assessment-set digest of the measured A run, each under
    its own label. The basis is not free prose — a typo, a swapped label or an
    extended digest goes red."""
    registry = thresholds_mod.load_registry(REGISTRY)
    basis = registry["sign_off"]["basis"]
    for label, digest in (
        ("corpus fingerprint", SIGNED_CORPUS_FINGERPRINT),
        ("assessment-set digest", SIGNED_ASSESSMENT_SET_SHA256),
    ):
        assert re.search(
            rf"{re.escape(label)} {re.escape(digest)}(?![0-9a-f])", basis
        ), label


def test_the_shipped_registry_carries_the_full_consolidated_signature():
    """Every measured dimension carries an agreed value: the M-1 retrieval
    bounds of 2026-11-23 (value-unchanged through every re-signature) plus
    M-2..M-5 at their latest agreement dates (2026-12-01, the raw-identity
    re-signature) — each against its pinned bounds, no more, no less."""
    registry = thresholds_mod.load_registry(REGISTRY)
    decision = thresholds_mod.promotion_decision(registry)
    assert set(decision["dimensions"]) == set(thresholds_mod.MEASURED_DIMENSIONS)
    expected_bounds = {
        "M-1": (SIGNED_RETRIEVAL_BOUNDS, "2026-11-23"),
        "M-2": (SIGNED_GROUNDING_BOUNDS, "2026-12-01"),
        "M-3": (SIGNED_ABSTENTION_BOUNDS, "2026-12-01"),
        "M-4": (SIGNED_LATENCY_BOUNDS, "2026-12-01"),
        "M-5": (SIGNED_RESOURCE_BOUNDS, "2026-12-01"),
    }
    for code, (bounds, agreed_on) in expected_bounds.items():
        record = decision["dimensions"][code]
        assert record["status"] == thresholds_mod.STATUS_AGREED, code
        assert record["value"]["metrics"] == bounds, code
        assert record["agreement_date"] == agreed_on, code


def test_the_shipped_registry_promotion_is_allowed():
    """The full signature lets the promotion through: every measured
    dimension agreed, the sign-off signed, zero blocking reasons — the
    gate-compatible thresholds artifact can derive."""
    registry = thresholds_mod.load_registry(REGISTRY)
    decision = thresholds_mod.promotion_decision(registry)
    assert decision["promotion"] == "allowed"
    assert decision["sign_off"]["signed"] is True
    assert decision["blocking_reasons"] == []


# ---------------------------------------------------------------------------
# The externally-enforced record (#2285) — an explicit stated absence
# ---------------------------------------------------------------------------

ENFORCED_BY = (
    "the campaign's judged attribution pass over each leg's capture"
    " (content-blind, source identities only) — the protocol package carries"
    " no judged surface, so the bound is never mechanically applied in-package"
)


def _externally_enforced(registry: dict, code: str = "M-2") -> dict:
    registry = copy.deepcopy(registry)
    registry["dimensions"][code]["enforcement"] = thresholds_mod.ENFORCEMENT_EXTERNAL
    registry["dimensions"][code]["enforced_by"] = ENFORCED_BY
    return registry


def test_the_shipped_registry_states_m2s_external_enforcement():
    """#2285: M-2's signed bound (the judged attribution rate) has no
    mechanical consumer inside the package — the judged pass enforces it
    externally. The shipped registry states that explicitly: the annotation
    names the enforcing surface, so the absence is stated, never silent."""
    registry = thresholds_mod.load_registry(REGISTRY)
    entry = registry["dimensions"]["M-2"]
    assert entry["enforcement"] == thresholds_mod.ENFORCEMENT_EXTERNAL
    assert entry["enforced_by"].strip()


def test_a_dimension_may_record_external_enforcement_and_the_reports_carry_it(tmp_path):
    """The annotation validates like any other registry field and rides the
    promotion report and the derived artifact — the stated absence travels
    with the decision instead of living in one file's prose."""
    registry = _externally_enforced(_registry())
    path = _write_registry(tmp_path, registry)
    loaded = thresholds_mod.load_registry(path)
    decision = thresholds_mod.promotion_decision(loaded)
    assert decision["promotion"] == "allowed"
    record = decision["dimensions"]["M-2"]
    assert record["enforcement"] == thresholds_mod.ENFORCEMENT_EXTERNAL
    assert record["enforced_by"] == ENFORCED_BY
    derived = thresholds_mod.derive_thresholds_artifact(
        loaded, reference_manifest=_reference_manifest()
    )
    assert derived["thresholds"]["M-2"]["enforcement"] == thresholds_mod.ENFORCEMENT_EXTERNAL
    assert derived["thresholds"]["M-2"]["enforced_by"] == ENFORCED_BY


def test_an_enforced_by_without_the_annotation_refuses(tmp_path):
    """An orphan enforced_by (no enforcement annotation) is a meaningless
    statement on the registry's surface — refused like the annotation's own
    malformed spellings. And one shape convention: the annotation fields
    appear on a record ONLY when the entry carries them (never as nulls)."""
    registry = copy.deepcopy(_registry())
    registry["dimensions"]["M-2"]["enforced_by"] = ENFORCED_BY
    path = _write_registry(tmp_path, registry)
    with pytest.raises(thresholds_mod.ThresholdsRefusal) as failed:
        thresholds_mod.load_registry(path)
    assert failed.value.reason == "registry_invalid_entry"
    unannotated = thresholds_mod.promotion_decision(_registry())["dimensions"]["M-1"]
    assert "enforcement" not in unannotated
    assert "enforced_by" not in unannotated


def test_an_unknown_enforcement_vocabulary_refuses(tmp_path):
    registry = copy.deepcopy(_registry())
    registry["dimensions"]["M-2"]["enforcement"] = "checked-in-package"
    path = _write_registry(tmp_path, registry)
    with pytest.raises(thresholds_mod.ThresholdsRefusal) as failed:
        thresholds_mod.load_registry(path)
    assert failed.value.reason == "registry_invalid_entry"


def test_an_enforcement_annotation_without_the_enforcing_surface_refuses(tmp_path):
    """``externally-enforced`` without the enforcing surface named is the
    silent absence this record exists to prevent."""
    registry = copy.deepcopy(_registry())
    registry["dimensions"]["M-2"]["enforcement"] = thresholds_mod.ENFORCEMENT_EXTERNAL
    path = _write_registry(tmp_path, registry)
    with pytest.raises(thresholds_mod.ThresholdsRefusal) as failed:
        thresholds_mod.load_registry(path)
    assert failed.value.reason == "registry_invalid_entry"


def test_an_enforcement_annotation_on_an_absent_dimension_refuses(tmp_path):
    """An absent dimension carries no bound at all — there is nothing to
    enforce externally, so the annotation on it is a contradiction."""
    registry = _externally_enforced(_registry(absent=("M-2",)))
    path = _write_registry(tmp_path, registry)
    with pytest.raises(thresholds_mod.ThresholdsRefusal) as failed:
        thresholds_mod.load_registry(path)
    assert failed.value.reason == "registry_invalid_entry"


def test_the_shipped_registry_invents_no_threshold_value():
    """No dimension carries a value the operator did not sign: the absent ones
    carry none at all, and the agreed one carries the signed bounds only."""
    registry = thresholds_mod.load_registry(REGISTRY)
    for code in thresholds_mod.MEASURED_DIMENSIONS:
        entry = registry["dimensions"][code]
        if entry["status"] == thresholds_mod.STATUS_ABSENT:
            assert entry["value"] is None
    assert registry["dimensions"]["M-1"]["value"]["metrics"] == SIGNED_RETRIEVAL_BOUNDS


def test_the_shipped_registry_exposes_the_signed_sign_off():
    registry = thresholds_mod.load_registry(REGISTRY)
    decision = thresholds_mod.promotion_decision(registry)
    assert decision["sign_off"]["owner"] == OWNER
    assert decision["sign_off"]["signed"] is True
    assert decision["sign_off"]["signed_on"] == SIGNED_ON
    report = thresholds_mod.build_thresholds_report(registry, created_utc=CREATED)
    assert report["sign_off"]["owner"] == OWNER
    assert report["sign_off"]["signed"] is True
    assert report["sign_off"]["signed_on"] == SIGNED_ON


def test_the_shipped_registry_records_who_signed_it():
    """The signatory and the agreement date are the signature's own record —
    they are asserted on the registry, since the report's sign-off record
    omits ``signatory``."""
    registry = thresholds_mod.load_registry(REGISTRY)
    assert registry["sign_off"]["signatory"] == "jrevillard"
    assert registry["sign_off"]["agreed_on"] == "2026-11-23"


def test_the_report_digest_is_reproducible_under_a_pinned_created_utc():
    registry = thresholds_mod.load_registry(REGISTRY)
    first = thresholds_mod.build_thresholds_report(registry, created_utc=CREATED)
    second = thresholds_mod.build_thresholds_report(registry, created_utc=CREATED)
    assert first["digest"] == second["digest"]
    assert first["digest"] == thresholds_mod.thresholds_report_digest(first)


def test_the_registry_loader_imports_yaml_lazily():
    """The package stays stdlib-only: the loader pulls PyYAML in when it
    reads a registry, never at import time."""
    assert not hasattr(thresholds_mod, "yaml")


def test_the_loader_refuses_a_typed_reason_without_pyyaml(monkeypatch):
    """The lazy-import contract's refusal half: a node without PyYAML gets the
    typed ``registry_unavailable`` refusal, never an ImportError crash — every
    other command keeps working on that node."""
    monkeypatch.setitem(sys.modules, "yaml", None)
    with pytest.raises(thresholds_mod.ThresholdsRefusal) as failed:
        thresholds_mod.load_registry(REGISTRY)
    assert failed.value.reason == "registry_unavailable"


# ---------------------------------------------------------------------------
# The sign-off — an unsigned or a missing owner blocks promotion
# ---------------------------------------------------------------------------


def test_an_unsigned_sign_off_blocks_the_promotion_naming_the_owner():
    decision = thresholds_mod.promotion_decision(_registry(signed=False))
    assert decision["promotion"] == "blocked"
    blocking = [
        reason
        for reason in decision["blocking_reasons"]
        if reason["code"] == thresholds_mod.BLOCK_SIGNOFF_UNSIGNED
    ]
    assert blocking
    assert OWNER in blocking[0]["message"]


def test_a_missing_sign_off_owner_is_refused():
    registry = _registry(owner="")
    with pytest.raises(thresholds_mod.ThresholdsRefusal) as failed:
        thresholds_mod.validate_registry(registry, source="the fixture registry")
    assert failed.value.reason == "sign_off_missing"
    assert "owner" in str(failed.value)


def test_a_missing_sign_off_header_is_refused():
    registry = _registry()
    del registry["sign_off"]
    with pytest.raises(thresholds_mod.ThresholdsRefusal) as failed:
        thresholds_mod.validate_registry(registry, source="the fixture registry")
    assert failed.value.reason == "sign_off_missing"


# ---------------------------------------------------------------------------
# The strict registry shape — the refusals
# ---------------------------------------------------------------------------


def test_a_registry_without_the_m3_entry_is_refused():
    registry = _registry()
    del registry["dimensions"]["M-3"]
    with pytest.raises(thresholds_mod.ThresholdsRefusal) as failed:
        thresholds_mod.validate_registry(registry, source="the fixture registry")
    assert failed.value.reason == "registry_incomplete"
    assert "M-3" in str(failed.value)


def test_a_registry_with_an_unknown_dimension_is_refused():
    registry = _registry()
    registry["dimensions"]["M-9"] = _agreed_dimension("M-1", 0.1)
    with pytest.raises(thresholds_mod.ThresholdsRefusal) as failed:
        thresholds_mod.validate_registry(registry, source="the fixture registry")
    assert failed.value.reason == "registry_unknown_dimension"
    assert "M-9" in str(failed.value)


def test_a_malformed_registry_is_refused_naming_the_file(tmp_path):
    path = tmp_path / "broken.yaml"
    path.write_text("dimensions: [unclosed\n", encoding="utf-8")
    with pytest.raises(thresholds_mod.ThresholdsRefusal) as failed:
        thresholds_mod.load_registry(path)
    assert failed.value.reason == "registry_malformed"
    assert str(path) in str(failed.value)


def test_an_unreadable_registry_is_refused_naming_the_file(tmp_path):
    path = tmp_path / "absent.yaml"
    with pytest.raises(thresholds_mod.ThresholdsRefusal) as failed:
        thresholds_mod.load_registry(path)
    assert failed.value.reason == "registry_unreadable"
    assert str(path) in str(failed.value)


def test_an_absence_without_its_reason_is_refused():
    registry = _registry(absent=("M-2",))
    registry["dimensions"]["M-2"]["absent_reason"] = None
    with pytest.raises(thresholds_mod.ThresholdsRefusal) as failed:
        thresholds_mod.validate_registry(registry, source="the fixture registry")
    assert failed.value.reason == "registry_invalid_entry"
    assert "M-2" in str(failed.value)


def test_an_absence_carrying_a_value_is_refused():
    registry = _registry()
    registry["dimensions"]["M-2"] = {
        "dimension": "answer_grounding",
        "surface": "the fixture measurement surface",
        "status": thresholds_mod.STATUS_ABSENT,
        "value": 0.9,
        "absent_reason": "the fixture reason",
        "rationale": "the fixture rationale",
        "agreement_date": None,
    }
    with pytest.raises(thresholds_mod.ThresholdsRefusal) as failed:
        thresholds_mod.validate_registry(registry, source="the fixture registry")
    assert failed.value.reason == "registry_invalid_entry"


def test_an_agreed_dimension_without_its_value_is_refused():
    registry = _registry()
    registry["dimensions"]["M-4"]["value"] = None
    with pytest.raises(thresholds_mod.ThresholdsRefusal) as failed:
        thresholds_mod.validate_registry(registry, source="the fixture registry")
    assert failed.value.reason == "registry_invalid_entry"


def test_a_registry_without_the_date_fields_validates_without_injecting_keys():
    """The optional date keys are rewritten ONLY when present: validating a
    registry that omits them injects no key, mutates nothing, and the report's
    content digest equals sha256_json of the untouched dict."""
    registry = _registry(absent=tuple(thresholds_mod.MEASURED_DIMENSIONS))
    del registry["sign_off"]["agreed_on"]
    del registry["sign_off"]["signed_on"]
    for entry in registry["dimensions"].values():
        del entry["agreement_date"]
    before = copy.deepcopy(registry)
    assert thresholds_mod.validate_registry(registry) is registry
    assert registry == before
    report = thresholds_mod.build_thresholds_report(registry, created_utc=CREATED)
    assert report["registry"]["sha256"] == sha256_json(registry)


def test_a_quoted_signed_value_is_refused():
    """A quoted YAML ``signed: "false"`` is a string, not a boolean — it must
    never read as signed."""
    registry = _registry()
    registry["sign_off"]["signed"] = "false"
    with pytest.raises(thresholds_mod.ThresholdsRefusal) as failed:
        thresholds_mod.validate_registry(registry, source="the fixture registry")
    assert failed.value.reason == "sign_off_invalid"


def test_an_unsupported_registry_version_is_refused():
    registry = _registry()
    registry["registry_version"] = "9.9.9"
    with pytest.raises(thresholds_mod.ThresholdsRefusal) as failed:
        thresholds_mod.validate_registry(registry, source="the fixture registry")
    assert failed.value.reason == "registry_version_unsupported"
    assert thresholds_mod.THRESHOLD_REGISTRY_VERSION in str(failed.value)


def test_a_relabelled_dimension_is_refused():
    """An entry never relabels its dimension — the signed artifact would
    disagree with the report that reads it."""
    registry = _registry()
    registry["dimensions"]["M-1"]["dimension"] = "LATENCY"
    with pytest.raises(thresholds_mod.ThresholdsRefusal) as failed:
        thresholds_mod.validate_registry(registry, source="the fixture registry")
    assert failed.value.reason == "registry_invalid_entry"
    assert "retrieval_quality" in str(failed.value)


def test_an_unquoted_date_scalar_is_normalized_to_its_iso_string(tmp_path):
    """PyYAML resolves an unquoted ``2026-12-01`` to a datetime.date — the
    known date fields read as the ISO string the contract asks for."""
    text = "\n".join(
        [
            f"registry_version: \"{thresholds_mod.THRESHOLD_REGISTRY_VERSION}\"",
            "artifact: \"evaluation-threshold-registry\"",
            "sign_off:",
            "  owner: \"jrevillard (ITU)\"",
            "  signed: true",
            "  agreed_on: 2026-12-01",
            "  signed_on: 2026-12-02",
            "dimensions:",
        ]
        + [
            f"""  {code}:
    dimension: "{name}"
    surface: "the fixture surface"
    status: agreed
    value: 0.5
    absent_reason: null
    rationale: "the fixture rationale"
    agreement_date: 2026-12-01"""
            for code, name in thresholds_mod.M_DIMENSIONS.items()
        ]
    )
    path = tmp_path / "dates.yaml"
    path.write_text(text, encoding="utf-8")
    registry = thresholds_mod.load_registry(path)
    assert registry["sign_off"]["agreed_on"] == "2026-12-01"
    assert registry["dimensions"]["M-1"]["agreement_date"] == "2026-12-01"
    # the report digests the registry — a date object would crash the digest
    report = thresholds_mod.build_thresholds_report(registry, created_utc=CREATED)
    assert report["digest"]


def test_an_unserializable_value_outside_the_date_fields_is_refused(tmp_path):
    """A date in a field the normalization does not cover is refused, naming
    the remedy (quote the scalar) — it never crashes a downstream digest."""
    text = "\n".join(
        [
            f"registry_version: \"{thresholds_mod.THRESHOLD_REGISTRY_VERSION}\"",
            "artifact: \"evaluation-threshold-registry\"",
            "notes: 2026-12-01",
            "sign_off:",
            "  owner: \"jrevillard (ITU)\"",
            "  signed: true",
            "dimensions:",
        ]
        + [
            f"""  {code}:
    dimension: "{name}"
    surface: "the fixture surface"
    status: absent
    value: null
    absent_reason: "the fixture reason"
    rationale: "the fixture rationale"
    agreement_date: null"""
            for code, name in thresholds_mod.M_DIMENSIONS.items()
        ]
    )
    path = tmp_path / "dates.yaml"
    path.write_text(text, encoding="utf-8")
    with pytest.raises(thresholds_mod.ThresholdsRefusal) as failed:
        thresholds_mod.load_registry(path)
    assert failed.value.reason == "registry_malformed"
    assert "quote" in str(failed.value)


def test_promotion_decision_validates_the_registry_first():
    """A registry the loader would refuse never reaches a decision — a library
    caller cannot read ``allowed`` off one."""
    registry = _registry()
    del registry["dimensions"]["M-3"]
    with pytest.raises(thresholds_mod.ThresholdsRefusal) as failed:
        thresholds_mod.promotion_decision(registry)
    assert failed.value.reason == "registry_incomplete"


def test_the_report_carries_no_path_in_its_digested_body():
    """The digest covers the registry's CONTENT, never the caller's path
    spelling — the report is reproducible across path spellings."""
    registry = thresholds_mod.load_registry(REGISTRY)
    report = thresholds_mod.build_thresholds_report(registry, created_utc=CREATED)
    assert "path" not in report["registry"]


# ---------------------------------------------------------------------------
# Signing — a blocked registry produces NO signed artifact
# ---------------------------------------------------------------------------


def test_signing_a_blocked_registry_produces_no_artifact_and_records_the_reasons(tmp_path):
    registry = _registry(signed=False, absent=("M-1",))
    path = _write_registry(tmp_path, registry)
    out = tmp_path / "thresholds.json"
    report_path = tmp_path / "report.json"
    assert cmd_thresholds(_args(path, out=str(out), report=str(report_path))) == 1
    assert not out.exists()
    report = json.loads(report_path.read_text(encoding="utf-8"))
    assert report["promotion"] == "blocked"
    assert report["derived_thresholds"] is None
    assert report["sign_off"]["owner"] == OWNER
    codes = {reason["code"] for reason in report["blocking_reasons"]}
    assert thresholds_mod.BLOCK_DIMENSION_ABSENT in codes
    assert thresholds_mod.BLOCK_SIGNOFF_UNSIGNED in codes


def test_an_absent_dimension_blocks_the_promotion_even_with_a_signed_sign_off(tmp_path):
    registry = _registry(signed=True, absent=("M-5",))
    path = _write_registry(tmp_path, registry)
    out = tmp_path / "thresholds.json"
    report_path = tmp_path / "report.json"
    assert cmd_thresholds(_args(path, out=str(out), report=str(report_path))) == 1
    assert not out.exists()
    report = json.loads(report_path.read_text(encoding="utf-8"))
    assert report["promotion"] == "blocked"
    assert report["dimensions"]["M-5"]["status"] == thresholds_mod.STATUS_ABSENT
    assert report["dimensions"]["M-5"]["absent_reason"]


def test_signing_a_complete_registry_derives_a_gate_compatible_artifact(tmp_path):
    registry = _registry()
    path = _write_registry(tmp_path, registry)
    reference = _reference_manifest()
    reference_path = _write_reference(tmp_path, reference)
    out = tmp_path / "thresholds.json"
    assert (
        cmd_thresholds(
            _args(path, reference_manifest=str(reference_path), out=str(out))
        )
        == 0
    )
    artifact = json.loads(out.read_text(encoding="utf-8"))
    assert gate.is_thresholds_file(artifact)
    assert artifact["signed"] is True
    assert artifact["corpus_fingerprint"] == CORPUS
    assert artifact["assessment_set_sha256"] == SET_SHA
    assert artifact["reference_manifest_sha256"] == manifest_digest(reference)
    assert set(artifact["thresholds"]) == set(thresholds_mod.MEASURED_DIMENSIONS)
    assert artifact["thresholds"]["M-1"]["value"] == 0.5
    assert artifact["sign_off"]["owner"] == OWNER


def test_the_derived_artifact_satisfies_the_partial_order_gate(tmp_path):
    """The derived artifact is what the gate finds: the gate verifies the
    lineage the artifact carries."""
    registry = _registry()
    path = _write_registry(tmp_path, registry)
    reference = _reference_manifest()
    reference_path = _write_reference(tmp_path, reference)
    out = tmp_path / "thresholds.json"
    assert (
        cmd_thresholds(
            _args(path, reference_manifest=str(reference_path), out=str(out))
        )
        == 0
    )
    run_dir = tmp_path / "run"
    run_dir.mkdir()
    (run_dir / "reference.manifest.json").write_text(json.dumps(reference), encoding="utf-8")
    (run_dir / "thresholds.json").write_text(out.read_text(encoding="utf-8"), encoding="utf-8")
    lineage = gate.check_gated_run(
        run_dir=run_dir,
        corpus_fingerprint=CORPUS,
        assessment_set_sha256=SET_SHA,
        config="B",
    )
    assert lineage["reference_manifest_sha256"] == manifest_digest(reference)


def test_the_derivation_refuses_a_blocked_registry():
    registry = _registry(signed=False)
    with pytest.raises(thresholds_mod.ThresholdsRefusal) as failed:
        thresholds_mod.derive_thresholds_artifact(
            registry, reference_manifest=_reference_manifest()
        )
    assert failed.value.reason == "promotion_blocked"


def test_the_derivation_refuses_a_reference_without_a_lineage():
    registry = _registry()
    with pytest.raises(thresholds_mod.ThresholdsRefusal) as failed:
        thresholds_mod.derive_thresholds_artifact(registry, reference_manifest={})
    assert failed.value.reason == "missing_reference"


# ---------------------------------------------------------------------------
# The CLI
# ---------------------------------------------------------------------------


def test_the_cli_on_the_shipped_registry_demands_the_reference_manifest(tmp_path, capsys):
    """The shipped registry carries the full signature, so the command's
    blocked branch never fires; the allowed promotion binds to a measured
    reference instead — without --reference-manifest it exits 2 with the
    usage error before any report prints, never a derived artifact."""
    assert main(["thresholds", "--registry", str(REGISTRY)]) == 2
    printed = capsys.readouterr()
    assert "--reference-manifest" in printed.err
    assert "they were agreed against" in printed.err
    assert printed.out == ""


def test_the_cli_exits_1_on_a_malformed_registry(tmp_path, capsys):
    path = tmp_path / "broken.yaml"
    path.write_text("dimensions: [unclosed\n", encoding="utf-8")
    assert main(["thresholds", "--registry", str(path)]) == 1
    assert "REFUSED" in capsys.readouterr().err


def test_the_cli_exits_0_on_a_complete_registry(tmp_path, capsys):
    path = _write_registry(tmp_path, _registry())
    reference_path = _write_reference(tmp_path, _reference_manifest())
    out = tmp_path / "thresholds.json"
    assert (
        main(
            [
                "thresholds",
                "--registry",
                str(path),
                "--reference-manifest",
                str(reference_path),
                "--out",
                str(out),
            ]
        )
        == 0
    )
    assert out.exists()
    assert "ALLOWED" in capsys.readouterr().out


def test_the_cli_exits_2_on_a_missing_reference_manifest(tmp_path, capsys):
    """A missing required argument is a usage error (2), not a refusal (1)."""
    path = _write_registry(tmp_path, _registry())
    out = tmp_path / "thresholds.json"
    assert main(["thresholds", "--registry", str(path), "--out", str(out)]) == 2
    assert "usage" in capsys.readouterr().err
    assert not out.exists()


def test_the_shipped_registry_m5_scope_parses_to_both_legs():
    """The M-5 scope names the legs the bound applies to in the spelling the
    E02 harness parses — ``config B and config C``. The 2026-12-01 campaign's
    first gated composition refused the shipped ``B/C`` spelling as
    AMBIGUOUS (a standalone letter token), which left the resource bound
    unapplied; the spelling is repaired in place (same basis, same bounds)
    and pinned parseable here so it cannot regress to a spelling the harness
    refuses."""
    registry = thresholds_mod.load_registry(REGISTRY)
    scope = registry["dimensions"]["M-5"]["value"]["scope"]
    from protocol.e02 import _SCOPE_AMBIGUOUS, _scope_configuration

    named = _scope_configuration(scope)
    assert named == {"B", "C"}, named
    assert named is not _SCOPE_AMBIGUOUS
