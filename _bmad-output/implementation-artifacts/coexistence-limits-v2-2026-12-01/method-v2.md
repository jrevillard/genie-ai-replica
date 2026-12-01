# The coexistence legacy limits v2 — the re-derivation on the raw-identity basis (2026-12-01)

The v1 package (2026-11-25) derived the legacy limits from the pre-campaign
references and inherited the signed M-4 ceiling 15000. Both superseded on
2026-12-01: the raw-identity finding proved the 11-24 basis fingerprint
unreproducible by re-ingest, the protocol moved to the raw `chunk_text`
layer (corpus `7e452c8d…`, set `f4a2f60c…`), and the operator's D-A
re-signature moved the M-4 bound to 17000 ms. This v2 re-runs the v1
method's RULES — unchanged — over the three measured references and the
SIGNED registry. Nothing here is agreed: the artifact carries
`status: "draft"` and the harness refuses anything else until the
agreement act (`legacy-limits-v2.draft.json`'s status flip, recorded with
the 2026-12-01 operator delegation: "obtient un consensus, tu es
autonome").

## The derivation (rules unchanged, basis moved)

| rule (v1 method) | v2 application | result |
|---|---|---|
| median limit = worse measured median + ~34 %, clean number | the worse median across the three references = 8931.7 (#2118, unchanged) | **≤ 12000** (unchanged) |
| p95/max limits = the SIGNED M-4 ceiling | the ceiling re-read from the registry = 17000 | **≤ 17000** (was 15000) |
| error limit = rule of three on the reference n | n=60, zero failures | **≤ 0.05** (unchanged) |
| availability = the complement | — | **≥ 0.95** (unchanged) |

## The regression tolerances (rules unchanged, one number moves)

| tolerance | v2 derivation | result |
|---|---|---|
| median max_delta | the inter-reference median spread: 8931.7 − 5944.7 = 2987.0, rounded up | **3000** (unchanged — it also covers the new spread, 2279.4) |
| p95 max_delta | the inter-reference p95 spread: 11443.2 − 8491.7 = 2951.5, rounded up | **3000** (unchanged) |
| max max_delta | the signed ceiling minus the NEW measured max: 17000 − 11893.3 = 5106.7, rounded up | **5200** (was 4500 — the one number the consensus moved) |
| error/availability max_delta | the absolute bound's own width | **0.05** (unchanged) |

The three measured references (the capture's OK rows; the derivations are
computed by `build-limits-v2.py` — never restated by hand here):

| role | artifact | n_ok | median | p95 | max |
|---|---|---:|---:|---:|---:|
| final_a_raw_identity | `e01-rerun-2026-12-01/config-a.captured.json` | 60 | 6652.3 | 9917.7 | 11893.3 |
| final_a_2026_11_24 | `e01-final-reference-2026-11-24/config-a.captured.json` | 60 | 5944.7 | 8491.7 | 10512.5 |
| reference_2118 | `e01-run-2026-11-23-forge/config-a.captured.json` | 9 | 8931.7 | 11443.2 | 11443.2 |

The #2118 population: 9 answered of 17 attempted — the remainder failed
into the venue-outage condition documented in that run's report, a venue
property rather than a legacy-path one; the v1 method took the worse
median (8931.7) deliberately with that population stated, and the v2
carries the reasoning forward unchanged. The table's numbers are
`statistics.median` and nearest-rank p95 (the harness's own rules) — the
builder computes them; nothing here restates them by hand for the
derivation.

The contract test (`tests/rag-benchmarks/test_coexistence_limits_v2.py`)
pins the derivation — the limits, the tolerances, the basis identity, and
the headroom rounding (its negative control dies on a round-down: a
tolerance below the measured headroom calls measured degradation noise).
The registry's ceiling is re-read at build time and the derivation REFUSES
if it moved again — the basis cannot silently go stale twice.

## What the package is NOT

- Not agreed: `status: "draft"`; the flip + the delegation record happen at
  agreement time, on the artifact, never here.
- Not signed anywhere: `thresholds.yaml` is read, never edited.
- Not measured under load: the tolerances still derive from cross-run
  spread — the same stated v1 limitation, carried forward.
- Superseding, not deleting: the v1 draft stays as refusal evidence (its
  basis is dead, its numbers inherited a ceiling that no longer exists).
