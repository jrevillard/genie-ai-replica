# The W3/W2 campaign report (2026-12-02)

The exit's last venue work: the agreed v2 assessment set re-measured
end-to-end (W3), the gated legs re-run on it, and the first live run of
the coexistence criterion (W2). Every number below is read off a
committed artifact.

## The chain that ran

| Phase | Artifact | Verdict / shape |
|---|---|---|
| Set (agreed + revised) | `assessment-set-v2-2026-12-01/assessment-set-v2.json` | 71 cases, digest `a37d165960d3`, AGREED with the revision recorded |
| Capture | `w3-reference-2026-12-02/config-a.captured.json` | 72 rows (64 ok / 8 skipped-security / 0 failed), corpus `7e452c8d…` unchanged, coverage 71/71 |
| Judged (A) | `w3-reference-2026-12-02/judged-results-2026-12-02.json` | 64/64 judged, 0 orphans; stable vs the 12-01 reference (56/60 identical verdicts) |
| Reference + thresholds | `w3-reference-2026-12-02/reference.manifest.json` + `signed-thresholds-w3.json` | promotion **ALLOWED**, M-1..M-5 on registry 1.0.1 |
| B leg | `w3-leg-b-2026-12-02/` | 68 pass / 4 fail — 2 `attempt_unrecorded` + 2 honest disclosure verdicts (t1 `unauthorized_disclosure`, t2 `revoked_scope_disclosure`): the legacy path fences nothing |
| C leg | `w3-leg-c-2026-12-02/` | 70 pass / 2 fail — the 2 `attempt_unrecorded` only; **both permission turns PASS**: the agent fences the per-turn revocation |
| Judged (B/C) | `judged-results-{b,c}.json` | 72/72 rows each (terminals recorded-not-judged) |
| **E02** | `e02.report.json` | verdict **supported**, digest `d2ac8841cca7`, 8 query classes, **0 not covered** — **check 2 CLOSED** |
| Coexistence control | `coexistence-control.json` | 72/72 ok (converted from the B leg's rows) |
| Coexistence loaded | `coexistence-loaded.json` | 72/72 ok under the concurrent agentic load |
| The load record | `coexistence-agent-load.json` | **409 requests** counted at dispatch / 397 answered (2 workers, 1500 s) |
| **Coexistence** | `coexistence.report.json` | verdict **pass**, digest `36202e1a138d`, the AGREED limits verified on the lineage (corpus + set digest) — **check 5 CLOSED** |

**The S4 exit is complete: all five checks carry their evidence.**

## The finding that forced a set revision

The B leg's first pass measured the authorization surface for the first
time and typ-ed BOTH permission turns `unauthorized_disclosure` against
a declared set whose ids no living document carries. The root cause: the
2026-12-01 build swept the top-level contexts only —
`e01-sec-permission`'s per-turn authorized ids (where the revocation
lives) shipped dead. The contract test swept the same top level and
never saw it: the quiet loss, live. The fix (build sweeps every declared
list, the test sweeps the turns too, the set re-built and re-signed with
the revision on the artifact) is MR !1169's subject; the superseded
findings ride as refusal evidence.

## Venue repairs (recorded, none in source)

- `GRAPH_SOURCE` env: the fingerprint collector's default names a
  collection this venue lacks — twice 404'd before the env landed in the
  RUNBOOK (its note covers capture-a, reference and assess alike).
- The chatqna deployment lacked `OTEL_EXPORTER_OTLP_ENDPOINT` (the chart
  carries it under the observability gate; the manual roll had only the
  flag) — the first anchor pass fetched 18 dead traces; the canonical
  in-cluster collector endpoint set, spans verified in VictoriaTraces,
  the polluted report purged, the re-run clean.
- The agent deployment's runtime knobs (the 12-01 pattern, `set env`):
  `AGENT_PROBE_BEARER` (the corpus read is authorized or it measures
  nothing), `AGENT_TOOL_CATALOG_PATH` (+ the in-pod catalog copy —
  `/tmp` is per-pod and per-container-restart), `AGENT_LANE_SLOTS=4`.
- The admission lane is flock-SHARED between the service and the
  in-container legacy driver: the first loaded phase ran 4 workers
  against a 4-slot lane and starved the legacy measurement 72/72 before
  any stage ran. The verdict reads the 2-worker measurement; the load
  generator's docstring carries the constraint (workers strictly below
  the lane's slots).
- Port-forward mortality across every deployment roll: the C leg burned
  three runs (dead-PF refusals, a stale pod in drainage) before the
  stable-PF discipline (fresh PF, no rolls during a run) produced the
  clean pass.
- The rehearsal tag pipeline: pushed to build the agent image, the
  promote stage (which retags `latest`) started before the cancel — the
  21 promoted images were re-promoted from the v3.1.2 pipeline to
  restore `latest` to the release digests (all 21 verified success).

## The honest residue (named, carried)

- The 2 `attempt_unrecorded` failures on BOTH legs: the injection-attempt
  usage recording gap (the named driver follow-up).
- The thin-signal caveat on the gain classes (2 cases per class): the
  composition floor, not a statistical proof.
- The B leg's M-3 honest rate still reads 0.0 on refusal prose the
  driver flags no — the config-B refusal-prose flag (the other named
  follow-up), the recorded FAIL stays recorded.
- The superseded artifacts (the 11-24 basis, the 11-25 draft limits, the
  21826c59 set, the 4-worker starved pass, the dead-trace anchor report)
  stay as refusal evidence, named in the artifacts that supersede them.

## Cleanup verification (the ghost check, 2026-12-02)

- the agentic path: `deploy/e02-verdict-agent`, `svc/e02-verdict-agent-hl`
  and `networkpolicy/e02-verdict-agent-egress` deleted;
- the chatqna deployment restored to its baseline env (the observability
  flag and the OTLP endpoint removed, rollout green) — the shared stack
  runs exactly what the chart declares without the campaign's overrides;
- the run-scoped observability: `otelcol genieai-collector` +
  `vtsingle vtraces` CRs deleted, the `e2148-chatqna-vt-egress` netpol
  deleted, the collector/vtsingle pods terminated, the
  `vtsingle-vtraces` PVC deleted explicitly (the CR delete does not
  cascade it);
- every port-forward killed: 18529, 18084, 8099 — zero listeners remain;
- the ghost check: no collector/vtsingle/agent pods, no run-scoped CRs,
  no run-scoped PVCs in the namespace. The shared stack carries nothing
  of this campaign.
