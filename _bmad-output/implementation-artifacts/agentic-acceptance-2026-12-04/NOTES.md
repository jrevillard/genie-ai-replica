# Agentic acceptance campaign — 2026-12-04 (live notes)

## The venue
- forge k3s, namespace `genieai` (the shared stack, flux-suspended for the campaign)
- chart `genieai-umbrella@0.2.199` at prd head `3f47d8d8b`, installed via the
  HelmRelease patched to the `genie-ai-prd` GitRepository source
- images: the !938 promoted set `feat-agentic-foundations-prd[-<variant>]-3f47d8d8`
- origin: https://genieai-forge.local:4443 (unchanged — the operator's bookmarks)
- edge: envoy LB 10.42.0.77, nodePort 4443:31964

## The three harness passes
| pass | image tag | AGENT_RUNTIME_ID | state |
|---|---|---|---|
| 1 | feat-agentic-foundations-prd-3f47d8d8 | (unset = the reference loop) | seed running |
| 2 | feat-agentic-foundations-prd-pydantic-ai-3f47d8d8 | pydantic-ai | pending |
| 3 | feat-agentic-foundations-prd-deep-agents-3f47d8d8 | deep-agents | pending |

## Per-pass evidence (the 8 runbook rows + the stats)
- row verdicts: TBD per pass
- stats: TBD (latency p50/p95 per row, stream chunk cadence, budget outcomes)
- coverage: TBD (the contract surface each harness exercised)
- capacity: TBD (the admission lane under a light concurrent burst)
- architecture integration: TBD (the W3C chain, the port uniformity)

## Pass 1 — the reference loop (`feat-agentic-foundations-prd-3f47d8d8`)

### The venue had to be COMPLETED before any row was measurable
Three gaps, each found by the run itself (not by reading the chart):

1. **The run budget is unset by default → every chat turn was a 503.**
   `agent.enabled: true` alone renders the ten `AGENT_RUN_MAX_*` /
   `AGENT_TOOL_*` knobs EMPTY (the chart's deliberate fail-closed
   contract: "refusing to start an unbounded run"). The 503 named every
   missing knob. Fixed with the SIGNED budget of the W3 campaign
   (steps 8, model calls 12, tool calls 12, tokens 30 000, evidence
   200 000 B, wall clock 240 s, tool timeout 30 s, max results 10,
   max result bytes 50 000, judge timeout 30 s).
2. **The legacy corpus was fenced**: `AGENT_AUTHORIZED_GRAPHS` was empty,
   so every legacy read was refused ("the legacy corpus is not in the
   authorized set"). Set to `GRAPH` (the deployment's real graph name).
3. **The approval path was unreachable**: the catalog's only
   `requires_approval` entry is `book_slot` (an MCP scheduler tool), and
   the loader refuses it until its source is served — so the pause row
   needed the mock-scheduler up.

### The rows

| row | verdict | evidence |
|---|---|---|
| health through the edge | PASS | `GET /api/health` 200 via the envoy LB (`https://genieai-forge.local:4443`, resolve to 10.42.0.77) |
| login theme | PASS | the login page references `login/genie/css/genie.css` → 200, 4 961 B, real theme bytes (`dark.css` 200, 3 585 B) |
| register link | PASS | the login form carries `/auth/realms/genie/login-actions/registration`; the realm's `registrationAllowed` is on |
| agentic chat (EN) | PASS | `POST /api/queries/stream` 200 SSE; TTFB 6.4 s, total 17.5 s; the answer cites the ingested corpus by `file_id` (`concepts.md`, `project-overview.md`) |
| French streaming | PASS | `context.language=fr` → the answer arrives in French, `translation_mode: streaming-units`, `language: fr` in the usage record; TTFB 3.3 s, total 49.1 s (the translation leg ≈ +27 s) |
| governed approval / pause / resume | PASS | `book_slot` (a WRITE) → the run **paused** before dispatching it (`agent_pause` frame, `kind: approval`, the tool + its argument summary + `risk: write`, `minted_at`, `lifetime_s` 86 400); the decision endpoint (`POST /api/queries/:queryId/agent-pause/:pauseId/decision`, `{call_index: 0, approve: true}`) recorded it (single-use conditional AQL) and the resumed run executed the write → `apt-s1` booked. The double `book_slot` call was an idempotent replay: ONE appointment on the mock (read-after-write proof) |
| substep visibility | PASS | `agent_activity` frames per tool call (`started`/`completed`, operation + callId) — 2 frames for one read, 4 for the resumed run |
| failure honesty | PASS | the unset-budget 503 named every missing knob (no silent fallback to the legacy leg); the catalog refused the unserved MCP entries at startup instead of exposing a tool that would fail later |
| grounding verdict | **FAIL** | the judge's strict parser only accepts a bare one-key JSON object; `granite-4.1-8b` answers a substantive question with prose THEN the JSON → `judge.outcome: "error"` → `grounding_status: "unverified"`. Filed as #2347, fix verified (guided JSON) |
| telemetry / Grafana | **NOT EVALUABLE** | the venue's observability tier is off (traces/metrics/logs/grafana all false) → no collector, no storage, no dashboard |
| capacity (admission lane) | PASS | a burst of 3 concurrent turns against 1 slot: 2 refused with `429 admission_refused` + `Retry-After: 1` in < 1 s (before any SSE byte), 1 admitted (200, TTFB 16.0 s, total 135.0 s under ingest contention) |
| architecture integration | PASS (partial) | the BFF relay owns the seam (`/api/queries/stream` + the pause decision endpoint), one agent port (8010) with a NetworkPolicy-egressed egress list, the run surface `POST /v1/runs` on the agent, the SSE contract (`chunk`/`agent_activity`/`agent_verdict`/`agent_pause`/`metadata`/`done`), and the run record carrying `execution_versions` (implementation/model/prompt/configuration sha) + `usage_record` |

### The defects the campaign found
- **#2347** — the grounding judge never certifies (the model narrates before
  the JSON; the strict parser refuses the body). The fix is verified against
  the venue's endpoint: `response_format: {"type": "json_object"}` on the
  judge call only.
  POST-FIX RE-RUN (2026-12-05, !1252 merged): the grounding row certifies —
  on a rich answer (stream seq 1150) the verdict frame carried
  `judge: {ran: true, outcome: "completed", verdict: "grounded"}`,
  `grounding_status: "grounded"`, `is_grounded: true`, 2 valid citations,
  0 invalid (forge venue, an mr-1258 image carrying !1252; pydantic-ai
  runtime — the judge contract is runtime-independent).
- **The chart's agent tier is unusable as shipped**: `agent.enabled: true`
  alone yields a 503 on every chat turn (the budget knobs are empty by
  design) and an empty `AGENT_AUTHORIZED_GRAPHS` fences the corpus. Both
  are documented fail-closed contracts, but nothing in the chart tells an
  operator that those two knobs are MANDATORY once the tier is on. A
  values.schema (or a chart-side precondition) would carry it.
- **The seed's ArangoDB fallback was broken**: `files_via_arango()` wrote
  the node script to `/tmp` inside the backend pod, and node resolves a
  bare `require()` from the SCRIPT's directory, not the working directory →
  `Cannot find module 'arangojs'`. And `list_demo_files()` jumped to that
  fallback on a first-page 401 instead of re-minting. Both fixed, with
  unit tests (`deploy/demo-seed/test_genie_demo_seed.py`, 3 green) and the
  fixed fallback proven live against the pod.

### The venue arrangements (my own resources — cleanup owed)
- `mock-scheduler` (Deployment + Service + NetworkPolicy, namespace
  `genieai`, label `app.kubernetes.io/managed-by: acceptance-campaign`) —
  the promoted `feat-agentic-foundations-prd-3f47d8d8` image, listening on
  **4318** because the agent's NetworkPolicy opens egress to 0.0.0.0/0 on
  4318 and to nothing else in the namespace.
- the `agent-pause-secret` Secret (the pause mints an unsigned continuation
  without it — the pause path stays dark).
- the HelmRelease patch: the budget, `AGENT_AUTHORIZED_GRAPHS=GRAPH`,
  `AGENT_MCP_SERVER_SCHEDULER_URL`, the promoted image tags.


## Restore contract (the cleanup)
1. revert the HelmRelease patch: sourceRef back to `genie-ai`, values back to
   the overlay's (backup: /tmp/hr-genieai-backup.yaml)
2. `flux resume` the two kustomizations (overlay-jrevillard-forge-dev,
   clusters-jrevillard-forge) + the HelmRelease
3. delete the `genie-ai-prd` GitRepository source
4. verify: the HR Ready on chart 0.2.189/main images, the pods back to the
   overlay state
