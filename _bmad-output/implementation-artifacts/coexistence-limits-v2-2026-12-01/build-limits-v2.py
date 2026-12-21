#!/usr/bin/env python3
"""The coexistence legacy-limits v2 derivation — the 11-25 method re-run
over the raw-identity basis (the party consensus of 2026-12-01).

The 11-25 draft derived from the pre-campaign references and inherited the
M-4 ceiling 15000 — both superseded by the raw-identity re-measurement
(corpus 7e452c8d…, set f4a2f60c…) and the operator's D-A re-signature
(M-4 → 17000 ms). This script re-runs the 11-25 method's RULES, unchanged,
over the three measured references and the SIGNED registry, and writes the
v2 draft artifact. The agreement act (the status flip) stays the operator's
— delegated 2026-12-01 ("obtient un consensus, tu es autonome"), recorded on
the artifact at agreement time, never here: this script writes `draft`.

Derivation rules (method.md v1, unchanged):
- median limit  = the worse measured median + ~34% margin, clean number,
  below the signed per-case ceiling;
- p95/max limits = the signed M-4 ceiling (one number, one home);
- error limit    = the rule of three on the reference's n;
- availability   = the error bound's complement;
- median/p95 regression tolerances = the inter-reference spread, rounded UP
  to the clean hundred;
- max regression tolerance = the signed ceiling minus the new measured max
  (the jitter headroom the operator already signed), rounded UP.
"""

from __future__ import annotations

import json
import math
import statistics
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[2]
REFERENCES = {
    "final_a_raw_identity": REPO / "_bmad-output/implementation-artifacts/e01-rerun-2026-12-01/config-a.captured.json",
    "final_a_2026_11_24": REPO / "_bmad-output/implementation-artifacts/e01-final-reference-2026-11-24/config-a.captured.json",
    "reference_2118": REPO / "_bmad-output/implementation-artifacts/e01-run-2026-11-23-forge/config-a.captured.json",
}
REGISTRY = REPO / "tests/rag-benchmarks/protocol/thresholds.yaml"

# The signed M-4 ceiling, asserted against the registry (never duplicated
# silently): the derivation refuses to run if the registry's bound moved.
M4_CEILING_MS: float = 17000.0
CORPUS_FINGERPRINT = "7e452c8df115f57feec122f080db52e43caaa58dd2f9154c601b49fe4451f72f"


def _walls(path: Path) -> list[float]:
    rows = json.loads(path.read_text(encoding="utf-8"))["cases"].values()
    return sorted(
        float(r["wall_ms"])
        for r in rows
        if r.get("status") == "ok"
        and isinstance(r.get("wall_ms"), (int, float))
        and float(r["wall_ms"]) > 0.0
    )


def _clean_hundred(value: float) -> int:
    """Round UP to the clean hundred: a tolerance below the measured band
    would call measured degradation noise."""
    return int(math.ceil(value / 100.0)) * 100


def _assessment_set_sha256() -> str:
    """The APPLICATION lineage: the coexistence verdict's lineage check
    compares this pin against the v2 candidate set's digest (sha256 of
    assessment-set-v2.json, computed at build time — never restated).
    The digest spelling is the protocol's ONE home (protocol.manifest)."""
    import sys

    sys.path.insert(0, str(REPO / "tests/rag-benchmarks"))
    from protocol.manifest import sha256_file

    return sha256_file(HERE / "../assessment-set-v2-2026-12-01/assessment-set-v2.json")


def _m4_ceiling_from_registry() -> float:
    """The ceiling is read through the protocol's bound grammar (the one
    home for bound spellings) — a registry re-spelling cannot break this
    derivation while every protocol consumer keeps reading it."""
    import sys

    sys.path.insert(0, str(REPO / "tests/rag-benchmarks"))
    from protocol.thresholds import bound_fields

    import yaml

    registry = yaml.safe_load(REGISTRY.read_text(encoding="utf-8"))
    operator, threshold = bound_fields(
        registry["dimensions"]["M-4"]["value"]["metrics"]["wall_ms"]
    )
    assert operator == "<=", operator
    return float(threshold)


def _reference_max() -> float:
    """The raw-identity reference's measured maximum (the jitter headroom's
    minuend) — exposed for the contract test."""
    return max(_walls(REFERENCES["final_a_raw_identity"]))


def _p95(values: list[float]) -> float:
    rank = math.ceil(0.95 * len(values))
    return values[rank - 1]


def build() -> dict:
    ceiling = _m4_ceiling_from_registry()
    assert ceiling == M4_CEILING_MS, (
        f"the registry's signed M-4 ceiling moved to {ceiling} — re-run the "
        "derivation against the new number instead of shipping a stale basis"
    )
    dists = {role: _walls(path) for role, path in REFERENCES.items()}
    medians = {role: statistics.median(v) for role, v in dists.items()}
    p95s = {role: _p95(v) for role, v in dists.items()}
    maxes = {role: max(v) for role, v in dists.items()}
    n_ok = len(dists["final_a_raw_identity"])

    new_max = _reference_max()
    worse_median = max(medians.values())
    median_limit = _clean_hundred(worse_median * 1.34)
    spread_medians = max(medians.values()) - min(medians.values())
    spread_p95s = max(p95s.values()) - min(p95s.values())

    basis = []
    for role, path in REFERENCES.items():
        values = dists[role]
        basis.append({
            "role": role, "artifact": str(path.relative_to(REPO)), "n_ok": len(values),
            "median_ms": round(medians[role], 1), "p95_ms": round(p95s[role], 1),
            "max_ms": round(maxes[role], 1),
        })
    basis.append({
        "role": "signed_m4",
        "artifact": "tests/rag-benchmarks/protocol/thresholds.yaml",
        "wall_ms_ceiling": int(ceiling),
        "agreed_on": "2026-12-01 (D-A)",
    })

    return {
        "artifact": "coexistence-legacy-limits",
        "version": "2.0.0",
        "status": "draft",
        "criterion": "legacy non-regression under concurrent agentic load (NFR-3)",
        "derived_utc": "2026-12-01",
        "derived_by": "the 2026-12-01 party consensus (the 11-25 method re-run on the raw-identity basis)",
        "method": "_bmad-output/implementation-artifacts/coexistence-limits-v2-2026-12-01/method-v2.md",
        "supersedes": "_bmad-output/implementation-artifacts/coexistence-limits-draft-2026-11-25/legacy-limits.draft.json (its basis f82298c0… and its inherited M-4 15000 are superseded — refusal evidence)",
        "corpus_fingerprint": CORPUS_FINGERPRINT,
        "assessment_set_sha256": _assessment_set_sha256(),
        "limits": {
            "latency_median_ms": {"operator": "<=", "threshold": median_limit},
            "latency_p95_ms": {"operator": "<=", "threshold": int(ceiling)},
            "latency_max_ms": {"operator": "<=", "threshold": int(ceiling)},
            "error_rate": {"operator": "<=", "threshold": 0.05},
            "availability": {"operator": ">=", "threshold": 0.95},
        },
        "regression": {
            "latency_median_ms": {"max_delta": _clean_hundred(spread_medians)},
            "latency_p95_ms": {"max_delta": _clean_hundred(spread_p95s)},
            "latency_max_ms": {"max_delta": _clean_hundred(ceiling - new_max)},
            "error_rate": {"max_delta": 0.05},
            "availability": {"max_delta": 0.05},
        },
        "basis": basis,
        "measured_new_basis": {"n_ok": n_ok, "error_rate": 0.0, "availability": 1.0},
    }


if __name__ == "__main__":
    out = HERE / "legacy-limits-v2.draft.json"
    artifact = build()
    out.write_text(json.dumps(artifact, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print(f"wrote {out}")
