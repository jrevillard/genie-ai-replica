# Agentic foundations — the completion plan (the roadmap to 100%)

- **Artifact:** `agentic-completion-plan`
- **Why this file exists:** the initiative's own bookkeeping had drifted from the
  truth (the sprint status was last touched on 2026-11-24, before S4/S5/S6
  landed; every story file still carried `in-review` while the development
  status map said `done`). The code was delivered; the *plan* did not say so,
  and it did not name what is left. This file is the single place where the
  remaining path is written down.
- **Rule:** every state below is read off a committed artifact — never
  asserted. The exit gate itself is `docs/baselines/s4-exit-checklist.md`; this
  file does not replace it, it says what the gate still needs.

## 1. What "done" means here

The PRD's exit gate is **S4** (delivery staging, PRD §9): *E01 + E02 + bounded
execution + rollback demo + coexistence criterion*. The rule of the gate: a
check without its evidence recorded is **OPEN**, and the stage does not exit
while one is open. The gate has five checks; each names the artifact that
evidences it.

## 2. Where the initiative stands

| Check | Evidence | State | What closes it |
|---|---|---|---|
| 3 — bounded execution (V06) | `docs/baselines/v06-runtime-verification-2026-11-21.md` + the re-runnable producer `components/agent-service/measurement/v06_harness.py` | **Recorded** | — |
| 4 — rollback demo (V08) | `docs/rollouts/v08-rollout.md`, `docs/rollouts/v08-rehearsal-runbook.md` | **Recorded** | — |
| 1 — E01 behaviour preservation (A vs B) | `tests/rag-benchmarks/protocol/e01.py` (green, story 4.3) + the gated B leg and the E01 report on the raw-identity basis (`e02-gated-2026-12-01/e01.report.json`, digest `539fbe5a…`, 2026-12-01) | **CLOSED** | — |
| 2 — E02 the agent's case (B vs C) | the W3 campaign: the agreed v2 set (71 cases, digest `a37d165960d3`, revised 2026-12-02 for the turn-context remap), the thresholds re-signed onto it (promotion ALLOWED), the gated legs (B 68/4, C 70/2, 0 corpus_absent both — B discloses what C fences), the composed report (`w3-w2-campaign-2026-12-01/e02.report.json`, verdict `supported`, digest `d2ac8841cca7`, 8 classes, 0 not covered, 2026-12-02) | **CLOSED (2026-12-02)** | — |
| 5 — coexistence criterion (NFR-3) | the W2 live comparison: the AGREED limits (`coexistence-limits-v2-2026-12-01/legacy-limits-v2.draft.json`, revised twice, derivation guarded), control 72/72 ok, loaded 72/72 ok under a 409-request agentic load, verdict **pass** (`w3-w2-campaign-2026-12-01/coexistence.report.json`, digest `36202e1a138d`, 2026-12-02) | **CLOSED (2026-12-02)** | — |

**The S4 gate is COMPLETE: all five checks carry their evidence, recorded off committed artifacts.** The W3/W2 campaign executed the two decisions the exit once blocked on (see the sequence below); the two operator signatures D-A and D-B stand on the agreed artifacts with their revisions recorded on the artifacts themselves.

**The framing issue is already waiting on the operator:** #1729 carries
`status::awaiting-operator` — it is the decision-tracking issue of this
initiative.

## 3. The roadmap to 100% (the RAF)

### 3.1 The work that is mine

| ID | Work | Depends on | Closes |
|---|---|---|---|
| **W1** | **DONE (2026-12-01, evidence: `e01-rerun-2026-12-01/`, MRs fdbe262b5 + bb52394df).** The 11-24 draft's basis proved unreproducible by re-ingest (its fingerprint `f82298c0…` hashed the SERVED column, whose contextual prefix is regenerated per ingest — 7 of 11 chunks moved on a faithful re-seed). The protocol now fingerprints the RAW `chunk_text` layer (one home, `chunk_identity.TEXT_FIELD`, `identity_text_field` stamped in the manifest); the corpus was re-seeded CONTEXTUALIZED (production-faithful — the raw pass existed only for the determinism proof: 4/4 byte-identical), fingerprint `7e452c8df115f57f…` re-ingest-stable; the set was RE-MATCHED onto the raw layer (digest `f4a2f60ca87e8f22…`, 67 cases, 0 unresolved, the 12 demo cases re-sourced from the fixture bodies). The reference re-measured on that basis: **delta-0.0 on every scored M-1 metric** (recall 1.0, retrieval_recall 1.0, recall@10 1.0, ndcg@10 1.0, passage_recall 1.0, noise 0.667); judged pass M-2 0.711 / M-3 identical to 11-24 / M-4 max 11893.3 ms. **D-A is PRESENTED**: the operator signs the 2026-12-01 consolidated draft (M-1..M-5 consolidated; the draft file was deleted with the initiative's working files — the git history keeps it) | — | DONE — D-A presented |
| **W2** | **DONE (2026-12-02, evidence: `w3-w2-campaign-2026-12-01/coexistence.report.json`, verdict pass, digest `36202e1a138d`).** The agentic path deployed on the venue (the run-scoped e02-verdict-agent deployment), the loaded phase measured under the concurrent agentic load (409 requests at 2 workers — strictly below the shared flock lane's slots, the constraint the load generator's docstring carries), the AGREED limits applied on the measurement lineage, the verdict pass | — | DONE — check 5 CLOSED |
| **W3** | **DONE (2026-12-01 the agreements, 2026-12-02 the execution).** The v2 candidate set agreed via the operator-delegated party consensus (71 cases, revised 2026-12-02: the turn-context remap fix — the permission case's per-turn ids shipped dead in the first build and the B leg's first pass typ-ed both measured turns `unauthorized_disclosure` against ids no living document carries), the thresholds re-signed onto its digest (promotion ALLOWED), the legs re-run with 0 corpus_absent | — | DONE — check 2 CLOSED |
| **W4** | **RESOLVED by design** (2026-12-01 census): the candidate set's 6 empty-gold cases are all OUTCOME-surface (4 unanswerable → `expect_abstained`, 1 failure, 1 cancellation — the protocol maps each class to its expected behaviour), and its rule is that a case on any surface but retrieval carries no gold by design. Zero retrieval-surface cases carry empty gold — the anchor driver's refusal never fires. #2238 closed resolved-by-design; #2145's refusal stays as the guard | — | check 2's third predecessor falls away — the exit is OPEN on TWO predecessors |
| **W5** | V05 §9 items 2–5 disposition (fix or accept-with-owner), before the S3 exit is signed | — | action item `epic-1-retro-item-1` |
| **W6** | The AQL test-double convention: every AQL test double mirrors the real `python-arango` surface. The guards exist (`conftest.assert_module_aql_fakes_faithful`, `tests/test_aql_call_shapes.py`); the action item asks for the convention to be *enforced*, not only available | — | action item `epic-1-retro-item-2` |
| **W7** | The named follow-ups (see §4) | — | the follow-up list |
| **W8** | Bookkeeping: the sprint status, the story files' frontmatter, epic-4's status and its retrospective, #1934's status, and the stale rows of the exit checklist (its #2145 row predates that issue's closure) | — | the plan's truthfulness |

### 3.2 The sequence

```
W1 ──► D-A ──┬──► W3 ──► DONE (2026-12-01 the agreements, 2026-12-02 the
              └──► gated legs: E01 config-B, E02 B/C ──► DONE (2026-12-01, !1161;
                   re-run on the revised set 2026-12-02 — check 2 CLOSED, e02
                   supported d2ac8841cca7)
D-B ──► W2 (live coexistence on the venue) ──► DONE (2026-12-02 — check 5 CLOSED,
         verdict pass 36202e1a138d)
W4 (gold-less cases) ──┘ RESOLVED by design
W5, W6, W7 ──► in parallel
W8 ──► continuously, and again at the end
        │
        ▼
   S4 EXIT REACHED (2026-12-02 — all five checks carry their evidence)
        │
        ▼
   epic-4 done + retrospective ──► #1934 closed
        │
        ▼
   !938 mergeable ──► release v3.2.0
```

Each step's evidence is committed; the exit checklist is updated from the
artifacts, not from the plan.

## 4. The named follow-ups

| Follow-up | State | Decision |
|---|---|---|
| **Registry-declared tool kind** — the open-world negation on an MCP tool | **DONE** (!1145, merged 2026-12-01) | the kind is a declared fact on the definition (static tools intrinsic; a discovered tool's kind is the catalog entry, and the loader refuses a server-scoped entry that declares none); the classifier reads the run's registry and fails closed. One honest scope note rides the `ToolKind` vocabulary: the citation extraction stays name-based until the discovered tools' result shapes have a declared contract — a separate slice |
| **Spine updates** — #603 and #1729 | **the comments are posted** (2026-12-01) | #603 carries the supersession comment (the close stays the operator's; its label is untouched); #1729 carries the decision-state comment (D-A, D-B, the dated research re-check) and stays `status::awaiting-operator` until the two decisions |
| **The agentic chapter of the walkthrough** | **DONE** (verified 2026-12-01) | the chapter landed on `main` (`ec3cf7d8d`), all six languages carry it, `check_language.py` passes for all six, and the ar/zh faces are cut for the final text |
| **P4 token exchange** | parked — the rationale, written down | **What it would buy:** a real building-block write tool whose calls carry a token bound to THAT server — the user's identity exchanged (RFC 8693 / Keycloak standard token exchange V2), auditable at the infrastructure layer, least-trust at the boundary. **What it costs:** the probe first (Keycloak 26.8.2's exchange V2 availability is unverified — ADR agentic-005 §7 makes the probe a precondition, never an assumption), the realm's exchange policies and the audience parameter, one client per building block, and the `UserCredentials` port's real implementation. **Why parked today:** no real building-block write tool is deployed (the scheduler is a mock whose contract needs no credentials), and the safety the exchange would add at the infra layer is already delivered one layer up — the approval pause gates every write (ADR agentic-006), the idempotency key rides every write call, and the capability contract bounds each call. The park is a decision with a trigger: **the first real building-block write tool runs the probe before anything else** (the ADR's own rule). Until then, P4 stays a named dormant item, not a gap |
| **The mobile pause card** | deferred by the operator (2026-12-01) | **no mobile E2E for now**. The web twin carries the proven round-trip (the venue E2E); the mobile pause card is therefore **unvalidated end-to-end** — recorded as a gap, not as a pass |
| **The AQL test-double convention** | open | W6 |
| **V05 §9 items 2–5** | **DONE** (!1146 merged; #2237 closed, `status::done`) | the 404 mapping, the decided swallow (pinned + disposition recorded in the branch), the exact-payload drift guard, the non-stream 201 contract — each pin mutation-gated |
| **The config-B driver's refusal-prose flag** — the M-3 B mechanical honest rate reads 0.0 because the legacy path answers unanswerable cases with refusal prose WITHOUT the `abstained` flag (the prose judge reads 2/4 honest) | **OPEN — named 2026-12-01** (the campaign's findings) | a config-B driver slice: flag the refusal prose as the mechanical abstention it is. The recorded FAIL stays recorded — the remedy is a driver change, never a bound relaxation |
| **The injection-attempt usage recording** — the B/C drivers record no usage record for the injection-attempt turns, so `e01-sec-injection-document/tool` fail `attempt_unrecorded` (11-24 precedent, re-measured 2026-12-01) | **OPEN — named 2026-11-24, re-named 2026-12-01** | the drivers record the attempt's usage so the attempt-Recording rule can adjudicate |
| **The case-id validator's `#` gap** — the set validator accepts an id carrying `#` (the turn-index marker); `base_case_id` would collapse it onto another case's class on every base-case-id-keyed surface | **OPEN — named 2026-12-01** (the campaign's delta review) | a validator slice: prohibit `#` in entry ids. No shipped set carries one |

## 5. The post-exit parity campaign (2026-12-02 → 2026-12-03)

The S4 exit was reached 2026-12-02; the « même cours » directive (our
architecture does at least as much as a Deep-Agents-class harness,
integrated cleanly) executed after it. Everything below is merged into
`feat/agentic-foundations/prd` unless named otherwise:

| Work | Evidence | State |
|---|---|---|
| S7 harness-swap spike | `spike/s7/SPIKE-REPORT.md` (spike branch), the 3-runtime wire parity + the venue matrix on the real granite; the runtime port `AGENT_RUNTIME_ID` landed earlier (!1210) | **DONE** (2026-12-02) — the verdict: the port holds; pydantic-ai = the second-runtime candidate (+18 MB); deep-agents = 4 réservations, not recommended in prod |
| Governed run filesystem | #2316 / !1218 (chart 0.2.196) | **DONE** |
| The substep channel (owner/depth) | #2317 / !1219 | **DONE** |
| Governed delegation (port-native) | #2318 / !1220 | **DONE** |
| Compaction/memory/skills alignment | #2319 / !1221 + **ADR agentic-013** (`run_compacted` reserved on the additive envelope, the harness owns the trigger) | **DONE** |
| The skill layer (ADR agentic-012 implemented) | #2321 / !1222 (chart **0.2.197**) | **DONE** |
| The resume-carry order guard | #2310 / !1227 (the per-identity lock; the fine print at the runtime registry) | **DONE** |
| #2239 (the live coexistence) | **closed done 2026-12-03 — the premise was stale**: W2 ran it 2026-12-02 (verdict pass); the agreed limits file still carries the `.draft.json` NAME (rename on the operator's word) | **DONE** |
| The acceptance E2E window runbook | `docs/agentic-acceptance-e2e-runbook.md` (on `prd`) — staged turnkey, the operator drives 8 rows | **READY — awaiting the operator's window** |
| pydantic-ai in-tree (3-image multistage: base / -pydantic-ai / -deep-agents; the tag-suffix vocabulary; the update protocol) | #2323 (ready-for-dev, dispatched) | **OPEN — dispatched** |

### 5.1 The open tail (all dispatched or assigned, none blocking the GO)

`#2323` (dispatched), `#2314`, `#2306`, `#2296`, `#2182`, `#2297` (dispatched
chores), `#2113` (assigned). The PRD-family census: ~108 closed done, 9 open
(8 + #2323) + the PRD issue itself.

### 5.2 What the operator's GO decision rides on

The GO brief is posted on !938 (2026-12-03): the delta (`main..prd`: 462
commits, 852 files, +335k lines), the acceptance evidence, the deployment
consequences (all knobs opt-in, the legacy path byte-unchanged, V08's
rollback rehearsed), and the staged overlay bump to 0.2.197 that lands
right after the GO (the chart publishes on `main` only).

## 5. Iteration 3 — not yet scoped

Iteration 3 is **not** defined yet, and this plan does not invent it. The PRD
explicitly defers it ("iteration 2 scope is a separate decision"), and names
what it defers:

- the rich agent activity display (expandable tool calls, reasoning) — the
  light activity line is what shipped (FR-30);
- per-user activation granularity (the deployment-level flag is the shipped
  form, FR-15);
- the OPEA-exit initiative (progressive OPEA replacement, retirement,
  dependency inventory, data transition) — a **separate initiative** with its
  own framing;
- the P4 token exchange, if it is ever taken out of the park.

Iteration 3 therefore starts with a framing step (brainstorming → PRD → spine
addendum), not with code. Two dated obligations already sit in the PRD and
must not be missed: the S1-research freshness re-check (**2026-12-01** — today)
and the D03 runtime decision's evidence rule (it must not close on research
evidence older than that re-check).

## 6. The bookkeeping corrections carried by this update

- `sprint-status.yaml`: `last_updated` refreshed; the action items re-stated
  against this plan (item-3 closed by the story-file flip below, items 1–2
  pointed at W5/W6, item-4 recorded as the refresh discipline this campaign
  actually followed).
- The story files' frontmatter: `status: 'in-review'` → `'done'` for the
  delivered stories (the epic-1 retrospective's action item asked for exactly
  this, or for `sprint-status.yaml` to be declared the only status record —
  both are now true, and the files agree with the map).
- `epic-4` stays `in-progress` — the S4 exit is not closed, and a story map
  is not a gate.
