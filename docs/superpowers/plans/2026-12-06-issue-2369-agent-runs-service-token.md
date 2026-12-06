# #2369 — agent-service /v1/runs service-token authentication — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans (native —
> autonomous seat, no human review loop available). Steps use checkbox (`- [ ]`) syntax.

**Goal:** `POST /v1/runs` on the agent service refuses unauthenticated callers (fail-closed)
and the BFF authenticates the leg with its own Keycloak service identity (ADR agentic-015
Decision 2).

**Architecture:** Mirror the proven service-token pattern — a dedicated confidential Keycloak
client (`backend-agent-client`), client_credentials minting on the BFF (the shared
`createClientCredentialsMinter`), JWKS validation on the agent service (the chatqna
validator's shape, on pyjwt — already a dependency). The credential rides compose, the env
template and the chart exactly like the existing KC service clients. No new auth framework,
no token-stack refactor, no flag.

**Tech Stack:** FastAPI + pyjwt 2.15.1 + cryptography (agent-service); Node + shared-lib
`client-credentials.js` minter (BFF); kcc realm import (deployment).

**Spec:**
- Issue `#2369` (scope sketch + operator acceptance conditions a/b)
- ADR `docs/adr/agentic-015-pause-data-ownership.md` (ownership, the one door, token audience)
- Pattern sources: `components/okf-server/services/service-token.js`,
  `genie-ai-overlay/chatqna/keycloak_token_validator.py`,
  `genie-ai-overlay/dataprep/keycloak_service_account.py`

## Global Constraints

- BASE AND TARGET = `feat/agentic-foundations/prd`. Review base: `origin/feat/agentic-foundations/prd...HEAD`. NEVER the local ref `feat/agentic-foundations/prd` (stale). NEVER push to it or `main`. No rebase, ever (merge trains).
- All artifacts English. MR body carries `Closes #2369`.
- No external contract change: web/mobile clients keep the decision endpoint; no client change at all. Mobile twin: none.
- E2E never runs in CI (operator ruling) — tests stay unit + contract level.
- Fail-closed everywhere: agent refuses before body validation; unset credential = loud refusals, never a silent downgrade.
- `status::awaiting-operator` only for live blockers; findings → smallest fix / already handled / linked backlog issue.
- Chart bump MANDATORY (any `charts/**` touch): `Chart.yaml` version+appVersion `0.2.212` → `0.2.213` (single bump covers all chart edits of this MR).
- Names, fixed everywhere: client id **`backend-agent-client`**; env vars **`KC_AGENT_CLIENT_ID`** (default `backend-agent-client`), **`KC_AGENT_CLIENT_SECRET`**; operator Secret (chart) **`kc-agent-client-secret`**.

## Review Focus

1. **An unauthenticated caller must never reach body validation or the lane** — the auth
   dependency must refuse before the request body parses (401 beats 422 on a malformed
   body). Pinned by a test posting a token-less, invalid body expecting 401.
2. **A valid continuation must not become unusable (acceptance b)** — a continuation minted
   by the pre-change mint code (format unchanged by this diff) resumes over an
   authenticated leg; without the service token the SAME continuation gets a clean 401,
   never a hang. Pinned by two tests over one minted-and-signed fixture.
3. **The user's bearer must keep riding the run body** — the service token goes on the
   `Authorization` header only; `body.bearer` (tool-adapter egress) stays the USER token.
   Pinned by a test asserting the header value ≠ the body bearer.
4. **Keycloak outage must not read as a bad token** — JWKS unreachable with an empty cache
   answers 503 naming the IdP, not 401. Pinned by a fetch-failure test.
5. **An existing deployment without the new client must fail loudly, not silently** —
   unconfigured BFF logs one loud warning and proceeds (agent 401s per run); realm
   placeholder resolves via compose default / chart envSecrets row. Pinned by the
   unconfigured-minter test + the chart placeholder guard entries.

---

### Task 1: agent-service validator (`auth.py`) — TDD

**Files:**
- Create: `components/agent-service/auth.py`
- Test: `components/agent-service/tests/test_auth.py`

**Interfaces:**
- Produces: `require_service_token(request: fastapi.Request) -> None` (raises
  `ServiceUnauthorized` / `IdentityProviderUnavailable`); `_fetch_jwks()` (module-level,
  monkeypatchable); typed errors for app.py handlers.

- [x] **Step 1: Failing tests** — RSA keypair fixture (cryptography dep present), JWKS dict
  built from the public numbers, tokens signed with pyjwt (`kid: test-key`):

```python
# test_auth.py — cases: valid token passes (azp match); missing azp → 401-type;
# foreign azp → refuse; expired → refuse; foreign issuer → refuse; bad signature → refuse;
# missing token → ServiceUnauthorized; JWKS fetch failure w/ empty cache →
# IdentityProviderUnavailable; issuer set accepts internal host when KEYCLOAK_INTERNAL_URL differs.
```

- [x] **Step 2: Run, verify FAIL** (module missing)
- [x] **Step 3: Implement** `auth.py` — chatqna validator shape on pyjwt: env read lazily
  (`KEYCLOAK_URL` public/issuer-first, `KEYCLOAK_INTERNAL_URL` for JWKS fetch, `KC_REALM`
  default `genie`, `KC_AGENT_CLIENT_ID` default `backend-agent-client`); JWKS cache TTL 300 s
  + per-loop single-flight lock; `jwt.PyJWK.from_dict(...)`; `jwt.decode(..., algorithms=["RS256"],
  issuer=_expected_issuers(), options={"verify_aud": False})`; explicit `azp == expected`
  check after decode; `service-token missing/malformed` → `ServiceUnauthorized`; fetch
  failure with empty cache → `IdentityProviderUnavailable`.
- [x] **Step 4: Run, verify PASS.** `cd components/agent-service && python -m pytest tests/test_auth.py -v`
- [x] **Step 5: Commit** `feat(agent): service-token validator for /v1/runs ingress (#2369)`

### Task 2: wire the dependency on `/v1/runs` + app-level tests (incl. acceptance b)

**Files:**
- Modify: `components/agent-service/app.py` (route decorator + two exception handlers)
- Modify: `components/agent-service/tests/conftest.py` (`service_auth_bypass` fixture)
- Modify: app test files that POST `/v1/runs` (add the fixture)
- Test: `components/agent-service/tests/test_app_runs_service_auth.py`

- [x] **Step 1: Failing tests:** 401 beats 422 (no token + invalid body); 401 exact JSON
  error code `unauthorized` + `WWW-Authenticate: Bearer`; 503 `identity_provider_unavailable`;
  valid token reaches the run (runtime mocked, existing pattern); **acceptance b** — mint +
  sign a continuation via the shipped `pause.mint_continuation` + `continuation` signer
  (untouched by this diff = the pre-change format), POST `/v1/runs` with `resume` + valid
  service token → auth passes (stream starts / admission reached); SAME continuation
  without token → clean 401, body JSON, no hang.
- [x] **Step 2: Run, verify FAIL**
- [x] **Step 3: Implement:** `@app.post("/v1/runs", dependencies=[fastapi.Depends(require_service_token)])`;
  exception handlers render the house envelope `{"error": ..., "message": ...}` (401/503).
  FastAPI solves route dependencies BEFORE body params → refusal precedes validation.
  conftest fixture overrides the dependency (`app.dependency_overrides`) for the
  existing run tests; new test file uses the real dependency with monkeypatched JWKS.
- [x] **Step 4: Run full agent-service suite, verify PASS**
- [x] **Step 5: Commit** `feat(agent): POST /v1/runs refuses unauthenticated callers (#2369)`

### Task 3: BFF minter (`agent-service-token.js`) — TDD

**Files:**
- Create: `components/gov-chat-backend/services/agent-service-token.js`
- Test: `components/gov-chat-backend/__tests__/services/agent-service-token.test.js`
  (mirror `components/okf-server/__tests__/service-token.test.js` — read it first)

**Interfaces:**
- Consumes: shared `createClientCredentialsMinter` (`../shared-lib/client-credentials`,
  the Docker-resolved spelling per components/CLAUDE.md).
- Produces: `getAgentServiceToken() -> Promise<string|null>` (null when unconfigured,
  one-time loud warning), `isConfigured()`, `_resetForTesting()`. Endpoint precedence
  mirrors okf-server (#1636 mint-first-public): `KEYCLOAK_URL` → `KEYCLOAK_INTERNAL_URL`
  → `KEYCLOAK_PUBLIC_URL` → `http://keycloak:8080`.

- [x] Steps: failing tests (mints client_credentials form; caches with expiry buffer;
  failover order; unconfigured → null + warning once; `_resetForTesting`) → implement →
  pass → commit `feat(backend): service-token minter for the agent leg (#2369)`

### Task 4: attach the bearer at the two POST sites

**Files:**
- Modify: `components/gov-chat-backend/services/agent-frame-writer.js` (~line 367 POST)
- Modify: `components/gov-chat-backend/services/agent-json-result.js` (~line 232 POST)
- Test: the two components' existing agent-test files (add header assertions)

- [x] Steps: failing tests — the POST carries `Authorization: Bearer <service token>`
  while `runBody.bearer` stays the USER token (assert both, they differ); unconfigured →
  NO Authorization header, warning once → implement (await minter before axios.post;
  streaming shape untouched; no 401 retry — LEAN, the 30 s buffer prevents staleness)
  → pass (full backend suite) → commit `feat(backend): authenticate the BFF→agent run leg (#2369)`

### Task 5: realm client + compose wiring + env template

**Files:**
- Modify: `configs/keycloak/genie-realm.yaml` (client block after `dataprep-service-client`)
- Modify: `docker-compose.yaml` — `keycloak-config` env row `KC_AGENT_CLIENT_SECRET`;
  `backend` service env rows `KC_AGENT_CLIENT_ID` + `KC_AGENT_CLIENT_SECRET`;
  `agent-service` env rows `KEYCLOAK_URL`, `KEYCLOAK_INTERNAL_URL`, `KC_REALM`, `KC_AGENT_CLIENT_ID`
- Modify: `env` (template — documented entries after `KC_OKF_SERVER_CLIENT_SECRET`)

- [x] Realm block (mirror `dataprep-service-client`, no scope list needed):

```yaml
  # Service account for the BFF (gov-chat-backend) → agent-service /v1/runs leg
  # (ADR agentic-015, #2369): client_credentials grant; the agent service
  # validates the minted bearer (realm signature + azp) before admitting a run.
  - clientId: backend-agent-client
    enabled: true
    publicClient: false
    standardFlowEnabled: false
    directAccessGrantsEnabled: false
    implicitFlowEnabled: false
    serviceAccountsEnabled: true
    secret: $(env:KC_AGENT_CLIENT_SECRET)
```

- [x] Compose rows mirror the KC_DATAPREP/OKF pairs (empty-default secret; id default
  `backend-agent-client`). Agent-service row comments name the validator.
- [x] `env` template entries with generate hint + fail-closed note.
- [x] `docker compose config` syntax check. Commit `feat(deploy): provision the backend-agent-client service credential (#2369)`

### Task 6: chart wiring + version bump

**Files:**
- Modify: `charts/genieai-assets/files/genie-realm.yaml` (resync copy — CI parity gate)
- Modify: `charts/genieai-umbrella/values.yaml` (`clientSecrets.agentClient` + worked-mapping comment)
- Modify: `charts/genieai-umbrella/templates/data/keycloak-convergence-job.yaml` (`$known` list + comment block row)
- Modify: `charts/genieai-umbrella/templates/services/backend.yaml` (secretKeyRefEnv row,
  Secret `kc-agent-client-secret`, optional)
- Modify: `charts/genieai-umbrella/templates/services/agent-service.yaml` (env rows)
- Modify: `charts/genieai-umbrella/Chart.yaml` (version+appVersion `0.2.213`)

- [x] All six edits; overlay note: `genie-ai-deploy` overlays provision the Secret +
  `envSecrets` row + `clientSecrets.agentClient` — deployment-repo follow-up named in MR.
- [x] Gates: `helm dependency update charts/genieai-umbrella`; `helm lint --strict`;
  `rtk proxy helm template ... -n genieai` (namespace guard + otel api-versions +
  `--set data.keycloak.failOnPlaceholderSecrets=false` for the bare render); byte-compare
  NOT required (values-bearing change, not a pure refactor) — classify the drift manually.
- [x] Commit `chore(charts): wire the backend-agent-client credential (0.2.213)`

### Task 7: benchmark driver carries a service identity (acceptance a)

**Files:**
- Modify: `tests/rag-benchmarks/eval/keycloak.py` (add `fetch_client_credentials_token`)
- Modify: `tests/rag-benchmarks/protocol/drivers.py` (`UrllibRunStream._open` adds
  `Authorization` from a module-level cached `service_bearer()`; env: `EVAL_KC_URL` base,
  `EVAL_AGENT_CLIENT_ID` default `backend-agent-client`, `EVAL_AGENT_CLIENT_SECRET`)
- Test: `tests/rag-benchmarks/test_protocol_*` suite (fake seams untouched — the helper
  lives inside `UrllibRunStream`, signature unchanged)

- [x] Decision (documented in MR + issue): the driver carries a REAL service identity —
  client_credentials mint via the eval keycloak fetcher; unset secret = rows record the
  honest 401s with a loud stderr warning naming the env. No exemption.
- [x] Steps: failing test (header present when configured / absent when not; mint mocked)
  → implement → run protocol suite → commit `feat(eval): config-C driver authenticates to the agent seam (#2369)`

### Task 8: CHANGELOG + MR

- [x] `CHANGELOG.md` [Unreleased] → **Changed**: one entry, deployer-facing (provision
  `KC_AGENT_CLIENT_SECRET`; compose/chart; runs refused 401 without it).
- [x] Draft MR early (first coherent commit), push every correction; body: Closes #2369,
  legitimacy, acceptance a/b evidence, venue report, overlay follow-up.
