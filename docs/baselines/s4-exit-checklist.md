# S4 Exit Checklist — the agentic path (Epic 4's evidence bundle)

- **Artifact:** `s4-exit-checklist`
- **Gate:** stage S4 exit (PRD agentic-foundations) — evidence check, not a status report: every check below names the artifact that evidences it, and walking the checklist never leaves the epic's artifacts.
- **Rule (epic):** "S4 exit needs E01 + E02 + bounded execution + rollback demo + coexistence criterion" (issue #1981 AC 4). A check without its evidence recorded is an OPEN check — the stage does not exit.
- **Companion plan:** `_bmad-output/implementation-artifacts/agentic-completion-plan.md` — the roadmap from here to 100% (the two operator signatures, the work items, the follow-ups).
- **Form:** the sibling of the S3 exit checklist (`docs/baselines/s3-exit-checklist.md`) — the same evidence table (check → evidence artifact → state). Every state below is read off a committed artifact, never asserted.

## The measured order (PRD §8) — what is still blocking

The partial-order gate refuses a gated B/C run until a **signed** thresholds artifact exists, and story 4.4's registry produces that artifact only when every measured dimension (M-1..M-5) carries an agreed value. **All five dimensions are agreed** (registry 1.0.1): M-1 signed 2026-11-23 (MR !1063) and re-signed 2026-12-01 onto the raw-identity basis together with M-2..M-5 by the operator's consolidated signature (D-A — the 2026-12-01 re-derivation after the 11-24 basis proved unreproducible by re-ingest; MRs fdbe262b5 + bb52394df + !1156). The promotion decision is **ALLOWED** and the signed thresholds artifact the gates consumed derives against the re-measured reference (`e01-rerun-2026-12-01/reference.manifest.json`, corpus `7e452c8d…`, set `f4a2f60c…`). One deliberate artifact-identity note: the registry's M-5 scope spelling was repaired post-campaign (1.0.0 → 1.0.1, `B/C` → `config B and config C` — the E02 harness parses the config-letter form only), so the campaign's captured legs pin the pre-repair derived artifact and refuse a 1.0.1-derived one **by design**; the next derivation (the W3 re-signature) inherits the parseable scope.

| Dimension | Agreed? | Consequence for the S4 exit |
|---|---|---|
| M-1 retrieval quality | **YES** (re-signed 2026-12-01 onto the raw-identity basis) | the bounds are scoped to config A's chunk-level anchor metrics, and the scope is ACTED ON: a bound scoped to another configuration is recorded as not applicable, so the E02 legs (doc-level surface) are never measured against them |
| M-2 answer grounding | **YES — D-A 2026-12-01** (measured 0.711 on the re-measured reference; bound ≤ 0.80) | applied per leg where the surface carries the rate — mechanically not measurable on the B/C attribution surfaces (the judged pass is the composition read beside the report); the campaign's judged figures: B 0.652 / C 0.477 |
| M-3 abstention correctness | **YES — D-A 2026-12-01** | applied: the B leg's mechanical honest rate measured 0.0 against ≥ 0.95 — a recorded FAIL on the fixed pipeline's own state (the driver flags no refusal prose) |
| M-4 latency | **YES — D-A 2026-12-01** (bound re-derived to 17000 ms) | applied to both gated legs: B 8376.8 / C 12497.3 ms — PASS |
| M-5 resource consumption | **YES — D-A 2026-12-01** (the deployment's declared 30000 ceiling) | the campaign's C leg measured 5805 tokens worst case; the bound itself stayed formally unapplied (the pre-repair scope spelling) with the measured figure recorded beside it |

The superseded 11-24 draft (`e02-thresholds-draft-2026-11-24/`) and the first gated composition's pre-surface-fix report (`e02-campaign-2026-12-01/e02.report-PRE-surface-fix-19ad42e3ad03.json`) are refusal evidence only.

## Check 1 — E01: behavior preservation (A vs B) — **CLOSED (2026-12-01)**

| Evidence | Artifact | State |
|---|---|---|
| The comparison layer (the A answer capture, the digest-pinned A-vs-B report, the typed refusals) | `tests/rag-benchmarks/protocol/e01.py` + `run_protocol.py capture-a` / `run_protocol.py e01` | Green (story 4.3) |
| The A-only reference measurement — RE-MEASURED on the raw-identity basis | `_bmad-output/implementation-artifacts/e01-rerun-2026-12-01/reference.manifest.json` + `config-a.captured.json` (corpus `7e452c8d…` re-ingest-stable, set `f4a2f60c…`, 67 cases; anchor delta-0.0 vs the 11-24 reference on every scored M-1 metric) | Recorded (W1, MRs fdbe262b5 + bb52394df) |
| The gated config-B leg | `_bmad-output/implementation-artifacts/e02-gated-2026-12-01/config-b.manifest.json` + `config-b.rows.json` (68 rows `status: ok`; lineage pins the reference `90ba4665…` and the signed thresholds `edaa4597…`) | **Recorded (2026-12-01, gate passed)** |
| The E01 join + report | `_bmad-output/implementation-artifacts/e02-gated-2026-12-01/e01.report.json` (digest `539fbe5a…`) | **Recorded (2026-12-01)** — the doc-level B surface vs the A reference, every dimension's surface values published |

## Check 2 — E02: the agent's case (B vs C) — **OPEN on ONE predecessor (W3)**

| Evidence | Artifact | State |
|---|---|---|
| The comparison layer (the B-vs-C report: M-1..M-5 per leg, the gains per query class, the costs, the thresholds applied, the honest verdict) | `tests/rag-benchmarks/protocol/e02.py` + `run_protocol.py e02` | Green (story 4.5) + **the surface fix the campaign forced** (the bound-named per-case metrics published on the leg surfaces — !1161) |
| The pair conditions the delta rests on (retrieval backend, preparation and admission policy held fixed; orchestration the recorded intentional difference) | `tests/rag-benchmarks/protocol/pairs.py` (the E02 entry, pinned by `test_protocol_manifest.py`) | Green |
| The gated config-B and config-C legs | `_bmad-output/implementation-artifacts/e02-gated-2026-12-01/` (B: 68 rows ok) + `e02-gated-c-2026-12-01/` (C: 67 answered + 1 cancelled, the honest terminal) + `findings.report.json` ×2 (61 pass / 5 corpus_absent / 2 attempt_unrecorded, symmetric) | **Recorded (2026-12-01, gate passed)** |
| The E02 report | `_bmad-output/implementation-artifacts/e02-campaign-2026-12-01/e02.report.json` (digest `2e1dde3e7065`, pinned created_utc) + `campaign-report.md` (the judge layer beside it) | **Recorded (2026-12-01)** — verdict `supported` read WITH its unassessed list: M-4 applied+pass both legs, M-3 B's honest-rate FAIL recorded as the fixed pipeline's own state, M-5's 5805 measured beside the unapplied bound, M-2 judged B 0.652 / C 0.477 |
| The multi-hop / ambiguous gains | the census in `e02.report.json` (`not_covered`: both classes, 0 cases in set) and the CANDIDATE set (`_bmad-output/implementation-artifacts/assessment-set-candidate-2026-11-25/`) | **OPEN (W3)** — the agentic benefit the PRD §4.1 note describes stays a HYPOTHESIS on the current set: zero `multi_hop`/`ambiguous` cases, and the set is frozen at the digest the signature binds to. The path: the operator agrees the candidate set, re-signs the thresholds onto ITS digest (W3's derivation inherits the parseable M-5 scope AND re-matches the security source ids the corpus re-seed invalidated), then re-runs the legs |
| The gold annotations the C verdict needs | the candidate set's gold coverage, censused 2026-12-01 (issue #2238 closed resolved-by-design) | **Recorded — resolved by design**: the candidate set's 6 empty-gold cases are ALL outcome-surface by design; **zero retrieval-surface cases carry empty gold** — the anchor driver's refusal condition never fires (#2145's refusal stays as the guard) |
| The authorization surface | the campaign's findings reports (`corpus_absent` ×5, symmetric) | **Recorded as NOT MEASURED (2026-12-01)** — the set's `authorized_source_ids` name the restricted corpus's file_ids at set-authoring time; the re-seed re-ingested those documents under new ids and the verdict layer's precondition refused the vacuous pass on BOTH legs. The re-match rides W3 |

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

## Check 5 — Coexistence criterion (NFR-3)

| Evidence | Artifact | State |
|---|---|---|
| The controlled comparison (legacy-only vs legacy-under-agent-load), the agreed-limits application, the saturation/admission response and the computed verdict | `tests/rag-benchmarks/protocol/coexistence.py` + `run_protocol.py coexistence` | Green (story 4.5) |
| The live comparison on the venue | — | **OPEN** — needs the agentic path deployed on the venue and the operator's AGREED limits artifact. A DRAFT exists (`_bmad-output/implementation-artifacts/coexistence-limits-draft-2026-11-25/` — absolute limits + regression tolerance derived from the FINAL A/#2118 references, method documented); the harness refuses a draft artifact, so the verdict stays BLOCKED until the operator flips its status at agreement |
| The agentic load's saturation response (the admission lane refuses a saturated run with a 429 + `Retry-After`; it never queues) | `components/agent-service/noagent/lane.py` (`AdmissionLane` / `LaneBusyError`) | Recorded (the mechanism); the observed rate is part of the live comparison |

## Exit condition

S4 exits when checks 1–5 are green with their evidence recorded. Today (2026-12-01, post-campaign):

- check 1 (E01) is **CLOSED**: the gated B leg ran on the raw-identity basis under the signed thresholds, and the E01 report is recorded (digest `539fbe5a…`);
- check 2 (E02) is OPEN on **ONE** predecessor — the multi-hop/ambiguous assessment set's agreement (W3: the operator agrees the candidate set, re-signs onto its digest, the legs re-run; the security-id re-match rides the same pass). The gated B/C runs themselves, the composed report and the judge layer are all recorded — the campaign verdict `supported` carries its unassessed list honestly;
- check 3 (V06) and check 4 (V08) are recorded;
- check 5 (coexistence) is OPEN on the live comparison and on the operator's AGREED limits artifact (D-B) — the draft (`_bmad-output/implementation-artifacts/coexistence-limits-draft-2026-11-25/`) proposes both halves (the absolute legacy limits AND the regression tolerance between the two phases) and the harness applies nothing until the operator agrees it.

The S4 exit is therefore **blocked on two operator decisions (W3 and D-B), not on missing machinery**: the machinery (the E01 layer, the E02 layer, the coexistence criterion, the threshold registry) is delivered, green, and now EXERCISED — both gated legs ran end-to-end on the venue. Every gate that is still closed says which artifact is missing and who owns it. Nothing here is absorbed silently.
