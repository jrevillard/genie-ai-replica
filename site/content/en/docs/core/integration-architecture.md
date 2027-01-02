---
title: "Integration Architecture"
description: "How the GENIE.AI components integrate: service boundaries, dependencies, and the inter-service contract surface."
weight: 3
section: "core"
audience: "integrator, developer"
mode: explanation
persona: developer
owner: "docs-stewards"
last_reviewed: 2026-12-24
pins:
  - "components/gov-chat-backend/src/adapters/keycloak/token-verifier.js:29: return service.verifyToken(token);"
  - "components/gov-chat-backend/src/host/chat/translation-service.js:45: tighter HTTP deadline"
  - "components/gov-chat-backend/src/host/main.js:192: const ROUTE_CONFIGS = ["
  - "components/gov-chat-backend/src/host/main.js:540: app.use((err, req, res, _next) => {"
  - "components/shared/lib/logger.js:51: const buildTransports = () => ["
  - "components/shared/lib/translation-timeout-knob.js:16: TRANSLATION_TIMEOUT_DEFAULT_MS"
---

This document describes how the GENIE.AI components fit together — service
boundaries, dependencies, and the inter-service contract surface.

> **For integrators and developers.** Operators can skip this page; deployers
> should focus on [Service Discovery & Routing](#service-discovery--routing)
> and [Security Considerations](#security-considerations).

For the high-level orientation, see [Project Overview](/docs/core/project-overview/).
For per-directory code layout, see [Source Tree Analysis](/docs/reference/source-tree-analysis/).

## Table of Contents

- [System Overview](#system-overview)
- [Integration Points](#integration-points)
- [Communication Protocols](#communication-protocols)
- [Data Flow Diagrams](#data-flow-diagrams)
- [Authentication & Authorization](#authentication--authorization)
- [Service Discovery & Routing](#service-discovery--routing)
- [Error Handling & Resilience](#error-handling--resilience)
- [Security Considerations](#security-considerations)
- [Where to Go Next](#related)

---

## System Overview

GENIE.AI is a monorepo consisting of 7 main parts that communicate through
REST APIs, SSE ([Server-Sent Events](https://developer.mozilla.org/en-US/docs/Web/API/Server-sent_events)),
and direct database connections:

```mermaid
flowchart TB
    subgraph Platform["GENIE.AI Platform"]
        direction TB

        subgraph Clients["Client Layer"]
            Vue["Vue 3<br/>Frontend"]
            Flutter["Flutter<br/>Mobile"]
        end

        subgraph Gateway["API Gateway Layer"]
            Nginx["NGINX<br/>TLS Termination"]
            Kong["Kong<br/>Reverse Proxy / CORS / Rate Limit"]
            Nginx --> Kong
        end

        subgraph App["Application Layer"]
            Backend["Express.js<br/>Backend (BFF)<br/>:3000"]
            DocRepo["Document<br/>Repository<br/>:3001"]
            Keycloak["Keycloak<br/>OIDC Provider<br/>:8080"]
        end

        subgraph Data["Data Layer"]
            Arango["ArangoDB<br/>Vector + Graph"]
            Redis["Redis<br/>(translation cache + provisioning invalidation)"]
            Postgres["PostgreSQL<br/>Kong + KC"]
            Files["File Storage"]
        end

        subgraph AI["AI/ML Layer"]
            AgentSvc["Agent Service<br/>:8010"]
            RetSvc["Retrieval Service"]
            TEI["TEI<br/>:80"]
            VLLM["vLLM<br/>:8000"]
            Dataprep["Dataprep<br/>:5000"]
        end

        Vue -->|HTTPS| Nginx
        Flutter -->|HTTPS| Nginx
        Kong --> Backend
        Kong --> DocRepo
        Kong --> Keycloak
        Backend --> Arango
        Backend --> Redis
        Backend --> AgentSvc
        DocRepo --> Files
        AgentSvc --> RetSvc
        RetSvc --> TEI
        AgentSvc --> VLLM
        RetSvc --> Arango
        Backend -. "JWT validation" .-> Keycloak
    end

    classDef client    fill:#e3f2fd,stroke:#1976d2,color:#0d47a1
    classDef gateway   fill:#fff3e0,stroke:#f57c00,color:#e65100
    classDef app       fill:#f3e5f5,stroke:#7b1fa2,color:#4a148c
    classDef data      fill:#e8f5e9,stroke:#388e3c,color:#1b5e20
    classDef ai        fill:#fce4ec,stroke:#c2185b,color:#880e4f

    class Vue,Flutter client
    class Nginx,Kong gateway
    class Backend,DocRepo,Keycloak app
    class Arango,Redis,Postgres,Files data
    class AgentSvc,RetSvc,TEI,VLLM,Dataprep ai
```

---

## Integration Points

### 1. Frontend ↔ Backend

**Protocol:** HTTP/HTTPS (REST API + SSE).

**Authentication:** [OIDC](https://openid.net/connect/) Authorization Code
flow with [PKCE](https://oauth.net/2/pkce/) against Keycloak, handled
client-side by `oidc-client-ts`.

**Transport layer:** Axios HTTP client (`components/gov-chat-frontend/src/adapters/http/axios-instance.js`).

**Key integration details**

- **Base URL:** `window.APP_CONFIG?.apiUrl` (runtime config from
  `/config/genie-ai-config.json`) or `VUE_APP_API_URL` (build-time env var).
- **Token management:** the Keycloak JWT is held **in JavaScript memory**,
  plus two documented disk footprints of `oidc-client-ts UserManager` and
  the cross-tab renew handoff: the per-tab user store (`sessionStorage`) and
  the handoff entry `genie.renew.user` (`localStorage`) — see
  `components/gov-chat-frontend/src/services/keycloakAuthService.js` and
  [Auth Flow](/docs/frontend/auth-flow/). The token is injected as
  `Authorization: Bearer <token>` on every request.
- **CORS:** all requests go through Kong; CORS is configured at the gateway
  (`CORS_ALLOWED_ORIGINS`).

#### Primary endpoints (Backend mounts — `ROUTE_CONFIGS` in `components/gov-chat-backend/src/host/main.js:192`)

| Endpoint | Method | Purpose | Response type |
|----------|--------|---------|---------------|
| `/api/auth/logout` | POST | Logout (Keycloak invalidates the session server-side) | JSON |
| `/api/queries` | POST | Submit a non-streaming query | JSON |
| `/api/queries/stream` | POST | Submit a streaming query (SSE) | Server-Sent Events |
| `/api/queries/:queryId/responsetime` | PATCH | Update query metrics | JSON |
| `/api/chat` / `/api/chat-history` | GET/POST | Conversation CRUD | JSON |
| `/api/chat/conversations/:conversationId/messages` | GET | Fetch conversation messages | JSON |
| `/api/chat/folders/*` | GET/POST/PATCH/DELETE | Folder CRUD + reorder | JSON |
| `/api/me` | GET / PUT | Get / update user profile | JSON |
| `/api/me/context` | GET | Get user context / preferences | JSON |
| `/api/analytics/*` | GET | Analytics dashboards | JSON |
| `/api/service-categories` | GET | Knowledge-base category tree | JSON |
| `/api/services` | GET | Service catalog (deprecated — 301 to `/api/service-categories`) | 301 |
| `/api/database/*` | GET/POST | Database operations | JSON |
| `/api/admin/*` | GET/POST | Admin operations | JSON |
| `/api/weather` | GET | Weather widget data | JSON |
| `/api/translate` | POST | Translate text or markdown | JSON |
| `/api/files` | POST | Upload a document (multipart) — proxied by Kong directly to `document-repository` | JSON |
| `/api/labels` | GET/POST/PATCH/DELETE | Label CRUD — proxied by Kong directly to `document-repository` | JSON |

> **Note on `/api/auth/*`:** the only handler the backend implements is
> `POST /api/auth/logout`. Login (`/api/auth/login`), callback
> (`/api/auth/callback`), and refresh (`/api/auth/refresh-token`) are
> **not** implemented server-side — the OIDC redirect and token refresh are
> handled client-side by `oidc-client-ts` against Keycloak directly. Kong
> routes `/api/auth/login` and `/api/auth/refresh-token` are placeholders
> (in case a legacy client hits them); the backend returns 404.

**Service code**

- Frontend: `components/gov-chat-frontend/src/services/chatbotService.js`,
  `components/gov-chat-frontend/src/adapters/http/axios-instance.js`,
  `components/gov-chat-frontend/src/services/keycloakAuthService.js`,
  `components/gov-chat-frontend/src/services/chatHistoryService.js`.
- Backend: `components/gov-chat-backend/src/host/http/routers/query-routes.js` (`/api/queries/*`),
  `components/gov-chat-backend/src/host/http/routers/chat-history-routes.js` (`/api/chat/*` and `/api/chat-history/*`),
  `components/gov-chat-backend/src/host/http/routers/auth-routes.js` (`/api/auth/logout`).

---

### 2. Mobile ↔ Backend

**Protocol:** HTTP/HTTPS (REST API + SSE streaming).

**Authentication:** OIDC PKCE flow with Keycloak via the local
`flutter_appauth` fork (`mobile/genie_ai_mobile/flutter_appauth/`). The fork
allows `allowInsecureConnections` for dev / self-signed-cert setups (used by
the El-Salvador deployment).

**Transport layer**

- REST: OpenAPI-generated client (`openapi_client/lib/api/`) using Dart
  `http` package.
- Streaming: custom `http.Client` with `AuthInterceptor` wrapper for SSE
  parsing (`lib/services/auth/auth_interceptor.dart` + `lib/services/sse_parser.dart`).

**Key integration details**

- **OpenAPI client:** auto-generated from backend JSDoc annotations via
  `scripts/generate-api-client.sh`.
- **Flavour configuration:** `lib/config/{dev,e2e,staging}_config.dart`
  defines `dev` (localhost), `e2e`, `staging`; `lib/config/flavors/itu.dart`
  defines `itu` (prod). Each sets its URL scheme and bundle ID.
- **Token injection:** `AuthInterceptor` wraps `http.Client` to inject the
  Bearer token.
- **SSL pinning bypass:** local `flutter_appauth` fork allows
  `allowInsecureConnections` for dev self-signed certs.

**Primary endpoints:** same as the web frontend.

**Service code**

- Mobile: `lib/providers/api_providers.dart`, `lib/services/auth/auth_interceptor.dart`,
  `lib/services/keycloak/`.
- SSE parser: `lib/services/sse_parser.dart` (parses `chunk` / `metadata` /
  `translation` / `done` / `error` events).

---

### 3. Backend ↔ ArangoDB

**Protocol:** HTTP (ArangoDB HTTP API).

**Driver:** `arangojs` v8.8.1, wrapped by the shared library
`components/shared/lib/` (frozen singleton exported as `dbService`).

**Connection details**

The actual entry point used by the backend is the shared-library singleton,
not a raw `arangojs` client:

```javascript
const { logger, dbService } = require('./shared-lib');
// dbService.query(aql`FOR u IN users RETURN u`)
// dbService.collection('users').document(userId)
```

Raw `arangojs` is reserved for migrations (`scripts/migrations/*.js`).

**Collections used**

| Collection | Type | Purpose | Notes |
|---|---|---|---|
| `users` | Document | User profiles, preferences | `iss_sub` (unique), `email` |
| `conversations` | Document | Chat conversation threads | `userId` (persistent), `updatedAt` (TTL) |
| `messages` | Document | Individual chat messages | `conversationId` (persistent), `timestamp` |
| `queries` | Document | Query logs and analytics | `userId`, `timestamp`, `categoryId` |
| `serviceCategories` | Document | Knowledge-base categories | `nameEN` (unique) |
| `services` | Document | Service catalog items | `nameEN` (unique) |
| `serviceCategoryTranslations` | Document | Category translations | `sourceKey`, `languageCode` |
| `sessions` | Document | Active user sessions (server-side session) | `userId`, `expiresAt` (TTL) |
| `analytics` | Document | Pre-computed analytics | `type`, `period` |
| `<GRAPH>_SOURCE` (default `GRAPH_SOURCE`) | Document | Chunked documents + vector embeddings | ArangoDB 3.12+ vector indexes on `embedding` |
| `<GRAPH>_LINKS_TO` (default `GRAPH_LINKS_TO`) | Edge | Knowledge-graph links between chunks | Hybrid retrieval graph |
| `<GRAPH>_HAS_SOURCE` (default `GRAPH_HAS_SOURCE`) | Edge | Links source documents to chunks | Ingestion-time metadata |
| `files` | Document | File metadata (managed by document-repository) | `dataprep.status`, `storage_path` |
| `ingestion_log` | Document | Per-chunk dataprep progress (visible in UI) | `file_id`, `message` |

**Edge collections (graph)**

- `serviceCategoryTranslationsEdge` — links translations to source categories.
- `<GRAPH>_LINKS_TO`, `<GRAPH>_HAS_SOURCE` — knowledge-graph relationships
  (`GRAPH` is `ARANGO_GRAPH_NAME`, default `GRAPH`).

**Vector search:** enabled on `<GRAPH>_SOURCE.embedding` (ArangoDB 3.12+ vector index).

**Service code**

- DB singleton: `components/shared/lib/db-connection-service.js`
  (loaded via `require('./shared-lib')`).
- Migrations: `scripts/migrations/*.js`.

---

### 4. Backend ↔ Redis

**Protocol:** TCP (Redis protocol).

**Driver:** `ioredis` v5 (the translation cache and the user-provisioning invalidation pub/sub).

**Connection details**

```javascript
// components/gov-chat-backend/src/adapters/redis/cache-client.js — the shared factory every client on this
// instance uses, so they cannot drift apart
// (path relative to components/gov-chat-backend/src/host/)
const { createRedisCacheClient } = require('../adapters/redis/cache-client');
const redis = createRedisCacheClient();
```

**Use cases**

| Purpose | Configured by |
|---|---|
| Translation cache (Google Cloud / vLLM translations) | `TRANSLATION_CACHE=on`, `TRANSLATION_CACHE_HOST`, `TRANSLATION_CACHE_PORT`, `TRANSLATION_CACHE_PASSWORD` |
| User-provisioning cache invalidation pub/sub | same `TRANSLATION_CACHE_*` variables |

> **Sessions are NOT in Redis.** `components/gov-chat-backend/src/host/identity/session-service.js` stores user
> sessions in ArangoDB (`sessions` collection). Redis holds only the
> translation cache — keyed on
> `translation:<md5(content)>:<sourceLang>:<targetLang>:<modelId>:<logicVersion>` —
> and the provisioning invalidation pub/sub.
> The translation entries are stored permanently — there is no TTL — so a change to the
> translation logic needs a `TRANSLATION_LOGIC_VERSION` bump to invalidate
> them.

---

### 5. Backend ↔ agent service (AI/ML Layer)

**Protocol:** HTTP (REST API + SSE streaming).

**Backend implementation:** in-process async axios via `components/gov-chat-backend/services/agent-frame-writer.js`
(the retired worker-thread relay, `opea-worker.js`, died with the
legacy-query family, #3142).

**Agent service:** Python (`components/agent-service/`), port `8010` (backend side
`AGENT_SERVICE_URL`, default `http://agent-service:8010`).

**Request flow**

```
Backend QueryService (src/host/chat/query-service.js)
  ↓
POST ${AGENT_SERVICE_URL}/v1/runs — prior turns assembled from the persisted
messages (AGENT_TURNS_MAX_MESSAGES / AGENT_TURNS_MAX_CHARS); SSE frames
consumed by services/agent-frame-writer.js
  ↓
Agent Service (components/agent-service/) — the agentic run, with its own
retrieval and LLM legs
  ↓
Frames → Backend → Client (SSE chunks or JSON)
```

**Request payload (sent to the agent service)**

```json
{
  "question": "User question text",
  "turns": [
    { "role": "user", "content": "previous question" },
    { "role": "assistant", "content": "previous answer" }
  ]
}
```

**Response (SSE events — `components/gov-chat-backend/src/host/http/routers/query-routes.js`,
`components/gov-chat-backend/services/agent-frame-writer.js`)**

```javascript
// Incremental LLM token
data: {"type":"chunk","content":"word"}

// Source documents + confidence
data: {"type":"metadata","source_documents":[...],"confidence_score":0.85}

// Final translated response (replaces streamed content)
data: {"type":"translation","content":"translated text"}

// Stream complete
data: {"type":"done","queryId":"abc123"}

// Error
data: {"type":"error","message":"Error description"}
```

**Environment variables**

| Variable | Purpose | Default |
|---|---|---|
| `AGENT_SERVICE_URL` | Agent service base URL (backend side) | `http://agent-service:8010` (compose) |
| `AGENT_UPSTREAM_TIMEOUT_MS` | Upstream run timeout (deadline + axios bound; a value below the reserves falls back to the default with a warning) | `3600000` |
| `AGENT_TURNS_MAX_MESSAGES` | Prior turns carried to the run | `8` |
| `AGENT_TURNS_MAX_CHARS` | Char bound on the carried turns | `12000` |
| `CHAT_STREAMING_ENABLED` | SSE streaming switch (backend side) | enabled (only the literal `false` disables) |

**Service code**

- Backend: `components/gov-chat-backend/services/agent-frame-writer.js`,
  `components/gov-chat-backend/services/agent-json-result.js`,
  `components/gov-chat-backend/src/host/http/routers/query-routes.js`,
  `components/gov-chat-backend/src/host/chat/query-service.js`.
- Agent service: `components/agent-service/`.

---

### 6. Document Repository

**Protocol:** HTTP (REST API, internal Docker network).

**Purpose:** File upload, virus scanning (ClamAV), document metadata, label
CRUD.

**Mounted routes** (in `components/document-repository/src/app.js`):

- `/api/files` → `components/document-repository/src/routes/fileRoutes.js`
- `/api/labels` → `components/document-repository/src/routes/labelRoutes.js`

Kong routes `/api/files/*` and `/api/labels/*` directly to
`document-repository:3001` — the backend is **not** in the path for these.

#### Document processing pipeline

```
Frontend (POST /api/files, multipart)
  ↓ Kong → document-repository
  1. ClamAV scan (clamdscan via clamav-node.sh)
  2. Text extraction (Docling / pdfminer / python-docx)
  3. Dataprep trigger — chunk, embed, label
  4. ArangoDB writes (chunks + vectors + knowledge graph edges)
  ↓
Frontend polls /api/admin or ingestion_log for progress
```

> **ClamAV operational note:** `clamav-node.sh` shells out to `clamdscan`,
> which depends on `clamav-daemon` (a `Recommends:` of `clamav`,
> dropped by `--no-install-recommends`). Production images must keep
> `clamav-daemon` installed — verify with
> `docker exec <doc-repo> clamdscan --version` after every image rebuild
> (Q3-2026 hardening, MR !324).

**Label flow clarification**

- `POST /api/labels` (and the rest of `/api/labels/*`) is **label CRUD**
  (define what labels exist).
- **Assigning labels to uploaded files happens downstream** — dataprep reads
  the label list from the backend at `/api/service-categories`, decides per
  chunk (LLM, embedding, or BM25 strategy), and writes the assignment
  directly to ArangoDB.

---

### 7. Backend ↔ Keycloak

**Protocol:** HTTPS ([OIDC](https://openid.net/connect/) + Keycloak Admin
REST API).

**Keycloak URLs**

- Well-known config: `<KEYCLOAK_URL>/realms/<KEYCLOAK_REALM>/.well-known/openid-configuration`
- Token endpoint: `<KEYCLOAK_URL>/realms/<KEYCLOAK_REALM>/protocol/openid-connect/token`
- UserInfo: `<KEYCLOAK_URL>/realms/<KEYCLOAK_REALM>/protocol/openid-connect/userinfo`
- Admin API: `<KEYCLOAK_URL>/admin/realms/<KEYCLOAK_REALM>/`

#### JWT validation flow

```javascript
// components/gov-chat-backend/src/host/http/middleware/keycloak-auth-middleware.js
async function authenticate(req, res, next) {
  const token = extractBearerToken(req);
  const decoded = await tokenVerifier.verify(token);
  // Token contains: sub, email, name, preferred_username, realm_access.roles
  const user = await userProvisioningService.provisionUser(decoded, { token, issuer: decoded.iss });
  req.user = user;   // ArangoDB user document
  req.claims = decoded; // Verified JWT payload
  next();
}
```

The backend validates the JWT signature against Keycloak's [JWKS](https://datatracker.ietf.org/doc/html/rfc7517)
endpoint (`components/shared/lib/keycloak-auth-service.js`) and checks signature, expiry and
issuer. Audience binding is opt-in in the shared verifier and is not enabled by the backend
(`components/gov-chat-backend/src/adapters/keycloak/token-verifier.js:29` calls `verifyToken(token)` without options).

#### Token refresh

**Handled client-side**, not via a backend route. The OIDC client
(`oidc-client-ts` on the web, `flutter_appauth` on mobile) calls Keycloak
directly. (See the [Token refresh](#token-refresh) section below for the
sequence diagram.)

The `POST /api/auth/refresh-token` endpoint does **not** exist in the
backend. Kong has a placeholder route for it (legacy clients), but the
backend returns 404 — refresh is always client-side.

#### Admin API operations

| Operation | Endpoint | Purpose |
|---|---|---|
| Get user | `GET /admin/realms/<realm>/users/{id}` | Fetch user profile |
| Create user | `POST /admin/realms/<realm>/users` | Provision new user |
| Update user | `PUT /admin/realms/<realm>/users/{id}` | Sync profile changes |
| Delete user | `DELETE /admin/realms/<realm>/users/{id}` | Deactivate account |

**Service code**

- Backend: `components/shared/lib/keycloak-auth-service.js`,
  `components/gov-chat-backend/src/host/identity/keycloak-proxy-service.js`,
  `components/gov-chat-backend/src/host/http/middleware/keycloak-auth-middleware.js`,
  `components/gov-chat-backend/src/host/identity/user-provisioning-service.js`.
- Frontend: `components/gov-chat-frontend/src/services/keycloakAuthService.js`.
- Mobile: `lib/services/keycloak/keycloak_service.dart`.

---

### 8. Client → Kong → Backend (API Gateway)

**Protocol:** HTTPS (TLS termination at NGINX).

**Kong configuration:** `api-gateway-solution/new-config/kong_config.json`
(DB-less declarative; reloaded via `restore-kong-config.sh`).

#### Live routes (from `kong_config.json`)

| Route | Service | Upstream | `strip_path` |
|---|---|---|---|
| `/api` (fallback) | express-api | backend:3000 | false |
| `/api/auth` | express-api | backend:3000 | false |
| `/api/auth/login` | express-api | backend:3000 | false (legacy placeholder, returns 404) |
| `/api/auth/refresh-token` | express-api | backend:3000 | false (legacy placeholder, returns 404) |
| `/api/me` | express-api | backend:3000 | false |
| `/api/queries` | express-api | backend:3000 | false |
| `/api/queries/stream` | express-api | backend:3000 | false |
| `/api/services` | express-api | backend:3000 | false |
| `/api/service-categories` | express-api | backend:3000 | false |
| `/api/database` | express-api | backend:3000 | false |
| `/api/analytics` | express-api | backend:3000 | false |
| `/api/security` | express-api | backend:3000 | false |
| `/api/admin` | express-api | backend:3000 | false |
| `/api/chat`, `/api/chat/folders/*`, `/api/chat/conversations/*` | express-api | backend:3000 | false |
| `/api/files`, `/api/files/` | document-repository | document-repository:3001 | false |
| `/api/labels`, `/api/labels/` | document-repository | document-repository:3001 | false |
| `/auth` | keycloak | keycloak:8080 | **true** (Kong strips `/auth` before forwarding) |
| `/grafana` | grafana | grafana:3000 | false |

#### SSE streaming configuration (critical)

For `/api/queries/stream` Kong must not buffer the response — chat answers
would otherwise "hang" until the upstream closes, then dump in one block.
The current Kong route relies on the **global** plugin defaults; verify the
`response_buffering` setting on the `queries-stream-route` is `false` and
`read_timeout` is at least `3600000` (1 hour) before going live.

> **Failure mode if `response_buffering` is left at the default `true`:**
> the SSE stream is buffered until the upstream closes — the chat UI appears
> frozen, then the entire answer dumps at once. Always set `false` for
> `/api/queries/stream`.

#### Kong plugins applied

| Plugin | Purpose | Notes |
|---|---|---|
| Rate Limiting | Prevent abuse | `kong-rate-limit.sh` helper |
| CORS | Cross-origin headers | `CORS_ALLOWED_ORIGINS` |
| Prometheus | Metrics export | `/metrics` |
| Request Transformer | Header rewrite | `X-Forwarded-For`, etc. |

JWT validation is performed at the backend, not at the gateway (the gateway
would need Keycloak's JWKS).

#### Health checks

```bash
# From inside the Docker network
curl -s http://kong:8001/health

# List live routes from anywhere with admin port exposed (internal only)
curl -s http://kong:8001/routes | jq '.data[].paths'
```

#### NGINX configuration (`api-gateway-solution/nginx/`)

- TLS termination (SSL certificates from `secrets/ssl/`, gitignored).
- Reverse proxy to Kong on port 8000.
- ModSecurity WAF (CRS rules under `modsec-rules/`).
- WebSocket / SSE passthrough (`proxy_buffering off`).
- Static SPA file serving (built Vue assets).

**Service code**

- Kong: `api-gateway-solution/new-config/manage-kong-config.sh`,
  `api-gateway-solution/new-config/restore-kong-config.sh`.
- NGINX: `api-gateway-solution/nginx/conf/default.conf.template`,
  `api-gateway-solution/nginx/entrypoint.sh`.

---

### 9. Translation Services

**Protocol:** HTTPS (REST API).

#### Two backends, one service

The `components/gov-chat-backend/src/host/chat/translation-service.js` module exposes a single API and
dispatches to a pluggable backend chosen by `TRANSLATION_BACKEND`:

| Backend | Use case | Source |
|---|---|---|
| `cpu` | Offline, sovereign — NLLB-200 (`Xenova/nllb-200-distilled-600M`) in-process | `components/gov-chat-backend/src/adapters/cpu-translation/translation.js` |
| `gpu` | vLLM with the translation model (`VLLM_TRANSLATION_MODEL_ID`, default `google/gemma-3-4b-it`) | `components/gov-chat-backend/src/adapters/vllm/translation.js` |
| `auto` (default) | Probe the GPU, retrying with backoff inside a bounded readiness window, then fall back to the CPU | dispatcher |

The actual translation model is `VLLM_TRANSLATION_MODEL_ID` (e.g.
`google/gemma-3-4b-it`, `google/translategemma-4b-it`, or
`google/translategemma-12b-it`). See `env` lines 190-212 for the
recommended options.

> **Earlier docs described Google Cloud Translation API as "primary".**
> That was the case in v1.x; the current production path is vLLM
> (`TRANSLATION_BACKEND=gpu|auto`) for sovereignty. Google Cloud is not
> part of the current code path; if you need it, run your own
> `components/gov-chat-backend/src/adapters/cpu-translation/translation.js`
> backend that calls the Google API.

#### Backend endpoints

| Endpoint | Purpose | Method |
|---|---|---|
| `/api/translate` | Translate plain text | POST |
| `/api/translate/markdown` | Translate Markdown (preserves formatting) | POST |
| `/api/queries/stream` | Auto-translate response — per-unit translated `chunk` frames with the flag on; a single `translation` frame only on the English-then-flip path (`STREAMING_TRANSLATION_ENABLED=0`) | POST |

#### Translation flow in SSE (the English-then-flip path)

```
The model's English answer is complete
  ↓
Backend streams chunks (type: "chunk")
  ↓
Backend calls translationService (the answer is complete)
  ↓
Backend sends the translation event (type: "translation")
  ↓
Backend sends the done event (type: "done")
  ↓
Frontend/Mobile replaces content with translated text
```

When `STREAMING_TRANSLATION_ENABLED=1`, the translation is streamed
*during* generation (issue #829) instead of an English-then-flip pattern: the
translated units ride the `chunk` frames and NO `translation` frame is
emitted. The flow above is the English-then-flip path; the default
answering path streams per-unit, whose per-unit relay needs a GPU-backed translator
and whose end-of-stream leg is GPU-only (skipped, `gpu_not_configured`,
when no GPU translation API is configured — no `translation` frame then
either).

#### Environment variables

| Variable | Purpose | Default |
|---|---|---|
| `TRANSLATION_BACKEND` | `auto` / `gpu` / `cpu` | `auto` |
| `VLLM_TRANSLATION_ENDPOINT` | vLLM translation URL | `http://vllm-translation-guardrail:9031` |
| `VLLM_TRANSLATION_MODEL_ID` | Translation model | `google/gemma-3-4b-it` |
| `TRANSLATION_CACHE` | `on` enables Redis cache | (unset / off) |
| `TRANSLATION_CACHE_HOST` | Redis host for cache | `localhost` |
| `TRANSLATION_CACHE_PORT` | Redis port | `6379` |
| `TRANSLATION_CACHE_PASSWORD` | Redis password | (none) |
| `STREAMING_TRANSLATION_ENABLED` | Stream translation during generation | `1` |
| `TRANSLATION_THREADS` | CPU thread pool size | `4` |
| `TRANSLATION_BATCHES` | Parallel batches | `5` |

**Service code:** `components/gov-chat-backend/src/host/chat/translation-service.js`,
`components/gov-chat-backend/src/adapters/cpu-translation/translation.js`,
`components/gov-chat-backend/src/adapters/vllm/translation.js`.

---

### 10. Dataprep ↔ ArangoDB (Document Ingestion)

**Protocol:** HTTP (`arangojs` driver) + internal OPEA orchestration.

**Purpose:** chunk, embed, and label documents from the document-repository.

#### Dataprep pipeline

```
Document Repository (triggers ingestion)
  ↓
Dataprep Service (dataprep-arango-service:5000)
  ↓
Content Extraction (Docling, pdfminer, etc.)
  ↓
Text Splitting (RecursiveCharacterTextSplitter)
  ↓
Label Assignment (LLM-based / embedding-based / BM25)
  ↓
Embedding Generation (TEI service)
  ↓
ArangoDB Storage:
  - `<GRAPH>_SOURCE` collection (document + vector)
  - `<GRAPH>_LINKS_TO` edges (knowledge-graph links)
  - `<GRAPH>_HAS_SOURCE` edges (links source docs to chunks)
  - ingestion_log (per-chunk progress)
```

#### Labelling strategies (illustrative — actual code in `genieai_dataprep_arangodb.py`)

1. **LLM-based** (default for `LABELING_STRATEGY=llm`): the LLM is asked
   to assign 1–4 relevant labels per chunk. The system prompt is
   `LABEL_SELECTOR_SYSTEM_PROMPT` (ENV-tunable).
2. **Embedding-based** (`LABELING_STRATEGY=embedding`): cosine similarity
   between the chunk embedding and label embeddings; threshold
   `EMBEDDING_LABEL_THRESHOLD`.
3. **BM25-based** (`LABELING_STRATEGY=bm25`): keyword scoring against the
   label text.

The actual code lives in
`genie-ai-overlay/dataprep/genieai_dataprep_arangodb.py`; the snippets in
earlier docs were abridged. Read the source for the live defaults.

#### Contextual retrieval (optional)

`CONTEXTUAL_RETRIEVAL_ENABLED=true` (default) prepends an LLM-generated
context prefix to each chunk before embedding and labelling. Two modes:
`per_chunk` (default; one call per chunk) or `doc_level` (one call per doc).
See `DATAPREP_CONTEXTUAL_MAX_TOKENS` (default `512`) — earlier docs
hardcoded `200`, which truncated JSON under vLLM load and caused
`JSONDecodeError` → raw-chunk fallback.

#### Authentication

Dataprep uses a **service account** (`client_credentials` grant) to call
the backend. It obtains labels from `/api/service-categories`. The service
account is provisioned in Keycloak via `keycloak-config-cli`:

```python
# genie-ai-overlay/dataprep/keycloak_service_account.py
async def get_service_account_token():
    async with aiohttp.ClientSession() as session:
        async with session.post(
            f"{KEYCLOAK_URL}/realms/{REALM}/protocol/openid-connect/token",
            data={
                "grant_type": "client_credentials",
                "client_id": KC_DATAPREP_CLIENT_ID,
                "client_secret": KC_DATAPREP_CLIENT_SECRET,
            }
        ) as response:
            return await response.json()
```

**Service code**

- Dataprep: `genie-ai-overlay/dataprep/genieai_dataprep_arangodb.py`,
  `genieai_dataprep_microservice.py`.
- Keycloak SA: `genie-ai-overlay/dataprep/keycloak_service_account.py`.

---

## Communication Protocols

### HTTP / REST

All synchronous request-response communication uses REST APIs over
HTTP/HTTPS:

- Frontend/Mobile → Backend: Axios (JS), `http` package (Dart).
- Backend → Agent service: Axios (Node.js).
- Backend → Document Repository: Axios (Node.js).
- Backend → Keycloak: Axios (Node.js).
- Backend → Translation: Axios (Node.js).

**Standard response format**

```json
{
  "data": { ... },
  "error": null,
  "meta": {
    "timestamp": "2025-01-12T10:00:00Z",
    "requestId": "uuid"
  }
}
```

**Error response format**

```json
{
  "error": {
    "code": "QUERY_VALIDATION_ERROR",
    "message": "Invalid query parameters",
    "details": { ... }
  }
}
```

### Server-Sent Events (SSE)

**Use case:** Real-time streaming of the run's answer to the client.

**Endpoint:** `POST /api/queries/stream`

**Event types**

| Type | Payload | Purpose |
|---|---|---|
| `chunk` | `{ content: "text" }` | Incremental LLM token |
| `metadata` | `{ source_documents: [...], confidence_score: 0.85 }` | Citation + confidence |
| `translation` | `{ content: "translated text" }` | Final translation (replaces chunks) |
| `done` | `{ queryId: "abc123" }` | Stream complete |
| `error` | `{ message: "Error description" }` | Stream-level error |

**SSE format**

```
data: {"type":"chunk","content":"Hello"}

data: {"type":"metadata","source_documents":[...],"confidence_score":0.9}

data: {"type":"done","queryId":"abc123"}
```

**Keepalive:** SSE comments (`: ping`) sent every 15s to prevent connection
timeout.

**Frontend implementation (Fetch API)**

```javascript
const response = await fetch('/api/queries/stream', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
  body: JSON.stringify(queryData)
});

const reader = response.body.getReader();
const decoder = new TextDecoder();

while (true) {
  const { done, value } = await reader.read();
  if (done) break;

  const chunk = decoder.decode(value);
  const lines = chunk.split('\n');

  for (const line of lines) {
    if (!line.startsWith('data: ')) continue;
    const data = JSON.parse(line.slice(6));
    // Handle event by type
  }
}
```

**Mobile implementation (`http.Client.send` + `SseParser`)**

```dart
final request = http.Request('POST', Uri.parse('$baseUrl/api/queries/stream'))
  ..headers['Authorization'] = 'Bearer $token'
  ..headers['Content-Type'] = 'application/json'
  ..body = jsonEncode(queryData);

final streamedResponse = await httpClient.send(request);

await for (final chunk in streamedResponse.stream.transform(utf8.decoder)) {
  for (final event in SseParser.parseChunk(chunk)) {
    switch (event) {
      case SseChunkEvent():        appendContent(event.content);
      case SseMetadataEvent():     updateSources(event.sourceDocuments);
      case SseTranslationEvent():  replaceContent(event.content);
      case SseDoneEvent():         saveQuery(event.queryId);
      case SseErrorEvent():        showError(event.message);
    }
  }
}
```

### Direct Database Connections

- Backend → ArangoDB: `arangojs` driver (HTTP-based).
- Backend → Redis: `ioredis` driver (TCP-based) — translation cache and provisioning invalidation pub/sub.
- Document-repository → ArangoDB: `arangojs` (file metadata, ingestion_log).

**No other service** connects directly to databases — all access goes
through either the backend or document-repository.

---

## Data Flow Diagrams

### RAG pipeline flow

```mermaid
sequenceDiagram
    participant C as Client
    participant N as NGINX
    participant K as Kong
    participant B as Backend
    participant A as Agent Service

    C->>N: POST /api/queries/stream
    N->>K: forward
    K->>B: forward
    B->>A: POST /v1/runs

    Note over A: Governed run:<br/>1. Query preparation<br/>2. Retrieval (via retrieval-service)<br/>3. Drafting (streamed deltas)<br/>4. Grounding verdict

    A-->>B: Seam events
    B-->>K: SSE: chunks
    K-->>N: SSE: chunks
    N-->>C: SSE: chunks

    Note over B: Backend translates (if needed)
    B-->>C: SSE: translation
```

### Authentication flow

```mermaid
sequenceDiagram
    participant C as Client
    participant K as Keycloak
    participant B as Backend
    participant DB as ArangoDB

    C->>K: 1. OIDC Authorize (/auth)
    Note over C,K: 2. User logs in
    K-->>C: 3. Redirect + auth code
    C->>K: 4. Token exchange (oidc-client-ts)
    Note right of K: NOT a backend callback<br/>OIDC client handles it directly
    K-->>C: 5. JWT (access + refresh)

    Note over C: 6. Store token in JS memory<br/>(disk copies: per-tab sessionStorage +<br/>the renew handoff entry in localStorage)

    C->>B: 7. API request with Bearer <jwt>
    B->>K: 8. Fetch JWKS (cached)
    B->>B: 9. Validate JWT signature + claims
    B->>DB: 10. Provision user (UPSERT by iss#sub)
    DB-->>B: ok
    B-->>C: 11. Response
```

**Token refresh** is automatic before expiry and handled entirely
client-side by `oidc-client-ts` / `flutter_appauth`:

```mermaid
sequenceDiagram
    participant C as Client<br/>(oidc-client-ts)
    participant K as Keycloak
    C->>K: POST /token (grant_type=refresh_token)
    K-->>C: new access_token (silent, next call)
```

### SSE streaming flow

```mermaid
sequenceDiagram
    participant C as Client
    participant N as NGINX
    participant K as Kong
    participant B as Backend
    participant A as Agent Service

    C->>N: POST /api/queries/stream
    N->>K: forward
    K->>B: forward
    B->>A: POST /v1/runs

    A-->>B: Seam: text deltas
    B-->>K: SSE: chunk
    K-->>N: SSE: chunk
    N-->>C: SSE: chunk

    A-->>B: Seam: verdict + usage record
    B-->>K: SSE: metadata (+ agent_verdict)
    K-->>N: SSE: metadata (+ agent_verdict)
    N-->>C: SSE: metadata (+ agent_verdict)

    Q-->>B: SSE: done
    B-->>K: SSE: done
    K-->>N: SSE: done
    N-->>C: SSE: done

    Note over B: Backend: translationService.translate()
    B-->>K: SSE: translation
    K-->>N: SSE: translation
    N-->>C: SSE: translation
```

### Document ingestion flow

```mermaid
sequenceDiagram
    participant U as Admin User<br/>(Browser)
    participant D as Document Repo<br/>:3001
    participant P as Dataprep<br/>:5000

    U->>D: POST /api/files (multipart)

    Note over D: 1. ClamAV scan<br/>(clamdscan)
    Note over D: 2. Extract text<br/>(Docling, etc.)

    D-->>U: { fileId, metadata }

    D->>P: 3. Trigger ingestion

    Note over P: 4. Fetch labels<br/>GET /api/service-categories<br/>(Keycloak SA token)
    Note over P: 5. Chunk content
    Note over P: 6. Assign labels
    Note over P: 7. Generate embeddings (TEI)
    Note over P: 8. Store in ArangoDB

    P-->>D: ingestionStatus
    D-->>U: { ingestionStatus }
```

---

## Authentication & Authorization

### Transport security

| Layer | Protocol | Termination |
|---|---|---|
| External → NGINX | HTTPS (TLS 1.3) | NGINX |
| NGINX → Kong | HTTP (internal) | — |
| Kong → Services | HTTP (internal) | — |
| Services → Databases | HTTP/HTTPS (internal) | — |

**Internal network:** Docker bridge network (`genieai_network`) — all
inter-service traffic is unencrypted within the cluster.

**SSL certificates:** stored in `secrets/ssl/` (gitignored).

### Authentication

| Service | Method | Token source |
|---|---|---|
| Frontend/Mobile → Backend | Bearer JWT | Keycloak OIDC |
| Backend → Keycloak (Admin API) | Bearer JWT | Service account |
| Dataprep → Backend | Bearer JWT | Service account (`client_credentials`) |
| Backend → ArangoDB | Basic auth | `ARANGO_USER` / `ARANGO_PASSWORD` |
| Backend → Redis | Optional password | `TRANSLATION_CACHE_PASSWORD` |

**JWT validation:** backend validates the JWT signature against the Keycloak
JWKS endpoint (`components/shared/lib/keycloak-auth-service.js`); checks signature,
expiry and issuer (no audience check — audience binding is opt-in and not enabled by the backend).

### Authorization

**Role-Based Access Control (RBAC):** Keycloak realm roles.

| Role | Permissions |
|---|---|
| `user` (default) | Chat, profile management, own analytics |
| `admin` | Document upload, label management, all analytics |
| `service-account` | Dataprep (label fetch only) |

### CORS configuration

**Kong Gateway:** applied at the gateway level (`CORS_ALLOWED_ORIGINS`).

**Backend dev mode:** `cors()` middleware (effectively bypassed in
production because Kong is in front).

---

## Service Discovery & Routing

### Docker Compose (single-node)

**Service naming:** Docker internal DNS (service names as hostnames).

```yaml
services:
  backend:
    # Accessible as "http://backend:3000" from other containers
  agent-service:
    # Accessible as "http://agent-service:8010" from the backend only
```

**Environment variables:** each service reads its dependencies from the
`env` file (Docker Compose passes them via `env_file` or `environment:`).

### Docker Swarm (multi-node)

**Service placement:** node labels control where services run.

```bash
docker node update --label-add gpu=true gpu-node
docker node update --label-add gateway=true gateway-node
docker node update --label-add genieai=true genieai-node
```

**Placement constraints** (`docker-compose.yaml`):

```yaml
deploy:
  placement:
    constraints:
      - node.labels.gateway == true  # Kong, NGINX
      - node.labels.genieai == true  # Backend, Frontend
      - node.labels.gpu == true      # vLLM, TEI, dataprep-arango (the model + ingestion tier)
```

**Service discovery:** Swarm internal DNS + overlay network (`genieai_network`).

### Kong gateway routing

**Static configuration:** `api-gateway-solution/new-config/kong_config.json`.

**Verify the live Kong routes match the file** (useful after a deploy):

```bash
# From the host (compose project checked out):
docker compose exec kong curl -s http://localhost:8001/routes | jq '.data[].paths[]'
# or, on a Swarm venue (the task container idiom):
docker exec "$(docker ps --filter name=genieai_kong -q | head -1)" curl -s http://localhost:8001/routes | jq '.data[].paths[]'
```

Compare against `jq '.routes[].paths' api-gateway-solution/new-config/kong_config.json`.

**Service definitions:** Kong has 4 services (`express-api`,
`document-repository`, `keycloak`, `grafana`) — see the [live routes
table](#live-routes-from-kong_configjson) above.

**Health checks:** Kong passive health checking (429, 500, 503 → mark
unhealthy); active checks are configured but disabled by default.

**Load balancing:** round-robin (default).

---

## Error Handling & Resilience

### Backend error handling

**Global error handler** (inline in `components/gov-chat-backend/src/host/main.js:540-577`; the logging payload is trimmed here):

```javascript
app.use((err, req, res, _next) => {
  logger.error(`Error processing ${req.method} ${req.url}:`, {
    error: err.message, stack: err.stack, method: req.method, url: req.url, ip: req.ip /* … */
  });
  // Typed errors (AppError subclasses) carry their own status code; an
  // explicit `body` object (e.g. VlUnavailableError) forwards verbatim;
  // a 4xx message is the typed client contract; a 5xx-carrying fault is
  // masked to the fixed sentence (#2964).
  if (err.statusCode) {
    if (err.body && typeof err.body === 'object') {
      return res.status(err.statusCode).json(err.body);
    }
    if (err.statusCode < 500) {
      return res.status(err.statusCode).json({ message: err.message });
    }
  }
  res.status(err.statusCode || 500).json({
    message: INTERNAL_ERROR_MESSAGE,
    error: process.env.NODE_ENV === 'development' ? err.message : undefined
  });
});
```

**Agent leg error handling** (`components/gov-chat-backend/services/agent-frame-writer.js`):

```javascript
if (error?.code === 'ECONNABORTED' || error?.code === 'ERR_CANCELED') {
  res.status(504).json({ error: 'AGENT_SERVICE_UNAVAILABLE', message: AGENT_SERVICE_TIMEOUT_MESSAGE });
  return;
}
res.status(502).json({ error: 'AGENT_SERVICE_UNAVAILABLE', message: AGENT_SERVICE_UNAVAILABLE_MESSAGE });
```

### Timeout configurations

| Service | Timeout | Reason |
|---|---|---|
| Kong → Backend | 60s (read) | Standard API calls |
| Kong → Backend (stream) | 3600s (1h) | SSE long-running queries |
| Backend → Agent service | 3600s (1h) | The upstream run timeout (`AGENT_UPSTREAM_TIMEOUT_MS`, default `3600000`) |
| Backend → Translation | 3600s (1h) | Long documents (default `TRANSLATION_TIMEOUT_MS`, from `TRANSLATION_TIMEOUT_DEFAULT_MS = 3600000` at `components/shared/lib/translation-timeout-knob.js:16`, parsed at `components/gov-chat-backend/src/host/chat/translation-service.js:45`) |
| Backend → ArangoDB | 30s | Database queries |

### Retry logic

**Backend → Agent service:** no retry logic is implemented today. The
frame writer (`components/gov-chat-backend/services/agent-frame-writer.js`) dials the
run with the effective upstream timeout (`AGENT_UPSTREAM_TIMEOUT_MS`, default `3600000`).
Add retries only when there is a real outage to mitigate.

**Kong → Backend:** passive retry (mark unhealthy, retry after health check
passes).

### Circuit breakers

**Kong:** passive health checking (no active circuit-breaker plugin
configured).

**Backend:** **no circuit breaker is wired today.** Earlier docs showed a
proposed snippet using `opossum` or `circuit-breaker`; that is not yet in
production. Add one only when there is a real outage to mitigate.

---

## Security Considerations

### Secrets management

**Environment variables** (`.env` file, gitignored):

```bash
# Database passwords
ARANGO_PASSWORD=...
POSTGRES_PASSWORD=...
TRANSLATION_CACHE_PASSWORD=...   # only used when TRANSLATION_CACHE=on

# Keycloak secrets
KEYCLOAK_ADMIN_PASSWORD=...
KEYCLOAK_CLIENT_SECRET=...
KC_DATAPREP_CLIENT_SECRET=...
KEYCLOAK_PROXY_CLIENT_SECRET=...

# API keys
HUGGING_FACE_HUB_TOKEN=...
```

**Docker secrets** (Swarm mode):

```bash
echo "secret_value" | docker secret create arango_password -
# Reference in docker-compose.yaml:
secrets:
  arango_password:
    external: true
```

### Rate limiting

**Kong plugin:** applied globally (`kong-rate-limit.sh`).

```json
{
  "rate_limiting": {
    "minute": 1000,
    "hour": 10000,
    "policy": "local",
    "limit_by": "consumer"
  }
}
```

**Backend rate limiting:** `express-rate-limit` is available as a
fallback, but is not active in production (Kong handles it).

### Monitoring & Observability

**Logging**

- Backend: Winston console transport (`components/shared/lib/logger.js:51-58`; stdout, errors on stderr).
- Frontend: console (dev only).
- Mobile: `talker` logger (local file + stderr).
- OPEA services: Python `logging` module.

**Centralised log storage:** VictoriaLogs via the OTel Collector
(`fluentd` driver → OTel Collector fluent_forward receiver on port 24224,
localhost only). All services use the `fluentd` logging driver; Docker dual
logging keeps `docker logs` working too.

**Metrics**

- Kong: Prometheus metrics at `kong:8001/metrics` (internal only).
- Backend: OTel SDK (`components/gov-chat-backend/src/host/tracing.js`, `components/gov-chat-backend/src/host/observability/db-tracing.js`; PII redaction in
  `components/shared/lib/tracing-pii.js`) +
  Prometheus metrics (`components/shared/lib/metrics.js`).
- OPEA services: OTel SDK (`genie-ai-overlay/tracing.py`) emitting per-RAG
  stage spans.

### Health checks

| Service | Endpoint | Purpose |
|---|---|---|
| Backend | `/api/health` | Basic liveness (status, serverTime, uptime) |
| Document Repository | `/health` | Basic liveness (status, timestamp, uptime, env, version) |
| Agent Service | `/health`, `/ready` | Run-tier health; `/ready` names a runtime refusal 503 |
| Kong | `/health` | Gateway status |
| Keycloak | `/health/ready` | Realm ready |

---

## Related

| You want to… | Read |
|---|---|
| Deploy the stack (Compose / Swarm / Ansible) | [Deployment](/docs/deploy/) |
| Trace a request through the RAG pipeline | [Observability](/docs/observe/) |
| Look up an environment variable | [Environment variables](/docs/reference/env-vars/) |
| Find where a route or service lives in code | [Source Tree Analysis](/docs/reference/source-tree-analysis/) |
| Set up a local dev environment | [Build and run locally](/docs/contribute/build-and-run/) |
| Understand the high-level system diagram | [Architecture Overview](/docs/architecture/architecture/) |
