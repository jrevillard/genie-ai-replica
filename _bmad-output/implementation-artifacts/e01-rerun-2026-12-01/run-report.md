# The raw-identity re-measurement — forge k3s, 2026-12-01 (W1 of the completion plan)

The FINAL A reference re-run on the raw-identity corpus, after the 2026-12-01
finding: the 11-24 thresholds draft's basis fingerprint (`f82298c0…`) hashed
the SERVED text column whose contextual prefix is regenerated per ingest —
no gated leg could ever run against it. This run produces the basis D-A
signs.

## What ran

- Corpus re-seed (7 e01- fixtures, contextualization ON — production-
  faithful; dataprep toggled OFF only for the determinism proof, then
  restored to the chart default): GRAPH_SOURCE 11 chunks (3 venue-demo +
  8 campaign), GRAPH_RESTRICTED_E01_SOURCE 18 chunks. Determinism proven:
  catalogue re-ingested raw twice → 4/4 chunk hashes byte-identical.
- Gold re-matched onto the raw layer (`build-set-rerun-2026-12-01.py`,
  0 unresolved; set digest `f4a2f60ca87e8f22…`); `run_protocol validate-set`
  → OK, 67 cases.
- Run-scoped observability re-applied from the #2148 campaign manifests
  (collector-gateway netpol, OpenTelemetryCollector, VTSingle vtraces, the
  chatqna egress policy, chatqna ENABLE_OBSERVABILITY=1; baseline snapshot
  taken before — restore via `cleanup-e2148.sh`'s restore steps at run end).
  One orphan PVC from the 11-24 cleanup (`vtsingle-vtraces`, ownerRef to the
  deleted CR) had to be deleted before the fresh volume provisioned —
  a leftover ghost, now Released.
- `run_protocol capture-a` (68 rows: 60 ok / 8 skipped-security / 0 failed)
  + `reference` (40 anchor-scored, 0 missed traces) — capture stamp: set
  f4a2f60ca87e, corpus 7e452c8df115; the manifest carries
  `identity_text_field: chunk_text`.
- The judged pass over the capture (60 serial judge calls, instructions
  d629ff99e6273f3f unchanged) → `judged-results-2026-12-01.json`.

## The headline result

**The anchor aggregates reproduce the 11-24 reference exactly** (recall 1.0,
retrieval_recall 1.0, recall@10 1.0, ndcg@10 1.0, passage_recall 1.0,
noise 0.6667; every row 11 candidates / 3 selected). The raw-identity corpus
+ re-matched gold measures the same retrieval behavior the 11-24 basis
measured — the re-derivation moves only the basis identity, not the measured
lines. M-2 reads 0.711 (11-24: 0.733); M-3 identical; M-4 same band
(max 11893.3 ms).

## The proposal

`thresholds-draft-raw-2026-12-01.yaml` (signed: false) — M-1..M-5 on the new
basis, for the operator's ONE consolidated signature (D-A). The superseded
11-24 draft stays as refusal evidence.

## Cleanup state

The realm entities (e01-sec-eval user + client), the corpus graphs and the
uploads STAY for the gated E01/E02 legs that follow (W1's successors). The
run-scoped observability objects and the chatqna env patch are restored at
the END of the measurement campaign (the B/C legs reuse them). No run-scoped
ghost left behind: the 11-24 orphan PVC is gone.

## Post-signature state (2026-12-01, D-A executed)

The registry re-signed on this basis (be982cb9f, signed_on 2026-12-01,
M-4 → 17000); promotion ALLOWED; `signed-thresholds-2026-12-01.json`
derived. The gated E01/E02 legs are CLEAR TO RUN against this lineage:
`run_protocol.py assess --config B|C --set assessment-set-raw-2026-12-01.json
--out-dir <fresh dir> --corpus-collection GRAPH_SOURCE --corpus-graph GRAPH
--compute-fingerprint --security-graphs GRAPH_RESTRICTED_E01`.

Wiring still owed before the legs (the venue's `agent-service` Service has
EMPTY endpoints — no workload): re-apply `e02-verdict-2026-11-24/e02-verdict-agent.yaml`
BUT re-pin the image to a CURRENT tmp build (the manifest's tag is an 11-24
snapshot; the pipeline rebuilds tmp images per push — take the digest the
latest prd pipeline built), plus the campaign's egress netpols; the
run-scoped observability is ALREADY up (collector + vtsingle + chatqna
ENABLE_OBSERVABILITY=1, baseline in /tmp/w1-before-chatqna-obs-env.txt).
C's deadline: 300 s; the admission-lane cascade seen on 11-24 still applies
(cancellation case holds the lane ~3 min).
