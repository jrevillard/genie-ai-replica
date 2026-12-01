# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The coexistence legacy-limits v2 derivation — the contract test.

The 11-25 draft derived the legacy limits from the pre-campaign basis and
inherited the M-4 ceiling 15000 — both superseded by the raw-identity
re-measurement (corpus 7e452c8d…, the operator's 2026-12-01 D-A re-signature
that moved the bound to 17000 ms). The v2 derivation re-runs the SAME method
(the 11-25 method.md's rules, unchanged) over the THREE measured references
and the SIGNED registry. This file pins the derivation: the limits, the
tolerances, the basis identity — and, through its negative control, it kills
a derivation that stops rounding the headroom up (the one number the party
consensus moved: max_delta 4500 → 5200).
"""

import importlib.util
import json
import math
from pathlib import Path

HERE = Path(__file__).resolve().parent
ART = HERE.parents[1] / "_bmad-output/implementation-artifacts/coexistence-limits-v2-2026-12-01"
V2_DIR = HERE.parents[1] / "_bmad-output/implementation-artifacts/assessment-set-v2-2026-12-01"

EXPECTED_LIMITS = {
    "latency_median_ms": {"operator": "<=", "threshold": 12000},
    "latency_p95_ms": {"operator": "<=", "threshold": 17000},
    "latency_max_ms": {"operator": "<=", "threshold": 17000},
    "error_rate": {"operator": "<=", "threshold": 0.05},
    "availability": {"operator": ">=", "threshold": 0.95},
}
EXPECTED_TOLERANCES = {
    "latency_median_ms": {"max_delta": 3000},
    "latency_p95_ms": {"max_delta": 3000},
    "latency_max_ms": {"max_delta": 5200},
    "error_rate": {"max_delta": 0.05},
    "availability": {"max_delta": 0.05},
}


def _load_builder():
    spec = importlib.util.spec_from_file_location(
        "build_limits_v2", ART / "build-limits-v2.py"
    )
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_the_v2_limits_derive_from_the_raw_identity_basis():
    builder = _load_builder()
    artifact = builder.build()
    assert artifact["status"] == "draft"  # the agreement act is separate
    assert artifact["corpus_fingerprint"].startswith("7e452c8d")
    # the pin = the APPLICATION lineage: the v2 candidate set's digest,
    # computed from the file at build time (the coexistence verdict's
    # lineage check compares against THIS digest — the 67-case reference
    # digest would mismatch and refuse the verdict the limits exist for)
    import hashlib

    v2_digest = hashlib.sha256(
        (V2_DIR / "assessment-set-v2.json").resolve().read_bytes()
    ).hexdigest()
    assert artifact["assessment_set_sha256"] == v2_digest
    assert artifact["limits"] == EXPECTED_LIMITS
    assert artifact["regression"] == EXPECTED_TOLERANCES
    # the basis carries all three references + the signed ceiling source
    names = [b["role"] for b in artifact["basis"]]
    assert names == ["final_a_raw_identity", "final_a_2026_11_24", "reference_2118", "signed_m4"]


def test_the_committed_artifact_parity_with_the_derivation():
    """The file the harness CONSUMES must agree with the derivation the
    tests pin — an edit to the agreed JSON alone fails here, never
    silently."""
    import json

    builder = _load_builder()
    derived = builder.build()
    committed = json.loads(
        (ART / "legacy-limits-v2.draft.json").read_text(encoding="utf-8")
    )
    assert committed["limits"] == derived["limits"]
    assert committed["regression"] == derived["regression"]
    assert committed["assessment_set_sha256"] == derived["assessment_set_sha256"]
    assert committed["corpus_fingerprint"] == derived["corpus_fingerprint"]


def test_the_headroom_tolerance_rounds_up_not_down():
    """The one number the consensus moved. 17000 − 11893.3 = 5106.7; the
    method rounds the jitter headroom UP to the clean 5200. A derivation
    that rounds down (5100) or truncates (5106) publishes a tolerance the
    measured headroom does not cover — this control dies on both."""
    builder = _load_builder()
    tolerance = builder.build()["regression"]["latency_max_ms"]["max_delta"]
    assert tolerance == 5200
    assert tolerance >= math.ceil(builder.M4_CEILING_MS - builder._reference_max())
