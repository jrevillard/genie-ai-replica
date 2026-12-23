# ADR agentic-017: Data ownership, autonomy and scaling of the agentic tier

- **Status**: Proposed (2026-12-07 — drafted from the operator-commissioned architecture
  audit: a five-lens panel, an 84-agent decision-stress workflow and a 133-agent
  legacy-capability-parity inventory, all code-anchored on the prd tip; then passed
  through adversarial and KISS review lenses, all findings integrated. The operator
  arbitrated the four contested decisions. Accepted at merge — and **not enforced
  until the implementation slices land**: like every ADR in this series, acceptance is
  a decision record, not a runtime fact)
- **Date**: 2026-12-07
- **Decision owners**: GENIE.AI engineering (the operator's delegation; the operator set
  the acceptance bar himself: hexagonal autonomy per microservice, KISS/LEAN,
  government-grade scalability, no compromise on soundness)
- **Binds**: ADR agentic-006 (pause as a run outcome — **D3 amends Decision 4's
  single-use enforcer, Decision 5's resume payload, and §7's pause residency; the
  pipeline/step/budget decisions stand**), agentic-007 (AD-12 events-as-transport —
  **amended by D2 and D6; the §"AD-12 amendment" section below is the record**;
  Decision 6's crash posture and the Decision 3 ownership table's pause/continuation
  and tool-call-audit rows are amended by D2/D3/D4/D8), agentic-009 (autonomy
  ratchets — credited, extended by §Ratchets), agentic-011 (one owner per store —
  enforced at last, with the credential D2 grants and the store provisioning the
  deployment owns), agentic-015 (pause data ownership — **Decision 1's auth-claims
  wording is amended by D3** (single-use and minted-lifetime move; doc-ownership and
  session authentication stand) and **Decision 2's comparison wording is amended by
  D1** (the bare `sub` becomes the `iss#sub` composite the BFF stores, which the
  revision's own text names as the trap); Decision 3's client-door and strip
  contracts stand), agentic-016 (the grounding judge's annotation — unaffected)
- **Stories**: none yet — the implementation order below slices into filed issues at
  dispatch time

## Context

The operator suspected the agentic tier violates microservice data-ownership. The audit
confirmed it — and located the violation precisely. Inside `components/agent-service`
the architecture is genuinely hexagonal: ports and adapters, no storage client in the
core, ADR agentic-009's ratchets hold, and the concept-card read goes through
okf-server's fence. **At the service boundary the tier is not autonomous**:

1. **The agent is a second reader of the shared database under root.** It reads
   dataprep's `<GRAPH>_SOURCE` chunk collections and okf-server's `okf_concepts_meta`
   with `ARANGO_USERNAME` defaulting to `root` (compose and chart alike), and it
   **creates `<GRAPH>_BM25_VIEW` schema objects** in stores it does not own — the same
   lazy creation the retriever performs, so two services race to create one schema
   object (a write by a non-owner, twice). And the retriever itself reads
   `okf_concepts_meta` raw — the only-reader violation is not the agent's alone (D12
   covers both consumers).
2. **The authorization for the corpus read is a request-body assertion.** The BFF
   assembles `CallerContext {user_id, authorized_graph_names, authorized_repos}` and
   the agent enforces it "by construction" — but the set itself arrives from the
   caller. `/v1/runs` carries no authentication. The concept-metadata path re-checks
   against okf-server with the user bearer; the chunk-content path checks nothing but
   the body. One service, two enforcement strengths.
3. **The BFF is not autonomous either.** It stores and gates the agent's artifacts:
   the signed pause continuation lives in the BFF's `queries` doc, the BFF reads six
   of the pause block's seven fields, re-implements the expiry rule in AQL with a
   different clock and an inclusive boundary (the agent's is exclusive, on the pod
   clock), and owns the single-use fact. The run `outcome` has two writers (the
   agent's terminal event and the BFF's teardown `persistRunOutcome('cancelled')`).
   The translation leg's spend is **persisted nowhere today** — logged only. The
   tool-call audit ADR agentic-007 §5 decided was **never built** — the write-side
   trail of the very call the single-use gate protects does not exist anywhere.
4. **The lane is a per-pod bound documented as a global one, and the chart forbids
   replicas > 1 to hide it** (a hard render fail naming the doubling). Multi-replica
   is impossible by construction.
5. **The dense retrieval leg is a brute-force exact cosine scan** (`use_approx_search`
   hard-coded false in the agent; the legacy knob `RETRIEVER_ARANGO_USE_APPROX_SEARCH`
   ships `false` everywhere) — dataprep's vector index is never consulted on the query
   path. This is the tier's real scaling wall; it is named here and owned by a
   separate dataprep/retriever decision (§What this does NOT settle).

Two live defects make part of this urgent rather than architectural (they are filed
and sliced in §Implementation order): the signed continuation and raw pending tool
arguments are returned by two unauthenticated-ownership GET routes
(`GET /api/chat/messages/:messageId/query`, `GET /api/queries/:queryId`), and the
pause single-use decision is recorded **before** the resume is validated — an
agent-side refusal after the SSE 200 leaves the pause decided-consumed with a failed
resume, never decidable again (the revert cannot fire: the response is already 200).

The operator also ruled **nothing is in production**: there is no migration problem,
only an implementation order. No compatibility windows, no dual-read periods, no
backfills of live data; venue/dev data is disposable and a redeploy rebuilds it.

The audit's parity workflow added a finding that reframed an earlier assumption: the
agent **does** have a rerank stage and its knobs already exist **under the legacy
names** (`env_config.py` reads `RETRIEVER_ARANGO_K`, `RERANKING_STRATEGY`, … under the
contract "same name, same default"). The gap is **deployment wiring**, not missing
code — and two shipped defaults already diverge (`RETRIEVER_ARANGO_K` 20 deployed vs 4
in the agent = five times fewer candidates; score threshold 0.2 vs 0.1). The parity
contract below closes this class permanently.

## Principles (the acceptance bar for every decision below)

- **P1 — One owner per datum.** A single writer, a single schema definer, a single
  lifecycle owner. Another service may hold a **verbatim read model** of a datum, never
  write into it, and never parse its internals beyond the agreed projection.
- **P2 — Authorization is decided at the point of use**, by the service that owns the
  resource, on a credential the caller cannot forge, at the moment of the read.
  Transported decisions are hints; the enforcing service re-derives or refuses.
- **P3 — One config surface per behavior.** Never copy a knob into two places. A
  capability is either consumed via the service that owns it, native with one knob,
  or waived with a written reason (the parity manifest, §Ratchets).
- **P4 — Scaling is a first-class requirement.** Multi-replica safe by construction;
  no shared-filesystem coordination in the replica path; the admission bound is global
  or honestly labelled; every hot-path dependency scales horizontally.
- **P5 — Bimodal corpus authorization.** When OKF is enabled, per-user scope comes
  from okf-server (the authority) and is fail-closed on outage. When it is not, there
  are no per-user data rights: the corpus is deployment-scoped, and the deployment's
  declared graph set is the authorization. The ADR never pretends a legacy deployment
  has per-user rights.

## Decisions

**D1 — Ingress identity: the caller's own bearer, validated.** `POST /v1/runs` (and
the resume leg) require `Authorization: Bearer <caller's token>` and validate it with
the fleet's JWKS pattern (signature, issuer and expiry, fail-closed on unset config).
*Revised 2026-12-08 (ADR agentic-018 T12, the operator's rulings): the audience D1 named is not
validated — no service of the stack checks it — and the refusal below is replaced: the run body
carries no identity, so there is nothing to compare.* The refusal as filed: the asserted
`context.user_id` must equal the token's identity — compared as
the **`iss#sub` composite** the BFF stores (`keycloak-auth-service.js:813`), never the
bare `sub` (the comparison that would refuse every run). This amends ADR-015 revised
Decision 2's comparison wording, which names the bare `sub`. This is follow-up
#2369's identity half, re-based on ADR-015's revised Decision 2. MR !1289's
closed-unmerged service-token implementation remains the reference if the credential
model is ever reopened.

**D2 — The agent owns a run store.** The agent-service gets its own database and its
own Arango credential, provisioned by the deployment the way every other store here
is: **the `templates/migrate/` hook-Job tier** (the same pattern the BFF's versioned
collection migrations use — `Dockerfile.migrations` + `run-migrations.js` with the
`schema_migrations` tracker), extended to databases and users; on compose, the
one-shot init-container pattern (`kong-migrations`, `postgres-init`). Migrations are
versioned and idempotent; the agent **fails fast on a missing store and never creates
schema itself** (the `agentMemories` runtime-ensure under root is the anti-pattern
this forbids). The credential lands in **two steps**: the provisioning slice grants
write on the agent's collections **plus the corpus reads the current path still
performs** (the direct `<GRAPH>_SOURCE` / `okf_concepts_meta` reads survive until
slice 11 by design — named honestly: that interim grant reads the corpus-wide
content, one credential cannot be per-caller); slice 11 revokes them, and D19's
chart check tightens from "not root" to "no foreign grants" at the same slice. The store holds, per run: the
run record (run id, execution versions, outcome, finished_at), the bounded run-event
log, the usage ledger, the pause state (D3), and the tool-call audit (D4). This
**amends AD-12** — the §"AD-12 amendment" section below is the record. The amendment
is bounded — no checkpoint system, no session store, no cross-run query surface; the
store exists so a run is attributable, auditable, replay-detectable and survivable
across replicas, not so the core becomes stateful in the ADR agentic-006 sense.
Capacity is an operator call: same ArangoDB instance with a dedicated database, or a
separate instance — both satisfy the ownership rule; the unbounded event log is
forbidden either way (retention + caps are part of D6).

**D3 — Pause state moves to the agent.** The continuation is stored **in the agent's
run store, keyed by `pause_id`** (minted `uuid4().hex` — 122 bits, never exposed
cross-user); `pause_requested` carries `pause_id` + the display-safe fields only (the
blob no longer rides the event); the resume call takes `{pause_id, decisions}`.
Single-use is enforced **by the agent, atomically, in its own store** (a conditional
consume keyed by the mint nonce); expiry is evaluated once, by the agent, on one
clock. **The store record's user binding is minted from the validated bearer's
`iss#sub` composite (D1), and `refuses_user` compares the caller's validated
composite against it — never the body's asserted `user_id`** (D1's trap, reborn at
mint time, closed here). The BFF keeps the only client door (the decision endpoint,
session-authenticated, doc-ownership 404s) and the display projection — it stops
gating state it does not own, and `recordAgentPauseDecision`'s AQL gate and the
`minted_at`/`lifetime_s` re-derivation are deleted. This amends ADR-015 **Decision 1's**
auth-claims wording (single-use and minted-lifetime move to the agent; doc-ownership
and session authentication stand) and ADR-006 **Decision 4** (the single-use
enforcer), **Decision 5** (the resume payload becomes `{pause_id, decisions}`) and
**§7** (a pause lives in the agent's store, not on the per-turn `queries` record).
ADR-015 Decision 3's client-door and strip contracts stand.

**D3b — The commit-before-validate fix is its own slice, independent of the store.**
Verified: `recordAgentPauseDecision` commits `decided: true` before the run starts,
and `revertAgentPauseDecision` cannot see a post-SSE-200 refusal — an agent-side
refusal leaves the pause decided-consumed with a failed resume, never decidable again.
The fix needs no store: the agent validates the resume **before** the stream opens (a
pre-stream refusal is a 4xx the BFF maps to `revertAgentPauseDecision`), and the
streaming path emits a distinguishable refusal event the BFF's revert consumes. It
ships as implementation-order slice 1b, alongside the leak-route fix, not behind the
store slices.

**D4 — The tool-call audit is built, owned by the agent, per call.** One audit record
per dispatched tool call (call id, tool, outcome, duration, bytes, idempotency key,
receipt), persisted in the run store. It is **functional, not telemetry**: it is the
exactly-once evidence for an approved write, the replay detector, and the dispute
record. Arguments are stored in their canonical dispatch form (the form the
idempotency key derives from) — not raw model output. Retention follows the event
log's policy (D6), extended to audit records. ADR agentic-007 §5's BFF-side assignment
is superseded by this record.

**D5 — One writer per agent datum; the BFF holds a verbatim read model.** The usage
ledger has one writer (the agent — the audit found it already has exactly one, so this
codifies the existing truth); the **translation leg's spend, persisted nowhere today,
becomes its own BFF-owned `translation_usage` datum**. The `outcome` has one author
(the agent); the BFF's disconnect/cancel marking writes a **BFF-owned field**
(`relay_outcome: "interrupted"`) **in the BFF's own `queries` metadata — never inside
the `agent_run` read-model block**. The existing `agent_run.finished_at` is
classified the same way — a relay fact (the terminal-arrival timestamp), moved beside
`relay_outcome` out of the block; the run's own completion time lives in the agent's
store record. The error-path usage record is persisted (today
both BFF consumers drop it — failed-run cost is currently unowned). The
`queries.metadata.agent_run` block stays as the **read model** the BFF assembles
verbatim from the seam events; the BFF never authors agent facts into it.

**D6 — The run-event log is bounded and owned.** The agent persists a bounded event
log per run (kinds, not payload dumps — the same display-safe discipline the frames
follow), with retention and size caps, so a lost relay or a restart leaves a trace and
the store stays affordable on the capacity the operator chose for D2.

**D7 — The admission lane becomes a database-backed global bound.** The flock-over-
`/tmp` pool is replaced by a slot pool in the agent's store, claimed by conditional
write. The claim carries a **heartbeat the run loop renews** (the topic-link
heartbeat pair); **renewal is itself a conditional write keyed on the claim's owner
token (replica id + claim nonce) — a renewal that matches nothing means the lease was
lost, and the run aborts (or re-enters admission), never continuing on a stolen
slot**; **reclaim is lazy at claim time** — a lease past its freshness window is
claimable by conditional write; there is no reaper. Slot release happens at run end.
The 429 semantics become global and honest again; the chart's `replicas != 1`
hard-fail is removed and replaced by sizing guidance (`replicas × per-replica
fairness` on top of the global bound). One DB round-trip per admission plus a
periodic renewal is the cost; the failure mode is consistent (the store being down
already disables the agent). Residual accepted and named: a compromised container
holding the store credential can claim and hold every slot — a global DoS a per-pod
pool did not have — bounded by the operator's slot count and subsumed by the fact
that a store-writable attacker already owns the agent's data.

**D8 — Multi-replica is a supported posture.** With D7 (global bound), D2/D3 (shared
store: a resume can land on any replica), D4 and D5 (attribution survives replicas),
the chart gate is lifted and multi-replica becomes a normal deployment shape for
government scaling. The seam stays unchanged: any replica can serve any run id.

**D9 — Scope derivation moves to the point of use, bimodally.** At run start the
agent resolves the caller's corpus scope itself: **OKF mode** — one call to okf-server's
authz resolver with the caller's bearer (single-flight deduped; **fail-closed** on
outage: no scope, no run — the synthesized-legacy fail-open is deleted);
**legacy mode** — the deployment-declared graph set (`AGENT_AUTHORIZED_GRAPHS`, the
probe's existing knob promoted to the mode's authority), because a legacy deployment
has no per-user data rights to derive (P5). The body's `authorized_graph_names` /
`authorized_repos` are renamed **`requested_*`** and become a narrowing ceiling: the
agent intersects its derived set with the requested set and refuses an empty
intersection.
*Revised 2026-12-11 (#2407, the global review's CRITICAL):* the OKF-mode derived set
carries the DEPLOYMENT-SCOPED half alongside the authority's per-user answer — the
declared corpus (`AGENT_AUTHORIZED_GRAPHS`), whose graphs carry no per-user rights
(P5). Without it, a deployment with the pillar deployed whose request names the
deployment's own graph — the shipped default, the retrieval posture is `legacy` on
both surfaces — got an empty intersection and every run was refused, while a `hybrid`
posture silently lost the deployment's corpus. The request's ceiling still decides
what the run may search, so the per-user half stays exactly what the authority
answered. A request that names NO corpus — the shape an unreadable deployment posture
produces, unless the client's last-known-good copy still carries the deployment's own
mode (D15's revision: the mode's own scope applies again — a `legacy` or `hybrid`
deployment names its legacy corpus, an `okf_only` one names nothing) — is refused
(D9's empty intersection, D15's fail-closed), never answered from a corpus nobody
named. **The single-flight key is the scope-equivalence derivation — (parsed
scope set, superadmin posture) taken from the VALIDATED bearer's claims — never `sub`
alone (a role revocation would ride a stale entry) and never the raw bearer
(unbounded memory); TTL ≤ the resolver's `SERVING_TTL_MS` — the
`retrieval-config-client.js` pattern, whose cache key already proves the shape safe.**
The BFF keeps its own derivation for the legacy chatqna carrier; one
authority (okf-server), two consumers. The okf-server QPS under N concurrent runs is
measured on the venue before the fleet default flips to engaged-per-run. **The probe
leg**: unchanged in legacy mode (its knob IS the mode's authority). In OKF mode the
probe requires `AGENT_PROBE_BEARER` to carry a scoped user token; an empty bearer
refuses the probe, named in its output — never a silent kill.

**D10 — The per-repo content fence ships on the interim path.** Until D11 lands, the
agent's chunk query gains the owner's fence as a query-side predicate (restricted or
unpublished repo → excluded), so the corpus content honors the same rule the metadata
card path already enforces. This is the interim enforcement that makes D1's ingress
+ D9's derivation sufficient on the current read path; it is deleted by D11, not
kept.

**D11 — Corpus reads move behind a service.** The agent loses its Arango corpus
credential and its retrieval adapter's direct-collection path: `search_knowledge`
dispatches to the retriever service (which owns corpus reads and their config
surface), and the `<GRAPH>_BM25_VIEW` lazy creation is deleted from the agent with
it. This is the largest slice and lands last. One design detail is fixed here: the
**preserved contract** is not only the prefixed-text/raw-text instruction rule — the
result shape travels with it (dense rows' field set, the embedding field round-trip,
`file_id` enrichment, the `chunk_labels` projection), and its home is **D12's endpoint
response definition**: the shape the endpoint returns is the shape both lanes consume.
The embedding question (the endpoint accepts the caller's computed embedding or
re-embeds) is the implementation slice's.

**D12 — `okf_concepts_meta` is read through okf-server, by both consumers.** The
CAP-1 identity join moves off raw AQL onto a batched okf-server endpoint. **Two
consumers, not one**: the agent's join (deleted) AND the retriever's CAP-1 join
(`genieai_retriever_arangodb.py` — which today reads the collection raw and would
keep doing so after D11, relocating the violation to the hot path both lanes share).
**Ownership (operator, 2026-12-07): the endpoint's creation and the retriever's
migration are David's track, built on `main`** — okf-server grows the API there
first, the retriever follows onto it, and the agentic slice consumes the endpoint
once that work reaches this branch. Until then the agent-side deletion waits (the
raw reads stay the interim enforcement's business, D10's fence covers the content
rule).
The endpoint does not exist today (the only cross-identity surface okf-server serves
is the per-concept CAP-1 restore inside a repo context,
`repository-controller.js:1352`) — but the join logic it needs is that controller's
own; the batch route exposes it across repos behind the usual fence. **It is THE
single identity-resolution surface**: it accepts 1..N pairs (N = 1 is the degenerate
case, never a reason for a second endpoint), and okf-server's internal CAP-1 restore
reuses the same controller logic directly — one implementation, two entry points, no
duplication. The per-repo concept-card read stays the CARD surface (a different
contract: full card vs identity rows) and is not merged into it. **The fence is
per row, not per request**: every returned row passes the `resolveConceptRepo` gate
stack (the authz verdict, the 6-1c restricted fence, the serving/publication gate) —
a repo the caller cannot read contributes no rows and no distinguishable signal
(authenticating without filtering would make the route a scope-bypass oracle over
restricted repos' concept identities). **Two credential classes, both stated**: the
agent's join calls with the caller's user bearer (rows filtered to that caller's
readable set, per D9); the retriever lane authenticates with a **deployment service
credential** scoped to the whole serving set, never issuable to a user. The route is
batch-capped and pagination-clamped like the concept-tree index. The endpoint's
response is also the result-shape home D11 names. Until the endpoint lands, the
only-reader claim in this ADR is scoped to the agent tier; after it, to nobody —
okf-server is the only reader of its control plane.

**D13 — `<GRAPH>_BM25_VIEW` has one creator: dataprep, at ingest.** The view is
created when the collection is created, by the schema owner. The retriever's lazy
creation degrades to fail-soft (dense-only) if the view is missing during the
transition; the agent's is deleted with D11. **Ordering rule: D13 lands BEFORE the
least-privilege credential (D2's user) — with a non-root user, the lazy-create failure
silently degrades the BM25 channel (dense-only answers, at best a
`degraded_availability` outcome): a recall drop the venue reads as a quality
regression, not an error.**

**D14 — Memory's own database lands with its first activation.** `agentMemories`
leaves the shared `genie-ai` database (ADR agentic-011's "a store of its own" made
physical) — **when the first deployment enables memory**. Until then the feature is
dark (zero deployments use it) and ADR-011's record is the sufficient state; this ADR
names the trigger instead of spending a slice on a dead feature. The credential
half (D2's least-privilege user) already removes the root-over-shared-DB exposure in
the meantime.

**D15 — The okf_only fail-open is deleted.** On posture-resolver failure in OKF
mode, the agent's derived set is **empty** (fail-closed), never the legacy graph.
*Revised 2026-12-11 (#2407):* the refusal is the scope the run RECEIVES (empty), not
only the derived set: the deployment-scoped half is admitted only by a request that
names it, and a request that names no corpus is refused — so the deployment's graphs,
and the legacy corpus with them, never reach a run whose posture could not be read. The
misleading log name `caller_context_failed_fail_closed` is renamed to describe what
actually happened. The legacy-carrier fail-open is a pre-existing behavior recorded
as a known issue with the same remedy, decided on the deployment-mode work, not
bundled here.
*Revised 2026-12-13 (#2544):* the refusal now covers the resolver's own outage
synthesis — the LOCAL default the client falls back to when the deployment's posture
cannot be read and no last-known-good copy survives. That posture's mode is the
CLIENT's, not the deployment's, so it names no corpus. The last-known-good copy is
the one exception: it carries the mode the deployment published at its last
successful upstream read (trusted for the client's bounded horizon), so the mode's own
scope applies again — a `legacy` or `hybrid` deployment names its legacy corpus, an
`okf_only` one names nothing — never a wider one. The bound is unchanged: the
exception re-permits only what the deployment published at its last
successful upstream read, and the agent's own intersection keeps the run
inside it. The refusal covers the OUTAGE synthesis (the upstream
unreachable, a garbled body). The 403 synthesis — the caller holds no okf
scope — stays a by-design default, because for such a caller the legacy
corpus IS the correct posture; the gap that leaves is recorded as #2682.
*Revised 2026-12-14 (#2682):* the `parked` synthesis (`OKF_ENABLED=0`)
stays a by-design READABLE default on the same terms: the deployment runs
no OKF tier at all, so its legacy corpus IS its corpus, and the legacy
answer names the deployment's real posture, not an unreadable one. Folding
`parked` — or the 403 synthesis — into the unreadable-posture set would
refuse every agent run on a parked deployment, and every scope-less
caller's run on a `hybrid` one; only the outage synthesis is refused on
the agent path. The two syntheses stay readable by design, pinned by the
retrieval-config and fan-out tests.

**D16 — The resumed segment links to its origin.** The resumed run's fresh `queries`
doc carries `resumed_from: <origin queryId>` (additive). The second doc is legitimate
(a new answer is a new turn); the defect was the missing link that made analytics
double-count silently.

**D17 — The two leaking GET routes are closed first, independently of everything
else.** `GET /api/chat/messages/:messageId/query` and `GET /api/queries/:queryId` gain
the ownership check and the `clientFacingMetadata`-equivalent strip. This is the one
slice that does not wait for the ADR's other decisions: a live credential leak ships
before it. The pinning tests are updated deliberately.

**D18 — The parity contract becomes a ratchet.** The versioned parity manifest lives
in `tests/config-validator`: one row per retrieval/rerank/generation-affecting
variable — name, default, consumers — plus the written waivers. **Gates (a) and (b)
run there as static reads**: any legacy-consumer variable forwarded in compose must
appear in the agent-service block; every default `env_config.py` parses equals the
manifest default. **Gate (c) is a chart-CI check** (the config-validator is
static-file-only and renders nothing) reading the same manifest against the agent
render the chart's CI already produces (the `chart:parity` job's render, with
the agent tier on): **every non-waived name
the agent's env surface reads, rendered from the same values keys** — never "every
name the OPEA templates render", which would force dead knobs. The deployment wiring
lands with it: the compose agent block and the chart agent template forward the knob
family under the same names, and the two divergent defaults align to the deployed
values (K → 20, score threshold → 0.2). The **waiver list** carries a written reason
per entry: `USE_APPROX_SEARCH` / `NUM_CENTROIDS` (dead fields in the agent's adapter
— forwarding them would green-wash the scaling wall named in §What this does NOT
settle), `LAMBDA_MULT`, `FETCH_K`, `DISTANCE_THRESHOLD`, `TRAVERSAL_*` (not read by
the agent's env surface). The `AGENT_TRANSLATION_*` (BFF-owned), `CHATQNA_TYPE`
(dies with the legacy lane), the secrets class, and the client-surface knobs
(`VUE_APP_*`, mobile) get manifest rows closing their classes.

**D19 — The architecture ratchets.** `tests/test_architecture.py` grows a check,
following R4's discipline (code identifiers, not prose): it fails when a
**non-adapter module reaches a foreign storage identifier from AQL or a driver call**
(`okf_concepts_meta`, `<GRAPH>_SOURCE`, `_BM25_VIEW`, `queries`), with the port's
`chunk_labels` projection field exempted (or renamed in the same slice); the chart
CI gains a check that the agent's Arango credential is not the root secret —
tightened to "no foreign grants" at implementation slice 11 (D2's two-step
credential). These pin the boundary after this ADR's slices land, the way ADR
agentic-009's ratchets pin the identifier discipline.

## §AD-12 amendment (the record ADR agentic-007 points at)

AD-12's sentence "the events are the transport and nothing persists in the core" is
amended by **D2** (the run's own record — run id, versions, outcome, usage, pause
state, audit — persists in the agent's store) and **D6** (the bounded run-event log).
What remains true: the events remain the **transport** to the client; there is no
checkpoint system, no session store, no cross-run query surface; the run filesystem
stays in-memory scratch. What changes: ADR agentic-007 **Decision 6**'s crash posture
("a run is lost if agent-service restarts mid-run; nothing is retried") is superseded
— the run record, its events and its spend survive a restart, and a replica can
resume what another started (D8); the **Decision 3 ownership table**'s "Pending pause
and continuation → BFF" and "Tool-call audit summary → BFF" rows are superseded by
D3/D4 (agent-owned). ADR agentic-007's other decisions (the closed vocabulary, the
additive envelope, the two-level budget, the seam ownership) stand.

## Implementation order

No production exists; this is build order for review granularity, not migration.

1. **D17** — the leak routes (live credential exposure; independent, BFF-only).
   **1b. D3's pre-stream refusal fix** (independent of the store: validation
   ordering + the distinguishable refusal event + the BFF revert mapping).
2. **This ADR merges.**
3. **D18's wiring slice** — compose + chart forwarding, defaults aligned, parity
   manifest + gates. Chart bump to the next version at implementation; overlay bumps
   stay deferred to the prd→main GO, as the pending set already is.
4. **D13** — BM25 view creation moves to dataprep init (before any credential
   change; the recall-regression trap).
5. **D2's provisioning + credential half** — the `migrate/`-tier hook Job (database,
   user, collections, versioned migrations), the dedicated least-privilege user with
   corpus reads still granted (chart + compose; chart bump).
6. **D7** — DB-backed lane with heartbeat renewal; **D8** — the replicas gate lifted
   in the same slice.
7. **D1, D9, D15** — identity, bimodal derivation, and the fail-closed posture: one
   derivation slice.
8. **D3** — pause move to the agent store, agent-enforced single-use; the pause E2E
   re-runs here.
9. **D4, D5, D6** — audit, single-writer usage/outcome, bounded event log (one store
   slice).
10. **D16, D10** — resumed linkage, interim content fence (small, independent).
11. **D11 + D12 (agent half)** — corpus behind the retriever, the agent's
    `okf_concepts_meta` join deleted and dispatched to David's batched endpoint
    (built on `main` — this slice consumes it once that work reaches this branch;
    the retriever's own migration is David's, not this slice's). Largest, last;
    deletes D10; revokes the corpus grants of slice 5 and tightens D19.
12. **The parked small fixes** (#2378, #2380, #2389) land after slice 11 — they touch
    the adapters this order reshapes; landing them earlier would be rework.
    **D14** rides with the first deployment that enables memory, whenever that is.

## Ratchets

- D18's parity manifest + its three gates (two in tests/config-validator, one in
  chart CI).
- D19's two architecture/chart checks.
- ADR agentic-009's existing identifier ratchets stay; the seam's closed vocabulary
  stays; `extra="forbid"` on the run body stays (with `requested_*` renaming).

## Alternatives rejected

| Alternative | Why rejected |
|---|---|
| Service credential on `/v1/runs` | ADR-015's revised Decision 2 stands (interactive leg, the user is present at both ends); !1289's closed implementation is the reference if reopened |
| The BFF keeps the pause single-use gate | gate on state it does not own; two clocks, two boundaries; the commit-before-validate defect is structural to the split |
| Porting the retrieval knobs as a new `AGENT_*` family | a second config surface for one behavior — the drift class #1588 reborn; the same-name contract already exists in `env_config.py` |
| Checkpoint/stateful core beyond D2/D6 | ADR agentic-006 rejected in-runtime checkpoints; the bounded run record satisfies ownership without reopening it |
| Fixing the exact-scan wall inside this ADR | it is a dataprep/retriever capability decision (approx search + vector index existence + a measured recall trade-off); bundled here it would ship unmeasured quality change |
| Giving `agentMemories` its own database now | a dark feature with zero deployments — the ADR names the trigger (first activation) instead of spending a slice |

## What this does NOT settle

The exact-scan scaling wall (named, owned as a dataprep/retriever follow-up with the
recall trade-off measured on the eval harness before any flip); `ingestion_log`'s two
writers (document-repository vs dataprep vs okf-server deletes — pre-existing, same
violation class, separate record); whether the audit's canonical-argument retention
needs a regulation-grade export (the retention policy knob is the slice's; export is
deferred); the okf-server authz QPS ceiling under fleet-scale concurrent runs
(measured on the venue before D9's per-run derivation becomes the fleet default);
`CHATQNA_TYPE` and the legacy lane's own lifecycle (dies with the lane, out of
scope).

## Consequences

- The agent-service becomes understandable, deployable and survivable without reading
  BFF code: its state is its own, on its own credential provisioned by the
  deployment's migration tier; its authorization is derived at the point of use on an
  unforgeable credential; its bounds are global and honest.
- The BFF returns to owning what a TURN is (conversation, messages, queries doc,
  display projections) and stops gating or amending what a RUN is.
- okf-server's authority is single (scopes + control plane reads, for both
  consumers) and fail-closed in OKF mode; legacy deployments keep their honest
  deployment-scoped posture.
- The retrieval strategy has one config surface governing both lanes, pinned by CI.
- Multi-replica becomes a supported, scalable posture for government deployments.
- The cost: the slices above — each independently shippable on this repo's reality
  (charts, overlays, the suspended-HR venue), each with its named blast radius. The
  largest single risk stays D11 (corpus behind a service), which is why it is last
  and why its preserved-contract constraint is stated now, with its shape home
  named.
