**The three traps that bite hardest** (details in `ENVIRONMENT.md`):
- **Never copy a doc-context budget between deployments.** `DATAPREP_CONTEXTUAL_DOC_BUDGET`
  / `DATAPREP_MAX_MODEL_LEN` derive from the window `VLLM_ENDPOINT` actually serves — a
  budget sized for 65536 tokens overflows a 2048-token window and the rejected calls fall
  back to raw chunks *silently*.
- **Lane pairs move together or not at all.** `OKF_IMPORT_CONCURRENCY`=`PII_WEB_CONCURRENCY`
  (import) and `OKF_INGEST_CONCURRENCY`=`DATAPREP_INGEST_CONCURRENCY` (drain) are two
  pairs; raising one half queues (429 / sidecar backlog). Size ≈ `min(16, cores/2)`
  against measured headroom — every import logs the capacity it actually got.
- **A bind mount never falls back to image contents.** Unseeded `CONFIG_DIR_FRONTEND` /
  `CONFIG_DIR_KEYCLOAK` = unbranded frontend and Keycloak with no error anywhere.

## Sizing a large OKF repository

**Sizing is configuration — never edit service source to change it.** The
whole-corpus topic-link pass, the gateway proxy buffers and the recall knobs
it reads are all environment variables; the table with the measured numbers
behind each is in `.claude/rules/OKF-SIZING.md` (human twin:
`site/content/en/docs/operate/okf-large-repositories.md`).

The two that bite: `OKF_TOPIC_LINK_LANES` is the wall-clock lever (the
batch lever halves the CALL COUNT, not the time), and
`KONG_NGINX_HTTP_PROXY_BUFFER_SIZE` / `_BUFFERS` keep a multi-megabyte
response off the proxy's disk — an unraised buffer shows up as Kong's
`an upstream response is buffered to a temporary file`.

→ Full table: `.claude/rules/OKF-SIZING.md`

## Observability Stack (Optional)

Disabled by default. Enable: `docker compose --profile observability up -d` or `ENABLE_OBSERVABILITY=1` in `.env`.

- **Tracing**: OTel SDK (Node.js + Python), W3C `traceparent` propagation across RAG pipeline
- **Storage**: VictoriaMetrics (metrics), VictoriaLogs (logs), VictoriaTraces (traces)
- **Dashboards**: 9 pre-built Grafana dashboards (auto-provisioned from `configs/grafana/provisioning/`)
- **Access**: Grafana via Kong `/grafana/` with Keycloak SSO

→ Full details: `.claude/rules/OBSERVABILITY.md`

→ Debugging recipes (query traces/logs to debug the dataprep/RAG pipeline): `.claude/rules/DEBUGGING-TRACING.md`

→ CVE triage, verification and mitigation playbook (GitLab 18.2.8-ee GraphQL APIs, triple-source verification, dismissal semantics, image-slimming checklist): `.claude/rules/CVE-REMEDIATION.md`

## i18n System

- English (`nameEN`) is the source of truth for RAG compatibility
- Translations stored in dedicated collections (`serviceCategoryTranslations`, etc.)
- Translation keys follow pattern: `${sourceKey}_${languageCode}`
- Locale **availability** is config-driven, not file-presence: all locale files stay in source; a deployment restricts active locales via `VUE_APP_AVAILABLE_LOCALES` (web — runtime-injected through `window.APP_CONFIG`), `KeycloakConfig.supportedLocaleCodes` per flavor (mobile), and `KEYCLOAK_SUPPORTED_LOCALES` (Keycloak login pages). Unset = all locales.

## Docker Compose Structure

Single `docker-compose.yaml` for both `docker compose up` and `docker stack deploy`. Profiles control which layers activate:

```
docker-compose.yaml (dual-mode)
├── OPEA AI/ML (profiles: [opea] = dataprep, [gpu-models] = serving)
├── Legacy query (profile: [legacy-query] — the retired chatqna family, #2359)
├── GENIE.AI Services (always active)
├── API Gateway (always active)
└── Observability (profile: [observability])
```

**Swarm**: OPEA controlled by `DEPLOY_OPEA`, the legacy-query family by `DEPLOY_LEGACY_QUERY` (default 0 — retired), observability by `ENABLE_OBSERVABILITY`. Node labels: `gateway=true`, `gpu=true`, `genieai=true`.

**Remote GPU**: Set `GPU_NODE_HOST` in `.env`, skip `gpu-models` profile. Orchestrator endpoints overridden to GPU node. `VLLM_API_KEY` for auth. See `env` Section 14.

→ Full architecture diagrams: `site/content/en/docs/architecture/architecture.md` | Deployment guides: `site/content/en/docs/deploy/docker-compose-setup.md`, `site/content/en/docs/deploy/docker-swarm-setup.md` | Kubernetes: `site/content/en/docs/deploy/kubernetes.md`

## Database Schema (ArangoDB)

- Collections: `users`, `conversations`, `messages`, `serviceCategories`, `services`, `serviceCategoryTranslations`
- Edges: `serviceCategoryTranslationsEdge`, graph relationships for knowledge graph
- Vector search enabled on chunk embeddings

## API Structure

Backend routes are organized by domain:
- `/api/auth/*` - Authentication (Keycloak OIDC)
- `/api/me/*` - User profile (singleton)
- `/api/chat/*` - Chat and conversation handling
- `/api/analytics/*` - Usage analytics
- `/api/admin/*` - Admin dashboard functions
- Document upload/management lives in the **document-repository** service (separate from the BFF), behind the gateway
- `/api/services/*`, `/api/service-categories/*` - Services and service-category hierarchy

## Identity

**Identity is derived from the authentication, never from a request body.** No handler, service or contract reads a caller-supplied `user_id`: the identity is derived once from the validated token (`iss#sub`). A body that carries one is refused, not compared — on the agent's run body, `extra="forbid"` does it (`components/agent-service/capabilities/contract.py`). The one body that still carries one today is that run body (`context.user_id`); #2369 removes it. Do not add another. Decision and gate: ADR agentic-018, T12 (`docs/adr/agentic-018-agentic-platform-target.md`).

<!-- headroom:learn:start -->
## Headroom Learned Patterns
*Auto-generated by `headroom learn` on 2026-06-25 — do not edit manually*

### RTK token proxy
*~2,000 tokens/session saved*
- `rtk find` / `rtk grep` reject compound predicates and actions (`-not`, `-exec`, `-o ... -print`): error `rtk find does not support compound predicates`. Use bare `find` or `rtk proxy find ...`.
- rtk-wrapped lint/format (`npm run lint`, `npx prettier`) report phantom errors. Get the real CI result via `rtk proxy npx eslint src/` / `rtk proxy npx prettier --check`.

### GitLab & glab
*~1,500 tokens/session saved*
- GitLab.com (source of truth since 2026-12-04): host `gitlab.com`, project `international-telecommunications-union/genie-ai` (numeric id `89865120`), remote `git@gitlab.com:international-telecommunications-union/genie-ai.git`. UNICC mirror target: `un/itu/genie-ai`, id `90`.
- Prefer `glab api "projects/:id/<endpoint>"` — the `:id` placeholder auto-resolves and avoids the 2-vs-90 id confusion and `--output=json | python3` KeyErrors that `glab mr view --output=json` produces.
- glab CLI subcommands (`mr`, `ci`) often fail auth — prefix with `GITLAB_HOST=gitlab.com`. `glab api` with `:id` works without the prefix.

### Deployment Hosts (SSH)
*~1,500 tokens/session saved*
- `govstack@10.0.0.100` — GitLab runner (CPU). `govstack@10.0.0.110` — GPU API node + 2nd runner, UFW was disabled to unblock docker socket-proxy. `govstack@10.0.0.102` — `release/el-salvador` deployed stack.
- SSH key auth works; `sudo` needs interactive password (cannot `sudo` non-interactively). Wrap remote calls with `timeout N ssh -o ConnectTimeout=8 govstack@<ip> '...'`.

### El Salvador dev workflow
- All dev work for el-salvador happens on `dev/el-salvador` (reset from `release/el-salvador` at each cycle). Permanent Draft MR `dev/el-salvador` → `release/el-salvador` (NEVER MERGE) keeps CI alive.
- After live validation, cherry-pick to main via MR, then rebase `release/el-salvador` onto main.
- Full pattern: `.claude/rules/EL-SALVADOR-WORKFLOW.md`

<!-- headroom:learn:end -->
