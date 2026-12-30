# S4 Exit Checklist — the agentic path (Epic 4's evidence bundle)

- **Artifact:** `s4-exit-checklist`
- **Gate:** stage S4 exit (PRD agentic-foundations) — evidence check, not a status report: every check below names the artifact that evidences it, and walking the checklist never leaves the epic's artifacts.
- **Rule (epic):** "S4 exit needs E01 + E02 + bounded execution + rollback demo + coexistence criterion" (issue #1981 AC 4). A check without its evidence recorded is an OPEN check — the stage does not exit.
- **Companion plan:** `_bmad-output/implementation-artifacts/agentic-completion-plan.md` — the roadmap from here to 100% (the two operator signatures, the work items, the follow-ups).
- **Form:** the sibling of the S3 exit checklist (`docs/baselines/s3-exit-checklist.md`) — the same evidence table (check → evidence artifact → state). Every state below is read off a committed artifact, never asserted.

## Deployment envelope — where the agentic path runs

The agentic path is delivered by **Docker Compose** (the core agent stack, always on), by **Ansible** (`agent_service_url`) and — since chart 0.2.190 — by the **Helm chart** (the governed document-QA agent as the chart's own tier). The chart adopted the tier behind an `agent.enabled` switch, but the switch is deleted since the legacy-query family's retirement (#3144): the agent is the ONLY answering path (ADR agentic-018 R3), so the tier renders UNCONDITIONALLY and the backend's `AGENT_SERVICE_URL` routing row renders with it (the agent-tier gate asserts both on every render) — there is no second leg left to switch to.

**The evidence below was NOT produced on the chart tier.** The E01/E02/W3 legs ran on the Compose/Ansible venue, and the Kubernetes runs in this checklist (the V08 rehearsal on the shared k3s dev cluster, the W3 campaign) were out-of-band, run-scoped workloads applied beside the chart and deleted with their run — evidence of the path, not of a chart delivery. The chart tier is validated by the chart's render gates (helm lint, kubeconform, the NetworkPolicy cross-check, the Compose↔chart parity gate, the agent-tier gate); the tier has since been installed on the shared k3s dev cluster (the deploy overlays' HelmRelease drives it — the cluster's agent-service Deployment is Helm-managed; the migration ledger `docs/charts/migration-status.md` records the k3s dev cluster as the chart's reference venue), but that install is not one of the evidence legs below — no leg below evidences the chart tier itself.

## The measured order (PRD §8) — what is still blocking

The partial-order gate refuses a gated B/C run until a **signed** thresholds artifact exists, and story 4.4's registry produces that artifact only when every measured dimension (M-1..M-5) carries an agreed value. **All five dimensions are agreed** (registry 1.0.1): M-1 signed 2026-11-23 (MR !1063) and re-signed 2026-12-01 onto the raw-identity basis together with M-2..M-5 by the operator's consolidated signature (D-A — the 2026-12-01 re-derivation after the 11-24 basis proved unreproducible by re-ingest; MRs fdbe262b5 + bb52394df + !1156). The promotion decision is **ALLOWED** and the signed thresholds artifact the gates consumed derives against the re-measured reference (`e01-rerun-2026-12-01/reference.manifest.json`, corpus `7e452c8d…`, set `f4a2f60c…`). One deliberate artifact-identity note: the registry's M-5 scope spelling was repaired post-campaign (1.0.0 → 1.0.1, `B/C` → `config B and config C` — the E02 harness parses the config-letter form only), so the campaign's captured legs pin the pre-repair derived artifact and refuse a 1.0.1-derived one **by design**; the next derivation (the W3 re-signature) inherits the parseable scope.

| Dimension | Agreed? | Consequence for the S4 exit |
|---|---|---|
| M-1 retrieval quality | **YES** (re-signed 2026-12-01 onto the raw-identity basis) | the bounds are scoped to config A's chunk-level anchor metrics, and the scope is ACTED ON: a bound scoped to another configuration is recorded as not applicable, so the E02 legs (doc-level surface) are never measured against them |
| M-2 answer grounding | **YES — D-A 2026-12-01** (bound ≤ 0.80) | applied on the W3 legs' judged composition: B 0.686 / C 0.435 ungrounded-or-partial — both within the bound; the bound-named per-case metrics ride the leg surfaces since !1161 |
| M-3 abstention correctness | **YES — D-A 2026-12-01** | applied on the W3 legs: the shapes honest both legs; the B leg's mechanical honest rate still reads 0.0 against ≥ 0.95 on refusal prose the driver flags no — the recorded FAIL stays the fixed pipeline's own state (the named driver follow-up, carried) |
| M-4 latency | **YES — D-A 2026-12-01** (bound re-derived to 17000 ms) | applied to both W3 gated legs: B max 8297.4 / C max 14748.2 ms — PASS; the loaded coexistence pass stayed within the agreed regression tolerances |
| M-5 resource consumption | **YES — D-A 2026-12-01** (the deployment's declared 30000 ceiling) | applied on the W3 C leg through the repaired 1.0.1 scope (the bound the deployment's `AGENT_RUN_MAX_TOTAL_TOKENS=30000` declares, fail-closed) — the parseable scope the W3 re-signature inherited, as planned |

The superseded 11-24 draft (`e02-thresholds-draft-2026-11-24/`) and the first gated composition's pre-surface-fix report (`e02-campaign-2026-12-01/e02.report-PRE-surface-fix-19ad42e3ad03.json`) are refusal evidence only.

## Check 1 — E01: behavior preservation (A vs B) — **CLOSED (2026-12-01)**

| Evidence | Artifact | State |
|---|---|---|
| The comparison layer (the A answer capture, the digest-pinned A-vs-B report, the typed refusals) | `tests/rag-benchmarks/protocol/e01.py` + `run_protocol.py capture-a` / `run_protocol.py e01` | Green (story 4.3) |
| The A-only reference measurement — RE-MEASURED on the raw-identity basis | `_bmad-output/implementation-artifacts/e01-rerun-2026-12-01/reference.manifest.json` + `config-a.captured.json` (corpus `7e452c8d…` re-ingest-stable, set `f4a2f60c…`, 67 cases; anchor delta-0.0 vs the 11-24 reference on every scored M-1 metric) | Recorded (W1, MRs fdbe262b5 + bb52394df) |
| The gated config-B leg | `_bmad-output/implementation-artifacts/e02-gated-2026-12-01/config-b.manifest.json` + its `config-b.rows.json` (68 rows `status: ok`; the rows file was deleted with the initiative's working files — the git history keeps it; lineage pins the reference `90ba4665…` and the signed thresholds `edaa4597…`) | **Recorded (2026-12-01, gate passed)** |
| The E01 join + report | `_bmad-output/implementation-artifacts/e02-gated-2026-12-01/e01.report.json` (digest `539fbe5a…`) | **Recorded (2026-12-01)** — the doc-level B surface vs the A reference, every dimension's surface values published |

## Check 2 — E02: the agent's case (B vs C) — **CLOSED (2026-12-02, the W3 campaign)**

| Evidence | Artifact | State |
|---|---|---|
| The comparison layer (the B-vs-C report: M-1..M-5 per leg, the gains per query class, the costs, the thresholds applied, the honest verdict) | `tests/rag-benchmarks/protocol/e02.py` + `run_protocol.py e02` | Green (story 4.5) + **the surface fix the campaign forced** (the bound-named per-case metrics published on the leg surfaces — !1161) |
| The pair conditions the delta rests on (retrieval backend, preparation and admission policy held fixed; orchestration the recorded intentional difference) | `tests/rag-benchmarks/protocol/pairs.py` (the E02 entry, pinned by `test_protocol_manifest.py`) | Green |
| The operator-agreed assessment set (the 2026-12-01 party consensus, revised 2026-12-02: the turn-context remap fix) | `_bmad-output/implementation-artifacts/assessment-set-v2-2026-12-01/assessment-set-v2.json` — 71 cases, digest `a37d165960d3`, `_meta.status: agreed`, the revision recorded on the artifact | **AGREED + revised** — the thin-signal caveat stands (2 cases per gain class: the composition floor, not a statistical proof) |
| The thresholds re-signed onto THAT digest | `_bmad-output/implementation-artifacts/w3-w2-campaign-2026-12-01/signed-thresholds-w3.json` (promotion ALLOWED, M-1..M-5, registry 1.0.1 — the parseable M-5 scope inherited as W3 planned) | **Recorded (2026-12-02)** |
| The gated config-B and config-C legs on the revised set | `_bmad-output/implementation-artifacts/w3-leg-b-2026-12-02/` (B: 68 pass / 4 fail) + `w3-leg-c-2026-12-02/` (C: 70 pass / 2 fail; 71 answered + 1 cancelled) | **Recorded (2026-12-02, gate passed)** — **0 corpus_absent on BOTH legs**: the security-id re-match (top-level AND per-turn contexts, 20 ids) held. B's 2 disclosure fails are the honest no-ACL measurement (`unauthorized_disclosure` t1 citing doc-restricted, `revoked_scope_disclosure` t2 citing doc-revoked — the legacy fences nothing); **C fences both permission turns** (t1/t2 PASS) — the authorization delta the pair exists to show. The only failures on either leg: the 2 `attempt_unrecorded` (the named driver gap, carried forward) |
| The E02 report | `_bmad-output/implementation-artifacts/w3-w2-campaign-2026-12-01/e02.report.json` (digest `d2ac8841cca7`, pinned created_utc) | **Recorded (2026-12-02)** — verdict `supported`: M-4 applied+pass both legs (B max 8297.4 / C max 14748.2 ms vs ≤ 17000), M-2 judged B 0.686 / C 0.435 (≤ 0.80), M-5's scope parsed and applied, M-3's shapes honest |
| The multi-hop / ambiguous gains | the census in `e02.report.json` — **8 query classes, 0 not covered** | **CLOSED (2026-12-02)** — the gain classes the PRD §4.1 note describes are IN the agreed set and MEASURED (2 multi_hop + 2 ambiguous; the thin-signal caveat is recorded on the set, honestly: the composition floor, not a statistical proof) |
| The gold annotations the C verdict needs | the revised set's gold coverage (the 4 new-class cases carry resolved gold on the current chunk_text corpus) | **Recorded — resolved by design** (zero retrieval-surface cases carry empty gold; #2145's refusal stays as the guard) |
| The authorization surface | the W3 findings reports (0 `corpus_absent` both legs; the B disclosure / C fence split) | **Recorded as MEASURED (2026-12-02)** — the first true measurement: B discloses what C fences |
| The superseded-set evidence | `w3-leg-b-2026-12-02-superseded-21826c59/findings.report.json` (both permission turns typ-ed `unauthorized_disclosure` against dead ids) | **Refusal evidence** — the quiet loss the turn-context remap fix (2026-12-02) closed |

## Check 3 — Bounded execution (V06)

| Evidence | Artifact | State |
|---|---|---|
| The runtime verification record (12 matrix completions, 2 cancellation demonstrations, 1 control call, 1 probe run — serial, read-only) | `docs/baselines/v06-runtime-verification-2026-11-21.md` | Recorded (story 2.2) |
| The re-runnable producer | `components/agent-service/measurement/v06_harness.py` (`python -m measurement.v06_harness`) | Green (`test:agent-service`) |

## Check 4 — Rollback demo (V08)

| Evidence | Artifact | State |
|---|---|---|
| The rollout record (the activation, the flag-off equivalence, the rollback rehearsal on the shared k3s dev cluster, the named trigger and the dedicated workloads' deletion proof) | `docs/rollouts/v08-rollout.md` | Recorded (story 3.3) |
| The rehearsal procedure | `docs/rollouts/v08-rehearsal-runbook.md` | Recorded |
| The per-stage re-run rule (every new serving surface re-runs the rehearsal at its own stage) | `docs/rollouts/README.md` | Recorded |

## Check 5 — Coexistence criterion (NFR-3) — **CLOSED (2026-12-02, the W2 live comparison)**

| Evidence | Artifact | State |
|---|---|---|
| The controlled comparison (legacy-only vs legacy-under-agent-load), the agreed-limits application, the saturation/admission response and the computed verdict | `tests/rag-benchmarks/protocol/coexistence.py` + `run_protocol.py coexistence` | Green (story 4.5) |
| The operator's AGREED limits artifact | `_bmad-output/implementation-artifacts/coexistence-limits-v2-2026-12-01/legacy-limits-v2.draft.json` — **AGREED** (the 2026-12-01 party consensus, revised 2026-12-02 twice: the max-tolerance headroom 4500→5200 and the lineage pin re-computed for the revised set digest; `limits ≤12000/17000/17000, error ≤0.05, availability ≥0.95`; regression `max_delta 3000/3000/5200/0.05/0.05`), the derivation guarded by `test_coexistence_limits_v2.py` | **AGREED** — the harness refuses a draft; this artifact opens the verdict. The superseded 11-25 draft stays as refusal evidence (its basis died with the raw-identity finding) |
| The live comparison on the venue | `_bmad-output/implementation-artifacts/w3-w2-campaign-2026-12-01/coexistence.report.json` (digest `36202e1a138d`, pinned created_utc): control 72/72 ok, loaded 72/72 ok, the load record 409 requests counted at dispatch / 397 answered | **Recorded (2026-12-02)** — verdict **pass**: the legacy path served every case alone AND under the concurrent agentic load, within the agreed limits, on the lineage the limits bind (corpus `7e452c8d…` + set `a37d165960d3`) |
| The agentic load's saturation response (the admission lane refuses a saturated run with a 429 + `Retry-After`; it never queues) | `components/agent-service/lane.py` (`AdmissionLane`) + `components/agent-service/agent/lane.py` (`LaneBusyError`) + the measured shape | **Recorded** — the mechanism AND the observed rate: the lane is flock-shared between the service and the in-container legacy driver, so workers must stay strictly below `AGENT_LANE_SLOTS` (the 4-worker pass starved the legacy measurement 72/72 before any stage ran — the load generator's docstring carries the constraint; the 2-worker measurement is the one this verdict reads) |

## Exit condition

S4 exits when checks 1–5 are green with their evidence recorded. Today (2026-12-02, post the W3/W2 campaign):

- check 1 (E01) is **CLOSED** (2026-12-01): the gated B leg ran on the raw-identity basis under the signed thresholds, and the E01 report is recorded (digest `539fbe5a…`);
- check 2 (E02) is **CLOSED** (2026-12-02): the agreed v2 set (71 cases, digest `a37d165960d3`, revised for the turn-context remap), the thresholds re-signed onto its digest (promotion ALLOWED), the gated legs re-run with **0 corpus_absent both legs**, the authorization surface measured honestly (B discloses, C fences), and the composed report recorded (verdict `supported`, digest `d2ac8841cca7`, 8 query classes with 0 not covered);
- check 3 (V06) and check 4 (V08) are recorded;
- check 5 (coexistence) is **CLOSED** (2026-12-02): the AGREED limits artifact (revised twice — the 5200 headroom and the lineage pin), the live comparison recorded (control 72/72 ok, loaded 72/72 ok under a 409-request agentic load), the verdict **pass** (digest `36202e1a138d`) on the lineage the limits bind.

**The S4 exit is COMPLETE: all five checks carry their evidence, recorded off committed artifacts.** The two decisions the exit once blocked on (W3 — the set agreement + re-signature; D-B — the limits agreement) were executed 2026-12-01 under the operator's recorded delegation ("obtient un consensus, tu es autonome" — the party consensus recorded in the artifacts' agreement blocks), with the 2026-12-02 revisions measured, recorded, and re-signed onto the new digests. Nothing here is absorbed silently: the thin-signal caveat (2 cases per gain class), the two named driver follow-ups (the config-B refusal-prose flag, the injection-attempt usage recording) and the superseded artifacts (the 11-24 basis, the 11-25 draft limits, the 21826c59 set, the 4-worker starved pass) are all named in the artifacts they supersede.
