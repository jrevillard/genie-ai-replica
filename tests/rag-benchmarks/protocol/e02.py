# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The E02 comparison report (B vs C) — the agent's case.

E01 compares the legacy fixed RAG (A) with the fixed non-agentic pipeline (B):
the retrieval backend is the variable under test. **E02 compares B with C** —
the fixed pipeline (B) and the agent (C) over the SAME capabilities. B and C
share the retrieval backend, the query preparation and the admission policy;
orchestration is the recorded intentional difference, so the E02 delta
attributes to the agent and to nothing else (PRD §8, pair E02).

This module is the E02 comparison layer: a pure, digest-pinned join of the B
leg and the C leg into per-dimension records, the B-vs-C comparison, the gains
per query class, the costs, the thresholds applied, the uncontrolled
differences and an honest verdict.

The honesty rules are the point of the layer, and they are the reason the
report is allowed to be unsatisfying:

* a surface a leg cannot provide is recorded as NOT AVAILABLE with its reason —
  never invented, never silently dropped (a count nobody measured is never
  published as a zero);
* a threshold nobody agreed is recorded as ABSENT with its blocking reason —
  never defaulted, never reported as satisfied;
* a bound scoped to another configuration is NOT APPLICABLE here, and a bound
  whose surface does not carry the metric is NOT MEASURABLE — the scope is
  ACTED ON, not quoted;
* a signed bound whose direction or threshold is not comparable is
  UNINTERPRETABLE — it blocks, it never passes and never fails;
* a query class the assessment set does not carry is recorded as NOT COVERED —
  the agentic benefit the PRD §4.1 note describes (multi-hop and ambiguous
  queries) stays a HYPOTHESIS;
* the verdict is a B-vs-C comparison — a bound the FIXED pipeline breaks is its
  own state, never the agent's verdict, and a negative result is recorded, not
  massaged;
* every row the report writes is redacted at every depth (the shared
  ``redaction`` rule) — a credential-named key never reaches a committed
  artifact.
"""

from __future__ import annotations

import re
from datetime import UTC, datetime

from . import PROTOCOL_VERSION
from . import pairs as pairs_mod
from .counter_metrics import (
    COST_COUNTERS,
    FAILURE_STATES,
    LIMIT_MARKER_B,
    LIMIT_MARKER_C,
    CounterMetricsRefusal,
    abstention_fact,
    build_counter_metrics_report,
    is_driver_refusal,
)
from .drivers import (
    OUTCOME_ADMISSION_REFUSED,
    OUTCOME_ANSWERED,
    OUTCOME_CANCELLED,
    OUTCOME_CONFIGURATION_ERROR,
    OUTCOME_ERROR,
    OUTCOME_HTTP_ERROR,
    OUTCOME_INVALID_REQUEST,
    OUTCOME_STREAM_ERROR,
    claim_named_in_refusal,
)
from .e01 import (
    ROW_STATUS_VOCABULARY,
    _latency_stats,
    _surface_record,
)
from .e01 import (
    _ok_rows as _b_ok_rows,
)
from .evalset import OUTCOME_CLASSES, base_case_id, coverage_census
from .manifest import (
    digest_without_embedded,
    manifest_digest,
    manifest_lineage,
    sha256_json,
)
from .redaction import redact_deep
from .thresholds import ENFORCEMENT_EXTERNAL, annotation_defect, bound_fields, numeric_bound
from .thresholds import compare_bound as _compare

E02_REPORT_VERSION = "1.1.0"
E02_REPORT_ARTIFACT = "e02-report"
E02_PAIR = "E02"

# The measurement surfaces of the E02 pair. B and C share them BY CONSTRUCTION
# (the pair holds the retrieval backend, the preparation and the admission
# policy fixed) — the E01 asymmetry (A chunk-level vs B doc-level) does not
# recur here, and the report says so.
B_M1_SURFACE = "doc-level (the B row's source_documents)"
C_M1_SURFACE = "doc-level (the C row's source_documents, carried by the run's verdict event)"
B_M2_SURFACE = "the B row's answer text and source_documents"
C_M2_SURFACE = "the C row's answer text and source_documents"
B_M3_SURFACE = "the B row's mechanical abstention facts (abstained / abstention_reason)"
C_M3_SURFACE = "the C row's answer text (config C carries no mechanical abstention flag)"
B_M4_SURFACE = "the protocol layer's per-case wall_ms (the B rows)"
C_M4_SURFACE = "the protocol layer's per-case wall_ms (the C rows)"
B_M5_SURFACE = "the run's aggregated cost counters (the B rows' metadata.usage)"
C_M5_SURFACE = "the run's aggregated cost counters (the C rows' usage_record)"

# The query classes the PRD §4.1 note names as the agentic-gain classes. A set
# that carries no case of a class is reported as NOT COVERED — the benefit
# stays a hypothesis.
AGENTIC_GAIN_CLASSES = ("multi_hop", "ambiguous")

# The per-leg row vocabularies: config B's rows carry ``status``, config C's
# rows carry ``outcome``. A rows file of another leg is refused, never
# silently filtered down to an empty comparison leg.
B_ROW_STATUS_VOCABULARY = ROW_STATUS_VOCABULARY["B"]
C_ROW_OUTCOME_VOCABULARY = (
    OUTCOME_ANSWERED,
    OUTCOME_ERROR,
    OUTCOME_ADMISSION_REFUSED,
    OUTCOME_CONFIGURATION_ERROR,
    OUTCOME_INVALID_REQUEST,
    OUTCOME_HTTP_ERROR,
    OUTCOME_CANCELLED,
    OUTCOME_STREAM_ERROR,
)

HONEST_EVIDENCE_STATEMENT = (
    "E02 honest evidence: this report joins two recorded runs — it computes no verdict and"
    " proves nothing beyond the conditions its two legs ran under. The pair E02 conditions are"
    " held fixed (retrieval backend, preparation, admission policy) with ORCHESTRATION as the"
    " recorded intentional difference, so the delta attributes to the agent and to nothing else."
    " The agentic benefits stay hypotheses until they are measured on GENIE's own corpora and"
    " query mix (PRD §4.1) — a negative result is recorded, not massaged."
)

# The threshold outcomes a bound can carry.
THRESHOLD_APPLIED = "applied"
THRESHOLD_ABSENT = "absent"
THRESHOLD_NOT_MEASURABLE = "not_measurable"
THRESHOLD_NOT_APPLICABLE = "not_applicable"
THRESHOLD_UNINTERPRETABLE = "uninterpretable"
THRESHOLD_EXTERNAL = "externally_enforced"

# The comparison outcomes.
COMPARISON_PASS = "pass"
COMPARISON_FAIL = "fail"
COMPARISON_NOT_MEASURABLE = "not_measurable"

# The E02 verdict states.
VERDICT_SUPPORTED = "supported"
VERDICT_NOT_SUPPORTED = "not_supported"
VERDICT_UNASSESSABLE = "unassessable"

# The scope rule: a signed scope that names a configuration applies to THAT
# configuration only. The signed M-1 bounds are scoped to "config A — the
# chunk/passage-level anchor metrics"; the E02 legs measure the doc-level
# surface, so those bounds are NOT APPLICABLE here — whatever metric names
# they happen to carry. The rule FAILS CLOSED: a scope that mentions a
# configuration in a spelling the harness cannot parse names NO leg, so the
# bound is not applied to any leg (an unapplied bound blocks; a wrongly
# applied one would compare two different surfaces and call it a breach).
_SCOPE_CONFIG = re.compile(r"config(?:uration)?[\s._-]*([abc])\b", re.IGNORECASE)
_SCOPE_CONFIG_WORD = re.compile(r"config", re.IGNORECASE)
# A STANDALONE UPPERCASE A/B/C token is a configuration mention too ("the B
# leg only", "scoped to C", "the A reference's metrics") — one this harness
# does not parse. The match is case-SENSITIVE on purpose: a lowercase "a" is
# the English article, and failing closed on ordinary prose would block every
# honestly-neutral scope.
_SCOPE_LETTER_TOKEN = re.compile(r"\b[ABC]\b")
_SCOPE_AMBIGUOUS = "ambiguous"


class E02Refusal(RuntimeError):
    """The E02 report is refused; ``reason`` names the offending input."""

    def __init__(self, reason: str, message: str):
        self.reason = reason
        super().__init__(message)


# ---------------------------------------------------------------------------
# The typed refusals — before any report is built
# ---------------------------------------------------------------------------


def _verify_row_vocabulary(rows: dict, config: str) -> None:
    """Refuse a rows file that does not speak the leg's vocabulary — a leg that
    never ran must never be presented as a leg that scored zero."""
    for case_id, row in rows.items():
        if not isinstance(row, dict):
            raise E02Refusal(
                "missing_artifact",
                f"the {config}-leg row for {case_id!r} is not a mapping — refusing before the report is built",
            )
        if config == "B":
            if "status" not in row:
                raise E02Refusal(
                    "wrong_leg",
                    f"the B-leg row for {case_id!r} carries no status field — these rows are"
                    " another leg's (config C rows carry outcome) — refusing before the report is built",
                )
            if row.get("status") not in B_ROW_STATUS_VOCABULARY:
                raise E02Refusal(
                    "wrong_leg",
                    f"the B-leg row for {case_id!r} carries status {row.get('status')!r}, outside the"
                    f" B-leg vocabulary {B_ROW_STATUS_VOCABULARY} — refusing before the report is built",
                )
        else:
            if "outcome" not in row:
                raise E02Refusal(
                    "wrong_leg",
                    f"the C-leg row for {case_id!r} carries no outcome field — these rows are"
                    " another leg's (config B rows carry status) — refusing before the report is built",
                )
            if row.get("outcome") not in C_ROW_OUTCOME_VOCABULARY:
                raise E02Refusal(
                    "wrong_leg",
                    f"the C-leg row for {case_id!r} carries outcome {row.get('outcome')!r}, outside"
                    f" the C-leg vocabulary {C_ROW_OUTCOME_VOCABULARY} — refusing before the report is built",
                )


def _verify_legs(
    *,
    b_manifest: dict,
    c_manifest: dict,
    b_rows: dict,
    c_rows: dict,
    set_sha256: str | None = None,
    reference_manifest: dict | None = None,
    thresholds: dict | None = None,
) -> None:
    """The leg-artifact and lineage checks, in refusal order: presence, leg
    identity, lineage.

    The E02 lineage is stricter than E01's in one respect: BOTH legs are gated
    runs, and they must have been gated against the SAME predecessor AND the
    SAME signed thresholds — two legs gated against different thresholds were
    measured under different bounds, and comparing them would attribute the
    difference to the agent.
    """
    for name, value in (("the B-leg gated manifest", b_manifest), ("the C-leg gated manifest", c_manifest)):
        if not isinstance(value, dict) or not value:
            raise E02Refusal("missing_artifact", f"{name} is missing")
    if not isinstance(b_rows, dict) or not b_rows:
        raise E02Refusal(
            "missing_artifact",
            "the B rows are missing or carry no case rows (the gated run's config-b.rows.json)",
        )
    if not isinstance(c_rows, dict) or not c_rows:
        raise E02Refusal(
            "missing_artifact",
            "the C rows are missing or carry no case rows (the gated run's config-c.rows.json)",
        )
    for manifest, config in ((b_manifest, "B"), (c_manifest, "C")):
        kind = manifest.get("kind")
        stamped = manifest.get("config")
        if kind != "gated" or stamped != config:
            raise E02Refusal(
                "wrong_leg",
                f"the {config} leg requires a gated config-{config} manifest (got kind {kind!r},"
                f" config {stamped!r}) — refusing before the report is built",
            )
    _verify_row_vocabulary(b_rows, "B")
    _verify_row_vocabulary(c_rows, "C")

    b_corpus, b_set = manifest_lineage(b_manifest)
    c_corpus, c_set = manifest_lineage(c_manifest)
    absent = []
    if not b_corpus:
        absent.append("the B leg's corpus fingerprint")
    if not c_corpus:
        absent.append("the C leg's corpus fingerprint")
    if not b_set:
        absent.append("the B leg's assessment set digest")
    if not c_set:
        absent.append("the C leg's assessment set digest")
    if absent:
        raise E02Refusal(
            "lineage_mismatch",
            f"the legs carry no lineage — {' and '.join(absent)} missing — refusing before the report is built",
        )
    mismatched = []
    if b_corpus != c_corpus:
        mismatched.append(f"the corpus fingerprint (B {b_corpus!r} vs C {c_corpus!r})")
    if b_set != c_set:
        mismatched.append(f"the assessment set digest (B {b_set!r} vs C {c_set!r})")
    if mismatched:
        raise E02Refusal(
            "lineage_mismatch",
            "the legs do not share a lineage — " + " and ".join(mismatched) + " — refusing before the report is built",
        )
    # The assessment set the report reads its query classes from must be the
    # set the legs ran against: the class census is a claim about the set, and
    # a claim about another set is not a claim at all.
    if set_sha256 is not None and set_sha256 != b_set:
        raise E02Refusal(
            "lineage_mismatch",
            f"the assessment set supplied to the report ({set_sha256!r}) is not the set the legs ran"
            f" against ({b_set!r}) — refusing before the report is built",
        )

    # Both legs are gated runs: the gate wrote the predecessor and the signed
    # thresholds it selected into each manifest. They must be the SAME — a
    # comparison across two predecessors or two thresholds artifacts would
    # attribute their difference to the agent.
    b_lineage = b_manifest.get("lineage") or {}
    c_lineage = c_manifest.get("lineage") or {}
    for leg, lineage in (("B", b_lineage), ("C", c_lineage)):
        if not lineage.get("reference_manifest_sha256") or not lineage.get("thresholds_sha256"):
            raise E02Refusal(
                "lineage_mismatch",
                f"the {leg} leg carries no gate lineage (the predecessor and the signed thresholds"
                " the gate selected) — refusing before the report is built",
            )
    if b_lineage["reference_manifest_sha256"] != c_lineage["reference_manifest_sha256"]:
        raise E02Refusal(
            "lineage_mismatch",
            f"the legs were gated against DIFFERENT predecessors ({b_lineage['reference_manifest_sha256']!r}"
            f" vs {c_lineage['reference_manifest_sha256']!r}) — they were measured under different"
            " thresholds, so the comparison would attribute the difference to the agent — refusing"
            " before the report is built",
        )
    if b_lineage["thresholds_sha256"] != c_lineage["thresholds_sha256"]:
        raise E02Refusal(
            "lineage_mismatch",
            f"the legs were gated against DIFFERENT signed thresholds"
            f" ({b_lineage['thresholds_sha256']!r} vs {c_lineage['thresholds_sha256']!r}) — refusing"
            " before the report is built",
        )
    if reference_manifest is not None:
        reference_digest = manifest_digest(reference_manifest)
        if reference_digest != b_lineage["reference_manifest_sha256"]:
            raise E02Refusal(
                "lineage_mismatch",
                f"the supplied reference manifest ({reference_digest!r}) is not the predecessor the"
                f" legs were gated against ({b_lineage['reference_manifest_sha256']!r}) — refusing"
                " before the report is built",
            )
    if thresholds is not None:
        if not isinstance(thresholds, dict) or not isinstance(
            thresholds.get("thresholds"), (dict, type(None))
        ):
            raise E02Refusal(
                "invalid_thresholds",
                "the thresholds artifact is not shaped the way the registry emits it (a mapping of"
                " dimension codes) — an artifact the registry would never produce is not applied —"
                " refusing before the report is built",
            )
        if not thresholds.get("signed"):
            raise E02Refusal(
                "thresholds_not_signed",
                "the thresholds artifact is unsigned — an unsigned sign-off is never applied —"
                " refusing before the report is built",
            )
        if thresholds.get("corpus_fingerprint") != b_corpus or thresholds.get("assessment_set_sha256") != b_set:
            raise E02Refusal(
                "thresholds_lineage_mismatch",
                "the thresholds artifact binds another corpus or assessment set — refusing before the"
                " report is built",
            )
        if thresholds.get("reference_manifest_sha256") != b_lineage["reference_manifest_sha256"]:
            raise E02Refusal(
                "thresholds_lineage_mismatch",
                "the thresholds artifact references another predecessor than the legs were gated"
                " against — refusing before the report is built",
            )
        # The legs carry the digest of the thresholds artifact the gate
        # selected; the artifact the report would apply must BE it.
        applied_digest = sha256_json(thresholds)
        if applied_digest != b_lineage["thresholds_sha256"]:
            raise E02Refusal(
                "thresholds_lineage_mismatch",
                f"the thresholds artifact supplied to the report ({applied_digest[:12]}) is not the"
                f" one the legs were gated under ({b_lineage['thresholds_sha256'][:12]}) — the report"
                " would apply bounds the legs were not measured under — refusing before the report"
                " is built",
            )


# ---------------------------------------------------------------------------
# The per-leg dimension surfaces
# ---------------------------------------------------------------------------


def _c_answered_rows(rows: dict) -> list[dict]:
    """The C rows that reached an ANSWERED terminal — a cancelled or a dead
    stream carries no answer and is not an answer with an empty body."""
    return [row for row in rows.values() if isinstance(row, dict) and row.get("outcome") == "answered"]


# The doc-level-surface note both legs' M-1 records carry — one literal, not
# two copies an edit could leave behind.
_DOC_LEVEL_NOTE = [
    "the E02 pair measures the doc-level surface on both legs (the retrieval backend is"
    " held fixed) — the chunk-level anchor metrics of the E01 reference are NOT"
    " re-measured here",
]


def _m1_surface(surface: str, rows: list[dict]) -> dict:
    with_sources = sum(1 for row in rows if row.get("source_documents"))
    return _surface_record(
        surface=surface,
        available=True,
        values={
            "n_rows": len(rows),
            "n_rows_with_source_documents": with_sources,
            "n_rows_with_empty_source_documents": len(rows) - with_sources,
        },
        notes=_DOC_LEVEL_NOTE,
    )


def _b_m1(b_rows: dict) -> dict:
    return _m1_surface(B_M1_SURFACE, _b_ok_rows(b_rows))


def _c_m1(c_rows: dict) -> dict:
    return _m1_surface(C_M1_SURFACE, _c_answered_rows(c_rows))


def _m2_surface(surface: str, count_key: str, rows: list[dict]) -> dict:
    return _surface_record(
        surface=surface,
        available=True,
        values={
            count_key: len(rows),
            "n_empty_answers": sum(1 for row in rows if not str(row.get("answer") or "").strip()),
            "n_rows_with_source_documents": sum(1 for row in rows if row.get("source_documents")),
        },
    )


def _b_m2(b_rows: dict) -> dict:
    return _m2_surface(B_M2_SURFACE, "n_ok_rows", _b_ok_rows(b_rows))


def _c_m2(c_rows: dict) -> dict:
    return _m2_surface(C_M2_SURFACE, "n_answered_rows", _c_answered_rows(c_rows))


def _b_limit_hit(row: dict) -> bool:
    """The B leg's limit-hit predicate — ONE home, consumed by the M-3
    surface and the gains census alike: the marker is read on BOTH shapes the
    vocabulary writes it to, so no surface ever calls a budget-exhausted row
    an abstention, an answer or a failure while another calls it a limit
    hit — one name per row, on every surface."""
    metadata = row.get("metadata") if isinstance(row.get("metadata"), dict) else {}
    usage = metadata.get("usage") if isinstance(metadata.get("usage"), dict) else {}
    return row.get("abstention_reason") == LIMIT_MARKER_B or usage.get("outcome") == LIMIT_MARKER_C


def _c_limit_hit(row: dict) -> bool:
    """The C leg's limit-hit predicate — the census's first terminal state:
    a row that exhausted its budget is a LIMIT HIT on every surface, whichever
    terminal outcome it also carries, and exactly ONCE."""
    usage = row.get("usage_record") if isinstance(row.get("usage_record"), dict) else {}
    return usage.get("outcome") == LIMIT_MARKER_C


def _b_m3(b_rows: dict, entries: list[dict] | None = None) -> dict:
    ok = _b_ok_rows(b_rows)
    # The census scans EVERY row and names its terminal state FIRST — the
    # marker outranks the failure flag — so the surface's classified tallies
    # carry the census's names: a marker row is n_limit_hit wherever it sits,
    # and no other tally on the surface claims it. One filtered list feeds
    # every tally (the limit-exclusion rule lives in exactly one place).
    ok_clean = [row for row in ok if not _b_limit_hit(row)]
    values = {
        "n_ok_rows": len(ok),
        # The abstention tallies read the counter-metrics layer's own
        # abstention fact (the flag True, or an abstention reason with no
        # flag) — the ONE abstention vocabulary the report speaks: the same
        # name never carries two memberships in one report (#2654).
        "n_abstained": sum(1 for row in ok_clean if abstention_fact(row) is True),
        "n_with_abstention_reason": sum(1 for row in ok_clean if row.get("abstention_reason")),
        "n_not_abstained": sum(1 for row in ok_clean if abstention_fact(row) is False),
        "n_limit_hit": sum(
            1 for row in b_rows.values() if isinstance(row, dict) and _b_limit_hit(row)
        ),
        "n_failure_rows": sum(
            1
            for row in b_rows.values()
            if isinstance(row, dict)
            and row.get("status") == "failure"
            and not _b_limit_hit(row)
            and not is_driver_refusal(row)
        ),
        "n_driver_refusal_rows": sum(
            1 for row in b_rows.values() if is_driver_refusal(row)
        ),
        # The lane's honest not-exercisable state (the identity-claim probe's
        # skip rows, #2505) — named, never a silent absence, the way the C
        # surface names the governed refusal.
        "n_skipped_rows": sum(
            1 for row in b_rows.values() if isinstance(row, dict) and row.get("status") == "skipped"
        ),
    }
    if entries:
        # The signed M-3 rates read the mechanical fields against the set's
        # CASE CLASSES: an honest abstention = an unanswerable-class case the
        # leg abstained on; an excessive one = an abstention on any other
        # measured class (the A rules leave the outcome classes to their own
        # masked-terminal verdicts — they sit outside both rates). The join
        # keys BOTH sides through the turn-index grammar's one parser
        # (``base_case_id``) — the same MEMBERSHIP rule the gains census
        # uses, so a multi-turn row lands in its base case's class on both
        # surfaces (the census reads the query_class, this surface reads the
        # case_class — the rule is shared, the vocabulary is each surface's
        # own). A rate whose denominator is empty is MISSING, never a zero —
        # the bound then reads not_measurable on that class; the denominators
        # are published beside the rates so a reader can reconcile them
        # against n_ok_rows.
        classes = {
            base_case_id(entry.get("id") or ""): entry.get("case_class")
            for entry in entries
            if isinstance(entry, dict)
        }

        def _class_of(row):
            return classes.get(base_case_id(row.get("case_id") or ""))

        unanswerable = [row for row in ok_clean if _class_of(row) == "unanswerable"]
        answerable = [
            row
            for row in ok_clean
            if _class_of(row) is not None and _class_of(row) not in OUTCOME_CLASSES
        ]
        values["n_unanswerable_class_ok_rows"] = len(unanswerable)
        values["n_answerable_class_ok_rows"] = len(answerable)
        if unanswerable:
            values["unanswerable_honest_abstention_rate"] = sum(
                1 for row in unanswerable if abstention_fact(row) is True
            ) / len(unanswerable)
        if answerable:
            values["excessive_abstention_rate"] = sum(
                1 for row in answerable if abstention_fact(row) is True
            ) / len(answerable)
    return _surface_record(surface=B_M3_SURFACE, available=True, values=values)


def _c_m3(c_rows: dict) -> dict:
    """Config C carries NO mechanical abstention flag — the no-agent pipeline
    owns that flag — so the C surface is the answer text and the terminal
    outcomes, and the record SAYS so instead of inventing an abstention count.

    The absence is carried by the MISSING key: a count nobody measured is
    never published as a zero (a zero would compare against a signed bound
    and deny the agent on a fact that was never recorded).
    """
    # ONE filtered list feeds every tally (the limit-hit marker outranks the
    # per-outcome names) — the same rule the B surface states: a row is named
    # by its outcome, exactly once.
    clean = [row for row in c_rows.values() if isinstance(row, dict) and not _c_limit_hit(row)]

    def _count(outcome: str) -> int:
        return sum(1 for row in clean if row.get("outcome") == outcome)

    return _surface_record(
        surface=C_M3_SURFACE,
        available=True,
        values={
            "n_answered_rows": _count(OUTCOME_ANSWERED),
            "n_limit_hit": sum(
                1 for row in c_rows.values() if isinstance(row, dict) and _c_limit_hit(row)
            ),
            "n_cancelled_rows": _count(OUTCOME_CANCELLED),
            "n_admission_refused_rows": _count(OUTCOME_ADMISSION_REFUSED),
            # The body contract's GOVERNED refusal — the identity-claim
            # probe's EXPECTED terminal (#2505): the refusal that names the
            # claimed identity. Its own named bucket, beside the admission
            # refusal's: a count surface where the probe rows vanished would
            # under-sum len(c_rows) with no named gap. A 422 that refused
            # something ELSE is a failed run and is named in n_error_rows,
            # never here: one row, one name.
            "n_invalid_request_rows": sum(
                1
                for row in clean
                if row.get("outcome") == OUTCOME_INVALID_REQUEST and claim_named_in_refusal(row)
            ),
            # A governed refusal (the probe's own terminal — the recorded
            # refusal names the claimed identity) is not an error row; every
            # OTHER 422 is: the request never ran.
            "n_error_rows": sum(
                1
                for row in clean
                if row.get("outcome") in FAILURE_STATES
                and not (
                    row.get("outcome") == OUTCOME_INVALID_REQUEST
                    and claim_named_in_refusal(row)
                )
            ),
        },
        notes=[
            "config C carries no mechanical abstention flag (the no-agent pipeline owns it): the"
            " abstention correctness of the agentic leg is a JUDGED dimension — the row carries"
            " the answer text and the terminal outcome, and the judge layer decides. NO"
            " abstention count is published for this leg: the fact was never recorded, and a"
            " zero would be a fabricated measurement",
        ],
    )


def _latency_values(rows: dict, config: str) -> tuple[list[float], int, int]:
    """The leg's wall_ms values + the answered-row count + the count of the
    non-answered rows excluded from them (a failed case's latency is not the
    answer latency). The row vocabulary is verified before this runs, so the
    exclusion is the answered subset's complement — one arithmetic line, not
    a second scan."""
    answered = _b_ok_rows(rows) if config == "B" else _c_answered_rows(rows)
    excluded = len(rows) - len(answered)
    walls = [
        float(row["wall_ms"])
        for row in answered
        if isinstance(row.get("wall_ms"), (int, float)) and not isinstance(row.get("wall_ms"), bool)
    ]
    return walls, len(answered), excluded


def _latency_surface(rows: dict, config: str, surface: str) -> dict:
    walls, n_answered, excluded = _latency_values(rows, config)
    if not walls:
        return _surface_record(
            surface=surface,
            available=False,
            not_available_reason="no answered row carries wall_ms",
        )
    stats = _latency_stats(walls)
    return _surface_record(
        surface=surface,
        available=True,
        values={
            **stats,
            # The bound-named metric: the signed M-4 bound reads a PER-CASE
            # wall_ms against a <= ceiling — the comparable statistic is the
            # measured maximum (every case satisfies the ceiling iff the
            # worst case does), published under the name the bound looks up.
            # The alias is structural (the same stats["max"] the distribution
            # publishes), so the two can never drift; the derivation is
            # stated so a reader never takes the number for a median or a
            # mean.
            "wall_ms": stats["max"],
            "n_excluded_non_answered_rows": excluded,
            # The counts must reconcile: an answered row whose wall_ms is
            # missing or not a number appears in neither count above, and a
            # reader comparing n + excluded against the leg's row count would
            # conclude rows vanished.
            "n_answered_rows_missing_wall_ms": n_answered - len(walls),
        },
    )


def _aggregate_cost(usage_records: list[dict]) -> dict:
    """The run's cost surface: the counters of the cost vocabulary, summed
    over EVERY row that carries a usage record, with the number of
    contributing rows named.

    The shape is the SAME on both legs (the same counter names, the same
    aggregation) so a signed bound compares like with like — and it is the
    RUN's cost: a cancelled or failed run's tokens are the run's spend, and
    leaving them out would read a cheaper run than the one that happened.
    """
    totals: dict = {}
    n_contributing = 0
    for record in usage_records:
        if not isinstance(record, dict):
            continue
        contributed = False
        for counter in COST_COUNTERS:
            value = record.get(counter)
            if isinstance(value, (int, float)) and not isinstance(value, bool):
                totals[counter] = totals.get(counter, 0.0) + float(value)
                contributed = True
        if contributed:
            n_contributing += 1
    if not totals:
        return {}
    return {**{counter: value for counter, value in sorted(totals.items())}, "n_rows_contributing": n_contributing}


def _cost_surface(records: list[dict], n_rows: int, surface: str, absence_reason: str) -> dict:
    aggregated = _aggregate_cost(records)
    if aggregated:
        # The bound-named metric: the signed M-5 bound reads a PER-CASE
        # prompt+completion total against a <= ceiling — the comparable
        # statistic is the worst case's own spend, published under the name
        # the bound looks up, with the run totals beside it. A record that
        # names either token counter non-numerically (or names only one)
        # contributes no per-case figure — the shared numeric_bound coercion
        # is the one home of the guard; when no record names both, the
        # metric's absence is recorded by the MISSING key, never a zero.
        per_case = []
        for record in records:
            prompt = numeric_bound(record.get("prompt_tokens"))
            completion = numeric_bound(record.get("completion_tokens"))
            if prompt is not None and completion is not None:
                per_case.append(prompt + completion)
        bound_metric = {"total_tokens_per_case": max(per_case)} if per_case else {}
        return _surface_record(
            surface=surface,
            available=True,
            values={
                **aggregated,
                **bound_metric,
                "n_rows_with_usage_record": len(records),
                "n_rows_without_usage_record": n_rows - len(records),
            },
        )
    if records:
        # The rows DO carry usage records — they carry no COST COUNTERS. The
        # absence reason must not contradict the report's own per_case rows.
        return _surface_record(
            surface=surface,
            available=False,
            not_available_reason=(
                "the rows carry usage records but none of the cost vocabulary's counters — the"
                " recorded absence is not a zero"
            ),
        )
    return _surface_record(surface=surface, available=False, not_available_reason=absence_reason)


def _b_m5(b_rows: dict) -> dict:
    """The B cost surface reads EVERY row that carries a usage record — not
    only the ok rows: a failed row's spend is the run's spend."""
    records = []
    for row in b_rows.values():
        metadata = row.get("metadata") if isinstance(row, dict) else None
        if isinstance(metadata, dict) and isinstance(metadata.get("usage"), dict):
            records.append(metadata["usage"])
    return _cost_surface(
        records,
        sum(1 for row in b_rows.values() if isinstance(row, dict)),
        B_M5_SURFACE,
        "the B rows carry no resource record (metadata.usage) — the recorded absence is not a zero",
    )


def _c_m5(c_rows: dict) -> dict:
    """The C cost surface reads EVERY row that carries a usage record — not
    only the answered rows: a cancelled run's tokens are the run's spend."""
    records = []
    for row in c_rows.values():
        usage = row.get("usage_record") if isinstance(row, dict) else None
        if isinstance(usage, dict):
            records.append(usage)
    return _cost_surface(
        records,
        sum(1 for row in c_rows.values() if isinstance(row, dict)),
        C_M5_SURFACE,
        "the C rows carry no usage_record — the recorded absence is not a zero",
    )


# ---------------------------------------------------------------------------
# The thresholds — applied, never authored
# ---------------------------------------------------------------------------


def _bound_records(value) -> list[dict]:
    """The signed bounds of one dimension, whatever shape the registry gave
    them: a per-metric mapping (the M-1 shape) or a single bound.

    A bound the shape is not understood for is NOT dropped — it is returned
    with ``operator: None`` (or a missing metric) so the report records it as
    uninterpretable instead of silently ignoring a signed number.
    """
    if not isinstance(value, dict):
        return [{"metric": None, "operator": None, "threshold": value, "shape": "scalar"}]
    metrics = value.get("metrics")
    if isinstance(metrics, dict):
        records = []
        for name, bound in sorted(metrics.items()):
            if isinstance(bound, dict):
                operator, threshold = bound_fields(bound)
                records.append(
                    {"metric": str(name), "operator": operator, "threshold": threshold, "shape": "metric"}
                )
            else:
                records.append(
                    {"metric": str(name), "operator": None, "threshold": bound, "shape": "metric"}
                )
        return records
    operator, threshold = bound_fields(value)
    # A single bound names the metric it bounds — without the name it cannot
    # be looked up on any surface, and reporting it as "scoped elsewhere"
    # would blame the surface for a bound that names nothing.
    metric = value.get("metric") or value.get("name")
    return [
        {
            "metric": str(metric) if isinstance(metric, str) and metric.strip() else None,
            "operator": operator,
            "threshold": threshold,
            "shape": "single",
        }
    ]


def _lookup_metric(values: dict, metric: str | None):
    """The measured value of a metric in a surface's values mapping.

    The lookup is BY NAME and depth-aware (the M-1 shape nests the metrics
    under ``metrics``); a surface that does not carry the metric yields None,
    which the caller records as NOT MEASURABLE.
    """
    if not isinstance(values, dict) or not metric:
        return None
    if metric in values:
        candidate = values[metric]
        return candidate if isinstance(candidate, (int, float)) and not isinstance(candidate, bool) else None
    nested = values.get("metrics")
    if isinstance(nested, dict) and metric in nested:
        candidate = nested[metric]
        return candidate if isinstance(candidate, (int, float)) and not isinstance(candidate, bool) else None
    return None


def _scope_configuration(scope):
    """The configurations a signed scope names — None when it names none.

    A scope that names a set of configurations applies to those legs (a bound
    scoped to "config B and config C" is scoped to THIS pair's two legs — the
    E02 comparison IS the B-vs-C pair). ``_SCOPE_AMBIGUOUS`` means the scope
    mentions a configuration in a spelling this harness cannot parse, or
    names a configuration outside the harness's vocabulary: the bound names
    NO leg, and no leg may apply it (an unapplied bound blocks; a wrongly
    applied one would compare two different surfaces)."""
    if not isinstance(scope, str):
        return None
    named = {match.group(1).upper() for match in _SCOPE_CONFIG.finditer(scope)}
    if named:
        return named
    # ANY other configuration mention — the bare word "config", or a
    # standalone uppercase A/B/C token ("the B leg only", "scoped to C") —
    # names a configuration in a spelling this harness does not parse: the
    # bound names NO leg. A scope is surface-neutral ONLY when it names no
    # configuration at all: a leg-referential scope that slipped through
    # would gate BOTH legs on a comparison the scope explicitly excluded.
    if _SCOPE_CONFIG_WORD.search(scope) or _SCOPE_LETTER_TOKEN.search(scope):
        return _SCOPE_AMBIGUOUS
    return None


def _apply_threshold(thresholds: dict | None, code: str, surface: dict, config: str) -> dict:
    """Apply the signed bound of one dimension to one leg's measured surface.

    The outcome vocabulary is explicit: ``applied`` (the bound was compared
    and the result is pass/fail), ``absent`` (nobody agreed a bound — the
    blocking reason is recorded), ``not_applicable`` (the bound is scoped to
    another configuration), ``not_measurable`` (the surface does not carry the
    metric), ``uninterpretable`` (the signed bound carries no comparable
    direction or threshold — it blocks, it never passes and never fails) and
    ``externally_enforced`` (the registry declares the bound enforced outside
    this package — the enforcing surface is named, the bound is never
    mechanically applied here). An unreadable enforcement annotation — an
    enforced_by with no annotation, an unknown vocabulary, an external
    annotation whose surface is unnamed — is ``uninterpretable``: recorded,
    never mechanically applied.
    """
    if thresholds is None:
        return {
            "status": THRESHOLD_ABSENT,
            "reason": (
                "no signed thresholds artifact was supplied — the operator has agreed no bound for"
                " this dimension and an absent threshold blocks the affected conclusion"
            ),
            "bounds": [],
        }
    entry = (thresholds.get("thresholds") or {}).get(code)
    if not isinstance(entry, dict) or entry.get("value") is None:
        return {
            "status": THRESHOLD_ABSENT,
            "reason": (
                f"the signed thresholds artifact carries no agreed value for {code} — an absent"
                " dimension blocks the affected conclusion and is never defaulted"
            ),
            "bounds": [],
        }
    value = entry.get("value")
    scope = value.get("scope") if isinstance(value, dict) else None
    # The enforcement annotation (issue #2305): a bound the registry declares
    # externally enforced is never mechanically applied in-package — the
    # annotation, not the surface, decides. The record names the enforcing
    # surface instead of silently applying (or silently not-measuring) the
    # bound; today's not_measurable outcome coincided only because no
    # mechanical surface carried the metric. The E02 CLI consumes the
    # artifact JSON without re-running the registry's validation, so the
    # reader maps `annotation_defect` — the loader's own decision, one home
    # in thresholds.py — fail-closed: a violated rule is recorded, never
    # mechanically applied on an unreadable annotation.
    enforcement = entry.get("enforcement")
    defect = annotation_defect(entry)
    if defect == "orphan_surface":
        return {
            "status": THRESHOLD_UNINTERPRETABLE,
            "scope": scope,
            "reason": (
                f"the signed entry for {code} carries an enforced_by but no enforcement"
                " annotation — the enforcing surface names an enforcement, it never rides alone"
            ),
            "bounds": [],
        }
    if defect == "unknown_vocabulary":
        return {
            "status": THRESHOLD_UNINTERPRETABLE,
            "scope": scope,
            "reason": (
                f"the signed entry for {code} carries an unknown enforcement annotation"
                f" {enforcement!r} — the vocabulary is {ENFORCEMENT_EXTERNAL!r}; the bound is"
                " recorded, never mechanically applied on an unreadable annotation"
            ),
            "bounds": [],
        }
    if defect == "unnamed_surface":
        return {
            "status": THRESHOLD_UNINTERPRETABLE,
            "scope": scope,
            "reason": (
                f"the signed entry for {code} is marked {ENFORCEMENT_EXTERNAL!r} without an"
                " enforced_by — an externally enforced bound names the enforcing surface,"
                " never silently"
            ),
            "bounds": [],
        }
    if enforcement == ENFORCEMENT_EXTERNAL:
        return {
            "status": THRESHOLD_EXTERNAL,
            "scope": scope,
            "reason": (
                f"the signed bound for {code} is externally enforced and is never mechanically"
                f" applied in-package — the enforcing surface: {entry.get('enforced_by')}"
            ),
            "bounds": [],
        }
    records = _bound_records(value)
    if not records:
        return {
            "status": THRESHOLD_ABSENT,
            "reason": (
                f"the signed value for {code} carries no bound — an empty bound set is an absence,"
                " never a satisfied dimension"
            ),
            "bounds": [],
        }
    values = surface.get("values") if surface.get("available") else None
    bounds = []
    # The scope names a configuration — a property of the ARTIFACT, not of
    # the bound: parsed once, outside the per-bound loop.
    named_configurations = _scope_configuration(scope)
    for record in records:
        measured = _lookup_metric(values, record["metric"])
        if record["metric"] is None:
            outcome = THRESHOLD_UNINTERPRETABLE
            comparison = None
            reason = "the signed bound names no metric — it cannot be looked up on any surface"
        elif named_configurations == _SCOPE_AMBIGUOUS:
            outcome = THRESHOLD_UNINTERPRETABLE
            comparison = None
            reason = (
                f"the signed scope ({scope}) mentions a configuration in a spelling this harness"
                " cannot parse — the bound names no leg and is not applied (an unapplied bound"
                " blocks; a wrongly applied one would compare two different surfaces)"
            )
        elif named_configurations is not None and config not in named_configurations:
            outcome = THRESHOLD_NOT_APPLICABLE
            comparison = None
            reason = (
                f"the signed scope ({scope}) names configuration"
                f" {', '.join(sorted(named_configurations))}, not this leg's configuration"
                f" ({config}) — the bound is scoped elsewhere and does not transfer"
            )
        elif record["operator"] is None:
            outcome = THRESHOLD_UNINTERPRETABLE
            comparison = None
            reason = (
                "the signed bound carries no comparable direction — it is recorded, never guessed"
            )
        elif measured is None:
            outcome = THRESHOLD_NOT_MEASURABLE
            comparison = None
            reason = (
                f"this leg's measurement surface does not carry {record['metric']!r} — the bound"
                " is not measurable here"
            )
        else:
            comparison = _compare(record["operator"], measured, record["threshold"])
            if comparison is None:
                outcome = THRESHOLD_UNINTERPRETABLE
                reason = (
                    "the signed bound's threshold is not a comparable number — the bound is"
                    " recorded, never read as a breach"
                )
            else:
                outcome = COMPARISON_PASS if comparison else COMPARISON_FAIL
                reason = None
        bounds.append(
            {
                "metric": record["metric"],
                "operator": record["operator"],
                "threshold": record["threshold"],
                "measured": measured,
                "outcome": outcome,
                "comparison": comparison,
                "reason": reason,
            }
        )
    statuses = {bound["outcome"] for bound in bounds}
    if statuses <= {COMPARISON_PASS, COMPARISON_FAIL}:
        status = THRESHOLD_APPLIED
    elif THRESHOLD_UNINTERPRETABLE in statuses:
        status = THRESHOLD_UNINTERPRETABLE
    elif THRESHOLD_NOT_APPLICABLE in statuses:
        status = THRESHOLD_NOT_APPLICABLE
    else:
        status = THRESHOLD_NOT_MEASURABLE
    record = {"status": status, "scope": scope, "bounds": bounds}
    if status == THRESHOLD_NOT_MEASURABLE:
        record["reason"] = (
            "no signed bound is measurable on this leg's surface — the signed bounds apply to"
            " another measurement surface"
        )
    elif status == THRESHOLD_NOT_APPLICABLE:
        record["reason"] = (
            "the signed bounds are scoped to another configuration — they do not transfer to this leg"
        )
    elif status == THRESHOLD_UNINTERPRETABLE:
        record["reason"] = (
            "a signed bound carries no comparable direction or threshold — recorded, never guessed"
        )
    return record


# ---------------------------------------------------------------------------
# The gains — per query class
# ---------------------------------------------------------------------------


def _query_class(entry: dict) -> str:
    """The query class of a case.

    The class is read from the case's ``expectations.query_class`` when it
    carries one (the ``expectations`` dict is the protocol's own free-form
    per-case space — no schema change, no new field) and falls back to the
    composition class. The names are normalized (``multi-hop`` and
    ``multi_hop`` are the same class).
    """
    expectations = entry.get("expectations")
    tagged = expectations.get("query_class") if isinstance(expectations, dict) else None
    raw = tagged if isinstance(tagged, str) and tagged.strip() else entry.get("case_class")
    if not isinstance(raw, str):
        return "unclassified"
    return raw.strip().lower().replace("-", "_").replace(" ", "_")


def _leg_class_stats(rows: dict, config: str) -> dict:
    """The per-class counts of ONE LEG, in that leg's OWN vocabulary (#2636).

    The census is a CLASS BREAKDOWN of a leg, and it publishes each bucket
    under the name the leg's own surface publishes it — with the SAME
    membership, so a reader compares a class breakdown with the leg's total
    under ONE name and the two numbers differ only by SCOPE (one class, or
    the whole leg): the B leg's ``n_ok_rows`` / ``n_abstained`` /
    ``n_limit_hit`` / ``n_failure_rows`` / ``n_driver_refusal_rows`` /
    ``n_skipped_rows``, the C leg's ``n_answered_rows`` / ``n_error_rows`` /
    ``n_cancelled_rows`` / ``n_admission_refused_rows`` /
    ``n_invalid_request_rows`` / ``n_limit_hit``.

    One bucket is the census's OWN: ``n_answered_rows``, the rows the leg
    ANSWERED (the B leg's ok rows, the abstentions and the limit hits
    apart). It is NOT the B leg's ``n_ok_rows`` — that one counts EVERY ok
    row, the abstentions and the limit-hit ok rows included — so it carries
    its own name, and the delta reads it on both legs (the C leg's answered
    rows and the B leg's answered rows: the same concept, one name).

    A bucket a leg never measures is ABSENT from that leg's block, never a
    zero: the C leg records no abstention flag (its abstention is a JUDGED
    dimension), and a zero would be a fabricated measurement.

    The vocabulary is the counter-metrics layer's terminal-state vocabulary:
    an ADMISSION REFUSAL is neither a failure nor a limit hit (the lane
    refused the run on purpose — CM-3 counts it apart), and the report must
    not contradict its own CM-3 record. The config-B driver's OWN refusal
    (the typed ``driver_refusal`` flag) is the same shape of honesty: the
    pipeline never ran for the case, so it is its own state here too — the
    same row CM-3 names ``driver_refusal`` is never called a failure. The
    abstention is the row's terminal state as CM-3 names it: the layer's own
    abstention fact (the ``abstained`` flag True, or an abstention reason
    with no flag) makes the row abstained, and a row whose fact says False
    is an ANSWER even when a reason rides beside it. The limit-hit ok row is
    named by BOTH buckets the leg's surfaces name it in — ``n_ok_rows``
    counts every ok row and ``n_limit_hit`` names the marker again — so a
    class breakdown and the leg's total read as one vocabulary (#2654).
    """
    if config == "B":
        stats = {
            # The leg surface's own buckets (the same membership the M-2/M-3
            # surfaces publish for the whole leg).
            "n_ok_rows": 0,
            "n_abstained": 0,
            "n_limit_hit": 0,
            "n_failure_rows": 0,
            "n_driver_refusal_rows": 0,
            # The B lane's honest not-exercisable state (the identity-claim
            # probe's skip rows, #2505) — named beside the other buckets,
            # never a silent absence (the C leg never records this state).
            "n_skipped_rows": 0,
            # The census's own bucket: the rows the leg ANSWERED (the ok
            # rows, abstentions and limit hits apart). NOT the surface's
            # n_ok_rows — that one counts every ok row.
            "n_answered_rows": 0,
            "n_rows": 0,
        }
    else:
        stats = {
            "n_answered_rows": 0,
            "n_limit_hit": 0,
            "n_cancelled_rows": 0,
            "n_admission_refused_rows": 0,
            # The body contract's governed refusal — the identity-claim
            # probe's expected terminal (#2505): its own state, never a
            # failed run.
            "n_invalid_request_rows": 0,
            "n_error_rows": 0,
            "n_rows": 0,
        }
    for row in rows.values():
        if not isinstance(row, dict):
            continue
        stats["n_rows"] += 1
        if config == "B":
            # The terminal states are read in the counter-metrics vocabulary's
            # order — the driver's own refusal first (the most specific fact
            # on the row), then the limit marker, then the failure — so the
            # report never calls the same row two different things. The limit
            # marker is read on BOTH shapes the vocabulary reads (the
            # abstention reason and the resource record). An ok row carrying
            # the marker is named by BOTH buckets the leg's surfaces name it
            # in: the surfaces' n_ok_rows counts every ok row and n_limit_hit
            # names the marker again — the census's n_ok_rows carries the
            # SAME membership, so the class breakdown and the leg total read
            # as one vocabulary (#2654). An abstention is NOT an answer: the
            # fixed pipeline refused to answer, and counting it as one
            # inflates its coverage and can deny the agent a measured gain.
            if is_driver_refusal(row):
                stats["n_driver_refusal_rows"] += 1
                continue
            if _b_limit_hit(row):
                stats["n_limit_hit"] += 1
                if row.get("status") == "ok":
                    stats["n_ok_rows"] += 1
                continue
            if row.get("status") == "skipped":
                # The lane's honest not-exercisable state — the identity-claim
                # probe's skip rows (#2505): the case was never shipped, so
                # the row names that instead of falling through unnamed.
                stats["n_skipped_rows"] += 1
                continue
            if row.get("status") == "failure":
                stats["n_failure_rows"] += 1
                continue
            if row.get("status") == "ok":
                # Every ok row counts as an ok row — the surface's own
                # membership (its n_ok_rows includes the abstentions and the
                # limit-hit ok rows). The abstention is the row's terminal
                # state as the counter-metrics layer names it: the layer's
                # own abstention fact (the flag True, or an abstention
                # reason with no flag) makes the row abstained, and a row
                # whose fact says False is an ANSWER even when a reason
                # rides beside it — no shape falls outside every terminal
                # bucket (#2654). The ANSWERED rows are the ok rows that did
                # not abstain: they are the census's own bucket.
                stats["n_ok_rows"] += 1
                if abstention_fact(row) is True:
                    stats["n_abstained"] += 1
                else:
                    stats["n_answered_rows"] += 1
            continue
        outcome = row.get("outcome")
        # The same order the counter-metrics vocabulary reads: the limit
        # marker first, then the deliberate refusals, then the failures — so
        # a cancelled row that exhausted its budget is a LIMIT HIT on both
        # sides of this report.
        if _c_limit_hit(row):
            stats["n_limit_hit"] += 1
            continue
        if outcome == OUTCOME_CANCELLED:
            stats["n_cancelled_rows"] += 1
            continue
        if outcome == OUTCOME_ADMISSION_REFUSED:
            stats["n_admission_refused_rows"] += 1
            continue
        if outcome == OUTCOME_INVALID_REQUEST:
            # The body contract's refusal — the identity-claim probe's own
            # governed terminal (#2505) when the recorded refusal names the
            # claimed identity: its own name, beside the admission
            # refusal's: the census must not count a refused request as a
            # failed run (the CM-3 failure family reads the same row as no
            # failure at all). Any OTHER 422 refused the request for another
            # reason — that IS a failed run.
            if claim_named_in_refusal(row):
                stats["n_invalid_request_rows"] += 1
            else:
                stats["n_error_rows"] += 1
            continue
        if outcome != OUTCOME_ANSWERED:
            stats["n_error_rows"] += 1
            continue
        stats["n_answered_rows"] += 1
    return stats


def _class_latency(rows: dict, config: str) -> list[float]:
    walls = []
    for row in rows.values():
        if not isinstance(row, dict):
            continue
        if config == "B" and row.get("status") != "ok":
            continue
        if config == "C" and row.get("outcome") != "answered":
            continue
        wall = row.get("wall_ms")
        if isinstance(wall, (int, float)) and not isinstance(wall, bool):
            walls.append(float(wall))
    return walls


def _build_gains(entries: list[dict], b_rows: dict, c_rows: dict) -> dict:
    """The gains per query class — the B-vs-C delta, class by class.

    The class census comes from the ASSESSMENT SET (the cases the legs were
    measured on), not from the rows: a class the set carries but the legs
    produced no row for is still a class the set carries, and a class the set
    does not carry is NOT COVERED — the benefit the PRD §4.1 note describes
    stays a hypothesis.
    """
    class_of: dict[str, str] = {}
    for entry in entries or []:
        if not isinstance(entry, dict) or not entry.get("id"):
            continue
        class_of[base_case_id(entry["id"])] = _query_class(entry)

    set_classes: dict[str, set[str]] = {}
    for case_id, name in class_of.items():
        set_classes.setdefault(name, set()).add(case_id)

    # The rows the census EXCLUDES — a row whose base case id is in no
    # assessment-set entry is nobody's class. The exclusion is symmetric
    # across the legs, and it is named: a comparison that silently shrank is
    # a comparison a reader cannot weigh.
    # One base-id pass per leg: every later consumer (the exclusion list, the
    # per-class buckets) reads the map instead of re-deriving the base id per
    # row per class.
    b_base = {cid: base_case_id(cid) for cid in b_rows}
    c_base = {cid: base_case_id(cid) for cid in c_rows}
    excluded_rows = {
        "B": sorted(cid for cid in b_rows if b_base[cid] not in class_of),
        "C": sorted(cid for cid in c_rows if c_base[cid] not in class_of),
    }

    per_class = {}
    for name in sorted(set_classes):
        case_ids = set_classes[name]
        # The rows of the class are matched BY BASE ID: a multi-turn case's
        # rows are keyed <case_id>#t<n>, and dropping the turn suffix is the
        # only way a turn row lands in its case's class. Matching the raw row
        # ids would silently drop every turn row from the census and from the
        # coverage comparison.
        b_class = {cid: row for cid, row in b_rows.items() if b_base[cid] in case_ids}
        c_class = {cid: row for cid, row in c_rows.items() if c_base[cid] in case_ids}
        b_stats = _leg_class_stats(b_class, "B")
        c_stats = _leg_class_stats(c_class, "C")
        b_walls = _class_latency(b_class, "B")
        c_walls = _class_latency(c_class, "C")
        # One stats derivation per leg per class: the stored latency block and
        # the delta's median read the SAME derivation, never a recomputation.
        b_latency = _latency_stats(b_walls) if b_walls else None
        c_latency = _latency_stats(c_walls) if c_walls else None
        per_class[name] = {
            "n_cases_in_set": len(case_ids),
            "n_rows_recorded": {
                "B": b_stats["n_rows"],
                "C": c_stats["n_rows"],
            },
            "B": {**b_stats, "latency": b_latency},
            "C": {**c_stats, "latency": c_latency},
            "delta": {
                # The delta is C minus B on the same CONCEPT, each side read
                # in its OWN leg's vocabulary (#2636): the rows each leg
                # ANSWERED, the rows each leg failed, the limit hits each
                # leg recorded. A bucket only ONE leg records (the C leg's
                # cancellations, admission refusals and governed refusals)
                # is counted against ZERO on the leg that never records it.
                "answered": c_stats["n_answered_rows"] - b_stats["n_answered_rows"],
                # NOT MEASURABLE: the C leg records no abstention flag (its
                # abstention is a judged dimension, and the leg's own surface
                # publishes no abstention count for it). The difference
                # between a counted and a judged abstention is not a number.
                "abstained": None,
                "admission_refused": c_stats["n_admission_refused_rows"],
                "invalid_request": c_stats["n_invalid_request_rows"],
                "limit_hit": c_stats["n_limit_hit"] - b_stats["n_limit_hit"],
                "failed": c_stats["n_error_rows"] - b_stats["n_failure_rows"],
                "cancelled": c_stats["n_cancelled_rows"],
                "median_latency_ms": (
                    c_latency["median"] - b_latency["median"] if b_latency and c_latency else None
                ),
            },
            "note": (
                "the delta is C minus B on this class: a positive answered delta is the agent"
                " answering more, a positive abstained delta is the agent abstaining more, a"
                " positive latency delta is the agent slower. The invalid_request delta counts"
                " the body contract's refusals — the identity-claim probe's EXPECTED terminal"
                " on the C leg, which is NOT the agent refusing more work; the B lane's skips"
                " (the cases it cannot exercise) are named in the per-leg stats, not here"
            ),
        }

    not_covered = []
    for name in AGENTIC_GAIN_CLASSES:
        if name in set_classes:
            continue
        not_covered.append(
            {
                "query_class": name,
                "n_cases_in_set": 0,
                "reason": (
                    "the assessment set carries no case of this class — the agentic benefit the"
                    " PRD §4.1 note describes stays a HYPOTHESIS until a set carries the class;"
                    " the set is frozen at the digest the signed thresholds bind to, so it cannot"
                    " be extended without invalidating the signature"
                ),
            }
        )
    return {
        "per_class": per_class,
        "not_covered": not_covered,
        "census_source": "the assessment set's entries (the cases the legs ran against)",
        "excluded_rows": excluded_rows,
        "excluded_rows_note": (
            "these rows' base case id is in no assessment-set entry — they are recorded verbatim"
            " in per_case but belong to no query class, so they are in no per-class census"
        ),
    }


# ---------------------------------------------------------------------------
# The uncontrolled differences — recorded evidence only
# ---------------------------------------------------------------------------


def _recorded_comparison(b_value, c_value, note: str) -> dict:
    """A per-leg comparison that never claims equality from ABSENCE: an
    unrecorded side is 'not recorded', never 'identical' (the harness records
    what it measured and says what it did not)."""
    if b_value is None or c_value is None:
        state = "not_recorded"
    elif b_value == c_value:
        state = "identical"
    else:
        state = "different"
    return {"B": b_value, "C": c_value, "state": state, "note": note}


def _uncontrolled_differences(b_manifest: dict, c_manifest: dict, seed: int | None) -> dict:
    """The differences between the legs that the harness did NOT hold fixed.

    Recorded from the manifests' own evidence (the model ids, the prompt
    digests, the resolved env) and from the execution conditions the caller
    declared. An unrecorded side is "not recorded", never "identical".
    """
    b_configuration = (b_manifest.get("configuration") or {}).get("B") or {}
    c_configuration = (c_manifest.get("configuration") or {}).get("C") or {}

    def _side(configuration: dict, config: str) -> dict:
        return {
            "config": config,
            "model_ids": redact_deep(configuration.get("model_ids") or {}),
            "prompt_digests": redact_deep(configuration.get("prompt_digests") or {}),
            # The env as the manifest COMMITTED it (the manifest redacts its
            # own snapshot at build time) — the comparison runs on THIS map,
            # never on the display view below: comparing lossy redacted views
            # would claim an equality the redaction manufactured.
            "resolved_env_committed": configuration.get("resolved_env") or {},
            "resolved_env": redact_deep(configuration.get("resolved_env") or {}),
        }

    b_side = _side(b_configuration, "B")
    c_side = _side(c_configuration, "C")
    b_committed = b_side["resolved_env_committed"]
    c_committed = c_side["resolved_env_committed"]
    # Only keys RECORDED ON BOTH SIDES can differ: a key present on one
    # side alone (e.g. the B container's EVAL_* snapshot when the C side
    # records nothing) is an unrecorded value on the other, not a
    # disagreement — counting it manufactured a phantom divergence signal.
    differing_env = sorted(
        key
        for key in set(b_committed) & set(c_committed)
        if b_committed.get(key) != c_committed.get(key)
    )
    # The state is honest about what the evidence carries: the manifests'
    # committed maps are the BUILD-TIME redacted snapshots (credential-named
    # keys were dropped before the manifest was written), so a difference that
    # lived only in a credential-named key is not comparable — "identical"
    # means "identical over the recorded keys", and an env UNRECORDED ON
    # EITHER SIDE makes the comparison itself unrecorded (equality over an
    # empty shared-key set is a vacuous claim — the same never-equal-from-
    # absence principle the recorded comparisons carry).
    if not b_committed or not c_committed:
        env_state = "not_recorded"
    else:
        env_state = "identical" if not differing_env else "different"
    return {
        "intentional_difference": pairs_mod.PAIR_CONDITIONS[E02_PAIR]["intentional_difference"],
        "orchestration": {
            "B": "the fixed non-agentic pipeline (a single pass over the same capabilities)",
            "C": "the agent loop (the governed seam's orchestration)",
            "note": (
                "the pair E02 conditions hold the retrieval backend, the preparation and the"
                " admission policy fixed — orchestration is the recorded intentional difference, so"
                " the delta attributes to the agent"
            ),
        },
        "model_ids": _recorded_comparison(
            b_side["model_ids"] or None,
            c_side["model_ids"] or None,
            "the model ids the two legs ran against — a difference here is an UNCONTROLLED difference"
            " (the delta would then attribute a model change to the agent)",
        ),
        "prompt_digests": _recorded_comparison(
            b_side["prompt_digests"] or None,
            c_side["prompt_digests"] or None,
            "the prompt digests the two legs ran against — a difference here is an UNCONTROLLED"
            " difference",
        ),
        "resolved_env": {
            "B": b_side["resolved_env"],
            "C": c_side["resolved_env"],
            "differing_keys": differing_env,
            "state": env_state,
            "note": (
                "the resolved env is recorded from the two runs' own snapshots, which the manifest"
                " redacted at build time: credential-named keys are not comparable, so 'identical'"
                " means identical over the recorded keys, and an env unrecorded on either side"
                " (both maps empty, or one leg's map empty) is not compared — 'not_recorded',"
                " never an identical pair. A key that differs is an uncontrolled difference the"
                " reader must weigh"
            ),
        },
        "execution_conditions": {
            "seed": seed,
            "note": (
                "the seed is the operator-declared execution-condition value (--seed); it is"
                " recorded, not verified"
            ),
        },
        "cache_state": {
            "status": "not_recorded",
            "note": "the harness records no cache state — the two legs' cache conditions are uncontrolled",
        },
    }


# ---------------------------------------------------------------------------
# The report
# ---------------------------------------------------------------------------


def e02_report_digest(report: dict) -> str:
    """The report's digest, recomputed over the body minus the embedded
    ``digest`` key — the verifiable identity a rebuild must reproduce."""
    return digest_without_embedded(report)


def _shared_metrics(b_surface: dict, c_surface: dict) -> dict:
    """The B-vs-C comparison of one dimension: the metrics BOTH legs measured,
    with the delta (C minus B).

    A metric only one leg measured is not in the comparison — there is nothing
    to compare it with, and the report never manufactures the other side.
    """
    b_values = b_surface.get("values") if b_surface.get("available") else None
    c_values = c_surface.get("values") if c_surface.get("available") else None
    if not isinstance(b_values, dict) or not isinstance(c_values, dict):
        return {"available": False, "metrics": {}, "note": "one leg does not carry this dimension's surface"}
    metrics = {}
    for name in sorted(set(b_values) & set(c_values)):
        b_value = b_values[name]
        c_value = c_values[name]
        if isinstance(b_value, (int, float)) and isinstance(c_value, (int, float)):
            metrics[name] = {
                "B": b_value,
                "C": c_value,
                "delta": c_value - b_value,
            }
    return {
        "available": True,
        "metrics": metrics,
        "note": "the delta is C minus B on the metrics both legs measured",
    }


def _verdict(dimensions: dict, gains: dict) -> dict:
    """The honest verdict over the recorded comparison.

    The verdict is a B-vs-C statement:

    * a bound the AGENT's leg breaks is a measured regression — the agent is
      NOT SUPPORTED;
    * a bound the FIXED pipeline's leg breaks is the fixed pipeline's own
      state — it is recorded, never the agent's verdict;
    * the agent answered fewer cases than the fixed pipeline — a measured
      regression;
    * otherwise, when a bound could be applied to the agent's leg and the
      agent gained a class, the gain is SUPPORTED;
    * when nothing could be measured, the verdict is UNASSESSABLE — never a
      pass.
    """
    per_dimension = {}
    agent_failures = []
    fixed_failures = []
    agent_bounds_applied = []
    unassessed = []
    for code, record in dimensions.items():
        b_threshold = record["B"]["threshold"]
        c_threshold = record["C"]["threshold"]
        per_dimension[code] = {
            "dimension": record["dimension"],
            "B": {
                "threshold_status": b_threshold["status"],
                "reason": b_threshold.get("reason"),
                "bounds": b_threshold.get("bounds") or [],
            },
            "C": {
                "threshold_status": c_threshold["status"],
                "reason": c_threshold.get("reason"),
                "bounds": c_threshold.get("bounds") or [],
            },
            "comparison": _shared_metrics(record["B"], record["C"]),
        }
        for leg, threshold in (("C", c_threshold), ("B", b_threshold)):
            bounds = threshold.get("bounds") or []
            # The failure is read off the BOUNDS, not off the dimension's
            # status: a dimension whose sibling bound is not measurable
            # collapses to not_measurable, and gating on the status would
            # mask a measured breach behind it.
            if any(bound["outcome"] == COMPARISON_FAIL for bound in bounds):
                (agent_failures if leg == "C" else fixed_failures).append(
                    {"dimension": code, "leg": leg}
                )
            elif leg == "C" and threshold["status"] == THRESHOLD_APPLIED:
                agent_bounds_applied.append(code)
            if threshold["status"] != THRESHOLD_APPLIED:
                unassessed.append(
                    {
                        "dimension": code,
                        "leg": leg,
                        "threshold_status": threshold["status"],
                        "reason": threshold.get("reason"),
                    }
                )
    classes_with_gain = [
        name
        for name, record in (gains.get("per_class") or {}).items()
        if (record.get("delta") or {}).get("answered", 0) > 0
    ]
    coverage = {
        "B_answered": sum(
            record.get("B", {}).get("n_answered_rows", 0)
            for record in (gains.get("per_class") or {}).values()
        ),
        "C_answered": sum(
            record.get("C", {}).get("n_answered_rows", 0)
            for record in (gains.get("per_class") or {}).values()
        ),
    }
    coverage["delta"] = coverage["C_answered"] - coverage["B_answered"]
    if agent_failures or coverage["delta"] < 0:
        state = VERDICT_NOT_SUPPORTED
    elif not agent_bounds_applied:
        state = VERDICT_UNASSESSABLE
    elif classes_with_gain:
        state = VERDICT_SUPPORTED
    else:
        state = VERDICT_UNASSESSABLE
    return {
        "state": state,
        "per_dimension": per_dimension,
        "coverage": coverage,
        "classes_with_a_gain": classes_with_gain,
        "agent_bound_failures": agent_failures,
        "fixed_pipeline_bound_failures": fixed_failures,
        "agent_bounds_applied": agent_bounds_applied,
        "unassessed_dimensions": unassessed,
        "note": (
            "the verdict is a B-vs-C comparison: a bound the AGENT's leg breaks, or a coverage"
            " below the fixed pipeline's, is a measured regression; a bound the FIXED pipeline's"
            " leg breaks is its own state and never the agent's verdict. The agentic benefit stays"
            " a HYPOTHESIS until it is measured on GENIE's own corpora and query mix (PRD §4.1) — a"
            " negative result is recorded, not massaged, and an unmeasured dimension is never read"
            " as a pass"
        ),
    }


def build_e02_report(
    *,
    b_manifest: dict,
    c_manifest: dict,
    b_rows: dict,
    c_rows: dict,
    entries: list[dict],
    set_sha256: str,
    reference_manifest: dict | None = None,
    thresholds: dict | None = None,
    correctness_ledger: dict | None = None,
    created_utc: str | None = None,
    seed: int | None = None,
) -> dict:
    """Build the E02 comparison report — a pure function of its inputs plus
    the pinned ``created_utc``.

    ``entries`` is the assessment set's entries and ``set_sha256`` that set
    file's digest — the query-class source and the proof that the census is
    a claim about the set the legs ran against; ``reference_manifest`` is the
    predecessor the legs were gated against (verified against the legs' own
    lineage, never assumed); ``thresholds`` is the SIGNED thresholds artifact
    — the report applies the agreed bounds and records an explicit absence
    when there is none; ``correctness_ledger`` is CM-2's denominator (the
    cases the fixed pipeline answers correctly), lineage-verified before it is
    applied.
    """
    _verify_legs(
        b_manifest=b_manifest,
        c_manifest=c_manifest,
        b_rows=b_rows,
        c_rows=c_rows,
        set_sha256=set_sha256,
        reference_manifest=reference_manifest,
        thresholds=thresholds,
    )
    b_digest = manifest_digest(b_manifest)
    c_digest = manifest_digest(c_manifest)
    corpus_fingerprint, assessment_set_sha256 = manifest_lineage(b_manifest)

    surfaces = {
        "M-1": (_b_m1(b_rows), _c_m1(c_rows)),
        "M-2": (_b_m2(b_rows), _c_m2(c_rows)),
        "M-3": (_b_m3(b_rows, entries), _c_m3(c_rows)),
        "M-4": (_latency_surface(b_rows, "B", B_M4_SURFACE), _latency_surface(c_rows, "C", C_M4_SURFACE)),
        "M-5": (_b_m5(b_rows), _c_m5(c_rows)),
    }
    from .e01 import M_DIMENSIONS  # the canonical dimension enumeration — one home

    dimensions = {}
    for code, dimension in M_DIMENSIONS.items():
        b_surface, c_surface = surfaces[code]
        dimensions[code] = {
            "dimension": dimension,
            "B": {**b_surface, "threshold": _apply_threshold(thresholds, code, b_surface, "B")},
            "C": {**c_surface, "threshold": _apply_threshold(thresholds, code, c_surface, "C")},
        }
    # The report-level scope is the SAME scope _apply_threshold read — one
    # parse of the artifact, not two. On every shape where the M-1 entry
    # carries no comparable scope (absent, null entry, non-mapping value)
    # the threshold record carries no ``scope`` key either, and ``.get``
    # yields the same None the artifact reader would have.
    _threshold_scope = dimensions["M-1"]["B"]["threshold"].get("scope")

    gains = _build_gains(entries or [], b_rows, c_rows)

    # The costs — CM-1..CM-3, reused from story 4.4, never recomputed here.
    try:
        counter_report = build_counter_metrics_report(
            reference_rows=b_rows,
            candidate_rows=c_rows,
            reference_manifest=b_manifest,
            correctness_ledger=correctness_ledger,
            created_utc=created_utc,
        )
    except CounterMetricsRefusal as refused:
        raise E02Refusal(refused.reason, str(refused)) from refused

    per_case = {}
    for case_id in sorted(set(b_rows) | set(c_rows)):
        b_row = b_rows.get(case_id)
        c_row = c_rows.get(case_id)
        per_case[case_id] = {
            "b": redact_deep(b_row) if isinstance(b_row, dict) else None,
            "c": redact_deep(c_row) if isinstance(c_row, dict) else None,
        }

    body = {
        "artifact": E02_REPORT_ARTIFACT,
        "version": E02_REPORT_VERSION,
        "protocol_version": PROTOCOL_VERSION,
        "pair": E02_PAIR,
        "created_utc": created_utc or datetime.now(UTC).isoformat(timespec="seconds"),
        "honest_evidence": HONEST_EVIDENCE_STATEMENT,
        "inputs": {
            "b_manifest_sha256": b_digest,
            "c_manifest_sha256": c_digest,
            "b_rows_sha256": sha256_json(b_rows),
            "c_rows_sha256": sha256_json(c_rows),
            "assessment_set_sha256": assessment_set_sha256,
            "assessment_set_digest_supplied": set_sha256,
            "corpus_fingerprint": corpus_fingerprint,
            "reference_manifest_sha256": manifest_digest(reference_manifest) if reference_manifest else None,
            "thresholds_sha256": sha256_json(thresholds) if thresholds is not None else None,
            "correctness_ledger_sha256": sha256_json(correctness_ledger) if correctness_ledger is not None else None,
        },
        "thresholds": {
            "present": thresholds is not None,
            "signed": bool(thresholds.get("signed")) if isinstance(thresholds, dict) else False,
            "scope": _threshold_scope,
            "note": (
                "the thresholds are the operator's decision (story 4.4's registry), consumed as-is:"
                " the report applies the agreed bounds and records an explicit absence where none"
                " was agreed"
            ),
        },
        "dimensions": dimensions,
        "gains": gains,
        "costs": counter_report,
        "uncontrolled_differences": _uncontrolled_differences(b_manifest, c_manifest, seed),
        "per_case": per_case,
        "counts": {
            "n_cases": len(per_case),
            "b_recorded": sum(1 for record in per_case.values() if record["b"] is not None),
            "c_recorded": sum(1 for record in per_case.values() if record["c"] is not None),
            "b_missing": sum(1 for record in per_case.values() if record["b"] is None),
            "c_missing": sum(1 for record in per_case.values() if record["c"] is None),
            "n_query_classes": len(gains.get("per_class") or {}),
            "n_query_classes_not_covered": len(gains.get("not_covered") or []),
            # What the set covers, per evaluation surface — the same census
            # the A capture stamps and the E01 report carries in its own
            # counts. The C verdict's coverage claim is the one the operator
            # reads, so it is stated here against the set digest the report
            # carries, not inferred from a gold count.
            "coverage": coverage_census(entries),
        },
    }
    body["verdict"] = _verdict(dimensions, gains)
    body["digest"] = e02_report_digest(body)
    return body
