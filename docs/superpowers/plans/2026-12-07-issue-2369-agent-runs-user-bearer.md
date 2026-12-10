# Issue #2369 — the agent `/v1/runs` ingress authenticates as the CALLER'S USER (re-scoped) — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `POST /v1/runs` on the agent service refuses every caller that cannot present the CALLER'S OWN Keycloak user bearer. The run body carries no identity beyond that bearer (the operator's ruling of 2026-12-08).

**Architecture:** ADR agentic-015 Decision 2 (revised 2026-12-07) — the delegation pattern, not a service credential. The BFF already forwards the user's bearer on the run body (`agent-frame-writer.js:107`, `agent-json-result.js:158`); the ingress reads the SAME value — nothing new travels the wire. The agent service validates it with the Python fleet's existing JWKS shape (`genie-ai-overlay/chatqna/keycloak_token_validator.py`: issuer SET, cached keys, single-flight fetch, typed IdP outage) and adds the operator's new refusal: the asserted `context.user_id` must equal the token's subject.

**Tech Stack:** Python 3.11 / FastAPI (agent-service), `python-jose` or `pyjwt` (whatever the component already ships), Node/Jest (backend — NO CHANGE), Helm (chart), docker-compose.

**Spec:** the operator's re-scope note on #2369 (note 4411884213, 2026-12-07T06:14:04Z) + the revised ADR (`docs/adr/agentic-015-pause-data-ownership.md`, MR !1297 branch `docs/adr-015-user-delegation`).

## Global Constraints

- Base AND target: `feat/agentic-foundations/prd`. Never merge; never push `main`/`release/*`. No rebase — merge trains.
- Branch: `fix/issue-2369-agent-runs-user-bearer` (created from the target tip `a690432ec`).
- **NO new Keycloak client, NO secret, NO client_credentials wiring.** The `backend-agent-client` realm block, `KC_AGENT_CLIENT_SECRET`, the `kc-agent-client-secret` Secret, the `clientSecrets.agentClient` row, the convergence-Job/render-flag additions, the BFF `agent-service-token.js` minter and its header attachment at both POST sites, the driver's client_credentials identity, the Breaking changelog entry and the `docs/UPGRADE.md` section that document a mandatory secret — ALL DROPPED (they were on the closed !1289 branch; nothing of that shape lands here).
- KISS/LEAN: the smallest change that satisfies the re-scoped contract. No new auth framework, no token-stack refactor, no new config flag beyond the issuer/realm config the operator named.
- The operator's rulings of 2026-12-08 (the final contract): the run body carries NO identity (the asserted-caller comparison is REMOVED); NO audience check (the validator keeps the fleet's checks); the realm file has NO diff.
- **Superseded below**: every later mention of the subject binding (`subject_matches`, `require_run_caller(..., asserted_user_id)`, the cross-client replay risk) describes the 2026-12-07 shape the 2026-12-08 rulings replaced. Kept as the historic record of this plan, not as the contract.
- E2E never in CI: unit + contract tests only.
- Chart version: every chart-touching commit carries its bump, strictly above the tip (the tip carries 0.2.218 → this branch starts at **0.2.219**).
- English artifacts. Mobile twin: none (server-to-server).

## Review Focus

- **A bearer minted for a DIFFERENT client of the same realm** (e.g. a service-account token, or a token minted for another app): it passes issuer+signature. The subject binding must refuse it — the asserted `context.user_id` is the user's `iss#sub`, never a service account's UUID.
- **A token whose `iss` is the deployment's INTERNAL host** while the agent-service was configured with the public issuer (and the reverse): the issuer SET must accept both hosts of the SAME deployment and refuse a foreign issuer WITHOUT enumerating the accepted hosts in the refusal message.
- **The Keycloak JWKS being unreachable** (cold cache, IdP down): the answer must be a typed 503 (`identity_provider_unavailable`), never a 401 that reads as "bad token".
- **A JWKS document served EMPTY** (a realm mid-import): a fetched fact — the TTL engages, no per-request refetch storm, and an outage serves the empty cache instead of raising.
- **The `context.user_id` FORM**: the BFF stamps `iss_sub` = `${tokenPayload.iss}#${tokenPayload.sub}` (keycloak-auth-middleware.js:167) — NOT the bare `sub`. The binding must accept the `iss#sub` form (the BFF's) AND the bare `sub` (a direct caller asserting the subject), and refuse anything else.
- **The resume leg**: a continuation minted BEFORE the change must still resume (the mint format is untouched) — and the SAME continuation presented with a foreign bearer must be refused cleanly (401), never hang.

---

## Task 1: The agent-service user-bearer validator

**Files:**
- Create: `components/agent-service/auth.py`
- Test: `components/agent-service/tests/test_auth.py`

**Interfaces:**
- Consumes: nothing from other tasks.
- Produces: `auth.UserUnauthorized`, `auth.IdentityProviderUnavailable`, `auth.validate_user_bearer(token: str) -> dict`, `auth.require_run_caller(bearer_header: str | None, asserted_user_id: str) -> str`, `auth.subject_matches(asserted: str, claims: dict) -> bool`.

- [ ] **Step 1: Write the failing tests** — real crypto (a session RSA keypair signs the tokens; the JWKS document built from its public numbers is what the patched round trip serves; the signature check runs through the same library production uses). Cover: valid token → claims; missing/garbage token → `UserUnauthorized`; expired → `UserUnauthorized`; foreign issuer → `UserUnauthorized`; internal-issuer token accepted beside the public one; unknown kid → `UserUnauthorized`; rogue key → `UserUnauthorized`; JWKS unreachable with an empty cache → `IdentityProviderUnavailable`; JWKS unreachable with a warm cache → still validates; empty JWKS document → the TTL engages; `subject_matches` accepts the bare `sub` and the `iss#sub` form and refuses a foreign subject; the foreign-issuer refusal message does not enumerate the accepted hosts.
- [ ] **Step 2: Run the tests** — expect FAIL (module missing).
- [ ] **Step 3: Implement `auth.py`** — the fleet's shape: issuer SET from `KEYCLOAK_URL` / `KEYCLOAK_INTERNAL_URL` / `KC_REALM` (public first; empty `KEYCLOAK_INTERNAL_URL` behaves as unset), JWKS cache TTL 300 s, one single-flight lock per running loop (`id(loop)`), typed IdP outage re-raised (never flattened into a 401), and the audience decision documented in the module docstring (the fleet disables `verify_aud`; the subject binding is what covers the cross-client replay).
- [ ] **Step 4: Run the tests** — expect PASS.
- [ ] **Step 5: Commit** — `feat(agent-service): validate the caller's own user bearer on the run ingress (#2369)`.

## Task 2: The ingress refusal on `POST /v1/runs`

**Files:**
- Modify: `components/agent-service/app.py` (the `/v1/runs` route), `components/agent-service/capabilities/contract.py` (the `AgentRunRequest` gains the validated subject), `components/agent-service/agent/orchestrator.py` (`_validate_resume` — the continuation's user binding against the TOKEN's subject).
- Test: `components/agent-service/tests/test_app_runs_user_auth.py`

**Interfaces:**
- Consumes: Task 1's `auth.require_run_caller`.
- Produces: the route's 401 (`{"error": "unauthorized"}` + `WWW-Authenticate: Bearer`) and 503 (`{"error": "identity_provider_unavailable"}`); `AgentRunRequest.caller_subject`.

- [ ] **Step 1: Write the failing tests** — no bearer → 401; garbage bearer → 401; valid bearer whose subject differs from the asserted `context.user_id` → 401; valid bearer whose subject matches → the run proceeds (the stream starts); JWKS unreachable → 503; the resume leg: a continuation minted by the pre-change mint code resumes over an authenticated leg, and the SAME continuation with a foreign bearer is refused 401.
- [ ] **Step 2: Run the tests** — expect FAIL.
- [ ] **Step 3: Implement** — the route validates FIRST (before the runtime assembly and before the admission claim: an unauthenticated caller never consumes an admission slot), then passes the validated subject into the request; `_validate_resume` compares the continuation's `user_id` against the SUBJECT (the token's), not only against the request body's own value.
- [ ] **Step 4: Run the tests** — expect PASS.
- [ ] **Step 5: Commit** — `feat(agent-service): the run ingress refuses an unauthenticated or unbound caller (#2369)`.

## Task 3: Deployment wiring (compose + chart + the parity row)

**Files:**
- Modify: `docker-compose.yaml` (the agent-service block), `charts/genieai-umbrella/templates/services/agent-service.yaml` (the issuer/realm rows), `charts/genieai-umbrella/templates/data/keycloak-networkpolicy.yaml` (the agent-service consumer row — the JWKS fetch path), `charts/genieai-umbrella/Chart.yaml` (version → 0.2.219), `scripts/ci/config-parity-allowlist.json` (the `KEYCLOAK_INTERNAL_URL` mayDiffer row).

**Interfaces:**
- Consumes: Task 1's env names (`KEYCLOAK_URL`, `KEYCLOAK_INTERNAL_URL`, `KC_REALM`).
- Produces: the chart at 0.2.219; the parity allowlist row.

- [ ] **Step 1: Write/refresh the failing check** — the parity gate must FAIL without the allowlist row (the chart always fills the in-cluster Keycloak address; Compose leaves the variable empty and the service falls back to the Compose service DNS).
- [ ] **Step 2: Run it** — expect FAIL (the divergence is reported).
- [ ] **Step 3: Implement** — compose rows (public `KEYCLOAK_URL`, empty-default `KEYCLOAK_INTERNAL_URL`, `KC_REALM`); chart rows (`keycloakPublicIssuer`, `keycloakInternalURL`, the realm from `data.keycloak.realm`); the keycloak NetworkPolicy consumer row for the agent-service (the STAMPED pod label, not the resource name); the allowlist row; the chart version bump.
- [ ] **Step 4: Run the gates** — `helm lint --strict`, the render, the parity gate CI-exact, the config-validator suite.
- [ ] **Step 5: Commit** — `feat(agent): wire the run ingress's realm issuer config (chart 0.2.219) (#2369)`.

## Task 4: The benchmark driver carries a REAL user identity (acceptance a)

**Files:**
- Modify: `tests/rag-benchmarks/protocol/drivers.py` (the config-C leg).
- Test: `tests/rag-benchmarks/test_protocol_drivers.py`

**Interfaces:**
- Consumes: the eval toolchain's existing ROPC machinery (`eval/keycloak.py::fetch_realm_token`, `run_eval._maybe_refresh_token`, `E2E_BEARER_TOKEN`).
- Produces: the config-C run body carrying `bearer` + `context.user_id` = the token's subject.

- [ ] **Step 1: Write the failing tests** — the payload carries the bearer and the subject-derived `user_id`; an unset bearer → the row records the honest refusal behind a loud warning naming the env; the subject derivation decodes `iss`/`sub` and stamps the `iss#sub` form (the BFF's form).
- [ ] **Step 2: Run them** — expect FAIL.
- [ ] **Step 3: Implement** — derive the identity from the token the eval already owns; assert `context.user_id` = `{iss}#{sub}`.
- [ ] **Step 4: Run them** — expect PASS.
- [ ] **Step 5: Commit** — `fix(rag-benchmarks): the config-C leg drives the seam as a real user (#2369)`.

## Task 5: Release documentation + the tracker surface

**Files:**
- Modify: `CHANGELOG.md` (a fresh Security entry), `docs/UPGRADE.md` (a migration section).

- [ ] **Step 1: Decide the CHANGELOG shape** — apply `.claude/rules/RELEASE.md` afresh: the change makes the run ingress refuse unauthenticated direct callers → it is BREAKING for a deployment that drives `/v1/runs` outside the BFF → the entry carries the `**Breaking:` marker and `docs/UPGRADE.md` gains a section (the issuer/realm config; the direct-caller change; NO secret).
- [ ] **Step 2: Write both** — the section follows the `Unreleased` shape (heading, explanation, `**Manual step required.**`, bullets).
- [ ] **Step 3: Verify** — the changelog validator / link check; `git diff --check`.
- [ ] **Step 4: Commit** — `docs(release): the run ingress's authentication is a breaking change (#2369)`.

## Task 6: The tracker surface (issue + extracted findings)

**Files:** none (tracker artifacts).

- [ ] **Step 1: Tidy the old extractions** — #2391 (the live proof of the ACCEPTED SERVICE TOKEN) is moot under the re-scope: close it with a pointer to the re-scope note. #2386 and #2389: state whether they still stand (both were extracted from the service-token design — re-read each and either close with the pointer or re-scope).
- [ ] **Step 2: Post the readings** — the acceptance-condition readings (a) and (b), the audience reading, on the issue (the operator asked for them there and in the MR).

## Task 7: The live proof (venue terms) + the final report

- [ ] **Step 1: The live proof** — under the unchanged venue terms (image tags on existing workloads only, save-then-restore with proof, dedicated test data, clean up and verify): mint a REAL user token on the venue realm, drive the seam, record the responses, restore the objects verbatim, delete the test data, prove nothing remains.
- [ ] **Step 2: The final report** — the MR description + a note on #2369 + a note on the MR: what was carried over from the old branch and what was rebuilt, the CI of record, the venue account.
