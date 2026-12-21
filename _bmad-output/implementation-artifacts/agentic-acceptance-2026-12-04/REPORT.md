# Agentic acceptance campaign — comparative report (2026-12-04)

The acceptance of the agentic tier on a LIVE venue, run against the three
runtime harnesses the CI publishes, with the operator driving the browser
rows in parallel.

## 1. The method

### The venue

| | |
|---|---|
| cluster | forge k3s, namespace `genieai` (the shared stack; the owning Kustomizations suspended for the campaign, the HelmRelease patched) |
| chart | `genieai-umbrella@0.2.199`, source = the prd GitRepository at head `3f47d8d8b` |
| images | the !938 promoted set `feat-agentic-foundations-prd[-<variant>]-3f47d8d8` (never a `tmp/` candidate) |
| origin | `https://genieai-forge.local:4443` (unchanged — the operator's bookmarks) |
| corpus | the demo-seed's 22 documents (the docs-site corpus), ingested by the dataprep |
| MCP upstream | the mock-scheduler, deployed for the campaign (the only source carrying an approval-gated tool) |

### The three passes

| pass | harness | image tag | AGENT_RUNTIME_ID |
|---|---|---|---|
| 1 | the reference loop (`custom-minimal-loop`) | `feat-agentic-foundations-prd-3f47d8d8` | (unset) |
| 2 | pydantic-ai | `feat-agentic-foundations-prd-pydantic-ai-3f47d8d8` | `pydantic-ai` |
| 3 | deep-agents | `feat-agentic-foundations-prd-deep-agents-3f47d8d8` | `deep-agents` |

### The controlled constants (what does NOT change between passes)

- **the corpus** — the chunk labels are minted by the DATAPREP, not by the
  agent, so the corpus is harness-independent. Keeping it constant makes
  the differences between the harnesses attributable to the harness.
- **the budget** — the same signed run budget (steps 8, model calls 12,
  tool calls 12, tokens 30 000, evidence 200 000 B, wall clock 240 s).
- **the model** — `ibm-granite/granite-4.1-8b`, discovered at runtime from
  the venue's GPU endpoint.
- **the authorized set** — `AGENT_AUTHORIZED_GRAPHS=GRAPH` (the legacy
  corpus), the mock-scheduler's MCP upstream.

### The rows

| # | row | what it proves |
|---|---|---|
| 1 | health through the edge | the stack serves behind the gateway |
| 2 | login theme | the Keycloak theme delivery (ConfigMap + initContainer) |
| 3 | register link | the realm's registration surface |
| 4 | agentic chat (EN) | the agentic branch answers, with corpus citations |
| 5 | French streaming | the streaming-translation leg (unit by unit) |
| 6 | governed approval / pause / resume | a WRITE is intercepted, decided, and executed |
| 7 | substep visibility | the tool calls are visible to the client |
| 8 | failure honesty | a failure is reported as a failure |
| 9 | grounding verdict | the judge certifies (or honestly does not) |
| 10 | telemetry / Grafana | the W3C chain reaches the storage and the dashboard |
| 11 | capacity | the admission lane under a concurrent burst |
| 12 | architecture integration | the seam with GENIE.AI (the relay, the ports, the policies) |

## 2. The row matrix

(legend: PASS = the row's contract held with the evidence named; FAIL = the
contract did not hold; N/E = not evaluable on this venue)

| row | pass 1 (reference) | pass 2 (pydantic-ai) | pass 3 (deep-agents) |
|---|---|---|---|
| 1 health | PASS — `GET /api/health` 200 through the edge | | |
| 2 login theme | PASS — `login/genie/css/genie.css` 200 (4 961 B) + `dark.css` 200 (3 585 B) | | |
| 3 register link | PASS — the login form carries the registration action | | |
| 4 agentic chat (EN) | PASS — 200 SSE, TTFB 6.4 s / total 17.5 s, the answer cites the corpus by `file_id` | | |
| 5 French streaming | PASS — the answer arrives in French, `translation_mode: streaming-units`, `language: fr`; TTFB 3.3 s / total 49.1 s | | |
| 6 approval / pause / resume | PASS — the write was intercepted (`agent_pause`, `kind: approval`), the decision recorded, the write executed (`apt-s1`), and the re-read proves ONE booking | | |
| 7 substep visibility | PASS — `agent_activity` frames per tool call (`started`/`completed` + operation + callId) | | |
| 8 failure honesty | PASS — three typed scenarios, no fabricated answer: the unset-budget 503 naming every knob; the catalog refusing the unserved MCP entries; the gateway outage answered `AGENT_RUN_ERROR` and persisted `outcome=error` | | |
| 9 grounding verdict | **FAIL** (#2347) — the judge's strict parser refuses the model's prose-then-JSON body → `outcome: error` → `grounding_status: unverified` | | |
| 10 telemetry / Grafana | N/E — the venue's observability tier is off (no collector, no storage, no dashboard); enabling it is a venue change, see §4 | | |
| 11 capacity | PASS — a burst of 3 on a 1-slot lane: 1 admitted, 2 × `429 admission_refused` with `Retry-After: 1` in < 1 s | | |
| 12 architecture integration | PASS — the seam holds (the relay, the run surface, the pause endpoint, the port uniformity 8010, the egress policy) | | |

### The three failure scenarios of row 8, verbatim

| scenario | what the client saw | what the venue persisted |
|---|---|---|
| the run budget unset | `{"error":"budget_configuration_missing","message":"the run budget configuration is incomplete — refusing to start an unbounded run; set every required knob: …","missing_knobs":[…]}` (503) | the request never reached the agent |
| the MCP catalog names an unserved server | (nothing at request time) | the startup refused the three entries (`the source's startup discovery did not serve`) — the tool is absent, not broken later |
| the GPU gateway down | `{"type":"error","message":"VllmTransientError: the generation call failed: ConnectError: All connection attempts failed","code":"AGENT_RUN_ERROR"}` | `agent_run_outcome_persist outcome=error` — no answer invented |

## 3. The statistics

### The turns measured (pass 1)

| turn | frames | outcome | steps | model calls | tool calls | runtime |
|---|---|---|---|---|---|---|
| EN · "What is the RAG pipeline" | activity×2, verdict, chunk, metadata, done | answered | 2 | 4 | 1 | custom-minimal-loop |
| EN · "How is the knowledge base organized" | activity×6, verdict, chunk, metadata, done | answered | 4 | 5 | 3 | custom-minimal-loop |
| EN · (same) | activity×6, verdict, chunk, metadata, done | answered | 4 | 5 | 3 | custom-minimal-loop |
| FR · "Comment le système gère-t-il les documents" | activity×10, verdict, chunk, metadata, done | answered | 6 | 9 | 5 | custom-minimal-loop |
| FR · (the same, with `context.language=fr`) | activity×10, verdict, chunk×2, metadata, done | answered | 6 | 9 | 5 | custom-minimal-loop |
| EN · "Book the first available slot for Jane Doe" | activity×2, **pause**, metadata, done | **paused** | 2 | 2 | 1 | custom-minimal-loop |

Every turn carries the same execution versions: implementation 0.1.0,
model `ibm-granite/granite-4.1-8b` (discovered), prompt `prod-1`
(sha `16091afc0bd6`), configuration sha `bd6c1e171a41` (the signed
budget), runtime `custom-minimal-loop`.

### The latency

| measure | pass 1 | pass 2 | pass 3 |
|---|---|---|---|
| TTFB (s) — EN turn | 6.37 / 1.56 / 1.40 | | |
| total (s) — EN turn | 17.48 / 14.37 / 13.50 | | |
| TTFB (s) — FR turn | 3.31 | | |
| total (s) — FR turn | 49.08 | | |
| the run's own wall clock — FR | 47.25 s | | |
| evidence bytes — EN / FR | 2 529 / 18 316 | | |
| admission lane, a burst of 3 | 1 admitted (TTFB 16.0 s) · 2 × **429 `admission_refused`** + `Retry-After: 1` in < 1 s | | |

The FR turn costs ~+27 s over the EN turn: the answer is produced in
English and the BFF's leg translates it unit by unit
(`translation_mode: streaming-units`, `language: fr` in the usage record).

The 135 s total of the admitted burst run is NOT the agent's cost: the
dataprep's ingestion lane was labelling chunks on the same GPU endpoint at
that moment. The honest reading is that the GPU is the shared bottleneck
between ingestion and answering, and the admission lane (1 slot) is what
keeps the agent from adding to it — the 429s are the contract working.

## 4. The findings

### #2347 — the grounding judge never certifies (blocking for row 9)

`parse_judge_verdict` accepts only a bare one-key JSON object; the shipped
model answers a substantive question with its reasoning FIRST and the JSON
last, so `json.loads` refuses the body → `judge.outcome: "error"` →
`grounding_status: "unverified"`. Deterministic on 3/3 turns with a rich
answer, and it flips to a real verdict when the answer is short enough
that the model has nothing to reason about (one turn produced
`ungrounded`).

The fix is verified against the venue's endpoint: `response_format:
{"type": "json_object"}` on the JUDGE call only → the model returns the
bare object → the strict parser accepts it → the strictness is preserved
(a non-conforming answer is still an error, never a guess).

POST-FIX RE-RUN (2026-12-05, !1252 merged): the grounding row certifies —
on a rich answer the verdict frame carried
`judge: {ran: true, outcome: "completed", verdict: "grounded"}`,
`grounding_status: "grounded"`, `is_grounded: true`, 2 valid citations,
0 invalid (forge venue, an image carrying !1252).

### The chart's agent tier is unusable as shipped (row 12)

`agent.enabled: true` alone yields a 503 on EVERY chat turn — the ten
budget knobs render empty by design (the fail-closed contract) — and the
legacy corpus stays fenced until `AGENT_AUTHORIZED_GRAPHS` names its
graph. Both are deliberate contracts, but nothing in the chart says that
those two knobs are MANDATORY once the tier is on. A values.schema (or a
chart-side precondition) would carry it; today an operator discovers it
from a 503's error body.

### The MCP source's egress is closed by the NetworkPolicy (row 12)

The agent-service's NetworkPolicy opens egress to the DNS, the document
repository, ArangoDB, the collector and the GPU gateway — and to nothing
else in the namespace. An in-cluster MCP upstream is therefore unreachable
unless it listens on an already-opened port. The chart's agent tier ships
no MCP upstream and no egress row for one.

### The external GPU gateway fell off the network (passes 2 and 3 blocked)

At 09:25 UTC the venue's external model endpoint
(`ai.assembly.govstack.global:444` → 49.13.243.43) stopped accepting TCP
from this cluster. The evidence, from the host and from every pod:

- ICMP answers (40 ms) — the host is UP;
- `connect(49.13.243.43, 444)` → **EHOSTUNREACH** ("No route to host"),
  i.e. an ICMP unreachable comes back — the port is refused, not closed;
- identical from the host, the dataprep, the retriever, the chatqna and the
  agent-service — so it is neither the harness nor the chart nor k8s.

Consequence on the venue: every model call fails (the agent answers with
the typed transient failure `{"type":"error","code":"AGENT_RUN_ERROR",
"message":"VllmTransientError: … ConnectError: All connection attempts
failed"}` — honest, no fabricated answer), and the corpus ingestion cannot
label its chunks: **8 of the 22 seed files ended in `Ingestion Error`**,
and 1 is still `Pending`.

The corpus is therefore **13/22 ingested** for the whole comparison — the
same 13 files on every pass, which keeps it a controlled constant (the
dataprep mints the labels, not the agent, so the corpus is
harness-independent). The 8 errored files are the same 8 on every pass:
re-seeding them would change the corpus mid-comparison.

Pass 1 was measured before the outage; passes 2 and 3 are blocked on it.
The owner of that node is the operator (the GPU API node) — the failure is
in its firewall or in its service, outside the cluster.

### The logs tier lacks the mmap remedy the traces tier carries (chart defect)

Enabling the observability tier on this venue crashed VictoriaLogs in a
restart loop with the failure the chart's own values.yaml documents for the
TRACES tier:

    FATAL: cannot mmap "/victoria-logs-data/partitions/20261204/indexdb/…/index.bin":
    cannot mmap file with size 4096 bytes; already memory mapped files: 0:
    no such device; try increasing /proc/sys/vm/max_map_count or passing
    -fs.disableMmap command-line flag to the application

`observability.traces.extraArgs` defaults to `fs.disableMmap: "true"`
(the values.yaml records the failure as live-verified on a venue where
BOTH tmpfs and disk storage failed to mmap) — but
`observability.logs.extraArgs` defaults to `{}`. On a venue whose
filesystem cannot back the mmap, the logs tier crashloops with exactly
the failure the traces tier was hardened against: the same remedy, one
tier away, missing.

**The fix**: the logs tier's default carries the same
`fs.disableMmap: "true"` (the venue proved it: with the knob set,
VictoriaLogs came up). Shipped in chart `0.2.200`, branch
`fix/chart-observability-extraargs`.

### The same template renders `extraArgs` TWICE, in the same mapping

`charts/genieai-umbrella/templates/observability/vlsingle.yaml` rendered
the `extraArgs` key twice — once from a quoted-keys block, once from an
unquoted-keys block — **inside the same YAML mapping**.

This is **not** cosmetic dead code. Helm's post-render unmarshal is
strict, and a duplicate mapping key fails the INSTALL ("mapping key
"extraArgs" already defined at line 27"). Kubernetes' own YAML→JSON
conversion keeps the last occurrence and works, but the installer never
reaches it.

The defect was invisible in every render: with the shipped default
(`extraArgs: {}`), both blocks are guarded by `with` and neither renders,
so the rendered manifest carried no duplicate key — and the pipeline's
strict-YAML gate (which DOES refuse a duplicate key) had nothing to
refuse. The duplicate only exists once an operator sets the knob, which
is exactly what a venue whose filesystem cannot back the mmap must do.

**The fix** (chart `0.2.200`, branch `fix/chart-observability-extraargs`):
the template renders `extraArgs` once, and the logs tier's default carries
the same `fs.disableMmap: "true"` the traces tier carries. The default
also closes the gate's blind spot — with the knob populated by default,
the existing gate now fails on the pre-fix template and passes on the
fixed one (proven on the base, full, prod and in-cluster renders).

### A crashlooping CR blocks every later upgrade (a venue-level deadlock)

The upgrade that carried the mmap knob could not land: helm-controller's
upgrade waits for the release's resources to become ready, the
VictoriaMetrics operator's reconcile of the VLSingle waits for ITS pod to
become ready, and the pod could not become ready because the flag it
needed was in the render that had not been applied yet. The release sat in
`pending-upgrade` for 18 minutes.

Unblocked by patching the live CR (`kubectl patch vlsingle …`) so the
operator's reconcile could hand the flag to the pod.

## 5. The venue arrangements (and the cleanup they owe)

| what | why | cleanup |
|---|---|---|
| the HelmRelease patch (the budget, the authorized graph, the MCP URL, the image tags) | the campaign's configuration | revert to the backup (`/tmp/hr-genieai-backup.yaml`), `flux resume` the HelmRelease + the two Kustomizations, delete the `genie-ai-prd` GitRepository |
| the `mock-scheduler` (Deployment + Service + NetworkPolicy) | the only source carrying an approval-gated tool | delete |
| the `agent-pause-secret` Secret | the pause mints an unsigned continuation without it | delete |
| the observability tier (if enabled) | the telemetry row | restore the overlay's `observability` block |
| the web_search objects (SearxNG + pii-service Deployments/Services/CM, the catalog CM patch, the two NetworkPolicy egress rows, the three agent env knobs) | the venue's web-search testing | delete the objects, restore the catalog CM + the policy from the overlay, clear the env knobs |

## 6b. The GPU-return re-measurement (passes 2 and 3, same day)

The GPU node returned in the afternoon and both blocked passes were measured
(the battery: `scripts/acceptance/`, in-repo since this update). The corpus
stayed the controlled constant — the census after both passes: **13 Ingested /
8 Ingestion Error / 1 Pending**, unchanged.

| measure | pass 2 (pydantic-ai) | pass 3 (deep-agents) |
|---|---|---|
| row 4 EN — status / ttfb / total / frames | 200 / 5.7 s / 46.3 s / 17 | 200 / 19.0 s / 42.8 s / 10 |
| row 4 grounding | the answer cites the corpus by `file_id` | the answer cites the corpus |
| row 5 FR — status / total / frames | 200 / 32.8 s / 11 | 200 / 21.3 s / 10 |
| row 5 language | **French** | **French** |
| row 6 approval / pause | pause frame + pauseId + done | pause frame + pauseId + done |
| row 11 burst of 3 | 2 × 429 (`Retry-After: 1`) + 1 × 200 | 2 × 429 (`Retry-After: 1`) + 1 × 200 |

Two probe defects were found and fixed during this pass — both are probe
bugs, neither is a product defect, and both are now contracts in
`scripts/acceptance/README.md`:

1. **the request language travels at `context.language`** — the probe sent
   `language` at the body's top level; the backend reads
   `normalizeRequestedLanguage(queryData?.context?.language)` and resolved
   NO target language, so the FR rows streamed English with status 200. The
   GPU translation legs were healthy the whole time (the agent service's own
   logs show the question-translation calls returning 200; the direct
   endpoint probe `/translation/v1/chat/completions` translates correctly).
   An earlier finding in this report said "the `/translation` route is gone
   from the GPU gateway" — that claim was WRONG: probing the route ROOT
   returns a FastAPI 404 even when the vLLM translation server behind it is
   healthy; the real paths (`/translation/v1/models`,
   `/translation/v1/chat/completions`) answer 200.
2. **the probes write their own report** — pointing the shell's stdout
   redirect at the report path put two writers on one inode (the `print` and
   the `json.dump`, different offsets) and appended a trailing fragment the
   JSON reader refuses. The rows' DATA was never affected; only the summary
   lines printed FAILED. The redirects now target `.log` files.

### The venue incidents of the re-measurement window (none are product defects)

- **the envoy edge answered 404 on everything for ~2 h.** The envoy-gateway
  CP was SIGTERM'd at 13:18 (the same window as the GPU outage); its
  replacement pod ran half-wedged — the reconciler logged "reconciled
  gateways successfully" while its gRPC servers refused connections on
  18000/9443 from inside the cluster, so no xDS ever reached the proxy,
  which served `route_not_found` for every host. Remediation: restart the
  CP + the proxy deployment; the fresh proxy dialed the healthy CP and
  received full config (verified via the admin 19000 `config_dump`:
  listeners active, clusters active). The campaign never exercises the edge
  (the probes go direct to the backend), which is why the outage stayed
  invisible for two hours — the live-validation set is the only edge check.
- **the edge hostname on this venue is `genieai-forge.local`**, not the
  `genieai.local` the live-validation doc names (that is the LAPTOP
  overlay's). Curl through the edge must carry the hostname in the URL (SNI)
  AND the Host header: `curl -sk --resolve genieai-forge.local:4443:127.0.0.1
  https://genieai-forge.local:4443/...`.
- **the harness rotation moved to the deployment level.** Patching the HR
  for the deep-agents tag triggered a re-render and the source chart at
  `3f47d8d8` failed its post-render with the duplicate-`extraArgs` error §4
  already documents (the venue's values carry `observability.logs.extraArgs`
  for the mmap remedy, which arms both template blocks). The HR is suspended;
  the rotation mutates the Deployment directly and holds because the failing
  controller never writes deployments. When chart 0.2.200 lands and the HR
  reconciles, the overlay owns the tags again.

## 5b. The web_search tool (deployed for the venue's testing)

The agent tier SHIPS the web-search source; the venue lacked four deployment
pieces, deployed as campaign objects (deleted at cleanup, the mock-scheduler
pattern): a **SearxNG** Deployment + Service (settings from the repo's
`configs/agent/searxng-settings.yml` — json format on; the pods' internet
egress confirmed live: 29 results), the **pii-service** Deployment + Service
(1 worker; the fail-closed egress rule — the query passes
`POST /v1/pii/scan` and only the redacted text reaches the meta-search, two
live scans logged on the first web answer), the **catalog entry**
(`web_search`, source `web`, `egress: open_web` — the loader refuses an
undeclared tool, and a source without the PII declaration cannot carry an
open-web entry), and the **egress rows** on the agent-service NetworkPolicy
(to pii:8000, to searxng:8080). Wiring: `AGENT_WEB_SEARCH_ENABLED=1`,
`PII_SERVICE_URL`, `AGENT_SEARXNG_URL`. Verified live end-to-end: a web
question answers from the public web (63 s, 12 frames) with the PII pass on
the logs.

**The durable path is a chart slice, deliberately NOT built tonight**: the
chart's agent tier ships the catalog without the web_search entry and no
searxng/pii deployments or egress rows, so a venue restore removes the tool.
Follow-up: the catalog entry + assets copy, the web-search deployment tier,
the egress rows — with the agent-tier knobs issue draft.

## 6. The cleanup contract

1. revert the HelmRelease patch (backup: `/tmp/hr-genieai-backup.yaml`)
2. `flux resume` the two Kustomizations (`overlay-jrevillard-forge-dev`,
   `clusters-jrevillard-forge`) + the HelmRelease
3. delete the `genie-ai-prd` GitRepository source
4. delete the campaign's own namespace objects (the mock-scheduler, the
   pause secret, and the observability tier if it was enabled)
5. verify: the HelmRelease Ready on the overlay's chart + images, every pod
   back to the overlay state, and `kubectl -n genieai get deploy` free of
   the campaign's images
6. the deploy-repo overlay bump (0.2.199) stays parked until the
   operator's GO
