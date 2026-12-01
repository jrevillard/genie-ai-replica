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
| 2 — E02 the agent's case (B vs C) | `tests/rag-benchmarks/protocol/e02.py` (green, story 4.5) + the gated B/C legs and the composed report on the raw-identity basis (`e02-campaign-2026-12-01/e02.report.json`, digest `2e1dde3e7065`, verdict `supported` with its unassessed list, 2026-12-01) | **OPEN on ONE predecessor** | W3 (the multi-hop set agreement + the re-signature onto its digest; the security-id re-match rides the same pass) |
| 5 — coexistence criterion (NFR-3) | `tests/rag-benchmarks/protocol/coexistence.py` (green, story 4.5) | **OPEN** on two | the live venue comparison (W2) and the operator's AGREED limits artifact (D-B) |

The gate is **blocked on two operator decisions (W3 and D-B), not on missing machinery**: the E01 layer, the E02 layer, the coexistence criterion and the threshold registry are delivered, green, and now EXERCISED end-to-end (both gated legs ran on the venue under the signed thresholds). Every still-closed gate names its artifact and its owner.

### The two operator decisions (the gate)

| ID | Decision | The artifact that carries it | Why it is the operator's |
|---|---|---|---|
| **D-A** | Sign the M-1..M-5 threshold proposal (one signature over one artifact) | `_bmad-output/implementation-artifacts/e01-rerun-2026-12-01/thresholds-draft-raw-2026-12-01.yaml` — the 2026-12-01 re-derivation on the raw-identity basis (supersedes `e02-thresholds-draft-2026-11-24/thresholds-draft.yaml`, whose basis proved unreproducible — kept as refusal evidence), `sign_off.signed: false`, **PRESENTED to the operator 2026-12-01** | a threshold is an **agreed value**, not a measured one. The draft proposes each bound as *the measured line plus margin* (method: `.../e01-rerun-2026-12-01/method-rerun.md`), but agreeing it is the operator's call |
| **D-B** | Flip the coexistence limits from DRAFT to AGREED | `_bmad-output/implementation-artifacts/coexistence-limits-draft-2026-11-25/` (`legacy-limits.draft.json` + `method.md`) — absolute legacy limits and the regression tolerance, derived from the FINAL A reference | the harness refuses a draft artifact on purpose: a limit nobody agreed is not a limit |

**The framing issue is already waiting on the operator:** #1729 carries
`status::awaiting-operator` — it is the decision-tracking issue of this
initiative.

## 3. The roadmap to 100% (the RAF)

### 3.1 The work that is mine

| ID | Work | Depends on | Closes |
|---|---|---|---|
| **W1** | **DONE (2026-12-01, evidence: `e01-rerun-2026-12-01/`, MRs fdbe262b5 + bb52394df).** The 11-24 draft's basis proved unreproducible by re-ingest (its fingerprint `f82298c0…` hashed the SERVED column, whose contextual prefix is regenerated per ingest — 7 of 11 chunks moved on a faithful re-seed). The protocol now fingerprints the RAW `chunk_text` layer (one home, `chunk_identity.TEXT_FIELD`, `identity_text_field` stamped in the manifest); the corpus was re-seeded CONTEXTUALIZED (production-faithful — the raw pass existed only for the determinism proof: 4/4 byte-identical), fingerprint `7e452c8df115f57f…` re-ingest-stable; the set was RE-MATCHED onto the raw layer (digest `f4a2f60ca87e8f22…`, 67 cases, 0 unresolved, the 12 demo cases re-sourced from the fixture bodies). The reference re-measured on that basis: **delta-0.0 on every scored M-1 metric** (recall 1.0, retrieval_recall 1.0, recall@10 1.0, ndcg@10 1.0, passage_recall 1.0, noise 0.667); judged pass M-2 0.711 / M-3 identical to 11-24 / M-4 max 11893.3 ms. **D-A is PRESENTED**: the operator signs `thresholds-draft-raw-2026-12-01.yaml` (M-1..M-5 consolidated) | — | DONE — D-A presented |
| **W2** | Deploy the agentic path on the venue (forge k3s) and run the live coexistence comparison: legacy-only vs legacy-under-agent-load, the agreed-limits application, the saturation response, the computed verdict | D-B (the limits artifact) | check 5's live comparison |
| **W3** | Agree the multi-hop / ambiguous assessment set (the candidate set is a proposal: `_bmad-output/implementation-artifacts/assessment-set-candidate-2026-11-25/`) and re-sign the thresholds onto **its** digest | D-A + the set agreement | check 2's second predecessor |
| **W4** | **RESOLVED by design** (2026-12-01 census): the candidate set's 6 empty-gold cases are all OUTCOME-surface (4 unanswerable → `expect_abstained`, 1 failure, 1 cancellation — the protocol maps each class to its expected behaviour), and its rule is that a case on any surface but retrieval carries no gold by design. Zero retrieval-surface cases carry empty gold — the anchor driver's refusal never fires. #2238 closed resolved-by-design; #2145's refusal stays as the guard | — | check 2's third predecessor falls away — the exit is OPEN on TWO predecessors |
| **W5** | V05 §9 items 2–5 disposition (fix or accept-with-owner), before the S3 exit is signed | — | action item `epic-1-retro-item-1` |
| **W6** | The AQL test-double convention: every AQL test double mirrors the real `python-arango` surface. The guards exist (`conftest.assert_module_aql_fakes_faithful`, `tests/test_aql_call_shapes.py`); the action item asks for the convention to be *enforced*, not only available | — | action item `epic-1-retro-item-2` |
| **W7** | The named follow-ups (see §4) | — | the follow-up list |
| **W8** | Bookkeeping: the sprint status, the story files' frontmatter, epic-4's status and its retrospective, #1934's status, and the stale rows of the exit checklist (its #2145 row predates that issue's closure) | — | the plan's truthfulness |

### 3.2 The sequence

```
W1 ──► D-A ──┬──► W3 (re-sign onto the multi-hop set digest)
              └──► gated legs: E01 config-B, E02 B/C ──► DONE (2026-12-01, !1161
                   — e01.report.json 539fbe5a, e02.report.json 2e1dde3e7065)
D-B ──► W2 (live coexistence on the venue) ──► coexistence verdict
W4 (gold-less cases) ──┘ RESOLVED by design
W5, W6, W7 ──► in parallel
W8 ──► continuously, and again at the end
        │
        ▼
   checks 2, 5 green ──► S4 exit ──► epic-4 done + retrospective ──► #1934 closed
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
