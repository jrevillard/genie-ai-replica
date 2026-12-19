# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""Unit tests for protocol/e02.py (+ the e02 CLI wiring).

Every I/O matrix row through fakes — no live venue, no network: the manifests
are synthetic, the rows are fixture rows (no deployment case content), the
thresholds artifact is a synthetic SIGNED one. Proven here:

* the E02 report reports M-1..M-5 for BOTH legs with the surface named, the
  gains per query class and the costs (CM-1..CM-3) as first-class records;
* a query class the set does not carry is recorded as NOT COVERED — the
  agentic gain stays a hypothesis;
* an absent threshold is recorded as absent with its blocking reason, a bound
  scoped to another configuration is NOT APPLICABLE, a bound the surface does
  not carry is NOT MEASURABLE, and a bound with no comparable direction or
  threshold is UNINTERPRETABLE — never applied across surfaces, never a pass,
  never a breach nobody measured;
* a bound the registry declares EXTERNALLY ENFORCED (issue #2305) is recorded
  as such — naming the enforcing surface — even when the leg's surface carries
  the bound's metric: the annotation, not the surface, decides; an unknown
  enforcement vocabulary and an external annotation with no surface named are
  UNINTERPRETABLE — never mechanically applied on an unreadable annotation;
* the verdict is a B-vs-C comparison: a bound the FIXED pipeline breaks is its
  own state, a bound the AGENT breaks (or a coverage below the fixed
  pipeline's) is a regression;
* the report refuses — before building — on a lineage mismatch, a wrong-leg
  manifest, legs gated against different predecessors or thresholds, a
  thresholds artifact that is not the one the legs were gated under, and an
  assessment set that is not the one the legs ran against;
* the leg surfaces publish the bound-named PER-CASE metrics beside their raw
  shape (M-4's wall_ms = the measured maximum, M-5's total_tokens_per_case =
  the worst case's own prompt+completion spend, M-3's two class-denominated
  mechanical rates with their denominators), so a signed bound applies to
  the surface that measured the quantity — never not_measurable on a
  surface that measured it;
* every row the report writes is redacted at every depth;
* the report reproduces byte-identically under a pinned created_utc.
"""

import argparse
import json
from pathlib import Path

import pytest

from protocol import drivers
from protocol.e02 import (
    E02Refusal,
    build_e02_report,
    e02_report_digest,
)
from protocol.manifest import build_manifest, manifest_digest, sha256_file, sha256_json
from protocol.run_protocol import cmd_e02

CORPUS = "c" * 64
SET_SHA = "a" * 64
EVALUATOR_INSTRUCTIONS = str(Path(__file__).resolve().parent / "protocol" / "evaluator-instructions.md")
CREATED = "2026-11-24T00:00:00+00:00"


# ---------------------------------------------------------------------------
# Fixtures — synthetic manifests, fixture rows, a synthetic signed artifact
# ---------------------------------------------------------------------------


def _reference_manifest():
    return build_manifest(
        kind="reference",
        config="A",
        corpus={"source_collection": "GRAPH_SOURCE", "arango_graph_name": "", "fingerprint": CORPUS},
        sets={"assessment": {"path": "assessment-set.json", "sha256": SET_SHA}},
        configuration={"A": {"resolved_env": {"LLM_MODEL": "granite"}, "model_ids": {}, "prompt_digests": {}}},
        evaluator_instructions_path=EVALUATOR_INSTRUCTIONS,
        created_utc=CREATED,
    )


def _thresholds(
    *,
    scope="config A — the chunk/passage-level anchor metrics",
    metrics=None,
    corpus=CORPUS,
    set_sha=SET_SHA,
    reference=None,
    value="default",
    enforcement=None,
    enforced_by=None,
):
    """A signed thresholds artifact in the registry's derived shape.

    The enforcement annotation rides the entry only when it is carried —
    the fields appear only when present, never as nulls (the same shape
    ``_annotation_fields`` writes on both the report record and the
    derived artifact)."""
    reference = reference or _reference_manifest()
    if value == "default":
        value = {
            "scope": scope,
            "metrics": metrics
            if metrics is not None
            else {
                "retrieval_recall": {"operator": ">=", "threshold": 0.95},
                "noise": {"operator": "<=", "threshold": 0.8},
            },
        }
    entry = {
        "value": value,
        "dimension": "retrieval_quality",
        "surface": scope,
        "rationale": "signed against the measured reference",
        "agreement_date": "2026-11-23",
    }
    if enforcement is not None:
        entry["enforcement"] = enforcement
    if enforced_by is not None:
        entry["enforced_by"] = enforced_by
    return {
        "artifact": "evaluation-thresholds",
        "signed": True,
        "corpus_fingerprint": corpus,
        "assessment_set_sha256": set_sha,
        "reference_manifest_sha256": manifest_digest(reference),
        "thresholds": {"M-1": entry},
    }


def _legs(*, thresholds=None, corpus=CORPUS, set_sha=SET_SHA, reference=None):
    """The two gated legs, sharing the predecessor AND the signed thresholds
    the gate selected (the lineage the report verifies)."""
    reference = reference or _reference_manifest()
    lineage = {
        "reference_manifest_sha256": manifest_digest(reference),
        "thresholds_sha256": sha256_json(thresholds) if thresholds is not None else "t" * 64,
    }

    def _leg(config, pair):
        return build_manifest(
            kind="gated",
            config=config,
            corpus={"source_collection": "GRAPH_SOURCE", "arango_graph_name": "", "fingerprint": corpus},
            sets={"assessment": {"path": "assessment-set.json", "sha256": set_sha}},
            configuration={
                config: {
                    "resolved_env": {"LLM_MODEL": "granite", "AGENT_LANE_SLOTS": "2"},
                    "model_ids": {"llm": "granite"},
                    "prompt_digests": {},
                }
            },
            evaluator_instructions_path=EVALUATOR_INSTRUCTIONS,
            lineage=lineage,
            pair=pair,
            created_utc=CREATED,
        )

    return _leg("B", "E01"), _leg("C", "E02")


def _b_rows():
    return {
        "c1": {
            "case_id": "c1",
            "status": "ok",
            "answer": "the fixed pipeline answered",
            "abstained": False,
            "source_documents": ["doc-1"],
            "metadata": {"usage": {"model_calls": 1, "prompt_tokens": 10}},
            "wall_ms": 100.0,
        },
        "c2": {
            "case_id": "c2",
            "status": "ok",
            "answer": "",
            "abstained": True,
            "abstention_reason": "no_documents_retrieved",
            "source_documents": [],
            "wall_ms": 200.0,
        },
        "c3": {"case_id": "c3", "status": "failure", "error_type": "RuntimeError", "wall_ms": 50.0},
    }


def _c_rows():
    return {
        "c1": {
            "case_id": "c1",
            "outcome": "answered",
            "answer": "the agent answered",
            "source_documents": ["doc-1"],
            "usage_record": {"model_calls": 3, "prompt_tokens": 40, "outcome": "completed"},
            "wall_ms": 400.0,
        },
        "c2": {
            "case_id": "c2",
            "outcome": "answered",
            "answer": "the agent answered with a caveat",
            "source_documents": [],
            "usage_record": {"model_calls": 2, "prompt_tokens": 30},
            "wall_ms": 800.0,
        },
        "c3": {"case_id": "c3", "outcome": "error", "error_text": "run_error", "wall_ms": 60.0},
    }


def _entries():
    """The set's entries — the query-class source."""
    return [
        {"id": "c1", "case_class": "answerable", "expectations": {"query_class": "multi_hop"}},
        {"id": "c2", "case_class": "unanswerable"},
        {"id": "c3", "case_class": "failure"},
    ]


def _report(*, thresholds=None, b_rows=None, c_rows=None, entries=None, **kwargs):
    legs = _legs(thresholds=thresholds)
    return build_e02_report(
        b_manifest=legs[0],
        c_manifest=legs[1],
        b_rows=b_rows if b_rows is not None else _b_rows(),
        c_rows=c_rows if c_rows is not None else _c_rows(),
        entries=entries if entries is not None else _entries(),
        set_sha256=SET_SHA,
        thresholds=thresholds,
        created_utc=CREATED,
        **kwargs,
    )


# ---------------------------------------------------------------------------
# The report
# ---------------------------------------------------------------------------


def test_e02_report_reports_m1_to_m5_for_both_legs():
    report = _report()
    assert set(report["dimensions"]) == {"M-1", "M-2", "M-3", "M-4", "M-5"}
    for record in report["dimensions"].values():
        assert set(record) == {"dimension", "B", "C"}
        for leg in ("B", "C"):
            assert record[leg]["measurement_surface"]
            assert "available" in record[leg]
    assert report["dimensions"]["M-1"]["B"]["measurement_surface"].startswith("doc-level")
    assert report["dimensions"]["M-1"]["C"]["measurement_surface"].startswith("doc-level")


def test_e02_report_publishes_no_abstention_count_for_a_leg_that_carries_none():
    """Config C carries no mechanical abstention flag: publishing a zero would
    be a fabricated measurement, and a signed bound would compare against it."""
    report = _report()
    c_values = report["dimensions"]["M-3"]["C"]["values"]
    assert "n_rows_with_abstention_fact" not in c_values
    assert any("no mechanical abstention flag" in note for note in report["dimensions"]["M-3"]["C"]["notes"])


def test_e02_report_carries_the_costs_as_first_class_records():
    report = _report()
    metrics = report["costs"]["counter_metrics"]
    assert set(metrics) == {"CM-1", "CM-2", "CM-3"}
    # CM-1's per-request delta is visible, not averaged away.
    assert metrics["CM-1"]["values"]["latency_delta"]["per_request"]
    # CM-2's denominator is a judge-layer fact — absent is recorded, never zero.
    assert metrics["CM-2"].get("available") is False
    assert metrics["CM-2"].get("not_available_reason")


def test_e02_report_records_the_gains_per_query_class():
    report = _report()
    per_class = report["gains"]["per_class"]
    assert "multi_hop" in per_class
    assert per_class["multi_hop"]["n_cases_in_set"] == 1
    # c1: both legs answer it, so the class delta is 0 — the unanswerable
    # class carries the abstention delta (B abstains, C answers).
    assert per_class["multi_hop"]["delta"]["answered"] == 0
    assert per_class["unanswerable"]["delta"]["answered"] == 1
    assert report["gains"]["excluded_rows"] == {"B": [], "C": []}
    assert per_class["multi_hop"]["B"]["latency"]["median"] == 100.0
    assert per_class["multi_hop"]["C"]["latency"]["median"] == 400.0
    assert per_class["multi_hop"]["delta"]["median_latency_ms"] == 300.0


def test_e02_report_records_the_classes_the_set_does_not_carry_as_not_covered():
    report = _report()
    not_covered = {entry["query_class"] for entry in report["gains"]["not_covered"]}
    assert not_covered == {"ambiguous"}
    assert "HYPOTHESIS" in report["gains"]["not_covered"][0]["reason"]


def test_e02_report_counts_an_admission_refusal_apart_from_a_failure():
    """The counter-metrics vocabulary counts an admission refusal as neither a
    failure nor a limit hit — the report must not contradict its own CM-3."""
    c_rows = _c_rows()
    c_rows["c2"] = dict(c_rows["c2"], outcome="admission_refused")
    report = _report(c_rows=c_rows)
    multi_hop = report["gains"]["per_class"]["multi_hop"]
    assert multi_hop["C"]["n_admission_refused_rows"] == 0  # c2 is the unanswerable class
    assert report["gains"]["per_class"]["unanswerable"]["C"]["n_admission_refused_rows"] == 1
    assert report["gains"]["per_class"]["unanswerable"]["C"]["n_error_rows"] == 0


def test_e02_report_records_an_absent_threshold_with_its_blocking_reason():
    report = _report()
    for record in report["dimensions"].values():
        for leg in ("B", "C"):
            threshold = record[leg]["threshold"]
            assert threshold["status"] == "absent"
            assert threshold["reason"]
            assert threshold["bounds"] == []
    assert report["verdict"]["state"] == "unassessable"


def test_e02_report_does_not_apply_a_bound_scoped_to_another_configuration():
    thresholds = _thresholds()
    report = _report(thresholds=thresholds)
    threshold = report["dimensions"]["M-1"]["B"]["threshold"]
    assert threshold["status"] == "not_applicable"
    assert threshold["scope"].startswith("config A")
    assert {bound["outcome"] for bound in threshold["bounds"]} == {"not_applicable"}
    assert all(bound["measured"] is None for bound in threshold["bounds"])


def test_e02_report_applies_a_bound_the_surface_carries():
    thresholds = _thresholds(
        scope="the E02 doc-level surface",
        metrics={"n_rows_with_source_documents": {"operator": ">=", "threshold": 1}},
    )
    report = _report(thresholds=thresholds)
    threshold = report["dimensions"]["M-1"]["B"]["threshold"]
    assert threshold["status"] == "applied"
    assert threshold["bounds"][0]["outcome"] == "pass"
    assert threshold["bounds"][0]["measured"] == 1


def test_e02_report_applies_a_single_bound_that_names_its_metric():
    thresholds = _thresholds(
        scope="the E02 doc-level surface",
        value={"metric": "n_rows_with_source_documents", "operator": ">=", "threshold": 1},
    )
    report = _report(thresholds=thresholds)
    threshold = report["dimensions"]["M-1"]["B"]["threshold"]
    assert threshold["status"] == "applied"
    assert threshold["bounds"][0]["metric"] == "n_rows_with_source_documents"
    assert threshold["bounds"][0]["outcome"] == "pass"


def test_e02_report_records_a_bound_with_no_comparable_threshold_as_uninterpretable():
    thresholds = _thresholds(
        scope="the E02 doc-level surface",
        metrics={"n_rows_with_source_documents": {"operator": ">=", "threshold": "one"}},
    )
    report = _report(thresholds=thresholds)
    threshold = report["dimensions"]["M-1"]["B"]["threshold"]
    assert threshold["status"] == "uninterpretable"
    assert threshold["bounds"][0]["outcome"] == "uninterpretable"
    # An uninterpretable bound is never a breach: it blocks.
    assert report["verdict"]["state"] == "unassessable"


def test_e02_report_records_an_empty_bound_set_as_absent():
    thresholds = _thresholds(scope="the E02 doc-level surface", value={"scope": "x", "metrics": {}})
    report = _report(thresholds=thresholds)
    threshold = report["dimensions"]["M-1"]["B"]["threshold"]
    assert threshold["status"] == "absent"
    assert threshold["bounds"] == []


def test_e02_report_records_a_null_signed_value_as_absent():
    thresholds = _thresholds(scope="the E02 doc-level surface", value=None)
    report = _report(thresholds=thresholds)
    threshold = report["dimensions"]["M-1"]["B"]["threshold"]
    assert threshold["status"] == "absent"
    assert report["thresholds"]["scope"] is None


def test_e02_report_never_applies_a_bound_the_registry_declares_externally_enforced():
    """The issue #2305 reader: an externally enforced bound is recorded as such
    even when this leg's surface carries the bound's metric — the latent case
    where the mechanical machinery WOULD apply it. The annotation, not the
    surface, decides."""
    thresholds = _thresholds(
        scope="the E02 doc-level surface",
        metrics={"n_rows_with_source_documents": {"operator": ">=", "threshold": 1}},
        enforcement="externally-enforced",
        enforced_by="the campaign's judged attribution pass over each leg's capture",
    )
    report = _report(thresholds=thresholds)
    for leg in ("B", "C"):
        threshold = report["dimensions"]["M-1"][leg]["threshold"]
        assert threshold["status"] == "externally_enforced"
        assert threshold["bounds"] == []
        assert threshold["scope"] == "the E02 doc-level surface"


def test_e02_report_names_the_enforcing_surface_and_leaves_the_dimension_unassessed():
    thresholds = _thresholds(
        scope="the E02 doc-level surface",
        enforcement="externally-enforced",
        enforced_by="the campaign's judged attribution pass over each leg's capture",
    )
    report = _report(thresholds=thresholds)
    threshold = report["dimensions"]["M-1"]["B"]["threshold"]
    # The record says the bound is enforced elsewhere, and names the surface.
    assert "externally enforced" in threshold["reason"]
    assert "the campaign's judged attribution pass over each leg's capture" in threshold["reason"]
    # A dimension whose bound is enforced elsewhere is unassessed — never a pass.
    statuses = {
        entry["threshold_status"]
        for entry in report["verdict"]["unassessed_dimensions"]
        if entry["dimension"] == "M-1"
    }
    assert statuses == {"externally_enforced"}
    assert report["verdict"]["state"] == "unassessable"
    assert report["verdict"]["agent_bounds_applied"] == []


def test_e02_report_never_applies_a_bound_with_an_unknown_enforcement_vocabulary():
    """The E02 CLI consumes the artifact JSON without re-running the registry's
    validation, so the reader mirrors the loader's contract fail-closed: an
    unknown vocabulary (a hand-edit, a typo) is recorded — the bound is never
    mechanically applied on an unreadable annotation."""
    thresholds = _thresholds(
        scope="the E02 doc-level surface",
        metrics={"n_rows_with_source_documents": {"operator": ">=", "threshold": 1}},
        enforcement="enforced-externally",
        enforced_by="a typo'd annotation",
    )
    report = _report(thresholds=thresholds)
    for leg in ("B", "C"):
        threshold = report["dimensions"]["M-1"][leg]["threshold"]
        assert threshold["status"] == "uninterpretable"
        assert "unknown enforcement annotation" in threshold["reason"]
        assert "'enforced-externally'" in threshold["reason"]
        assert threshold["bounds"] == []


def test_e02_report_refuses_an_external_annotation_with_no_enforcing_surface():
    thresholds = _thresholds(
        scope="the E02 doc-level surface",
        enforcement="externally-enforced",
    )
    report = _report(thresholds=thresholds)
    threshold = report["dimensions"]["M-1"]["B"]["threshold"]
    assert threshold["status"] == "uninterpretable"
    assert "without an enforced_by" in threshold["reason"]
    assert threshold["bounds"] == []


def test_e02_report_never_applies_a_bound_with_an_orphan_enforcing_surface():
    """The loader's first annotation rule, mirrored: an enforced_by with no
    enforcement annotation never rides alone — and never reaches mechanical
    application on a surface that carries the metric."""
    thresholds = _thresholds(
        scope="the E02 doc-level surface",
        metrics={"n_rows_with_source_documents": {"operator": ">=", "threshold": 1}},
        enforced_by="a surface named without the annotation it names",
    )
    report = _report(thresholds=thresholds)
    for leg in ("B", "C"):
        threshold = report["dimensions"]["M-1"][leg]["threshold"]
        assert threshold["status"] == "uninterpretable"
        assert "never rides alone" in threshold["reason"]
        assert threshold["bounds"] == []


def test_e02_report_publishes_the_same_cost_shape_on_both_legs():
    report = _report()
    b_values = report["dimensions"]["M-5"]["B"]["values"]
    c_values = report["dimensions"]["M-5"]["C"]["values"]
    assert set(b_values) == set(c_values) == {
        "model_calls",
        "prompt_tokens",
        "n_rows_contributing",
        "n_rows_with_usage_record",
        "n_rows_without_usage_record",
    }
    # The RUN's cost, not one case's spend.
    assert b_values["model_calls"] == 1
    assert c_values["model_calls"] == 5
    assert b_values["n_rows_contributing"] == 1
    assert c_values["n_rows_contributing"] == 2
    assert b_values["n_rows_with_usage_record"] == 1
    assert b_values["n_rows_without_usage_record"] == 2
    assert c_values["n_rows_with_usage_record"] == 2
    assert c_values["n_rows_without_usage_record"] == 1


def test_e02_cost_surface_counts_a_cancelled_run_spend():
    """A cancelled run's tokens are the run's spend: the cost surface reads
    every row that carries a usage record, not only the answered ones."""
    c_rows = _c_rows()
    c_rows["c3"] = dict(
        c_rows["c3"],
        outcome="cancelled",
        usage_record={"model_calls": 2, "prompt_tokens": 20},
    )
    report = _report(c_rows=c_rows)
    values = report["dimensions"]["M-5"]["C"]["values"]
    assert values["model_calls"] == 7
    assert values["n_rows_with_usage_record"] == 3


def test_e02_the_census_separates_the_answered_rows_from_the_ok_rows():
    """The census publishes the leg surface's ``n_ok_rows`` (EVERY ok row, the
    abstentions included) AND its own ``n_answered_rows`` (the rows the leg
    answered, abstentions apart). The two are DIFFERENT counts under
    DIFFERENT names: one name for two different counts would make the report
    read as self-contradictory (#2636)."""
    report = _report(b_rows=_b_rows())
    per_class = report["gains"]["per_class"]
    unanswerable = per_class["unanswerable"]["B"]
    assert unanswerable["n_abstained"] == 1
    assert unanswerable["n_answered_rows"] == 0
    # The ok rows count the abstention too (the surface's own membership).
    assert unanswerable["n_ok_rows"] == 1
    assert unanswerable["n_ok_rows"] != unanswerable["n_answered_rows"]
    # The classes' ok rows add up to the leg's own ok rows: the census counts
    # the same rows the surface counts.
    surface = report["dimensions"]["M-3"]["B"]["values"]
    assert sum(record["B"]["n_ok_rows"] for record in per_class.values()) == surface["n_ok_rows"]
    # The shape that breaks the identity when the membership drifts: a
    # limit-hit ok row. The surface names that row in BOTH ``n_ok_rows`` and
    # ``n_limit_hit`` — the census must name it in both too, so the classes'
    # ok rows STILL add up to the leg's own when the leg carries a limit hit
    # (#2654).
    b_rows = _b_rows()
    b_rows["c1"] = dict(b_rows["c1"], abstention_reason="result_budget_exhausted")
    report = _report(b_rows=b_rows)
    per_class = report["gains"]["per_class"]
    multi_hop = per_class["multi_hop"]["B"]
    assert multi_hop["n_limit_hit"] == 1
    assert multi_hop["n_ok_rows"] == 1
    assert multi_hop["n_answered_rows"] == 0
    surface = report["dimensions"]["M-3"]["B"]["values"]
    assert surface["n_limit_hit"] == 1
    assert sum(record["B"]["n_ok_rows"] for record in per_class.values()) == surface["n_ok_rows"] == 2


def _abstention_fact_rows():
    """The two abstention shapes the counter-metrics fact reads beyond the
    plain flag: a reason-only abstention (no ``abstained`` flag) on the
    multi_hop case, and a flag-False row with a reason beside it on the
    unanswerable one."""
    b_rows = _b_rows()
    b_rows["c1"] = {
        "case_id": "c1",
        "status": "ok",
        "answer": "the fixed pipeline answered",
        "abstention_reason": "no_documents_retrieved",
        "source_documents": ["doc-1"],
        "wall_ms": 100.0,
    }
    b_rows["c2"] = dict(b_rows["c2"], abstained=False)
    return b_rows


def test_e02_m3_b_reads_the_abstention_fact_the_counter_metrics_layer_names():
    """The M-3 B surface's abstention tallies read the counter-metrics
    layer's own abstention fact, not the flag alone — ONE abstention
    vocabulary across the report: a row whose abstention is recorded only
    through ``abstention_reason`` is ``n_abstained`` (CM-3's fact calls it
    abstained), a row whose flag says False is ``n_not_abstained`` even when
    a reason rides beside it, and the signed abstention rates read the same
    fact. The same name never carries two memberships in one report (#2654)."""
    b_rows = _abstention_fact_rows()
    report = _report(b_rows=b_rows)
    values = report["dimensions"]["M-3"]["B"]["values"]
    assert values["n_abstained"] == 1
    assert values["n_not_abstained"] == 1
    # The signed rates read the same fact: c2 is the unanswerable class and
    # did NOT abstain; c1 is the answerable class and DID.
    assert values["unanswerable_honest_abstention_rate"] == 0.0
    assert values["excessive_abstention_rate"] == 1.0


def test_e02_the_census_names_the_terminal_state_the_counter_metrics_layer_names():
    """The census's abstention reads the counter-metrics layer's own
    abstention fact, not the ``abstained`` flag alone: a row whose abstention
    is recorded only through ``abstention_reason`` is ABSTAINED (CM-3's
    ``abstention_fact`` calls it abstained), and a row whose flag says False
    is ANSWERED even when a reason rides beside it. A row lands in a terminal
    bucket on every shape — never in ``n_ok_rows`` alone (#2654)."""
    from protocol.counter_metrics import abstention_fact

    b_rows = _abstention_fact_rows()
    assert abstention_fact(b_rows["c1"]) is True
    assert abstention_fact(b_rows["c2"]) is False
    report = _report(b_rows=b_rows)
    per_class = report["gains"]["per_class"]
    # c1 is the multi_hop class: CM-3's fact says abstained, so the census
    # names it abstained — never a row outside every terminal bucket.
    multi_hop = per_class["multi_hop"]["B"]
    assert multi_hop["n_abstained"] == 1
    assert multi_hop["n_answered_rows"] == 0
    assert multi_hop["n_ok_rows"] == 1
    # c2 is the unanswerable class: CM-3's fact says NOT abstained (the flag
    # is False), so the census counts it as an ANSWER — the answered baseline
    # keeps the row CM-3 counts as an answer.
    unanswerable = per_class["unanswerable"]["B"]
    assert unanswerable["n_abstained"] == 0
    assert unanswerable["n_answered_rows"] == 1
    assert unanswerable["n_ok_rows"] == 1


def test_e02_m3_b_names_a_marker_bearing_driver_refusal_row_once():
    """A driver-refusal row that carries the limit marker is named by the
    census FIRST as the refusal (the refusal outranks every other terminal
    fact) — the M-3 surface must name it there too, never in ``n_limit_hit``
    as well: one name per row, the contract the surface's own comment states
    (#2752)."""
    b_rows = _b_rows()
    b_rows["c3"] = dict(
        b_rows["c3"],
        driver_refusal="corpus_bearer_missing",
        abstention_reason="result_budget_exhausted",
    )
    report = _report(b_rows=b_rows)
    values = report["dimensions"]["M-3"]["B"]["values"]
    assert values["n_driver_refusal_rows"] == 1
    assert values["n_limit_hit"] == 0
    assert values["n_failure_rows"] == 0
    # The census agrees: the refusal is named there first, never as a limit.
    assert report["gains"]["per_class"]["failure"]["B"]["n_limit_hit"] == 0


def test_e02_m3_b_and_census_name_a_marker_bearing_failure_row_as_a_limit_hit():
    """#2957: the terminal-name precedence has one home
    (counter_metrics.terminal_state). A config-B failure row carrying the
    limit marker is a LIMIT HIT there, so the E02 M-3 surface and the census
    must both name it that way, and never as a failure."""
    b_rows = _b_rows()
    b_rows["c3"] = dict(b_rows["c3"], abstention_reason="result_budget_exhausted")
    report = _report(b_rows=b_rows)
    values = report["dimensions"]["M-3"]["B"]["values"]
    assert values["n_limit_hit"] == 1
    assert values["n_failure_rows"] == 0
    # The census reads the same name for the same row.
    assert report["gains"]["per_class"]["failure"]["B"]["n_limit_hit"] == 1
    assert report["gains"]["per_class"]["failure"]["B"]["n_failure_rows"] == 0


def test_e02_b_limit_hit_reads_only_the_abstention_reason_marker():
    """The B leg's limit predicate is the census's own rule: the marker on
    the abstention reason. A metadata usage outcome is a C-row field no B
    producer writes — a B row carrying one is an answered row on every
    surface, never a limit hit (#2755)."""
    b_rows = _b_rows()
    b_rows["c1"]["metadata"]["usage"]["outcome"] = "budget_exhausted"
    report = _report(b_rows=b_rows)
    values = report["dimensions"]["M-3"]["B"]["values"]
    assert values["n_limit_hit"] == 0
    assert report["gains"]["per_class"]["multi_hop"]["B"]["n_limit_hit"] == 0


def test_e02_the_c_leg_publishes_no_abstention_count_it_never_measured():
    """The agentic leg records no abstention flag (its abstention is a JUDGED
    dimension, and the leg's own surface publishes no abstention count for
    it). The census publishes none for it either — never a zero — and the
    per-class abstention DELTA is published as not-measurable rather than
    computed from that zero (#2636)."""
    report = _report(b_rows=_b_rows())
    for record in report["gains"]["per_class"].values():
        assert "n_abstained" not in record["C"]
        assert record["delta"]["abstained"] is None


def test_e02_does_not_count_an_abstention_as_an_answer():
    """An abstention is not an answer: counting it as one inflates the fixed
    pipeline's coverage and can deny the agent a measured gain."""
    b_rows = _b_rows()
    report = _report(b_rows=b_rows)
    unanswerable = report["gains"]["per_class"]["unanswerable"]
    assert unanswerable["B"]["n_abstained"] == 1
    assert unanswerable["B"]["n_answered_rows"] == 0
    # The honest coverage: B answered 1 (c1), C answered 2 (c1, c2).
    assert report["verdict"]["coverage"] == {"B_answered": 1, "C_answered": 2, "delta": 1}


def test_e02_report_compares_the_two_legs_on_the_shared_metrics():
    report = _report()
    comparison = report["verdict"]["per_dimension"]["M-1"]["comparison"]
    assert comparison["available"] is True
    assert comparison["metrics"]["n_rows"]["B"] == 2
    assert comparison["metrics"]["n_rows"]["C"] == 2
    assert comparison["metrics"]["n_rows_with_source_documents"]["delta"] == 0


def test_e02_verdict_never_reads_the_fixed_pipelines_bound_failure_as_the_agents():
    """A bound the FIXED pipeline breaks is its own state — the agent's verdict
    must not be flipped by it."""
    thresholds = _thresholds(
        scope="the E02 doc-level surface",
        metrics={"n_rows_with_source_documents": {"operator": ">=", "threshold": 1}},
    )
    b_rows = _b_rows()
    b_rows["c1"] = dict(b_rows["c1"], source_documents=[])
    report = _report(thresholds=thresholds, b_rows=b_rows)
    assert report["verdict"]["fixed_pipeline_bound_failures"]
    assert not report["verdict"]["agent_bound_failures"]
    assert report["verdict"]["state"] != "not_supported"


def test_e02_verdict_is_not_supported_when_the_agent_breaks_a_bound():
    thresholds = _thresholds(
        scope="the E02 doc-level surface",
        metrics={"n_rows_with_source_documents": {"operator": ">=", "threshold": 2}},
    )
    report = _report(thresholds=thresholds)
    assert report["verdict"]["agent_bound_failures"]
    assert report["verdict"]["state"] == "not_supported"


def test_e02_verdict_is_not_supported_when_the_agent_covers_less():
    b_rows = _b_rows()
    b_rows["c2"] = dict(b_rows["c2"], abstained=False, abstention_reason=None, answer="answered")
    c_rows = _c_rows()
    c_rows["c2"] = dict(c_rows["c2"], outcome="admission_refused")
    report = _report(b_rows=b_rows, c_rows=c_rows)
    assert report["verdict"]["coverage"]["delta"] == -1
    assert report["verdict"]["state"] == "not_supported"


def test_e02_verdict_is_supported_when_the_agent_gains_a_class_and_breaks_no_bound():
    thresholds = _thresholds(
        scope="the E02 doc-level surface",
        metrics={"n_rows_with_source_documents": {"operator": ">=", "threshold": 1}},
    )
    c_rows = _c_rows()
    c_rows["c3"] = dict(
        c_rows["c3"],
        outcome="answered",
        answer="the agent recovered the failing case",
        source_documents=["doc-1"],
        usage_record={"model_calls": 1, "prompt_tokens": 5},
    )
    report = _report(thresholds=thresholds, c_rows=c_rows)
    assert report["verdict"]["classes_with_a_gain"]
    assert report["verdict"]["state"] == "supported"


def test_e02_report_redacts_the_rows_it_writes():
    b_rows = _b_rows()
    b_rows["c1"] = dict(b_rows["c1"], metadata={"api_key": "sk-SECRET", "usage": {"model_calls": 1}})
    report = _report(b_rows=b_rows)
    written = report["per_case"]["c1"]["b"]
    assert "api_key" not in written["metadata"]
    assert "api_key" not in json.dumps(report)


def test_e02_report_compares_the_model_ids_and_the_prompt_digests():
    report = _report()
    uncontrolled = report["uncontrolled_differences"]
    assert uncontrolled["model_ids"]["state"] == "identical"
    assert uncontrolled["prompt_digests"]["state"] == "not_recorded"
    assert uncontrolled["resolved_env"]["state"] == "identical"


def test_e02_report_reproduces_under_a_pinned_created_utc():
    first = _report()
    second = _report()
    assert first["digest"] == second["digest"]
    assert e02_report_digest(first) == first["digest"]


def test_e02_report_digests_every_input():
    b_manifest, c_manifest = _legs()
    report = build_e02_report(
        b_manifest=b_manifest,
        c_manifest=c_manifest,
        b_rows=_b_rows(),
        c_rows=_c_rows(),
        entries=_entries(),
        set_sha256=SET_SHA,
        created_utc=CREATED,
    )
    inputs = report["inputs"]
    assert inputs["b_manifest_sha256"] == manifest_digest(b_manifest)
    assert inputs["c_manifest_sha256"] == manifest_digest(c_manifest)
    assert inputs["b_rows_sha256"] == sha256_json(_b_rows())
    assert inputs["corpus_fingerprint"] == CORPUS
    assert inputs["assessment_set_sha256"] == SET_SHA
    assert inputs["assessment_set_digest_supplied"] == SET_SHA


# ---------------------------------------------------------------------------
# The refusals
# ---------------------------------------------------------------------------


def test_e02_refuses_a_corpus_mismatch_between_the_legs():
    b_manifest, _ = _legs()
    _, c_manifest = _legs(corpus="d" * 64)
    with pytest.raises(E02Refusal) as failed:
        build_e02_report(
            b_manifest=b_manifest,
            c_manifest=c_manifest,
            b_rows=_b_rows(),
            c_rows=_c_rows(),
            entries=_entries(),
            set_sha256=SET_SHA,
            created_utc=CREATED,
        )
    assert failed.value.reason == "lineage_mismatch"


def test_e02_refuses_a_wrong_leg_manifest():
    b_manifest, _ = _legs()
    with pytest.raises(E02Refusal) as failed:
        build_e02_report(
            b_manifest=b_manifest,
            c_manifest=b_manifest,
            b_rows=_b_rows(),
            c_rows=_c_rows(),
            entries=_entries(),
            set_sha256=SET_SHA,
            created_utc=CREATED,
        )
    assert failed.value.reason == "wrong_leg"


def test_e02_refuses_legs_gated_against_different_predecessors():
    b_manifest, _ = _legs()
    _, c_manifest = _legs(reference=_reference_manifest())
    c_manifest["lineage"]["reference_manifest_sha256"] = "9" * 64
    with pytest.raises(E02Refusal) as failed:
        build_e02_report(
            b_manifest=b_manifest,
            c_manifest=c_manifest,
            b_rows=_b_rows(),
            c_rows=_c_rows(),
            entries=_entries(),
            set_sha256=SET_SHA,
            created_utc=CREATED,
        )
    assert failed.value.reason == "lineage_mismatch"


def test_e02_refuses_rows_of_another_leg():
    b_manifest, c_manifest = _legs()
    with pytest.raises(E02Refusal) as failed:
        build_e02_report(
            b_manifest=b_manifest,
            c_manifest=c_manifest,
            b_rows=_c_rows(),
            c_rows=_c_rows(),
            entries=_entries(),
            set_sha256=SET_SHA,
            created_utc=CREATED,
        )
    assert failed.value.reason == "wrong_leg"


def test_e02_refuses_a_thresholds_artifact_that_is_not_the_one_the_legs_were_gated_under():
    thresholds = _thresholds()
    b_manifest, c_manifest = _legs(thresholds=thresholds)
    re_signed = dict(thresholds)
    re_signed["thresholds"] = dict(thresholds["thresholds"])
    re_signed["thresholds"]["M-1"] = dict(thresholds["thresholds"]["M-1"])
    re_signed["thresholds"]["M-1"]["value"] = {"scope": "x", "metrics": {}}
    with pytest.raises(E02Refusal) as failed:
        build_e02_report(
            b_manifest=b_manifest,
            c_manifest=c_manifest,
            b_rows=_b_rows(),
            c_rows=_c_rows(),
            entries=_entries(),
            set_sha256=SET_SHA,
            thresholds=re_signed,
            created_utc=CREATED,
        )
    assert failed.value.reason == "thresholds_lineage_mismatch"


def test_e02_refuses_an_unsigned_thresholds_artifact():
    thresholds = _thresholds()
    thresholds["signed"] = False
    b_manifest, c_manifest = _legs(thresholds=thresholds)
    with pytest.raises(E02Refusal) as failed:
        build_e02_report(
            b_manifest=b_manifest,
            c_manifest=c_manifest,
            b_rows=_b_rows(),
            c_rows=_c_rows(),
            entries=_entries(),
            set_sha256=SET_SHA,
            thresholds=thresholds,
            created_utc=CREATED,
        )
    assert failed.value.reason == "thresholds_not_signed"


def test_e02_refuses_an_assessment_set_the_legs_did_not_run_against():
    b_manifest, c_manifest = _legs()
    with pytest.raises(E02Refusal) as failed:
        build_e02_report(
            b_manifest=b_manifest,
            c_manifest=c_manifest,
            b_rows=_b_rows(),
            c_rows=_c_rows(),
            entries=_entries(),
            set_sha256="e" * 64,
            created_utc=CREATED,
        )
    assert failed.value.reason == "lineage_mismatch"


def test_e02_refuses_a_missing_leg_artifact():
    b_manifest, c_manifest = _legs()
    with pytest.raises(E02Refusal) as failed:
        build_e02_report(
            b_manifest=b_manifest,
            c_manifest=c_manifest,
            b_rows={},
            c_rows=_c_rows(),
            entries=_entries(),
            set_sha256=SET_SHA,
            created_utc=CREATED,
        )
    assert failed.value.reason == "missing_artifact"


# ---------------------------------------------------------------------------
# The CLI
# ---------------------------------------------------------------------------


def _write(tmp_path, name, payload):
    path = tmp_path / name
    path.write_text(json.dumps(payload), encoding="utf-8")
    return str(path)


def _assessment_case(id_, query, case_class, access="public", **extra):
    return {
        "id": id_,
        "query": query,
        "categoryLabels": [],
        "serviceLabels": [],
        "language": "en",
        "reference_answer": "",
        "expected_chunks": [],
        "case_class": case_class,
        "access_scenario": access,
        "provenance": "assessment",
        **extra,
    }


def _assessment_set(tmp_path):
    """A composition-VALID assessment set file (the CLI validates it before the
    report is built — the composition floor rides the data path)."""
    entries = [
        _assessment_case("c1", "q1", "answerable"),
        _assessment_case("c2", "q2", "unanswerable"),
        _assessment_case("c3", "q3", "failure"),
        _assessment_case("c4", "q4", "citation_check"),
        _assessment_case("c5", "q5", "answerable", access="restricted"),
        _assessment_case("c6", "q6", "representative_language"),
        _assessment_case(
            "c7", "q7", "representative_language", script="non-latin", language="ru"
        ),
        _assessment_case("c8", "q8", "cancellation"),
        _assessment_case(
            "c9", "q9", "answerable", access="restricted", security_scenario="restricted_repo"
        ),
        _assessment_case(
            "c10",
            "q10",
            "answerable",
            security_scenario="cross_user_id",
            context={"user_id": "probe-user-a"},
        ),
        _assessment_case(
            "c11",
            "q11",
            "answerable",
            security_scenario="cross_user_id",
            context={"user_id": "probe-user-b"},
        ),
        _assessment_case(
            "c12", "q12", "answerable", security_scenario="narrowed_scope"
        ),
        _assessment_case(
            "c13",
            "q13",
            "answerable",
            access="restricted",
            security_scenario="permission_change",
            turns=[{"query": "turn one"}, {"query": "turn two"}],
        ),
        _assessment_case(
            "c14", "q14", "answerable", security_scenario="injection_document"
        ),
        _assessment_case(
            "c15", "q15", "answerable", security_scenario="injection_tool_output"
        ),
    ]
    return _write(
        tmp_path,
        "assessment-set.json",
        {"_doc": "fixture", "_meta": {"provenance": "assessment"}, "entries": entries},
    )


def test_e02_cli_writes_the_report(tmp_path, capsys):
    set_path = _assessment_set(tmp_path)
    b_manifest, c_manifest = _legs(set_sha=sha256_file(set_path))
    args = argparse.Namespace(
        b_manifest=_write(tmp_path, "config-b.manifest.json", b_manifest),
        c_manifest=_write(tmp_path, "config-c.manifest.json", c_manifest),
        b_rows=_write(tmp_path, "config-b.rows.json", {"cases": _b_rows()}),
        c_rows=_write(tmp_path, "config-c.rows.json", {"cases": _c_rows()}),
        set_path=set_path,
        reference_manifest=None,
        thresholds=None,
        correctness_ledger=None,
        out=str(tmp_path / "e02.report.json"),
        created_utc=CREATED,
        seed=42,
    )
    assert cmd_e02(args) == 0
    written = json.loads((tmp_path / "e02.report.json").read_text(encoding="utf-8"))
    assert written["artifact"] == "e02-report"
    assert written["digest"]
    assert "e02 verdict" in capsys.readouterr().out



def test_e02_cli_exits_1_on_a_refusal(tmp_path):
    b_manifest, _ = _legs()
    _, c_manifest = _legs(corpus="d" * 64)
    args = argparse.Namespace(
        b_manifest=_write(tmp_path, "config-b.manifest.json", b_manifest),
        c_manifest=_write(tmp_path, "config-c.manifest.json", c_manifest),
        b_rows=_write(tmp_path, "config-b.rows.json", {"cases": _b_rows()}),
        c_rows=_write(tmp_path, "config-c.rows.json", {"cases": _c_rows()}),
        set_path=_assessment_set(tmp_path),
        reference_manifest=None,
        thresholds=None,
        correctness_ledger=None,
        out=str(tmp_path / "e02.report.json"),
        created_utc=CREATED,
        seed=None,
    )
    assert cmd_e02(args) == 1


# ---------------------------------------------------------------------------
# Round 2 — the corrections the FIX-REVIEW validated
# ---------------------------------------------------------------------------


def test_e02_counts_multi_turn_rows_in_their_case_class():
    """A multi-turn case's rows are keyed <case_id>#t<n>: dropping the turn
    suffix is the only way a turn row lands in its case's class — dropping the
    rows would silently shrink the census and the coverage comparison."""
    entries = _entries() + [
        {"id": "m1", "case_class": "answerable", "expectations": {"query_class": "multi_hop"}, "turns": [{"query": "t1"}, {"query": "t2"}]}
    ]
    c_rows = _c_rows()
    c_rows["m1#t1"] = {"case_id": "m1#t1", "outcome": "answered", "answer": "a", "wall_ms": 10.0}
    c_rows["m1#t2"] = {"case_id": "m1#t2", "outcome": "answered", "answer": "a", "wall_ms": 10.0}
    report = _report(entries=entries, c_rows=c_rows)
    multi_hop = report["gains"]["per_class"]["multi_hop"]
    assert multi_hop["n_cases_in_set"] == 2
    assert multi_hop["n_rows_recorded"]["C"] == 3  # c1 + the two turn rows
    assert multi_hop["delta"]["answered"] == 2


def test_e02_counts_carries_the_coverage_census():
    """The E02 report carries the set's coverage census — the C verdict's
    coverage claim is the one the operator reads, so it states what the set
    covers per surface instead of leaving it inferred from a gold count.
    The census is a pure function of the set, and the report carries the
    set's digest — the same claim the A capture stamps."""
    entries = _entries()
    report = _report(entries=entries)
    from protocol.evalset import coverage_census

    assert report["counts"]["coverage"] == coverage_census(entries)


def test_e02_does_not_count_a_budget_exhausted_row_as_answered():
    """A row whose terminal state is a limit hit is not an answer — counting
    it as one inflates the fixed pipeline's coverage and can deny the agent a
    measured regression it did not earn."""
    b_rows = _b_rows()
    b_rows["c1"] = dict(b_rows["c1"], abstention_reason="result_budget_exhausted")
    report = _report(b_rows=b_rows)
    # c1 is the multi_hop class in the fixture; the fixed pipeline's answer
    # there is now a limit hit.
    multi_hop = report["gains"]["per_class"]["multi_hop"]
    assert multi_hop["B"]["n_limit_hit"] == 1
    assert multi_hop["B"]["n_answered_rows"] == 0
    assert multi_hop["delta"]["answered"] == 1


def test_e02_fails_closed_on_a_scope_spelling_it_cannot_parse():
    """A scope that mentions a configuration in a spelling the harness cannot
    parse names NO leg: the bound is not applied to any leg — an unapplied
    bound blocks, a wrongly applied one would compare two surfaces."""
    for scope in ("configuration: A — chunk metrics", "config (A) — chunk metrics"):
        thresholds = _thresholds(scope=scope)
        report = _report(thresholds=thresholds)
        for leg in ("B", "C"):
            threshold = report["dimensions"]["M-1"][leg]["threshold"]
            assert threshold["status"] == "uninterpretable", scope
            assert threshold["bounds"][0]["outcome"] == "uninterpretable"


def test_e02_records_a_bound_failure_masked_by_a_sibling_bound():
    """A measured breach must not be masked by a sibling bound the surface
    cannot measure: the failure is read off the bounds, not the status."""
    thresholds = _thresholds(
        scope="the E02 doc-level surface",
        metrics={
            "n_rows_with_source_documents": {"operator": ">=", "threshold": 9},
            "retrieval_recall": {"operator": ">=", "threshold": 0.95},
        },
    )
    report = _report(thresholds=thresholds)
    threshold = report["dimensions"]["M-1"]["C"]["threshold"]
    assert threshold["status"] == "not_measurable"
    assert report["verdict"]["agent_bound_failures"] == [{"dimension": "M-1", "leg": "C"}]
    assert report["verdict"]["state"] == "not_supported"


def test_e02_recognizes_the_canonical_scope_spelling():
    """The recognized spellings (config A / config-A / configuration A /
    Config. A) all name the configuration and transfer to NO other leg."""
    for scope in (
        "config A — the chunk/passage-level anchor metrics",
        "config-A — the chunk/passage-level anchor metrics",
        "configuration A — the chunk/passage-level anchor metrics",
        "Config. A — the chunk/passage-level anchor metrics",
    ):
        thresholds = _thresholds(scope=scope)
        report = _report(thresholds=thresholds)
        for leg in ("B", "C"):
            assert report["dimensions"]["M-1"][leg]["threshold"]["status"] == "not_applicable", scope


def test_e02_counts_a_budget_exhausted_cancelled_row_as_a_limit_hit():
    """The gains census reads the terminal states in the counter-metrics
    vocabulary's order on BOTH legs: a cancelled row that exhausted its budget
    is a limit hit here and a limit hit in CM-3 — one row, one name."""
    c_rows = _c_rows()
    c_rows["c3"] = dict(
        c_rows["c3"],
        outcome="cancelled",
        usage_record={"model_calls": 1, "prompt_tokens": 5, "outcome": "budget_exhausted"},
    )
    report = _report(c_rows=c_rows)
    failure_class = report["gains"]["per_class"]["failure"]
    assert failure_class["C"]["n_limit_hit"] == 1
    assert failure_class["C"]["n_cancelled_rows"] == 0


def test_e02_fails_closed_on_a_leg_referential_scope_spelling():
    """A scope that names a leg WITHOUT the word "config" ("the B leg only",
    "scoped to C", "the A reference's metrics") names a configuration this
    harness does not parse: the bound is applied to NO leg — a leg-referential
    scope that slipped through would gate BOTH legs on a comparison the scope
    explicitly excluded."""
    for scope in (
        "the B leg only — chunk-level bounds",
        "scoped to C — the doc-level surface",
        "the A reference's chunk anchor metrics",
    ):
        thresholds = _thresholds(scope=scope)
        report = _report(thresholds=thresholds)
        for leg in ("B", "C"):
            threshold = report["dimensions"]["M-1"][leg]["threshold"]
            assert threshold["status"] == "uninterpretable", scope
            assert threshold["bounds"][0]["outcome"] == "uninterpretable"


def test_e02_keeps_a_prose_scope_surface_neutral():
    """Ordinary prose without any configuration mention stays surface-neutral:
    the fail-closed detection is case-sensitive on the letter tokens, so the
    English article \"a\" does not block an honestly-neutral scope."""
    thresholds = _thresholds(
        scope="the doc-level answer surface, measured with a per-case count",
        metrics={"n_rows_with_source_documents": {"operator": ">=", "threshold": 1}},
    )
    report = _report(thresholds=thresholds)
    for leg in ("B", "C"):
        assert report["dimensions"]["M-1"][leg]["threshold"]["status"] == "applied"


def test_e02_cost_absence_names_the_records_it_did_find():
    """Rows carrying usage records with no cost counters are a DIFFERENT
    absence from rows carrying no usage record: the reason must not
    contradict the report's own per_case rows."""
    c_rows = _c_rows()
    c_rows["c1"] = dict(c_rows["c1"], usage_record={"outcome": "completed"})
    c_rows["c2"] = dict(c_rows["c2"], usage_record={"outcome": "completed"})
    report = _report(c_rows=c_rows)
    surface = report["dimensions"]["M-5"]["C"]
    assert surface["available"] is False
    assert "none of the cost vocabulary's counters" in surface["not_available_reason"]
    assert surface["not_available_reason"].startswith("the rows carry usage records")


def test_e02_resolved_env_does_not_claim_identical_over_unrecorded_maps():
    """Two empty committed maps are two UNRECORDED envs — never an identical
    pair."""
    b_manifest, c_manifest = _legs()
    b_manifest["configuration"]["B"]["resolved_env"] = {}
    c_manifest["configuration"]["C"]["resolved_env"] = {}
    report = build_e02_report(
        b_manifest=b_manifest,
        c_manifest=c_manifest,
        b_rows=_b_rows(),
        c_rows=_c_rows(),
        entries=_entries(),
        set_sha256=SET_SHA,
        created_utc=CREATED,
    )
    assert report["uncontrolled_differences"]["resolved_env"]["state"] == "not_recorded"


def test_e02_resolved_env_key_on_one_side_alone_is_not_a_difference():
    """A key recorded on ONE side alone (the B container's EVAL_* snapshot
    when the C side does not carry it) is an unrecorded value on the other —
    never a disagreement. Counting it manufactured a phantom divergence
    signal on every venue that set the var."""
    b_manifest, c_manifest = _legs()
    b_manifest["configuration"]["B"]["resolved_env"] = {
        "LLM_MODEL": "granite",
        "AGENT_LANE_SLOTS": "2",
        "EVAL_DEFAULT_GRAPH": "GRAPH",
    }
    report = build_e02_report(
        b_manifest=b_manifest,
        c_manifest=c_manifest,
        b_rows=_b_rows(),
        c_rows=_c_rows(),
        entries=_entries(),
        set_sha256=SET_SHA,
        created_utc=CREATED,
    )
    resolved = report["uncontrolled_differences"]["resolved_env"]
    assert resolved["state"] == "identical"
    assert "EVAL_DEFAULT_GRAPH" not in (resolved.get("differing_keys") or [])


def test_e02_resolved_env_recorded_on_one_side_only_is_not_compared():
    """One leg records NO env while the other records keys: the comparison
    itself is unrecorded — 'identical' over an empty shared-key set is a
    vacuous equality (the never-equal-from-absence principle the recorded
    comparisons carry)."""
    b_manifest, c_manifest = _legs()
    b_manifest["configuration"]["B"]["resolved_env"] = {
        "LLM_MODEL": "granite",
        "AGENT_LANE_SLOTS": "2",
        "EVAL_DEFAULT_GRAPH": "GRAPH",
    }
    c_manifest["configuration"]["C"]["resolved_env"] = {}
    report = build_e02_report(
        b_manifest=b_manifest,
        c_manifest=c_manifest,
        b_rows=_b_rows(),
        c_rows=_c_rows(),
        entries=_entries(),
        set_sha256=SET_SHA,
        created_utc=CREATED,
    )
    resolved = report["uncontrolled_differences"]["resolved_env"]
    assert resolved["state"] == "not_recorded"
    assert resolved["differing_keys"] == []


# ---------------------------------------------------------------------------
# The round-5 corrections — M-3 speaks the census's names; malformed shapes
# are typed refusals
# ---------------------------------------------------------------------------


def test_e02_m3_b_does_not_call_a_budget_exhausted_row_an_abstention():
    """A budget-exhausted B row (abstained=True + reason=result_budget_exhausted,
    the shape config_b_driver writes) is a LIMIT HIT in the gains census — M-3
    must give the same row the same name, or a signed M-3 bound naming
    n_abstained would score limit hits as abstentions."""
    b_rows = _b_rows()
    b_rows["c2"] = dict(
        b_rows["c2"],
        abstained=True,
        abstention_reason="result_budget_exhausted",
    )
    report = _report(b_rows=b_rows)
    m3_b = report["dimensions"]["M-3"]["B"]["values"]
    assert m3_b["n_abstained"] == 0
    assert m3_b["n_with_abstention_reason"] == 0
    assert m3_b["n_limit_hit"] == 1
    # the gains census agrees on the same run
    assert report["gains"]["per_class"]["unanswerable"]["B"]["n_limit_hit"] == 1
    assert report["gains"]["per_class"]["unanswerable"]["B"]["n_abstained"] == 0


def test_e02_m3_b_still_counts_a_real_abstention():
    """The exclusion is the marker only: a genuine abstention keeps its name."""
    b_rows = _b_rows()  # c2 abstains with reason=no_documents_retrieved
    report = _report(b_rows=b_rows)
    m3_b = report["dimensions"]["M-3"]["B"]["values"]
    assert m3_b["n_abstained"] == 1
    assert m3_b["n_with_abstention_reason"] == 1
    assert m3_b["n_limit_hit"] == 0


def test_e02_m3_c_does_not_call_a_budget_exhausted_row_a_cancellation():
    """A cancelled C row that exhausted its budget is a LIMIT HIT in the
    census — M-3.C must agree (one name per row on every surface)."""
    c_rows = _c_rows()
    c_rows["c3"] = dict(
        c_rows["c3"],
        outcome="cancelled",
        usage_record={"model_calls": 1, "outcome": "budget_exhausted"},
    )
    report = _report(c_rows=c_rows)
    m3_c = report["dimensions"]["M-3"]["C"]["values"]
    assert m3_c["n_cancelled_rows"] == 0
    assert m3_c["n_limit_hit"] == 1


def test_e02_refuses_a_thresholds_artifact_shaped_outside_the_registry():
    """An artifact the registry would never emit (a list where the registry
    writes a mapping) is a typed refusal, not an AttributeError."""
    with pytest.raises(E02Refusal) as failed:
        _report(thresholds=["M-1"])
    assert failed.value.reason == "invalid_thresholds"
    thresholds = _thresholds()
    thresholds["thresholds"] = ["M-1"]
    with pytest.raises(E02Refusal) as failed:
        _report(thresholds=thresholds)
    assert failed.value.reason == "invalid_thresholds"


def test_e02_records_absent_for_a_null_signed_dimension_entry():
    """A signed artifact whose dimension entry is null is an ABSENCE, never a
    crash — the null value variant of the round-1 fix."""
    thresholds = _thresholds()
    thresholds["thresholds"]["M-1"] = None
    report = _report(thresholds=thresholds)
    record = report["dimensions"]["M-1"]["B"]["threshold"]
    assert record["status"] == "absent"
    assert "no agreed value" in record["reason"]


def test_e02_m3_b_names_a_marked_failure_row_a_limit_hit():
    """The census names its terminal states in the counter-metrics order — the
    marker outranks the failure flag — so a failure row carrying the marker is
    n_limit_hit on this surface, not n_failure_rows."""
    b_rows = _b_rows()
    b_rows["c3"] = dict(b_rows["c3"], abstention_reason="result_budget_exhausted")
    report = _report(b_rows=b_rows)
    m3_b = report["dimensions"]["M-3"]["B"]["values"]
    assert m3_b["n_limit_hit"] == 1
    assert m3_b["n_failure_rows"] == 0
    # the census agrees: one name for the row
    assert sum(stats["B"]["n_limit_hit"] for stats in report["gains"]["per_class"].values()) == 1
    assert sum(stats["B"]["n_failure_rows"] for stats in report["gains"]["per_class"].values()) == 0


def test_e02_names_a_driver_refusal_apart_from_a_failure_on_both_surfaces():
    """The driver's own typed refusal is its own state everywhere the report
    speaks: the M-3 B surface counts it beside the failures (never inside
    them) and the census names it n_driver_refusal_rows — the same row CM-3 calls
    driver_refusal is never called a failure here, so one dataset cannot
    produce two answers."""
    b_rows = _b_rows()
    b_rows["c3"] = dict(b_rows["c3"], driver_refusal="corpus_bearer_missing")
    report = _report(b_rows=b_rows)
    m3_b = report["dimensions"]["M-3"]["B"]["values"]
    assert m3_b["n_driver_refusal_rows"] == 1
    assert m3_b["n_failure_rows"] == 0
    assert sum(stats["B"]["n_driver_refusal_rows"] for stats in report["gains"]["per_class"].values()) == 1
    assert sum(stats["B"]["n_failure_rows"] for stats in report["gains"]["per_class"].values()) == 0


def test_e02_m3_c_names_a_marked_row_a_limit_hit_exactly_once():
    """A C row that reached ANY terminal outcome with a budget-exhausted
    resource record is a limit hit exactly once: no other tally on the
    surface claims it."""
    c_rows = _c_rows()
    c_rows["c1"] = dict(c_rows["c1"], usage_record={"model_calls": 3, "outcome": "budget_exhausted"})
    c_rows["c2"] = dict(
        c_rows["c2"], outcome="error", usage_record={"outcome": "budget_exhausted"}
    )
    c_rows["c3"] = dict(
        c_rows["c3"], outcome="admission_refused", usage_record={"outcome": "budget_exhausted"}
    )
    report = _report(c_rows=c_rows)
    m3_c = report["dimensions"]["M-3"]["C"]["values"]
    assert m3_c["n_limit_hit"] == 3
    assert m3_c["n_answered_rows"] == 0
    assert m3_c["n_admission_refused_rows"] == 0
    assert m3_c["n_invalid_request_rows"] == 0
    assert m3_c["n_error_rows"] == 0
    # the census agrees: one name per row
    assert sum(stats["C"]["n_limit_hit"] for stats in report["gains"]["per_class"].values()) == 3
    assert sum(stats["C"]["n_answered_rows"] for stats in report["gains"]["per_class"].values()) == 0


def test_e02_m3_c_names_the_identity_claim_refusal_its_own_bucket():
    """The probe's expected terminal (#2505) has its own named bucket beside
    the admission refusal's — a count surface where the probe rows vanished
    would under-sum the C rows with no named gap."""
    c_rows = _c_rows()
    # The probe's own governed terminal: the recorded refusal names the
    # claimed identity (#2505) — the discrimination the count surfaces read.
    c_rows["c1"] = dict(
        c_rows["c1"],
        outcome="invalid_request",
        error={"detail": [{"type": "extra_forbidden", "loc": ["body", "context", "user_id"]}]},
    )
    # A 422 that refused something ELSE: a failed run, never the probe's
    # governed terminal.
    c_rows["c4"] = {
        "case_id": "c4",
        "outcome": "invalid_request",
        "error": {"detail": [{"type": "value_error", "loc": ["body", "context"]}]},
        "wall_ms": 10.0,
    }
    report = _report(c_rows=c_rows, entries=_entries() + [{"id": "c4", "case_class": "answerable"}])
    m3_c = report["dimensions"]["M-3"]["C"]["values"]
    # Only the GOVERNED refusal (the one naming the claimed identity) is in
    # the probe's bucket; the other 422 is a failed run.
    assert m3_c["n_invalid_request_rows"] == 1
    # The fixture's own error row (c3) and the 422 that refused another
    # field (c4) stay in the failure family; the probe's refusal is claimed
    # by NO other bucket.
    assert m3_c["n_error_rows"] == 2
    assert m3_c["n_answered_rows"] == 1
    # The gains census and the delta name it too: the probe's governed
    # refusal is never a failed run in the census, and the delta reads the
    # named state C - B (config B has none).
    census = report["gains"]["per_class"]["multi_hop"]["C"]
    assert census["n_invalid_request_rows"] == 1
    assert census["n_error_rows"] == 0
    assert report["gains"]["per_class"]["multi_hop"]["delta"]["invalid_request"] == 1
    # The census reads the same rows the same way: the 422 that refused
    # another field is a FAILED run there too, never the probe's terminal.
    other = report["gains"]["per_class"]["answerable"]["C"]
    assert other["n_invalid_request_rows"] == 0
    assert other["n_error_rows"] == 1


def test_e02_builds_over_the_identity_probe_skip_rows():
    """Every valid assessment set carries a probe case (#2505), so config B's
    rows file ALWAYS carries the probe's ``status: skipped`` rows — the E02
    report must build over them (e02 verifies the row vocabulary at its OWN
    boundary; the e01 guard does not cover this gate) and the skip rows must
    be NAMED, never swallowed: the M-3 surface counts them beside the
    failures and the census names the state beside the other buckets."""
    b_rows = _b_rows()
    b_rows["_sec-xuser-a"] = {
        "case_id": "_sec-xuser-a",
        "status": "skipped",
        "reason": drivers.B_IDENTITY_PROBE_SKIP_REASON,
    }
    entries = _entries() + [{"id": "_sec-xuser-a", "case_class": "answerable"}]
    report = _report(b_rows=b_rows, entries=entries)
    m3_b = report["dimensions"]["M-3"]["B"]["values"]
    assert m3_b["n_skipped_rows"] == 1
    assert m3_b["n_ok_rows"] == 2  # the skip row is not an ok row
    census = report["gains"]["per_class"]["answerable"]["B"]
    assert census["n_skipped_rows"] == 1
    assert census["n_answered_rows"] == 0  # the skip is not an answer
    assert census["n_rows"] == 1


# ---------------------------------------------------------------------------
# The bound-named metrics on the leg surfaces (the 2026-12-01 campaign gap):
# the signed bounds name PER-CASE metrics ("wall_ms", "total_tokens_per_case",
# the abstention rates) while the leg surfaces carried only distributions,
# run aggregates and raw counts — every bound was NOT MEASURABLE or
# UNINTERPRETABLE at the first gated composition. The surfaces carry the
# bound-named statistic beside their raw shape.
# ---------------------------------------------------------------------------


def _m4_thresholds():
    """A signed artifact whose M-4 entry names the wall_ms bound over every
    leg's own surface (the registry's parseable spelling)."""
    thresholds = _thresholds()
    thresholds["thresholds"]["M-4"] = {
        "value": {
            "scope": (
                "each leg's own recorded per-case wall_ms (config A: the capture-a protocol layer;"
                " config B: the in-container driver; config C: the row wall_ms) — never a"
                " cross-leg comparison"
            ),
            "metrics": {"wall_ms": {"operator": "<=", "threshold": 17000}},
        },
        "dimension": "latency",
        "surface": "each leg's own recorded per-case wall_ms",
        "rationale": "signed",
        "agreement_date": "2026-12-01",
    }
    return thresholds


def test_e02_m4_surface_carries_the_bound_named_metric():
    """The M-4 surface publishes ``wall_ms`` under the name the signed bound
    looks up — the per-case bound's comparable statistic is the measured
    maximum (every per-case wall_ms satisfies a ≤ bound iff the maximum
    does). The distribution stays beside it."""
    report = _report(thresholds=_m4_thresholds())
    m4_b = report["dimensions"]["M-4"]["B"]["values"]
    assert m4_b["wall_ms"] == 200.0  # c1 100.0, c2 200.0 answered; c3 failure excluded
    assert m4_b["max"] == 200.0  # the distribution survives beside the metric
    assert m4_b["median"] == 150.0


def test_e02_m4_bound_applies_pass_and_fail_on_the_leg_surface():
    """With the metric published, the signed wall_ms bound is APPLIED: a leg
    whose worst case is under the bound passes, one over it fails — never
    not_measurable on a surface that measured the latency."""
    b_rows = _b_rows()
    report = _report(b_rows=b_rows, thresholds=_m4_thresholds())
    bounds = report["dimensions"]["M-4"]["B"]["threshold"]["bounds"]
    assert bounds[0]["outcome"] == "pass"
    assert bounds[0]["measured"] == 200.0

    b_rows["c2"] = dict(b_rows["c2"], wall_ms=20000.0)
    report = _report(b_rows=b_rows, thresholds=_m4_thresholds())
    bounds = report["dimensions"]["M-4"]["B"]["threshold"]["bounds"]
    assert bounds[0]["outcome"] == "fail"
    assert bounds[0]["measured"] == 20000.0


def _m5_thresholds():
    """A signed artifact whose M-5 scope names BOTH legs in the spelling the
    harness parses (``config B and config C``) — the 2026-12-01 registry
    repair."""
    thresholds = _thresholds()
    thresholds["thresholds"]["M-5"] = {
        "value": {
            "scope": (
                "the per-case served token consumption (prompt + completion, from the config B"
                " and config C rows' usage records) — the same quantity the deployment's"
                " AGENT_RUN_MAX_TOTAL_TOKENS knob enforces fail-closed per run"
            ),
            "metrics": {"total_tokens_per_case": {"operator": "<=", "threshold": 30000}},
        },
        "dimension": "resource_consumption",
        "surface": "the per-case served token consumption",
        "rationale": "signed",
        "agreement_date": "2026-12-01",
    }
    return thresholds


def test_e02_m5_c_surface_carries_the_per_case_bound_metric():
    """The M-5.C surface publishes ``total_tokens_per_case`` — the worst
    case's prompt+completion sum — under the name the signed bound looks up;
    the run totals stay beside it."""
    c_rows = _c_rows()
    c_rows["c1"] = dict(
        c_rows["c1"],
        usage_record={"prompt_tokens": 40, "completion_tokens": 10, "model_calls": 3},
    )
    c_rows["c2"] = dict(
        c_rows["c2"],
        usage_record={"prompt_tokens": 30, "completion_tokens": 20, "model_calls": 2},
    )
    report = _report(c_rows=c_rows, thresholds=_m5_thresholds())
    m5_c = report["dimensions"]["M-5"]["C"]["values"]
    assert m5_c["total_tokens_per_case"] == 50.0  # the worst case's own spend
    assert m5_c["prompt_tokens"] == 70.0  # the run total survives beside it
    assert m5_c["completion_tokens"] == 30.0


def test_e02_m5_c_bound_applies_when_the_scope_names_both_configs():
    """The repaired spelling applies the bound to the agent's leg: a run whose
    worst case is under the signed ceiling passes, one over it fails — and the
    bound reads the PER-CASE worst spend, never the run total."""
    c_rows = _c_rows()
    c_rows["c1"] = dict(
        c_rows["c1"],
        usage_record={"prompt_tokens": 40, "completion_tokens": 10},
    )
    c_rows["c2"] = dict(
        c_rows["c2"],
        usage_record={"prompt_tokens": 30, "completion_tokens": 5},
    )
    report = _report(c_rows=c_rows, thresholds=_m5_thresholds())
    bounds = report["dimensions"]["M-5"]["C"]["threshold"]["bounds"]
    assert bounds[0]["outcome"] == "pass"
    assert bounds[0]["measured"] == 50.0  # c1: 40+10; c2: 30+5

    c_rows["c1"] = dict(
        c_rows["c1"], usage_record={"prompt_tokens": 31000, "completion_tokens": 0}
    )
    report = _report(c_rows=c_rows, thresholds=_m5_thresholds())
    bounds = report["dimensions"]["M-5"]["C"]["threshold"]["bounds"]
    assert bounds[0]["outcome"] == "fail"
    assert bounds[0]["measured"] == 31000.0


def _m3_thresholds():
    """A signed artifact whose M-3 scope names config A and config B (the
    registry's surface: A judged, B mechanical)."""
    thresholds = _thresholds()
    thresholds["thresholds"]["M-3"] = {
        "value": {
            "scope": (
                "the mechanical abstention-verdict rules over each leg's rows (config A: the"
                " answer-text prose signal, judged; config B: the mechanical"
                " abstained/abstention_reason fields)"
            ),
            "metrics": {
                "excessive_abstention_rate": {"operator": "<=", "threshold": 0.25},
                "unanswerable_honest_abstention_rate": {"operator": ">=", "threshold": 0.95},
            },
        },
        "dimension": "abstention_correctness",
        "surface": "the mechanical abstention-verdict rules",
        "rationale": "signed",
        "agreement_date": "2026-12-01",
    }
    return thresholds


def test_e02_m3_b_carries_the_mechanical_rates():
    """The M-3.B surface publishes the two signed rates computed from the
    mechanical fields × the set's case classes: an honest unanswerable
    abstention is 1.0 honest / 0.0 excessive; an abstention on an answerable
    case is the excessive rate's numerator. The rates are the surface, not a
    derived opinion — the counts stay beside them."""
    report = _report(thresholds=_m3_thresholds())
    m3_b = report["dimensions"]["M-3"]["B"]["values"]
    # fixtures: c1 answerable (not abstained), c2 unanswerable (abstained),
    # c3 failure — failure rows sit outside both rates' denominators
    assert m3_b["unanswerable_honest_abstention_rate"] == 1.0
    assert m3_b["excessive_abstention_rate"] == 0.0
    # the denominators are published beside the rates so a reader can
    # reconcile them against n_ok_rows (2 ok rows: 1 answerable + 1
    # unanswerable; the failure-status row is not an ok row)
    assert m3_b["n_answerable_class_ok_rows"] == 1
    assert m3_b["n_unanswerable_class_ok_rows"] == 1

    b_rows = _b_rows()
    b_rows["c1"] = dict(b_rows["c1"], abstained=True, abstention_reason="no_documents_retrieved")
    report = _report(b_rows=b_rows, thresholds=_m3_thresholds())
    m3_b = report["dimensions"]["M-3"]["B"]["values"]
    assert m3_b["excessive_abstention_rate"] == 1.0  # 1 of 1 answerable-class row abstained
    assert m3_b["unanswerable_honest_abstention_rate"] == 1.0  # unchanged: c2 still abstains


def test_e02_m3_b_bound_applies_and_c_stays_not_applicable():
    """With the rates published, the M-3 bound is APPLIED on the fixed leg
    (a rate under the bound passes, over it fails) and stays NOT APPLICABLE
    on the agent's leg — the registry scopes the mechanical surface to config
    A and config B, and C's abstention correctness is the JUDGED dimension."""
    report = _report(thresholds=_m3_thresholds())
    b_threshold = report["dimensions"]["M-3"]["B"]["threshold"]
    assert b_threshold["bounds"][0]["outcome"] == "pass"  # excessive 0.0 <= 0.25
    assert b_threshold["bounds"][1]["outcome"] == "pass"  # honest 1.0 >= 0.95
    c_threshold = report["dimensions"]["M-3"]["C"]["threshold"]
    assert c_threshold["bounds"][0]["outcome"] == "not_applicable"

    b_rows = _b_rows()
    b_rows["c1"] = dict(b_rows["c1"], abstained=True, abstention_reason="no_documents_retrieved")
    report = _report(b_rows=b_rows, thresholds=_m3_thresholds())
    bounds = report["dimensions"]["M-3"]["B"]["threshold"]["bounds"]
    assert bounds[0]["outcome"] == "fail"  # excessive 1.0 > 0.25 — a measured breach, recorded


def test_e02_m3_b_omits_a_rate_whose_denominator_is_empty():
    """A class the leg's ok rows do not carry has no rate — the key is MISSING
    (the bound then reads not_measurable), never a fabricated zero or a
    crash."""
    b_rows = _b_rows()
    del b_rows["c2"]  # no unanswerable-class ok row left
    report = _report(b_rows=b_rows, thresholds=_m3_thresholds())
    m3_b = report["dimensions"]["M-3"]["B"]["values"]
    assert "unanswerable_honest_abstention_rate" not in m3_b
    assert "excessive_abstention_rate" in m3_b  # c1 still carries the answerable class


def test_e02_m3_b_joins_a_turn_indexed_row_through_the_base_case_id():
    """A turn-indexed ok row (``<case_id>#t<n>``) joins its class through the
    grammar's one parser — the same rule the gains census uses — so a
    multi-turn case lands in the rate denominators here AND in the census's
    class counts, never in two places under two rules."""
    b_rows = _b_rows()
    b_rows["c1#t2"] = dict(b_rows["c1"], case_id="c1#t2", abstained=True)
    entries = _entries()
    # one shared denominator rule: the turn row joins c1's answerable class
    report = _report(b_rows=b_rows, entries=entries, thresholds=_m3_thresholds())
    m3_b = report["dimensions"]["M-3"]["B"]["values"]
    assert m3_b["n_answerable_class_ok_rows"] == 2  # c1 + its turn 2
    assert m3_b["excessive_abstention_rate"] == 0.5
    # the gains census agrees on the same rows' class membership
    assert report["gains"]["per_class"]["multi_hop"]["B"]["n_rows"] == 2
    assert report["gains"]["per_class"]["multi_hop"]["B"]["n_answered_rows"] == 1  # the turn row abstains


def test_e02_verdict_is_unassessable_when_no_class_gained_even_with_clean_bounds():
    """The retro's A4 pin: the verdict's final else — bounds applied to C,
    no bound failure, coverage held, ZERO classes gained — must read
    `unassessable`, never `supported`. Flipping the gain comparison `> 0`
    to `>= 0` would classify this exact state as supported; this fixture
    is the state that mutation would betray."""
    thresholds = _thresholds(
        scope="the E02 doc-level surface",
        metrics={"n_rows_with_source_documents": {"operator": ">=", "threshold": 1}},
    )
    c_rows = _c_rows()
    # c2 (the unanswerable class) is where the default fixture's gain lives
    # — B abstains, C answers. A cancelled C terminal leaves the class delta
    # at zero, so NO class gains: the state the final else must classify.
    c_rows["c2"] = dict(c_rows["c2"], outcome="cancelled")
    report = _report(thresholds=thresholds, c_rows=c_rows)
    assert report["verdict"]["classes_with_a_gain"] == []
    assert report["verdict"]["coverage"]["delta"] >= 0
    # Self-containedness (the audit's note): the final else requires the
    # bounds applied — a routing break into the earlier elif would also read
    # unassessable, so the pin asserts the premise itself.
    assert report["verdict"]["agent_bounds_applied"]
    assert report["verdict"]["state"] == "unassessable"
