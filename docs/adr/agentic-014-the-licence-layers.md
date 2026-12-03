# ADR agentic-014: The licence layers — what the platform carries, what the record keeps, what a human still decides

- **Status**: Proposed (2026-12-03 — the retirement of the custom gate, with the coverage it
  assumed closed in the same change; accepted at merge)
- **Date**: 2026-12-03
- **Decision owners**: GENIE.AI engineering (the operator's architecture decision of 2026-11-26;
  this record states it and the coverage condition it needed)
- **Binds**: FR-19 of the agentic-foundations PRD (the two-tier licensing V07a / V07b),
  ADR agentic-002 (the first runtime's licence verdict), the baseline
  `docs/baselines/v07b-license-assessment-2026-11-24.md`
- **Stories**: #2182 (the retirement), #2323 (the pydantic-ai runtime — the one dependency whose
  licence entered the tree under this regime)

## Context

Three layers carried the licence posture of the agentic path:

1. **GitLab Dependency Scanning** (gemnasium) — the CVEs, automatic.
2. **GitLab License Compliance + the DPG deny-list policy rule** — the licences the scan
   reports, judged at the merge request, with a human approval on findings.
3. **The custom gate** (`scripts/dependencies/verify-dependency-licenses.py`, its CI lane and
   its test file) — FR-19's V07a tier: the exact-version pre-adoption evidence and the human
   defaults audit, offline, over the agent service's pinned trees.

The operator's architecture decision of 2026-11-26 (issue #2182) was to retire layer 3: the
custom gate duplicates what the platform already enforces, and the duplication has its own
friction (#2147).

**The premise of that decision did not hold for the tree the gate guarded.** The dependency
analyzer analyses ONE dependency root per run and picks it itself; the project's scanned
surface carried the npm trees, the PII service, the OPEA dataprep slim lock, the root lock, the
E2E tree and the Go site — and NOT `components/agent-service/requirements.txt`. GitLab License
Compliance therefore saw ZERO licences for the agent service's tree, and the DPG deny-list rule
never judged a single pin of it. Layer 3 was the only thing carrying those licences.

Two things followed from that finding, and they are the two halves of this record:

- **The retirement is only real once the tree is in the scanned surface.** The per-lock scan
  lanes (one job per pinned lock) put it there, so the surviving layer really does carry what
  the retired one carried. The lanes are advisory inputs to the licence rule
  (`fallback_behavior: fail: open`), which is why the disclosure record stays (below).
- **A licence that was never read is not a disclosure.** The exact-version record
  (`docs/dependencies/agent-service-dependency-evidence.json`) is what `THIRD_PARTY.md` points
  at for the licence of every pinned package. It outlives the gate: what retires is the
  ENFORCEMENT, not the record.

A related development on `main` (issue #2241) added a licence check of its own — one that
fails when a licence TYPE is newly introduced, which the deny-list rule cannot express. That
check lives on `main` and is NOT part of this vehicle's tree: this branch is based on the
PRD branch, which predates it, so the merge into `main` keeps `main`'s copy of the check
untouched. This record does not retire it, and this record's scope is the custom gate this
repository's branch still carries.

## Decision

**Layer 3's gate is retired. Its evidence becomes a DISCLOSURE the platform corroborates, and
the two gates the platform cannot answer become a human checklist. The scanned surface gains
the tree the retired gate was the only cover for.**

1. **The gate is retired.** The script, its CI lane (`verify:dependency-licenses`), its test
   file (#2107's) and the config-validator's enforcement of the evidence file go. The
   enforcement of the exact-version evidence was the SAME enforcement in a second place; keeping
   it would have retired the gate in name only.

2. **The tree enters the scanned surface.** One scan lane per pinned lock of the agent
   service: the base tree and the pydantic-ai variant's tree
   (`.gemnasium-agent-lock-base` and its two jobs). The licences of every pin are then reported
   to GitLab License Compliance and judged by the DPG deny-list rule, and the rules the gate
   could not express — a licence type the deny-list does not name, a copyleft licence the
   product's own claim does not tolerate — stay human. *Measured:* the lanes report 64, 69 and
   109 components (the base tree's pins, the variant's, and the test tree's — the third
   resolving the `-r` include chain, which is how the test-only pins' transitives
   `deepagents`/`langchain-core` are in its report), and the project's dependency report
   ingests the BRANCH pipeline's report — the mechanism the OPEA slim locks' entries already
   use — so the tree's licences join the project's list when the branch's pipeline runs on
   `main`. (Measured: the lanes report their components in every pipeline that RUNS them —
   64 and 69 — but the project's dependency LIST is fed by the branch pipeline's report:
   the trees in that list came from branch pipelines, and the merge-request pipeline's SBOM
   did not enter it.)

3. **The evidence record survives as the disclosure.** Every pin of every tree carries a row:
   the licence for that EXACT version, the source of the identification, the release channel and
   the defaults verdicts. `THIRD_PARTY.md` points at it; the record is what makes the
   disclosure exact rather than approximate.

4. **The defaults audit and the product-licence compatibility judgement are re-homed as a
   human checklist** (`docs/dependencies/pre-adoption-checklist.md`), with no gate script. The
   four gates stay; what changes is who answers gate 1 (the platform) and who answers gates 2
   and 4 (a human, per adoption).

5. **FR-19's disposition.** V07a — the per-adoption tier — is answered by the platform (the
   scan reports the licence, the rule judges it) plus the disclosure record; its enforcement
   script is retired. V07b — the release-gate assessment over the delivered surface — remains
   the delivered baseline
   (`docs/baselines/v07b-license-assessment-2026-11-24.md`); it is a dated record of that
   assessment, and this record states what of its method survives.

## Consequences

- **The licence posture of a new dependency does not weaken, and the path to it changes.** A
  new pin enters a tree that the scanner now reads; its licence is judged by the deny-list
  rule at the merge request, and its exact-version record is written by the adopting story.
- **The scan lanes are advisory.** A lane that cannot parse a lock degrades the coverage
  rather than failing the pipeline — the same posture the OPEA slim locks' lanes carry. The
  disclosure record is what backs the licences in that case, which is why it was kept.
- **A licence GitLab's package database cannot resolve reads as `unknown`, and `unknown` is
  in the DPG rule's DENIED set.** That is the rule's own design (« GitLab could not resolve
  it, so denying it keeps a package whose licence the package DB does not know (possibly
  AGPL) from passing silently »), and it is the same shape as the gate's rule (an
  unidentified licence BLOCKED). The rule lives in the INSTANCE's merge-request approval
  settings — the project's dependency-scanning scan-result policy — not in a file this
  repository carries, so it is read there, not here. The difference is who decides: the gate failed the pipeline
  on its own; the rule asks for one maintainer or owner approval. The disclosure record is
  what the approver reads — it carries the licence each package's publisher DECLARES for
  that exact version, which is the answer the package database lacks. The first ingestion of
  the agent service's tree therefore raises a licence approval rather than passing silently,
  and that is the layer doing its job. *Measured:* three pins of that tree are in the class
  this instance's database does not resolve — `cryptography` 50.0.2 (Apache-2.0 OR
  BSD-3-Clause), `numpy` 1.26.4 (BSD-2-Clause) and `packaging` 26.3 (Apache-2.0 OR
  BSD-2-Clause) — all permissive. *What is measured, and what is predicted:* the
  instance's dependency list carries `cryptography` 50.0.2 itself as `unknown`; the two
  others are the same packages the database does not resolve AT OTHER VERSIONS (numpy
  2.4.6, packaging 26.4), because the agent service's tree has not been ingested yet —
  so the approval naming all three is a PREDICTION, not a measurement.
- **The defaults audit is now a review, not a gate.** A story that adds a dependency writes
  the human verdicts; nothing fails the pipeline when one is missing. This is the accepted
  cost of the retirement, and it is the cost the operator decided on.
- **The pydantic-ai runtime's dependency is the first pin to enter under this regime**
  (#2323): `pydantic-ai-slim` 2.78.0 (MIT) with its tree — pydantic-graph 2.78.0 (MIT),
  genai-prices 0.2.5 (MIT), griffelib 2.4.1 (ISC), logfire-api 6.1.0 (MIT) and httpx2
  2.16.2 (BSD-3-Clause). Its exact-version licences are in the record and in the scan
  report.
- **The vehicle carries the FR-19 amendment.** The amendment note lands on the PRD branch and
  travels with the vehicle merge request, so the requirement's surface is never changed under
  a pending merge.

## What this record does NOT decide

- The runtime tier's image shape (the multi-stage Dockerfile, the per-target image lanes and
  the tag-suffix knob): the operator's ruling of 2026-12-03 on #2323 fixes that shape, and it
  is a separate slice from this record's licence disposition.
- The migration to the lockfile-based Dependency Scanning template (issue #2244): the lanes
  added here analyse a lock by installing it, which is what the existing lanes do; the
  template parses the lock instead and is the durable fix.
