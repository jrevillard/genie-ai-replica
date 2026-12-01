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
| 1 — E01 behaviour preservation (A vs B) | `tests/rag-benchmarks/protocol/e01.py` (green, story 4.3) | **OPEN** on the signed thresholds artifact | the operator's signature on M-2..M-5 (W1 + D-A) |
| 2 — E02 the agent's case (B vs C) | `tests/rag-benchmarks/protocol/e02.py` (green, story 4.5) | **OPEN** on three predecessors | the same signature (W1 + D-A), the multi-hop assessment set agreement (W3), the gold-less cases (W4) |
| 5 — coexistence criterion (NFR-3) | `tests/rag-benchmarks/protocol/coexistence.py` (green, story 4.5) | **OPEN** on two | the live venue comparison (W2) and the operator's AGREED limits artifact (D-B) |

The gate is **blocked on decisions and on two runs, not on missing machinery**:
the E01 layer, the E02 layer, the coexistence criterion and the threshold
registry are delivered and green. The protocol refuses the gated legs by
design, and every refusal names the artifact that is missing.

### The two operator decisions (the gate)

| ID | Decision | The artifact that carries it | Why it is the operator's |
|---|---|---|---|
| **D-A** | Sign the M-1..M-5 threshold proposal (one signature over one artifact) | `_bmad-output/implementation-artifacts/e02-thresholds-draft-2026-11-24/thresholds-draft.yaml` — M-1 signed on 2026-11-23, M-2 (answer grounding), M-3 (abstention correctness), M-4 (latency), M-5 (resource consumption) proposed on 2026-11-24, `sign_off.signed: false` | a threshold is an **agreed value**, not a measured one. The draft proposes each bound as *the measured line plus margin* (method: `.../e02-thresholds-draft-2026-11-24/method.md`), but agreeing it is the operator's call |
| **D-B** | Flip the coexistence limits from DRAFT to AGREED | `_bmad-output/implementation-artifacts/coexistence-limits-draft-2026-11-25/` (`legacy-limits.draft.json` + `method.md`) — absolute legacy limits and the regression tolerance, derived from the FINAL A reference | the harness refuses a draft artifact on purpose: a limit nobody agreed is not a limit |

**The framing issue is already waiting on the operator:** #1729 carries
`status::awaiting-operator` — it is the decision-tracking issue of this
initiative.

## 3. The roadmap to 100% (the RAF)

### 3.1 The work that is mine

| ID | Work | Depends on | Closes |
|---|---|---|---|
| **W1** | Re-validate the thresholds draft against the current venue. **Finding (2026-12-01): the draft's basis is unreproducible by re-ingest.** The 11-24 fingerprint `f82298c0…` hashes the SERVED chunk text, and the served text carries the LLM-generated contextual-retrieval prefixes — a re-ingest regenerates the prefixes (measured: 7 of 11 chunks byte-different after a faithful re-seed; the protocol's own contract — "survives a re-ingest that keeps chunk text identical" — is violated by contextualization writing into the served column). **Path selected: RE-MEASURE on a deterministic corpus.** The eval corpus was re-seeded with `CONTEXTUAL_RETRIEVAL_ENABLED=false` at ingest (dataprep restored to `true` after — the production default is untouched), giving raw chunk text: determinism PROVEN (4/4 catalogue chunk hashes byte-identical across two raw ingests), fingerprint `b91b0bb4…` stable, 11 chunks GRAPH_SOURCE (3 venue demo + 8 campaign) + 18 GRAPH_RESTRICTED_E01_SOURCE. The FINAL A reference must now be re-run on this corpus and the thresholds RE-DERIVED (not re-signed) onto its basis; D-A signs the new draft | — | the precondition of D-A |
| **W2** | Deploy the agentic path on the venue (forge k3s) and run the live coexistence comparison: legacy-only vs legacy-under-agent-load, the agreed-limits application, the saturation response, the computed verdict | D-B (the limits artifact) | check 5's live comparison |
| **W3** | Agree the multi-hop / ambiguous assessment set (the candidate set is a proposal: `_bmad-output/implementation-artifacts/assessment-set-candidate-2026-11-25/`) and re-sign the thresholds onto **its** digest | D-A + the set agreement | check 2's second predecessor |
| **W4** | The gold-less cases: 10 of the assessment set's cases carry no gold annotation (7 answerable-class). #2145 closed by installing the **refusal** (a C verdict is never composed on a gold-less anchor — `tests/rag-benchmarks/protocol/evalset.py`), not by annotating the cases. Annotate them, or accept-with-owner that the set stays refused | — | check 2's third predecessor |
| **W5** | V05 §9 items 2–5 disposition (fix or accept-with-owner), before the S3 exit is signed | — | action item `epic-1-retro-item-1` |
| **W6** | The AQL test-double convention: every AQL test double mirrors the real `python-arango` surface. The guards exist (`conftest.assert_module_aql_fakes_faithful`, `tests/test_aql_call_shapes.py`); the action item asks for the convention to be *enforced*, not only available | — | action item `epic-1-retro-item-2` |
| **W7** | The named follow-ups (see §4) | — | the follow-up list |
| **W8** | Bookkeeping: the sprint status, the story files' frontmatter, epic-4's status and its retrospective, #1934's status, and the stale rows of the exit checklist (its #2145 row predates that issue's closure) | — | the plan's truthfulness |

### 3.2 The sequence

```
W1 ──► D-A ──┬──► W3 (re-sign onto the multi-hop set digest)
              └──► gated legs: E01 config-B, E02 B/C ──► e01.report.json, e02.report.json
D-B ──► W2 (live coexistence on the venue) ──► coexistence verdict
W4 (gold-less cases) ──┘
W5, W6, W7 ──► in parallel
W8 ──► continuously, and again at the end
        │
        ▼
   checks 1, 2, 5 green ──► S4 exit ──► epic-4 done + retrospective ──► #1934 closed
        │
        ▼
   !938 mergeable ──► release v3.2.0
```

Each step's evidence is committed; the exit checklist is updated from the
artifacts, not from the plan.

## 4. The named follow-ups

| Follow-up | State | Decision |
|---|---|---|
| **Registry-declared tool kind** — the open-world negation on an MCP tool | dormant | to be worked (W7): the tool kind a registry declares must be explicit, so an MCP source's tools are not refused by a kind the registry does not name |
| **Spine updates** — #603 (`Agentic Workflows Phase 1 — LangGraph + MCP Foundation`, `status::deferred`) and #1729 (`status::awaiting-operator`) | open | #603 is superseded by this initiative's delivery (the runtime port, the MCP consumption and the pause outcome are ADR-005/006 territory) — the spine records the supersession; #1729 closes with D-A/D-B and the exit |
| **The agentic chapter of the walkthrough** | plan-first | the chapter ships with the release, after the exit — the document describes a delivered state, so it is written last |
| **P4 token exchange** | parked | stays parked, with the rationale written down (what it would buy, what it costs) — a parked item is a decision, not an omission |
| **The mobile pause card** | deferred by the operator (2026-12-01) | **no mobile E2E for now**. The web twin carries the proven round-trip (the venue E2E); the mobile pause card is therefore **unvalidated end-to-end** — recorded as a gap, not as a pass |
| **The AQL test-double convention** | open | W6 |
| **V05 §9 items 2–5** | open | W5 |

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
