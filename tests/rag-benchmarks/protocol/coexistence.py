# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The coexistence criterion — the legacy path under concurrent agentic load.

NFR-3: the legacy OPEA RAG path serves existing traffic UNCHANGED while the
agentic path is additive. A per-run bound does not by itself prevent many
bounded runs from saturating the shared model services, so the criterion is a
CONTROLLED COMPARISON, not a sentence in a report:

* the CONTROL phase — the legacy path alone;
* the LOADED phase — the same legacy path while the agentic path runs
  concurrently;
* the verdict — computed from the operator's agreed legacy limits AND from the
  agreed regression tolerance between the two phases, with both phases'
  legacy numbers in the report whatever the verdict.

The honesty rules are the point:

* a limit nobody agreed makes the verdict BLOCKED — never a pass, never a
  default limit; a limits artifact carrying a status that is not ``agreed``
  is refused outright — a draft is the derivation's proposal for the
  operator's agreement, never an agreed limit;
* a limit whose metric the measurement does not carry is NOT MEASURABLE — it
  blocks the verdict, it never passes it;
* a regression nobody agreed a tolerance for is NOT MEASURABLE — the
  controlled comparison's own point (did the legacy path degrade under the
  agentic load?) cannot be scored, so the verdict blocks;
* the legacy numbers are always in the report: a report that omitted or
  smoothed a slowed or failing legacy response is a defect, and a legacy path
  that degraded past the agreed tolerance FAILS the criterion;
* the saturation/admission response is a measured observation — the admission
  lane REFUSES a saturated run (the seam answers 429 with ``Retry-After``);
  it never queues. A run that neither answered nor was refused is a silent
  failure and fails the criterion;
* the two phases must cover the SAME request mix: a comparison over two
  different populations is not a comparison, and it blocks the verdict.
"""

from __future__ import annotations

from datetime import UTC, datetime

from . import PROTOCOL_VERSION
from .counter_metrics import COST_COUNTERS
from .manifest import digest_without_embedded, sha256_json
from .thresholds import (
    bound_fields,
)
from .thresholds import (
    compare_bound as _compare,
)
from .thresholds import (
    numeric_bound as _numeric,
)

COEXISTENCE_REPORT_VERSION = "1.0.0"
COEXISTENCE_REPORT_ARTIFACT = "coexistence-criterion-report"

# The verdicts.
VERDICT_PASS = "pass"
VERDICT_FAIL = "fail"
VERDICT_BLOCKED = "blocked"

# The limit outcomes.
LIMIT_PASS = "pass"
LIMIT_FAIL = "fail"
LIMIT_NOT_MEASURABLE = "not_measurable"
LIMIT_UNINTERPRETABLE = "uninterpretable"

# The legacy metrics a limit may bound, with the direction that is BETTER:
# a lower latency and a lower error rate are better, a higher availability is
# better. The polarity is what turns a delta into a regression.
LEGACY_METRICS = (
    "latency_median_ms",
    "latency_max_ms",
    "latency_p95_ms",
    "error_rate",
    "availability",
)

LEGACY_METRIC_POLARITY = {
    "latency_median_ms": -1,
    "latency_max_ms": -1,
    "latency_p95_ms": -1,
    "error_rate": -1,
    "availability": 1,
}

DEFINED_ADMISSION_RESPONSE = (
    "a saturated admission lane REFUSES the run before any stage starts — the seam answers 429"
    " with Retry-After; the lane never queues the request"
)

HONEST_EVIDENCE_STATEMENT = (
    "Coexistence honest evidence: this report joins two recorded phases of the SAME legacy"
    " request mix — one alone, one under concurrent agentic load — and computes the criterion"
    " from the operator's agreed legacy limits and regression tolerance. It proves nothing beyond"
    " the conditions it ran under, and it NEVER hides a slowed or failing legacy response: both"
    " phases' latency, error and availability numbers are in the report whatever the verdict. A"
    " limit nobody agreed blocks the verdict — it is never a pass."
)


class CoexistenceRefusal(RuntimeError):
    """The coexistence criterion is refused; ``reason`` names the offending input."""

    def __init__(self, reason: str, message: str):
        self.reason = reason
        super().__init__(message)


# ---------------------------------------------------------------------------
# The measurements
# ---------------------------------------------------------------------------


def _measurement_ok(measurement: dict, case_id: str) -> bool:
    """Whether one legacy measurement succeeded."""
    if "ok" in measurement:
        return bool(measurement.get("ok"))
    status = measurement.get("http_status")
    if isinstance(status, int) and not isinstance(status, bool):
        return 200 <= status < 400
    raise CoexistenceRefusal(
        "invalid_measurement",
        f"the legacy measurement for {case_id!r} carries neither an ok flag nor an http_status —"
        " a measurement with no outcome cannot be counted as a success",
    )


def _phase_stats(measurements: dict, phase: str) -> dict:
    """One phase's legacy numbers: the count, the failures, the availability,
    the error rate and the latency distribution.

    The numbers are reported whatever the verdict — a phase whose latency
    degraded is visible here, not smoothed away.
    """
    walls: list[float] = []
    n_ok = 0
    n_failed = 0
    failures = []
    for case_id, measurement in sorted(measurements.items()):
        if not isinstance(measurement, dict):
            raise CoexistenceRefusal(
                "invalid_measurement",
                f"the legacy measurement for {case_id!r} in the {phase} phase is not a mapping",
            )
        if _measurement_ok(measurement, case_id):
            n_ok += 1
        else:
            n_failed += 1
            failures.append(
                {"case_id": case_id, "http_status": measurement.get("http_status")}
            )
        wall = measurement.get("wall_ms")
        if isinstance(wall, (int, float)) and not isinstance(wall, bool):
            walls.append(float(wall))
    total = n_ok + n_failed
    ordered = sorted(walls)
    return {
        "phase": phase,
        "n_requests": total,
        "n_ok": n_ok,
        "n_failed": n_failed,
        "availability": (n_ok / total) if total else None,
        "error_rate": (n_failed / total) if total else None,
        "latency_ms": {
            "n": len(ordered),
            "min": ordered[0] if ordered else None,
            "median": _median(ordered),
            "max": ordered[-1] if ordered else None,
            "p95": _percentile(ordered, 95),
        },
        "failures": failures,
    }


def _median(ordered: list[float]) -> float | None:
    if not ordered:
        return None
    import capture_baseline  # local import: the capture module's median

    return capture_baseline.median(ordered)


def _percentile(ordered: list[float], percentile: float) -> float | None:
    """The nearest-rank percentile — no interpolation, so a reported p95 is a
    measured value."""
    if not ordered:
        return None
    rank = max(1, min(len(ordered), int(-(-percentile * len(ordered) // 100))))
    return ordered[rank - 1]


def _legacy_metrics(stats: dict) -> dict:
    """The metrics a limit may bound, read off one phase's numbers."""
    latency = stats.get("latency_ms") or {}
    return {
        "latency_median_ms": latency.get("median"),
        "latency_max_ms": latency.get("max"),
        "latency_p95_ms": latency.get("p95"),
        "error_rate": stats.get("error_rate"),
        "availability": stats.get("availability"),
    }


# ---------------------------------------------------------------------------
# The limits — applied, never authored
# ---------------------------------------------------------------------------


def _apply_limits(limits: dict | None, loaded_metrics: dict) -> dict:
    """Apply the agreed legacy limits to the LOADED phase.

    A limit whose metric is unknown to the harness, whose direction is
    unstated or whose metric the measurement does not carry is recorded as
    NOT MEASURABLE / UNINTERPRETABLE — and both BLOCK the verdict. A limit
    that fails is a FAIL. Nothing here ever defaults a limit.
    """
    if limits is None:
        return {
            "present": False,
            "verdict": VERDICT_BLOCKED,
            "reason": (
                "no agreed legacy latency/error/availability limits were supplied — the criterion"
                " is BLOCKED, never a pass (the operator's decision, the harness's to apply)"
            ),
            "limits": [],
        }
    entries = limits.get("limits") if isinstance(limits, dict) else None
    if not isinstance(entries, dict) or not entries:
        raise CoexistenceRefusal(
            "invalid_limits",
            "the legacy limits artifact carries no limits — a limits file with no limit is not a"
            " criterion",
        )
    records = []
    for name in sorted(entries):
        bound = entries[name]
        if not isinstance(bound, dict):
            records.append(
                {
                    "metric": name,
                    "operator": None,
                    "threshold": bound,
                    "measured": None,
                    "outcome": LIMIT_UNINTERPRETABLE,
                    "reason": "the limit carries no comparable direction — recorded, never guessed",
                }
            )
            continue
        operator, threshold = bound_fields(bound)
        measured = loaded_metrics.get(name)
        if operator is None:
            outcome, reason = (
                LIMIT_UNINTERPRETABLE,
                ("the limit carries no comparable direction — recorded, never guessed"),
            )
            comparison = None
        elif name not in LEGACY_METRICS or measured is None:
            outcome = LIMIT_NOT_MEASURABLE
            if name not in LEGACY_METRICS:
                reason = (
                    f"no legacy metric named {name!r} exists in this harness — the limit names a"
                    " metric the criterion does not define, and never passes unmeasured"
                )
            else:
                reason = (
                    f"the measurement carries no {name!r} — the limit is not measurable here and"
                    " never passes unmeasured"
                )
            comparison = None
        else:
            comparison = _compare(operator, measured, threshold)
            if comparison is None:
                outcome = LIMIT_UNINTERPRETABLE
                reason = (
                    "the limit's threshold is not a comparable number — the limit is recorded,"
                    " never read as a breach"
                )
            else:
                outcome = LIMIT_PASS if comparison else LIMIT_FAIL
                reason = None
        records.append(
            {
                "metric": name,
                "operator": operator,
                "threshold": threshold,
                "measured": measured,
                "outcome": outcome,
                "comparison": comparison,
                "reason": reason,
            }
        )
    outcomes = {record["outcome"] for record in records}
    if LIMIT_FAIL in outcomes:
        verdict = VERDICT_FAIL
    elif LIMIT_NOT_MEASURABLE in outcomes or LIMIT_UNINTERPRETABLE in outcomes:
        verdict = VERDICT_BLOCKED
    else:
        verdict = VERDICT_PASS
    return {
        "present": True,
        "verdict": verdict,
        "limits": records,
        "reason": None,
    }


def _apply_regression(limits: dict | None, regression: dict, *, same_mix: bool) -> dict:
    """Apply the agreed regression tolerance between the control and the
    loaded phases.

    The controlled comparison's own question is "did the legacy path degrade
    under the agentic load?" — and that needs a TOLERANCE, which is the
    operator's decision like every other bound. Without one the regression is
    NOT MEASURABLE and the verdict blocks; it is never scored against a
    tolerance nobody agreed. A tolerance naming a metric outside
    LEGACY_METRICS is NOT MEASURABLE with the same harness reason the
    absolute limits carry — the entry is never scored against a guessed
    polarity. And when the two phases do not cover the same
    request mix, the regression is computed over different populations — the
    comparison is invalid, so its verdict is BLOCKED, never a FAIL whose
    evidentiary basis the report itself calls invalid.
    """
    entries = limits.get("regression") if isinstance(limits, dict) else None
    if not isinstance(entries, dict) or not entries:
        return {
            "present": False,
            "verdict": VERDICT_BLOCKED,
            "reason": (
                "no agreed regression tolerance was supplied — the controlled comparison's own"
                " question (did the legacy path degrade under the agentic load?) cannot be scored,"
                " so the criterion is BLOCKED, never a pass"
            ),
            "metrics": [],
        }
    metrics = []
    for name in sorted(entries):
        bound = entries[name]
        if name not in LEGACY_METRICS:
            metrics.append(
                {
                    "metric": name,
                    "max_delta": None,
                    "control": None,
                    "loaded": None,
                    "delta": None,
                    "outcome": LIMIT_NOT_MEASURABLE,
                    "reason": (
                        f"no legacy metric named {name!r} exists in this harness — the regression"
                        " tolerance names a metric the criterion does not define, and never passes"
                        " unmeasured"
                    ),
                }
            )
            continue
        tolerance = (
            _numeric(bound.get("max_delta"))
            if isinstance(bound, dict)
            else _numeric(bound)
        )
        observed = regression.get(name) or {}
        control = observed.get("control")
        loaded = observed.get("loaded")
        delta = observed.get("delta")
        if tolerance is None:
            metrics.append(
                {
                    "metric": name,
                    "max_delta": None,
                    "control": control,
                    "loaded": loaded,
                    "delta": delta,
                    "outcome": LIMIT_UNINTERPRETABLE,
                    "reason": "the regression tolerance carries no comparable number",
                }
            )
            continue
        if delta is None:
            metrics.append(
                {
                    "metric": name,
                    "max_delta": tolerance,
                    "control": control,
                    "loaded": loaded,
                    "delta": delta,
                    "outcome": LIMIT_NOT_MEASURABLE,
                    "reason": (
                        f"the measurement carries no {name!r} on one of the phases — the regression"
                        " is not measurable and never passes unmeasured"
                    ),
                }
            )
            continue
        # "Worse" is the delta turned into the direction that is worse: a
        # higher latency and a higher error rate are worse, a lower
        # availability is worse. The polarity says which way is better, so
        # the worse_by is the delta against it.
        polarity = LEGACY_METRIC_POLARITY.get(name, -1)
        worse = -polarity * delta
        metrics.append(
            {
                "metric": name,
                "max_delta": tolerance,
                "control": control,
                "loaded": loaded,
                "delta": delta,
                "worse_by": worse,
                "outcome": LIMIT_FAIL if worse > tolerance else LIMIT_PASS,
                "reason": None,
            }
        )
    outcomes = {metric["outcome"] for metric in metrics}
    if not same_mix:
        verdict = VERDICT_BLOCKED
    elif LIMIT_FAIL in outcomes:
        verdict = VERDICT_FAIL
    elif LIMIT_NOT_MEASURABLE in outcomes or LIMIT_UNINTERPRETABLE in outcomes:
        verdict = VERDICT_BLOCKED
    else:
        verdict = VERDICT_PASS
    return {
        "present": True,
        "verdict": verdict,
        "metrics": metrics,
        "same_request_mix": same_mix,
        "reason": None,
        "note": (
            "a regression is measured against the CONTROL phase: the loaded phase may not be worse"
            " than the control by more than the agreed tolerance (a lower latency and a lower error"
            " rate are better, a higher availability is better)"
        ),
    }


# ---------------------------------------------------------------------------
# The agentic load — the measured saturation / admission response
# ---------------------------------------------------------------------------


def _agent_load_summary(agent_load: dict) -> dict:
    """The load's own record: the concurrency, the terminal outcomes, the
    admission refusals and the resource consumption under load.

    The REQUEST COUNT must be recorded independently: a count derived from the
    outcome tally can never reveal a request that vanished (queued by the
    lane, run died) — the silent failure the saturation rule exists to catch.
    """
    outcomes = agent_load.get("outcomes")
    if not isinstance(outcomes, dict):
        raise CoexistenceRefusal(
            "invalid_measurement",
            "the agentic load's outcomes are not a mapping — a tally nobody can read is not a"
            " measurement",
        )
    # One numeric tally, read once: a boolean outcome value is not a request,
    # and every count derived from the tally must agree with it. A count that
    # is neither a number nor a bool is a MIS-TYPED entry — dropping it would
    # fabricate vanished requests (a breach nobody measured), so the record is
    # refused instead.
    numeric_outcomes = {}
    for name, count in outcomes.items():
        if isinstance(count, bool):
            continue
        if not isinstance(count, int):
            raise CoexistenceRefusal(
                "invalid_measurement",
                f"the agentic load's outcome count for {name!r} is {type(count).__name__}, not an"
                " integer — dropping it would fabricate a vanished request, so the record is"
                " refused",
            )
        numeric_outcomes[name] = count
    n_terminal = sum(numeric_outcomes.values())
    n_requests = agent_load.get("requests")
    requests_recorded = isinstance(n_requests, int) and not isinstance(n_requests, bool)
    if not requests_recorded:
        n_requests = n_terminal
    if n_requests == 0:
        # An empty load is not a measurement: the loaded phase exists to
        # measure the legacy path UNDER concurrent agentic load, and a
        # zero-request record would pass the criterion with control ==
        # loaded — the "under load" half would be self-congratulation.
        # (The retro finding epic4-a2; the recorded 2026-12-02 verdict
        # carried 409 dispatch-counted requests and is unaffected.)
        raise CoexistenceRefusal(
            "empty_agentic_load",
            "the agentic load record carried no request (its own numbers sum to"
            " zero) — the loaded phase cannot certify 'under concurrent agentic"
            " load' without a load; run the load generator before the verdict",
        )
    elif n_terminal > n_requests:
        # The tally family is refused for fabrication in BOTH directions: a
        # record whose outcome tally exceeds its own independent request
        # count is double-counted, and flooring it (max(0, ...)) would let
        # the self-contradictory record through the saturation check
        # silently — the exact silent failure the rule exists to catch.
        raise CoexistenceRefusal(
            "invalid_measurement",
            f"the agentic load's outcome tally ({n_terminal}) exceeds its independently recorded"
            f" request count ({n_requests}) — a double-counted record would hide behind the"
            " vanished-request rule, so the record is refused",
        )
    # The vanished-request count is DERIVED from the record's own numbers
    # (a request that was sent but reached no terminal outcome), and a
    # DECLARED value can only RAISE it: a record that claims zero while its
    # own tally shows requests missing would mask the silent failure the
    # saturation rule exists to catch.
    derived_without_terminal = max(0, n_requests - n_terminal)
    n_without_terminal = agent_load.get("n_without_terminal_outcome")
    if not isinstance(n_without_terminal, int) or isinstance(n_without_terminal, bool):
        n_without_terminal = derived_without_terminal
    else:
        n_without_terminal = max(n_without_terminal, derived_without_terminal)
    tally_refusals = int(numeric_outcomes.get("admission_refused") or 0)
    n_refusals = agent_load.get("n_admission_refusals")
    if not isinstance(n_refusals, int) or isinstance(n_refusals, bool):
        n_refusals = tally_refusals
    else:
        # The refused-count carries the same raise-only rule: a declaration
        # BELOW the record's own admission_refused tally would publish fewer
        # refusals than the record itself counted.
        n_refusals = max(n_refusals, tally_refusals)
    usage_records = agent_load.get("usage_records") or []
    if not isinstance(usage_records, list):
        raise CoexistenceRefusal(
            "invalid_measurement", "the agentic load's usage_records are not a list"
        )
    # One pass over the records, inner loop over the counters: the numeric +
    # bool-excluded guard is written ONCE (the bool-rejection rule's single
    # home on this surface), not twice per counter.
    totals = {counter: {"sum": 0.0, "n_rows": 0} for counter in COST_COUNTERS}
    for record in usage_records:
        if not isinstance(record, dict):
            continue
        for counter in COST_COUNTERS:
            value = record.get(counter)
            if isinstance(value, (int, float)) and not isinstance(value, bool):
                totals[counter]["sum"] += float(value)
                totals[counter]["n_rows"] += 1
    saturation_checked = requests_recorded
    return {
        "concurrency": agent_load.get("concurrency"),
        "requests": n_requests,
        "requests_recorded_independently": requests_recorded,
        "outcomes": outcomes,
        "n_admission_refusals": n_refusals,
        "admission_refusal_rate": (
            (n_refusals / n_requests) if n_requests and requests_recorded else None
        ),
        "admission_refusal_rate_note": (
            None
            if requests_recorded
            else "the rate is not published: the record carries no independent request count, so a"
            " rate over the terminal tally would present a denominator the record says were never"
            " counted"
        ),
        "n_without_terminal_outcome": n_without_terminal,
        "every_request_reached_a_terminal_outcome": n_without_terminal == 0,
        "saturation_check_available": saturation_checked,
        "saturation_check_reason": (
            None
            if saturation_checked
            else (
                "the load record carries no independent request count — the saturation check cannot"
                " tell a vanished request from a count nobody recorded, so it is NOT MEASURED"
            )
        ),
        "defined_admission_response": DEFINED_ADMISSION_RESPONSE,
        "observed_admission_response": agent_load.get("admission_response"),
        "resource_consumption_under_load": {
            "surface": "the agentic load's usage records (the run's own cost surface)",
            "totals": totals,
            "n_usage_records": len(usage_records),
            "note": (
                "the resource consumption under concurrent load is a measured surface (M-5); an"
                " absent surface is recorded as absent, never as a zero"
            ),
        },
    }


# ---------------------------------------------------------------------------
# The report
# ---------------------------------------------------------------------------


def coexistence_report_digest(report: dict) -> str:
    """The report's digest, recomputed over the body minus the embedded
    ``digest`` key — the verifiable identity a rebuild must reproduce."""
    return digest_without_embedded(report)


def build_coexistence_report(
    *,
    control_measurements: dict,
    loaded_measurements: dict,
    agent_load: dict,
    limits: dict | None = None,
    lineage: dict | None = None,
    created_utc: str | None = None,
) -> dict:
    """Build the coexistence criterion report — a pure function of its inputs
    plus the pinned ``created_utc``.

    ``control_measurements`` and ``loaded_measurements`` are the two phases'
    legacy measurements, keyed by case id; each measurement carries an
    ``http_status`` or an ``ok`` flag (and optionally a ``wall_ms``).
    ``agent_load`` is the concurrent agentic load's own record — it must carry
    an INDEPENDENT request count, or the saturation check is not measurable.
    ``limits`` is the OPERATOR's agreed legacy limits — the artifact the
    criterion applies; without it the verdict is BLOCKED. The artifact may
    carry a ``regression`` section (the agreed tolerance between the two
    phases) — without it the controlled comparison cannot be scored and the
    verdict is BLOCKED.
    ``lineage`` is the measurement conditions the limits bind to (the corpus
    fingerprint and the assessment-set digest); a limits artifact recorded
    against another lineage is refused, and a limits artifact that DECLARES a
    lineage cannot be applied without one.
    """
    if not isinstance(control_measurements, dict) or not control_measurements:
        raise CoexistenceRefusal(
            "missing_artifact",
            "the control phase's legacy measurements are missing — a comparison needs both phases",
        )
    if not isinstance(loaded_measurements, dict) or not loaded_measurements:
        raise CoexistenceRefusal(
            "missing_artifact",
            "the loaded phase's legacy measurements are missing — a comparison needs both phases",
        )
    if not isinstance(agent_load, dict) or not agent_load:
        raise CoexistenceRefusal(
            "missing_artifact",
            "the agentic load's record is missing — the coexistence criterion compares the legacy"
            " path UNDER a load, not alone",
        )

    if limits is not None and not isinstance(limits, dict):
        raise CoexistenceRefusal(
            "invalid_limits",
            "the legacy limits artifact is not a mapping — an artifact the operator's decision"
            " would never take is not applied — refusing before the report is built",
        )

    if limits is not None:
        # The status whitelist: the vocabulary is draft → agreed (the
        # agreement act is the flip), so a status that is PRESENT and not
        # agreed — a draft, a typo'd flip ("agree"), any pending-ish word —
        # is refused: an un-agreed artifact must never open a verdict. A
        # case variant of "agreed" itself ("Agreed", "AGREED") applies: the
        # flip's intent is unambiguous. An artifact carrying NO status (no
        # key or a JSON null) is the pre-existing shape (a bare operator
        # artifact) and applies unchanged.
        status = limits.get("status")
        if status is not None and str(status).lower() != "agreed":
            raise CoexistenceRefusal(
                "unagreed_limits",
                f"the legacy limits artifact carries status {str(status)!r} — an artifact that"
                " is not agreed is never applied: the criterion applies the operator's agreed"
                " limits only (record the agreement by setting the status to 'agreed', then"
                " re-run)",
            )

        for key in ("corpus_fingerprint", "assessment_set_sha256"):
            declared = limits.get(key)
            if declared is None:
                continue
            if not lineage:
                raise CoexistenceRefusal(
                    "missing_lineage",
                    f"the legacy limits artifact declares a {key} but no measurement lineage was"
                    " supplied — the criterion cannot verify which measurement it governs — refusing"
                    " before the report is built",
                )
            if declared != lineage.get(key):
                raise CoexistenceRefusal(
                    "limits_lineage_mismatch",
                    f"the legacy limits artifact was recorded against another {key} — the criterion"
                    " applies one measurement's limits to another measurement — refusing before the"
                    " report is built",
                )

    control = _phase_stats(control_measurements, "control")
    loaded = _phase_stats(loaded_measurements, "loaded")
    load_summary = _agent_load_summary(agent_load)
    loaded_metrics = _legacy_metrics(loaded)
    applied = _apply_limits(limits, loaded_metrics)

    # The legacy regression itself — the control against the loaded phase. It
    # is reported ALWAYS: the verdict comes from the agreed limits and the
    # agreed regression tolerance, but the reader must see the delta whatever
    # it is.
    control_metrics = _legacy_metrics(control)
    regression = {}
    for name in LEGACY_METRICS:
        before = control_metrics.get(name)
        after = loaded_metrics.get(name)
        regression[name] = {
            "control": before,
            "loaded": after,
            "delta": (after - before)
            if isinstance(before, (int, float)) and isinstance(after, (int, float))
            else None,
        }
    # The two phases must cover the SAME request mix: a comparison over two
    # different populations is not a comparison — and the regression is the
    # comparison, so it is computed (and recorded) but never scored until the
    # mix is the same.
    control_ids = set(control_measurements)
    loaded_ids = set(loaded_measurements)
    mismatched_ids = sorted(control_ids ^ loaded_ids)
    same_mix = not mismatched_ids
    applied_regression = _apply_regression(limits, regression, same_mix=same_mix)

    # The saturation criterion: the lane refuses a saturated run, it never
    # queues it. A request that reached no terminal outcome is a silent
    # failure and fails the criterion on its own.
    saturation_checked = bool(load_summary["saturation_check_available"])
    saturation_ok = (
        bool(load_summary["every_request_reached_a_terminal_outcome"])
        and saturation_checked
    )

    # The verdict's composition, in order: a MEASURED breach is a FAIL; a
    # check nobody could make is a BLOCK (never a silent pass); a measured
    # request that reached no terminal outcome is a FAIL.
    verdict = applied["verdict"]
    if (
        applied["verdict"] == VERDICT_FAIL
        or applied_regression["verdict"] == VERDICT_FAIL
    ):
        verdict = VERDICT_FAIL
    elif not saturation_checked:
        verdict = VERDICT_BLOCKED
    elif not saturation_ok:
        verdict = VERDICT_FAIL
    elif (
        applied["verdict"] == VERDICT_BLOCKED
        or applied_regression["verdict"] == VERDICT_BLOCKED
        or not same_mix
    ):
        verdict = VERDICT_BLOCKED

    reasons = []
    if applied.get("reason"):
        reasons.append(applied["reason"])
    if applied_regression.get("reason"):
        reasons.append(applied_regression["reason"])
    if not saturation_checked:
        reasons.append(load_summary["saturation_check_reason"])
    elif not saturation_ok:
        reasons.append(
            "the agentic load left "
            f"{load_summary['n_without_terminal_outcome']} request(s) without a terminal outcome —"
            " the admission lane refuses a saturated run, it never queues it: the defined response"
            " was not observed"
        )
    if not same_mix:
        reasons.append(
            "the two phases do not cover the same request mix ("
            f"{len(mismatched_ids)} case id(s) differ: {', '.join(mismatched_ids[:10])}"
            f"{'…' if len(mismatched_ids) > 10 else ''}) — a comparison over two different"
            " populations is not a comparison"
        )
    for record in applied["limits"]:
        if record["outcome"] == LIMIT_FAIL:
            reasons.append(
                f"the legacy {record['metric']} under load was {record['measured']} against the"
                f" agreed limit {record['operator']} {record['threshold']}"
            )
        elif record["outcome"] in (LIMIT_NOT_MEASURABLE, LIMIT_UNINTERPRETABLE):
            reasons.append(record["reason"])
    for metric in applied_regression["metrics"]:
        if metric["outcome"] == LIMIT_FAIL:
            reasons.append(
                f"the legacy {metric['metric']} degraded by {metric['delta']} under the agentic load"
                f" (the agreed tolerance is {metric['max_delta']})"
            )
        elif metric["outcome"] in (LIMIT_NOT_MEASURABLE, LIMIT_UNINTERPRETABLE):
            reasons.append(metric["reason"])

    body = {
        "artifact": COEXISTENCE_REPORT_ARTIFACT,
        "version": COEXISTENCE_REPORT_VERSION,
        "protocol_version": PROTOCOL_VERSION,
        "criterion": "legacy non-regression under concurrent agentic load (NFR-3)",
        "created_utc": created_utc or datetime.now(UTC).isoformat(timespec="seconds"),
        "honest_evidence": HONEST_EVIDENCE_STATEMENT,
        "inputs": {
            "control_measurements_sha256": sha256_json(control_measurements),
            "loaded_measurements_sha256": sha256_json(loaded_measurements),
            "agent_load_sha256": sha256_json(agent_load),
            "limits_sha256": sha256_json(limits) if limits is not None else None,
            "corpus_fingerprint": (lineage or {}).get("corpus_fingerprint"),
            "assessment_set_sha256": (lineage or {}).get("assessment_set_sha256"),
        },
        "phases": {"control": control, "loaded": loaded},
        "phase_coverage": {
            "same_request_mix": same_mix,
            "n_control_cases": len(control_ids),
            "n_loaded_cases": len(loaded_ids),
            "mismatched_case_ids": mismatched_ids,
        },
        "legacy_regression": regression,
        "regression_verdict": applied_regression,
        "agentic_load": load_summary,
        "limits": applied,
        "saturation": {
            "defined_response": DEFINED_ADMISSION_RESPONSE,
            "observed_response": load_summary["observed_admission_response"],
            "every_request_reached_a_terminal_outcome": load_summary[
                "every_request_reached_a_terminal_outcome"
            ],
            "check_available": saturation_checked,
            "n_without_terminal_outcome": load_summary["n_without_terminal_outcome"],
        },
        "verdict": {
            "verdict": verdict,
            "reasons": reasons,
            "note": (
                "the legacy numbers of BOTH phases are in this report whatever the verdict — a"
                " report that omitted or smoothed a slowed or failing legacy response is a defect,"
                " not a pass"
            ),
        },
    }
    body["digest"] = coexistence_report_digest(body)
    return body
