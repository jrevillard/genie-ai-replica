# Issue #2407 — The agent derives its own corpus scope, bimodally, and fails closed (ADR-017 D9+D15) — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The agent service derives the caller's corpus scope AT THE POINT OF USE (ADR-017 D9): OKF mode — one single-flight call to okf-server's authorization endpoint with the caller's bearer, fail-closed on outage; legacy mode — the deployment's declared graph set is the authority. The run body's authorization fields become `requested_*` — a narrowing ceiling the derived scope intersects (ADR-018 T12). The `okf_only` fail-open is deleted and its misleading log renamed (D15).

**Architecture:** A new CORE module `agent/scope.py` decides (the scope key, the narrowing, the refusals) and declares the `ScopeResolver` port; a new LEAF adapter `capabilities/adapters/okf_scope.py` reaches okf-server's `GET /api/okf/authz/graphs` with the caller's bearer, single-flight, TTL-bounded; the HOST (`assembly.py`, `app.py`) wires the mode and drives the derivation at the run ingress. The contract gains a `RequestedScope` (what the BODY carries) beside the untouched `CallerContext` (what the agent derives) — the executor, the memory scope filter and the search capability read the latter and do not change.

**Tech Stack:** Python 3.11 / FastAPI / httpx (through the existing transport seam) / pydantic; Node.js (the BFF's caller-context builder); pytest (agent-service) + Jest (BFF).

**Spec:** issue #2407 (the brief of 2026-12-08) + ADR `docs/adr/agentic-017-data-ownership-and-autonomy.md` D9/D15/P5 + ADR `docs/adr/agentic-018-agentic-platform-target.md` T12/R8.

## Global Constraints

- **English** for every shared artifact (code, comments, commits, MR text).
- **KISS/LEAN**: smallest change; no speculative abstractions. One port, one adapter, one decision module.
- **Identity is derived, never transported** (ADR-018 T12/#2502): the body's context carries NO identity — the agent derives `iss#sub` at its ingress and keeps it.
- **The body carries a REQUEST, not an authorization.** `requested_graph_names` / `requested_repos` / `requested_labels` — a narrowing ceiling. An empty request narrows NOTHING; a request naming a graph outside the derived scope narrows to an empty intersection and the run is REFUSED.
  - *Revised 2026-12-11 (the global review's correction, this MR's second commit):* once the OKF-mode scope carries the deployment's declared corpus (the review's CRITICAL fix), "an empty request narrows nothing" would hand an `okf_only` deployment the legacy corpus — so an empty request is REFUSED (`503 scope_unavailable` over a non-empty derived scope, `403 scope_refused` over an empty one): D9's empty intersection, D15's fail-closed. The plan's original line described the pre-correction shape and is kept for the record.
- **Fail-closed everywhere.** A posture/resolver failure yields an EMPTY derived set — never the legacy graphs. The deleted fail-open (the BFF's `caller_context_failed_fail_closed` fallback to the legacy corpus) is a planted violation.
- **Multi-replica safe** (ADR-017 D7/D8, #2406): the derived-scope cache is per-process and keyed, never per-subject state; no shared state between replicas.
- **Layer rules** (`tests/test_architecture.py`): `agent/scope.py` is CORE and is added to `PORTS` (a leaf adapter may import only the ports); `capabilities/adapters/okf_scope.py` is a LEAF adapter (it imports the port and `capabilities.contract` only); the HOST builds the adapter (`KNOWN_ADAPTER_IMPORTERS` already lists `assembly` and `app`).
- **A new env knob = compose + chart + the `env` template** (D18 discipline). This slice adds NO new knob: the legacy authority (`AGENT_AUTHORIZED_GRAPHS`, `AGENT_AUTHORIZED_REPOS`) and the probe's bearer (`AGENT_PROBE_BEARER`) already exist and are already forwarded. The scope cache's TTL is a CONSTANT (≤ the resolver's `SERVING_TTL_MS`), not a knob.
- **No deployment default changes** except where a legacy deployment would otherwise be silently emptied (compose's `AGENT_AUTHORIZED_GRAPHS` default).
- **Chart**: only if a chart file is touched — a version bump `0.2.N` → `0.2.N+1` (+ the `appVersion` mirror) and the overlay bump in the deploy repo. (This slice touches no chart file unless the QPS ceiling needs a deployment knob — it does not.)
- Tests mirror the module name; pytest timeout 60 s is configured. Python work in a venv (`uv venv .venv`).
- The MR body carries `Closes #2407`; target branch `feat/agentic-foundations/prd`; never push `main`/`release/*`; never merge.

## Review Focus

1. **The fail-open must be GONE, not renamed.** A planted violation (the BFF falling back to the legacy graphs on a posture failure) must be impossible to reintroduce unnoticed: the agent's own derived set is empty on a resolver failure, and the BFF's failure branch carries NO graph.
2. **The cache key must separate callers.** (tenant, parsed scopes, superadmin posture) — never `sub` alone, never the raw bearer. Two callers with the same subject under different issuers, or with different scopes, never share an entry.
3. **A joiner must never inherit another caller's 401.** The shared attempt ran with the initiator's bearer; a joiner that sees a 401 runs its OWN attempt, outside the cache (the BFF client's rule).
4. **The request must never widen.** The final context's authorized set ⊆ the derived set; a repo row naming a graph outside the set is dropped; the contract's own invariant (`authorized_repos` may not name a graph outside `authorized_graph_names`) holds on the DERIVED context.
5. **The mode must be honest.** Legacy mode makes NO okf-server call; OKF mode makes exactly one per (scope key, TTL window) — single-flight.
6. **The refusals must be typed and pre-stream**: 503 for an unavailable resolver, 403 for a refused scope — both before the stream opens, both releasing the admission claim exactly once.

---

### Task 1: The contract's request type + the core scope module

**Files:**
- Modify: `components/agent-service/capabilities/contract.py` (add `RequestedScope`)
- Create: `components/agent-service/agent/scope.py` (the decision + the port)
- Modify: `components/agent-service/tests/test_architecture.py` (add `agent.scope` to `PORTS`)
- Create: `components/agent-service/tests/test_agent_scope.py`

**Interfaces (for Tasks 2–5):**
- `contract.RequestedScope(requested_graph_names=(), requested_repos=(), requested_labels=())`
- `scope.ScopeKey(tenant: str, scopes: frozenset[str], superadmin: bool)`
- `scope.scope_key_from_claims(claims: dict, *, tenant: str) -> ScopeKey`
- `scope.DerivedScope(graph_names: tuple[str, ...], repos: tuple[AuthorizedRepo, ...])`
- `scope.ScopeResolver` (Protocol): `async def resolve(self, key: ScopeKey, bearer: str | None) -> DerivedScope`
- `scope.ScopeUnavailable(Exception)` / `scope.ScopeRefused(Exception)`
- `scope.narrow_to_requested(derived: DerivedScope, requested: RequestedScope) -> DerivedScope`
- `scope.DeclaredScope` — the legacy mode's authority, read from the deployment's declared graph set.

- [ ] **Step 1: Write the failing tests** (`tests/test_agent_scope.py`): the key derivation (three scope sources + the superadmin posture + the tenant), the narrowing (an empty request = refused once the declared corpus rides along — see the revision note above; a disjoint request = refused; a partial request narrows), the legacy authority's parsing.

- [ ] **Step 2: Implement `agent/scope.py`** and the `RequestedScope` model.

- [ ] **Step 3: Run the suite** (`cd components/agent-service && python -m pytest tests/test_agent_scope.py tests/test_architecture.py -q`).

---

### Task 2: The okf-server scope adapter (the leaf)

**Files:**
- Create: `components/agent-service/capabilities/adapters/okf_scope.py`
- Create: `components/agent-service/tests/test_adapters_okf_scope.py`

- [ ] **Step 1: Tests** — the 200 shape, the 403 (no read scope), the 401 (the two validators disagree), the 5xx/garbled body, the single-flight (N concurrent callers → ONE upstream call), the TTL window, the 401-joiner rule, the key separation.

- [ ] **Step 2: Implement the adapter** (the transport seam: `capabilities/adapters/http.py`).

---

### Task 3: The ingress derives the scope (the host + the orchestrator)

**Files:**
- Modify: `components/agent-service/assembly.py` (build the resolver; the mode)
- Modify: `components/agent-service/agent/orchestrator.py` (carry the resolver; `resolve_scope`)
- Modify: `components/agent-service/app.py` (the ingress: derive, narrow, refuse; the body's context type)
- Modify: `components/agent-service/auth.py` (the tenant, read from the validated claims)
- Modify: `components/agent-service/tests/test_app_runs_user_auth.py` + a new `tests/test_app_runs_scope.py`

- [ ] **Step 1: Tests** — the 401/503/403 answers; the derived context reaches the executor; the requested ceiling narrows; the legacy mode makes no okf-server call.

- [ ] **Step 2: Implement.**

---

### Task 4: The BFF's request + the deleted fail-open

**Files:**
- Modify: `components/gov-chat-backend/services/query-service.js` (`buildAgentCallerContext` → the requested_* shape; the null posture carries NO graph)
- Modify: `components/gov-chat-backend/services/agent-json-result.js` + `agent-frame-writer.js` (the fail-open branch; the log rename)
- Modify: the BFF's tests

- [ ] **Step 1: Tests** (Jest) — the requested_* body; a posture failure carries no graph; the log's new name.

- [ ] **Step 2: Implement.**

---

### Task 5: The probe leg + the benchmark's config-C leg

**Files:**
- Modify: `components/agent-service/measurement/probe.py` (the legacy leg unchanged; the OKF leg derives from `AGENT_PROBE_BEARER`, an empty bearer is a named refusal)
- Modify: `tests/rag-benchmarks/protocol/drivers.py` (the config-C run body → the requested_* names)
- Modify: the affected tests

- [ ] **Step 1: Tests.** — [ ] **Step 2: Implement.**

---

### Task 6: The measurement + the records

**Files:**
- Record the measured QPS, the ceiling and its SLO ON THE ISSUE (#2407).
- `CHANGELOG.md` — one entry under `[Unreleased]`.

- [ ] **Step 1: Measure** okf-server's authorization QPS under N concurrent callers on the venue; distinguish same-key (deduped) from distinct-key concurrency; state the per-replica figure.
- [ ] **Step 2: Write the ceiling + SLO** on the issue, with the measurement's method and the venue's identity.
