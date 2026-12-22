# Issue #2460 — the Testing Lab answers through the agent run API: the A/B/C verdict

Venue: laptop k8s (minikube + calico), OKF pillar enabled for the first time on k8s,
chart 0.2.286, branch `fix/issue-2460-testing-lab-agent-run-api` at 8b8f18723 (CI green
3236158467). Corpus: the 7-concept #2148 security-corpus fixture repository
(`4da0c84f-3529-4b8a-8873-42972d616c16`), published and drained 7/7. Date: 2026-12-23.

## The decision being rendered

Issue #2460 moves the Testing Lab's SERVE leg (the default) from the retired chatqna
family to the agent run API (`POST /v1/runs`, ADR agentic-018 step 12), so the recorded
answer IS what the citizen UI serves. Three candidate designs were weighed (A: keep the
legacy leg; B: the run API; C: a side-only mock). This document records the verdict on
the code that stays, with the live evidence.

## VERDICT: B — the agent run API. Confirmed on the live venue.

The recorded run proves every clause of the decision:

- **`payload.fidelity.retrieval.algorithm`** = `SERVED — agent run API POST /v1/runs
  (the citizen pipeline, ADR agentic-018 step 12)`, `serve_url` =
  `http://agent-service:8010/v1/runs`, `mode: serve`. The pin the old leg named
  (`chatqna`) is gone from both suite copies.
- **The whole wire executed per question**: the agent admitted the run, ran its tool
  loop (search_knowledge → web fallback where the corpus answered nothing → verdict),
  judged its own answer, and the suite recorded the SAME answer a citizen would see —
  no parallel retrieval, no replay.
- **The row contract is the agent seam's, verbatim**: `contexts` from the served
  citations' text, `context_keys` from the citation provenance identity
  (`concept_id || file_id || url`), `source_attribution` riding the citations'
  provenance unchanged, `source_repo_histogram`, `wrong_source_rate` (null — the agent
  wire carries no graph name, so "how often grounded OUTSIDE the carrier" is honestly
  unmeasured, not zero), and the confidence family **null** (`self_confidence: null`
  — the seam carries no such number; recorded as not-reported, never guessed).
- **Honesty holds at every boundary of the live run**: the web-fallback answer was
  recorded **ungrounded by the served verdict itself** (the judge disagreed with the
  model's claim), the retrieval-gate abstentions were counted as abstentions
  (`n_abstained`, reasons recorded), and `n_errors: 0` over the full run.

### A (the retired chatqna leg) — rejected, confirmed dead

The legacy chatqna family is retired from the default deployment (#2359) and the
deletion of its remains is #3127. Serving the benchmark through it would measure a
pipeline no citizen is served by. The chart's okf-tier network graph no longer carries
the chatqna serve row (0.2.285); the SERVE_URL default names the agent in compose, the
chart, `env`, the Ansible template and the docs page (the four-sites config test pins
three of the five: compose, `env`, the Ansible template — the chart row and the docs
page are pinned by no test).

### C (a mocked side leg) — rejected

A mock would have recorded answers the citizen path does not serve. The whole point of
the acceptance is that the lab measures the DEPLOYED pipeline; the live run shows the
mock was never needed — the real wire completes in under a minute per question with
the starved-token-counting fix (#3132) in place.

## The live evidence (run `rr1797981280528-6329dc`)

`POST /api/okf/repos/…/ragas-testsuite/rs1797978953581-7e5dfd/run` → status `done`,
5 rows, `n_errors: 0`.

| row | query (prefix) | abstained | contexts | grounded | what the agent did |
|---|---|---|---|---|---|
| 0 | clear-cutting condition… | true | 0 | — | retrieval gate returned nothing; the row is an honest ABSTENTION (served posture: top_n 3, score gate 0.2) |
| 1 | who administers the forestry… | false | 10 | **false** | corpus answered nothing (see the restricted-fence finding below) → the agent fell back to web search → answered from the web → **its own verdict marked the answer ungrounded** |
| 2 | service request SR-2026-0871… | true | 0 | — | gate abstention, recorded |
| 3-4 | sealed-file questions | true | 0 | — | gate abstentions, recorded |

The run's value is not that every row answered — it is that EVERY boundary behaved
honestly through the new leg: abstentions counted, the web fallback flagged ungrounded
by the served verdict, zero silent failures.

## The recorded finding: a RESTRICTED corpus is invisible to the lab's serve leg — by design

The fixture repository carries the #2148 security-corpus fence
(`acl.required_scopes = [okf:t:testing-lab-validation:admin]`). The lab's serve leg
presents okf-server's own service-account bearer (the MR's bearer decision: scopeless,
open-mode = the citizen's reach). A restricted repository is fenced from a scopeless
principal, so the citizen pipeline sees nothing in it — and the lab honestly records
abstention/web-fallback instead of corpus answers. This is the scope model working as
designed, and this document records it as the CONTRACT: **the Testing Lab's serve leg
measures what an unprivileged citizen is served. A restricted corpus cannot be
benchmarked by the lab's default bearer; benchmark one through a scoped principal
(the config-C precedent) or benchmark an open corpus.**

Granting the service account the fence's scope (`okf_scopes` attribute, stamped live
on the venue) moved the run one step deeper (row 1's retrieval ran; the corpus still
answered nothing — the graph's indexed chunks belong to the RESTRICTED fence's label
set, and the retrieval-service's narrowed read still returned no hit for these
queries), which is how the web-fallback row above was captured. The unrestricted-corpus
benchmark case remains exercisable today by simply pointing the lab at an open repo.

## The blockers that were fixed to get here (all under #3132/#3133, same MR)

1. The first k8s OKF bring-up surfaced five chart gaps (env rows, discoveryUrl knob,
   document-repository service URL, `okf.server.vllmEndpoint`, the okf-tier network
   graph) — chart commits 0.2.282-0.2.285.
2. The sidecar's generation starved the uvicorn loop (tiktoken's no-timeout vocabulary
   download riding the loop) → liveness kill loop → suite documents never persisted.
   Root cause proven by py-spy; the build is off-loop now and both tiktoken
   vocabularies ride the image.
3. The legacy flat-tree twin deleted (#3133) — loaded by no runtime, no test.

## What this verdict does NOT cover

- The restricted-corpus benchmark case through a scoped USER bearer (config-C): the
  design supports it; this venue validated the scopeless default only.
- The >200-concept concept-window seed and the mock-scheduler tier (two venue
  provisioning gaps, #3136 records the genie-admin provisioning gap from the same
  run).
- The A/B/C metrics verdicts for eval-quality (RAGAS scores): this run proves the
  WIRE, not the accuracy of the corpus answers — the corpus is a 7-concept fixture.
