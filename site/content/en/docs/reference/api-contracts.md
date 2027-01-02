---
title: 'Backend HTTP API'
weight: 2
description: 'Every public endpoint with request/response shape, auth requirement, and error semantics.'
mode: reference
persona: developer
owner: docs-stewards
last_reviewed: 2026-12-24
aliases:
  - /docs/backend/api-contracts-backend/
pins:
  - "api-gateway-solution/new-config/kong_config.json:560: rate-limiting"
  - "components/document-repository/src/middlewares/keycloak-auth-middleware.js:192: const authorizeRole = (allowedRoles) => {"
  - "components/gov-chat-backend/src/host/admin/database-operations-service.js:91: async backupDatabase() {"
  - "components/gov-chat-backend/src/host/admin/database-operations-service.js:353: async optimizeDatabase() {"
  - "components/gov-chat-backend/src/host/http/middleware/keycloak-auth-middleware.js:35: const PUBLIC_PATHS = ["
  - "components/gov-chat-backend/src/host/http/middleware/keycloak-auth-middleware.js:149: if (user.deleted === true) {"
  - "components/gov-chat-backend/src/host/http/middleware/keycloak-auth-middleware.js:260: !roles.includes('admin')"
  - "components/gov-chat-backend/src/host/http/routers/admin-routes.js:57: router.use(keycloakAuthMiddleware.authenticate);"
  - "components/gov-chat-backend/src/host/http/routers/database-operations-routes.js:8: router.use(keycloakAuthMiddleware.authenticate);"
  - "components/gov-chat-backend/src/host/http/routers/user-routes.js:24: fileSize: 10 * 1024 * 1024"
  - "components/gov-chat-backend/src/host/http/routers/user-routes.js:91: 'User not found'"
  - "components/gov-chat-backend/src/host/http/routers/user-routes.js:290: router.put('/', keycloakAuthMiddleware"
  - "components/gov-chat-backend/src/host/identity/user-profile-service.js:180: customSettings exists"
  - "components/gov-chat-backend/src/host/main.js:125: CORS configuration"
  - "components/shared/lib/metrics-middleware.js:29: ENABLE_METRICS === 'false'"
  - "components/gov-chat-backend/src/host/http/middleware/keycloak-auth-middleware.js:113: TOKEN_INVALID"
  - "components/gov-chat-backend/src/host/http/middleware/keycloak-auth-middleware.js:142: PROVISIONING_FAILED"
  - "components/gov-chat-backend/src/host/http/middleware/keycloak-auth-middleware.js:227: TOKEN_EXPIRED"
  - "components/gov-chat-backend/src/host/http/middleware/keycloak-auth-middleware.js:234: TOKEN_INVALID"
  - "components/gov-chat-backend/src/host/http/middleware/keycloak-auth-middleware.js:242: INTERNAL_ERROR"
  - "components/gov-chat-backend/src/host/http/routers/query-routes.js:373: STREAMING_DISABLED"
  - "components/gov-chat-backend/src/host/http/routers/query-routes.js:439: STREAM_ERROR"
  - "components/gov-chat-backend/src/host/main.js:60: 'http', 'routers', '*.js'"
  - "components/gov-chat-backend/src/host/main.js:200: file: 'chat-history-routes',"
  - "components/gov-chat-backend/src/host/main.js:276: Block access to sensitive paths"
  - "components/gov-chat-backend/src/host/main.js:277: app.use((req, res, next) => {"
  - "components/gov-chat-backend/src/host/main.js:364: bodyParser.json"
  - "components/gov-chat-backend/src/host/main.js:579: 404 handler"
  - "components/gov-chat-backend/src/host/main.js:580: app.use((req, res) => {"
  - "components/gov-chat-backend/src/host/weather/weather-service.js:206: CITY_NOT_FOUND"
---

## Purpose

This page is the **canonical HTTP API reference** for the GENIE.AI backend
(`gov-chat-backend`). For each endpoint: the path, the HTTP method, the
required auth, the request shape, the response shape, and the error
semantics.

For the narrative version with worked examples, see this page itself — this is the single source of truth for the HTTP API.

## Component

`components/gov-chat-backend/` (Node.js 22, Express, JWT, winston).
**Base URL**: `https://<domain>/api` (via Kong Gateway on Compose/Swarm; via the Envoy Gateway `HTTPRoute` on Kubernetes).
**Internal port**: 3000 (not exposed in Swarm).
**OpenAPI**: `/api-docs` (Swagger UI served from the BFF itself).

> **Sibling services are documented separately.** The `/api/files` and
> `/api/labels` endpoints are served by `document-repository` — a different
> Node.js process with its own auth middleware
> (`authorizeRole(['Admin', 'dataprep-service'])`) and its own deployment
> boundary. The schemas here cover the BFF only.

## Before you start

Before integrating against this API, confirm the following prerequisites
are in place. An integrator who skips this section typically hits a
`UNAUTHENTICATED` (401) or `FORBIDDEN` (403) on the first call and wastes
time guessing what is wrong.

**Required**

- A reachable deployment. The public URL is `https://<domain>/api` where
  `<domain>` is set by `NGINX_PUBLIC_DOMAIN` (defined in the root `env`
  template). For local development the BFF listens on `http://localhost:3000`
  and Swagger is reachable at `http://localhost:3000/api-docs`.
- A Keycloak realm and client. The BFF validates tokens issued by
  `KEYCLOAK_URL/realms/<KEYCLOAK_REALM>` against the OIDC issuer configured
  by `KEYCLOAK_URL` and `KEYCLOAK_REALM`. The realm, client ID, and admin
  credentials live in `.env`; see
  [Keycloak Admin Guide](/docs/configure/keycloak-admin-guide/) for how to
  obtain them.
- An OIDC flow that produces a Bearer access token. The BFF accepts tokens
  from any standard OIDC flow:
  - **Authorization Code + PKCE** for end-user apps (web, mobile) — recommended.
  - **Client Credentials** for service-to-service calls (dataprep,
    document-repository, cron jobs).
  - **Resource Owner Password Credentials (ROPC)** is supported but disabled
    in production realms for security reasons; enable it only temporarily
    for tests, then revert. The agent playbook for this lives in
    `.claude/rules/SERVER-TESTING.md` (developer-internal, not published).
- Kong is routing `/api/*` to the backend. The express-api service in
  `api-gateway-solution/new-config/kong_config.json` (`/api` catch-all plus
  named routes for `/api/auth`, `/api/me`, `/api/queries`, etc.) must be
  applied.

**For admin endpoints (`/api/admin/*`)**

- A user with the realm role `admin` assigned (lowercase — verified in
  `components/gov-chat-backend/src/host/http/middleware/keycloak-auth-middleware.js:260`).

**Recommended**

- The OpenAPI JSON (`GET /api-docs.json`) — a programmatic copy of all the
  schemas below, refreshed on every BFF restart. Useful for client code
  generation and contract tests. Its `servers[0].url` is **relative** (`/`):
  the base comes from wherever you fetch the spec, and Swagger UI's
  Try-it-out therefore targets the origin the docs page is served from
  (same-origin, in dev and behind the gateway) — no per-deployment
  configuration. A client generator must be given a host of its own. The
  document-repository spec (the `/api/files` endpoints are served by that
  service, not by the BFF) follows the same relative default.

## Verify your setup

Two smoke tests prove the wiring is correct end-to-end. The first must
succeed without a token (public); the second must fail with the documented
error code.

```bash
# 1. Public probe — GET /api/health is on the public-path allowlist
curl -sk -w "\nHTTP %{http_code}\n" \
  "https://<domain>/api/health"
# Expected:
# {"status":"ok","serverTime":"2026-09-18 12:34:56","uptime":42 seconds}
# HTTP 200

# 2. Auth probe — without a token, /api/me returns UNAUTHENTICATED (not UNAUTHORIZED)
curl -sk -w "\nHTTP %{http_code}\n" \
  "https://<domain>/api/me"
# Expected:
# {"error":"TOKEN_INVALID","message":"Missing or malformed Authorization header","details":{}}
# HTTP 401
```

If the second call returns `UNAUTHORIZED` instead of `TOKEN_INVALID`, you
are on an old release — the error code was renamed to align with the
middleware contract; see [Error response format](#error-response-format).

## How to call these endpoints

Every authenticated endpoint expects a Keycloak-issued Bearer token in the
`Authorization` header. Attach it on every request:

```bash
TOKEN="$(curl -sk -X POST \
  "$KEYCLOAK_URL/realms/$KEYCLOAK_REALM/protocol/openid-connect/token" \
  --data-urlencode "grant_type=password" \
  --data-urlencode "client_id=$KEYCLOAK_CLIENT_ID" \
  --data-urlencode "username=$USERNAME" \
  --data-urlencode "password=$PASSWORD" \
  | python3 -c 'import sys,json;print(json.load(sys.stdin)["access_token"])")"

curl -sk -H "Authorization: Bearer $TOKEN" \
  "https://<domain>/api/me" | jq .
```

Refresh on `401` (any error code in the `TOKEN_*` family). The BFF rejects
`UNAUTHENTICATED` (missing/invalid token) and `TOKEN_EXPIRED` (valid but
past expiry) as 401; clients should not retry with the same token — request
a new one from Keycloak instead.

## Conventions

| Element      | Convention                                                                                                                                        |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| Base URL     | `${VUE_APP_API_URL}` = `/api` (proxied by Kong / Nginx)                                                                                           |
| Auth         | Keycloak JWT in `Authorization: Bearer <token>` unless `Allow public`                                                                             |
| Content-Type | `application/json` for request and response bodies                                                                                                |
| Errors       | `{ "message": "<msg>" }` for typed errors; `{ "error": "<CODE>", "message": "<msg>" }` for explicit route-level errors (no `details` field today) |
| ID format    | UUID v4 for new entities, MongoDB ObjectId-compatible string otherwise                                                                            |
| Timestamps   | ISO-8601 in UTC                                                                                                                                   |

## Allowlist — public paths (no auth required)

| Path                            | Purpose                                    |
| ------------------------------- | ------------------------------------------ |
| `GET /api/health`               | Liveness probe                             |
| `GET /robots.txt`               | Web crawler policy                         |
| `GET /`                         | Service banner (lists available endpoints) |
| `GET /sitemap.xml`              | Empty sitemap (SPA renders client-side)    |
| `GET /api-docs`                 | Swagger UI                                 |
| `GET /api-docs.json`            | OpenAPI JSON                               |
| `GET /api-docs/`                | Swagger UI (trailing-slash form)           |
| `GET /api/auth/callback`        | OIDC Authorization-Code callback target    |
| `GET /api/auth/logout/callback` | OIDC post-logout redirect target           |
| `GET /Uploads/*`                | Legacy static serving (Kong-enforced auth) |

The Keycloak auth middleware explicitly bypasses JWT verification for these
paths (`components/gov-chat-backend/src/host/http/middleware/keycloak-auth-middleware.js:35-43`). Probes, documentation, and the
OIDC redirect flow work without an access token.

> **Do not assume these paths exist on the BFF.** `/api/auth/callback` and
> `/api/auth/logout/callback` are allowlisted for the auth middleware only.
> The actual handler is normally served by Keycloak itself via Kong's
> `keycloak-route`; the BFF exists as a passthrough so the middleware does
> not 401 the redirect.

Everything else requires a valid Keycloak JWT.

> **Note:** the runtime frontend configuration (locale whitelist, default
> locale, etc.) is **not** served by a backend endpoint. It is injected at
> container startup into `window.APP_CONFIG` and read by the SPA bundle —
> see [Restrict active locales](/docs/configure/locale-whitelist/).

## Error codes

| Code                   | HTTP   | Meaning                                                                                                                                                                    |
| ---------------------- | ------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `UNAUTHENTICATED`      | 401    | Missing or invalid token                                                                                                                                                   |
| `FORBIDDEN`            | 403    | Authenticated but missing required realm role                                                                                                                              |
| `NOT_FOUND`            | 404    | Resource does not exist                                                                                                                                                    |
| `VALIDATION_FAILED`    | 422    | **Not emitted.** Backend uses `ValidationError` (HTTP 400) — no dedicated envelope code is sent; either implement 422 or drop the row                                      |
| `RATE_LIMITED`         | 429    | Emitted by Kong, **not** the backend (Kong enforces 1000/min per consumer on express-api and returns plain text `API rate limit exceeded`, not the standard JSON envelope). **Compose / Swarm only** — the Kubernetes edge (Envoy Gateway) configures no rate limit, so this code never appears there |
| `AGENT_SERVICE_UNAVAILABLE` | 502 / 504 | The agent service could not be reached before anything was answered (`components/gov-chat-backend/services/agent-frame-writer.js`, `components/gov-chat-backend/services/agent-json-result.js`): 504 when the request timed out or was cancelled, 502 on a connect failure or a non-2xx answer |
| `AGENT_STREAM_ERROR` | 200 (error frame) | The stream opened and then ended without an answer it could finalize. The SSE headers were already sent, so the HTTP status is 200 and the last frame is `type: error` carrying this code |
| `AGENT_RUN_ERROR` | 502, or 200 (error frame) | The agent run itself failed. On the streaming route it is the last `type: error` frame; on `POST /api/queries` it is the 502 body. The message is the agent's own |
| `INTERNAL`             | 500    | Unhandled exception                                                                                                                                                        |
| `TOKEN_INVALID`        | 401    | `src/host/http/middleware/keycloak-auth-middleware.js:113,234`                                                                                                                                       |
| `TOKEN_EXPIRED`        | 401    | `src/host/http/middleware/keycloak-auth-middleware.js:227`                                                                                                                                          |
| `PROVISIONING_FAILED`  | 500    | `src/host/http/middleware/keycloak-auth-middleware.js:142`                                                                                                                                          |
| `INTERNAL_ERROR`       | 500    | `src/host/http/middleware/keycloak-auth-middleware.js:242`                                                                                                                                          |
| `STREAMING_DISABLED`   | 501    | `src/host/http/routers/query-routes.js:373`                                                                                                                                                      |
| `STREAM_ERROR`         | varies | `src/host/http/routers/query-routes.js:439` (an unexpected failure while the stream was set up)                                                                                                     |
| `CITY_NOT_FOUND`       | 503    | `src/host/weather/weather-service.js:206` (no city within lookup radius)                                                                                                           |
| `Not Found`            | 404    | Sensitive-path blocker (`src/host/main.js:276-301`) returns `{ "message": "Not Found" }`                                                                                              |
| `Resource not found`   | 404    | 404 fallback (`src/host/main.js:579-585`) returns `{ "message": "Resource not found" }`                                                                                             |

> **Note:** the legacy `UNAUTHORIZED` code is **not** emitted. Clients
> matching on it will silently break — match `UNAUTHENTICATED`.

## Defense in depth

| Layer                | What it blocks                                                                                |
| -------------------- | --------------------------------------------------------------------------------------------- |
| **Nginx** (Compose / Swarm) | Dotfiles (`.X` except `.well-known`) and VCS dirs (`.git`, `.svn`, `.hg`, `CVS`, `BitKeeper`) |
| **Kong** (Compose / Swarm) | Adds headers (`X-Forwarded-For`, etc.); rate limit on express-api service                     |
| **Envoy Gateway** (Kubernetes) | TLS termination and path routing only — **no dotfile/VCS blocking, no rate limit** |
| **Helmet (backend)** | CSP, HSTS, frame-options, X-Content-Type-Options                                              |
| **CORS**             | Allowlist via `CORS_ALLOWED_ORIGINS`                                                          |
| **Rate limit**       | Kong rate-limit 1000 / minute per consumer on the express-api service — **Compose / Swarm only** |

### Defense in depth (sensitive-path blocker)

The BFF returns 404 for any path matching `/.<segment>` (e.g. `/.env`,
`/.git`), `/.git`, `/.env`, or `/BitKeeper` (`src/host/main.js:277-302`). The
matcher logs a `SECURITY: Blocked access to sensitive path` warning with the
caller IP, method, and User-Agent, then returns:

```json
{ "message": "Not Found" }
```

This is defense-in-depth — Kong should already be blocking these paths,
but the BFF rejects them as well so a misconfigured Kong cannot leak
secrets.

**On Kubernetes the BFF blocker does not see those paths.** The chart's
`HTTPRoute` sends every unmatched path (including `/.env`, `/.git`) to
the frontend SPA catch-all, so the request never reaches the BFF. The
frontend image ships no such files and answers 404 — but the block is
not made by the edge, and the BFF's matcher never runs. On the
Kubernetes edge, add an explicit `HTTPRoute` rule ahead of the
catch-all if the cluster must not answer dotfile paths at all.

## Route domains

### 1. Authentication routes (`/api/auth`)

**Route file**: `src/host/http/routers/auth-routes.js` **Mount**: `/api/auth` (Kong named
route, `auth-route`) **Auth required**: **Yes** — every endpoint under
`/api/auth` requires a valid Keycloak JWT. The `/api/auth/callback` paths
bypass this check.

**Login is not proxied by the BFF.** Kong routes the actual `/auth/*`
flow directly to Keycloak (`keycloak-route` in `kong_config.json`). The BFF
only exposes the application-level logout.

| Method | Path      | Auth | Description                                                                             |
| ------ | --------- | ---- | --------------------------------------------------------------------------------------- |
| POST   | `/logout` | Yes  | Logout — invalidate ArangoDB session, emit audit log, leave OIDC revocation to Keycloak |

**Logout behaviour** (verified in `components/gov-chat-backend/src/host/http/routers/auth-routes.js` +
`authController.logout`):

- The endpoint requires the Bearer token to identify the session to
  invalidate. A missing/invalid token returns `TOKEN_INVALID` (401) before
  any logout work runs.
- On success, the backend tears down any active ArangoDB session for the
  user and emits a structured audit log entry.
- Keycloak-side OIDC revocation is handled by Keycloak itself; the BFF
  does not call Keycloak's `/logout` endpoint. Clients that want to also
  clear the IdP session should additionally redirect through Keycloak's
  end-session endpoint.

### 2. User profile routes (`/api/me`)

**Route file**: `src/host/http/routers/user-routes.js` **Mount**: `/api/me` (Kong
`user-route`) **Auth required**: **Yes** on every endpoint.

| Method | Path          | Auth | Description                                                   |
| ------ | ------------- | ---- | ------------------------------------------------------------- |
| GET    | `/`           | Yes  | Get current user profile (singleton)                          |
| GET    | `/context`    | Yes  | Get sanitized AI-enrichment context                           |
| POST   | `/reset-data` | Yes  | Reset profile data (clears profile fields, keeps credentials) |
| POST   | `/delete`     | Yes  | GDPR right-to-erasure (soft-delete with PII nullification)    |
| PUT    | `/`           | Yes  | Update profile + optional avatar upload                       |

**`GET /api/me`** — returns the full user document from ArangoDB,
populated from the JWT on first hit (JIT provisioning). Subsequent reads
come from ArangoDB. Confirmed fields: `email`, `firstName`, `lastName`,
`createdAt`, `updatedAt`, `iss_sub`, `roles`. Other fields (`avatarUrl`,
`theme`, `locale`, and custom settings merged back from `customSettings` at
`components/gov-chat-backend/src/host/identity/user-profile-service.js:179-192`) may be present depending on profile
state — request `/api-docs.json` for the canonical schema.

**`GET /api/me/context`** — returns a sanitized subset of the profile for
OPEA AI enrichment. Use this endpoint to pass user data to the AI layer:
it strips internal IDs and only ships the fields that OPEA is allowed to
consume (role claims come fresh from the JWT, never from the cached
ArangoDB document).

**`POST /api/me/reset-data`** — clears profile fields but **preserves**
`email`, `createdAt`, and Keycloak credentials so JIT provisioning can
re-bootstrap the user on the next login. It also purges the user's
server-side chat history (conversations, messages, folders, queries and
their feedback) in the same request (#1473) — usage analytics rows are
derived data and stay. This is the right endpoint for a
"reset my chat history but keep my account" UX; for full erasure, use
`/delete`.

**`POST /api/me/delete`** — **irreversible**. Deletes the user from
Keycloak and nullifies PII in ArangoDB (`deleted=true`, all PII fields
overwritten with `null`). The user cannot log in again; any cached JWTs
will hit the `FORBIDDEN` path on subsequent requests (`req.user.deleted`
check in `components/gov-chat-backend/src/host/http/middleware/keycloak-auth-middleware.js:149`).

**`PUT /api/me`** — multipart update. The route uses `upload.any()`
(`components/gov-chat-backend/src/host/http/routers/user-routes.js:285`) which means it accepts arbitrary multipart fields;
in practice the frontend sends:

- `firstName`, `lastName`, `email`, `username` → forwarded to Keycloak
  Account API (JIT fields; see `JIT_FORWARD_FIELDS` in
  `src/domain/user/jit-fields.js`)
- `locale`, `theme`, `avatarUrl`, and any custom fields → written to
  ArangoDB
- `avatar` (image file, recommended) → max **10 MB** (multer limit at
  `components/gov-chat-backend/src/host/http/routers/user-routes.js:24`)

The cap is set in code, not by an env var; raising it requires a backend
code change.

### 3. Query routes (`/api/queries`, `/api/query`)

**Route file**: `src/host/http/routers/query-routes.js` **Mount**: `/api/queries` (Kong
`query-route`), `/api/queries/stream` (Kong `query-stream-route`).
**`/api/query` is a legacy alias** — both mount points load the same
router; clients should use `/api/queries`. **Auth required**: **Yes** on
every endpoint.

| Method | Path                        | Auth | Description                                                                          |
| ------ | --------------------------- | ---- | ------------------------------------------------------------------------------------ |
| POST   | `/stream`                   | Yes  | Stream RAG response over SSE — see [SSE Streaming Protocol](#sse-streaming-protocol) |
| POST   | `/`                         | Yes  | Create new query (single-message mode)                                               |
| GET    | `/`                         | Yes  | List queries (paginated, current user only)                                          |
| GET    | `/:queryId`                 | Yes  | Get a single query (current user or admin)                                           |
| PATCH  | `/:queryId/responsetime`    | Yes  | Update response-time metric — called by SSE consumer                                 |
| POST   | `/:queryId/feedback`        | Yes  | Submit user feedback (1–5 rating, optional comment)                                  |
| PATCH  | `/:queryId/answered`        | Yes  | Mark query as seen by user (stamps `responseTime`)                                   |
| GET    | `/:queryId/conversations`   | Yes  | List conversations linked to this query                                              |
| POST   | `/:queryId/conversation`    | Yes  | Promote a query to a new conversation                                                |
| POST   | `/:queryId/link/:messageId` | Yes  | Re-link a query to a chat message (after a failed link)                              |

**`POST /api/queries`** has two semantic modes selected by request body
shape:

- **Single-message** (`{ question, context }`) — one user turn, no
  conversation linkage, no link to a chat message.
- **Conversation-with-context-labels** (`{ question, conversationId,
messageId, context }`) — appends to an existing conversation, records
  context labels for retrieval blending (issue #833 multi-turn
  vector-space blending).

The analytics emission is identical in both modes; the `conversationId`
controls whether the query shows up under "today's chats" or as an orphan
turn.

**Requested language**: the language the answer should be written in
travels in the request body (`context.language`), so it is caller-controlled.
It is resolved against the language map the loaded translation backend
ships. A language the map does not know is **refused** — `400` with
`{ "error": "UNSUPPORTED_LANGUAGE", "message": "Unsupported target language" }`
— before anything is generated, so an answer is never produced in a
language the caller did not ask for. The message names the refused side
only: the caller's value is never echoed back into the response or into
the logs. A translation that fails for another reason (the translator is
down, the call times out) is not a refusal: the request goes through, the
answer is delivered in English, and the stream reports the failure on the
`done` frame — see [SSE Streaming Protocol](#sse-streaming-protocol).

The value is normalized before it is resolved — trimmed, bounded, and
lower-cased — so `"FR"` and `"fr"` name the same language, and a value padded
with spaces is not a value the map cannot find.

`"auto"` is not a language: it asks the service to detect the language the
conversation is written in, which the run's preparation phase does on its
own. It is
accepted, never refused, and it names no translation target. English
(`"en"`) is the language the answer is written in, so it is accepted too,
and names no target either. A request that names no language at all is
treated exactly like `"auto"`.

What the answer looks like then depends on which path served the request,
because the two paths translate in different places:

- **Streaming** (`POST /api/queries/stream`) — the backend translates the
  answer (per-unit by default, the GPU-only end-of-stream leg otherwise).
  No target named means no translation: the answer arrives as the
  model wrote it, and the `done` frame carries `translationFailed: false`.
- **Non-streaming** (`POST /api/queries`) — the backend translates the
  WHOLE answer after the run, through the agentic translation leg, into
  the language the REQUEST named. The leg's outcome is
  `answer_translation_status` — see below.

The target language comes from the request, and a language the language map
does not carry is refused UP FRONT, before anything is generated: the
request is answered `400` with `UNSUPPORTED_LANGUAGE` before any
answer exists, so no status key is written at all. (A translation service
that is not ready is not a refusal: the check could not run, so the request
proceeds and the answer is delivered in English.)

On the answer's metadata, `answer_translation_status` carries the
translation leg's own V05 outcome — the
same fact the streaming path carries on its `queryTranslationStatus` done
frame — whenever the leg ran, a skip included: a leg skipped for want of a GPU
translation API reports `passthrough_english`. `translation_status` is
written only when a translation was actually delivered (`ok`) or attempted
and broke (`failed`), so on the skip path the metadata carries ONE key, not
two. The backend never writes `refused` here: a language the
map does not carry is a refusal of the REQUEST (the 400), not a status of
the answer.

The same metadata also carries `query_translation_status` — what the
query-preparation step fed the embedder (`translated`,
`passthrough_english`, `passthrough_unknown_language`, `fallback_timeout`
or `fallback_error`). It describes the retrieval input, not the answer;
see the streaming `metadata` event table below for the full value list.

The ANSWER's own translation outcome is the separate key:
`answer_translation_status` (see the streaming section's metadata
fields). The keys are explicit — a stored doc carries the one that
applies, never both.

**`GET /api/queries`** is paginated, scoped to the JWT user. Query params:

| Param                   | Type     | Default | Notes                                         |
| ----------------------- | -------- | ------- | --------------------------------------------- |
| `sessionId`             | string   | —       | Filter by chat session                        |
| `text`                  | string   | —       | Full-text search across `question`/`response` |
| `categoryId`            | string   | —       | Filter by category                            |
| `serviceId`             | string   | —       | Filter by service                             |
| `isAnswered`            | boolean  | —       | `true`/`false`                                |
| `startDate` / `endDate` | ISO date | —       | Date range on `createdAt`                     |
| `limit`                 | int      | 20      | Max 100, min 1                                |
| `offset`                | int      | 0       | Min 0                                         |

**`POST /api/queries/:queryId/feedback`** body:

```json
{
  "rating": 4,
  "comment": "Helpful"
}
```

Contributes to `/api/analytics/satisfaction/*` aggregates.

**`PATCH /api/queries/:queryId/responsetime`** body:
`{ "responseTime": 1234 }` (milliseconds). Called by the SSE consumer on
stream completion to backfill the timing metric — the `metadata` SSE event
already carries it in-band, so this endpoint is the fallback when the
metadata event was missed.

**`PATCH /api/queries/:queryId/answered`** is idempotent: each call stamps
`responseTime` to "now" if the query was not already answered. Multiple
calls do not double-stamp.

**`GET /api/queries/:queryId/conversations`** — a query can be promoted to
multiple conversations (e.g. user forks the same answer into two threads).
Returns an array (possibly empty); never returns `404` for an existing
query with zero linked conversations.

**`POST /api/queries/:queryId/conversation`** — promotes a query into a
new conversation (the query becomes the first message). Body:

```json
{
  "title": "Optional conversation title",
  "responseText": "Optional override of the cached response",
  "tags": ["optional", "tags"]
}
```

**`POST /api/queries/:queryId/link/:messageId`** — re-attaches a query to
an existing chat message after the auto-link step at SSE completion failed.
The optional body may carry `responseType` and `confidenceScore` overrides.

### 4. Chat history routes (`/api/chat`)

**Route file**: `src/host/http/routers/chat-history-routes.js` **Mount**: `/api/chat`
(Kong `chat-history-route`) — note that the router is also mounted at
`/api/chat-history` in `src/host/main.js:200` but **Kong only exposes `/api/chat`**
(`kong_config.json:497`). `/api/chat-history` is reachable only via the
catch-all `/api` route. **Auth required**: **Yes** on every endpoint.

| Method | Path                                               | Auth | Description                                                                   |
| ------ | -------------------------------------------------- | ---- | ----------------------------------------------------------------------------- |
| GET    | `/conversations`                                   | Yes  | List user conversations (paginated)                                           |
| GET    | `/conversations/:conversationId`                   | Yes  | Conversation + messages                                                       |
| POST   | `/conversations`                                   | Yes  | Create conversation                                                           |
| PATCH  | `/conversations/:conversationId`                   | Yes  | Update title/metadata                                                         |
| DELETE | `/conversations/:conversationId`                   | Yes  | Soft-delete conversation                                                      |
| GET    | `/conversations/:conversationId/messages`          | Yes  | Messages, paginated                                                           |
| POST   | `/conversations/:conversationId/messages`          | Yes  | Append message                                                                |
| DELETE | `/conversations/:conversationId/messages/:messageId` | Yes | Hard-delete one saved message (idempotent)                                   |
| POST   | `/conversations/:conversationId/messages/read`     | Yes  | Mark messages as read                                                         |
| GET    | `/query/:queryId/messages`                         | Yes  | Reverse lookup — messages for a query                                         |
| GET    | `/messages/:messageId/query`                       | Yes  | Reverse lookup — query for a message                                          |
| POST   | `/query/:queryId/conversation`                     | Yes  | Promote query to conversation (alias of `/api/queries/:queryId/conversation`) |
| GET    | `/search`                                          | Yes  | Full-text search across conversations                                         |
| GET    | `/recent`                                          | Yes  | Last-N conversations (sidebar)                                                |
| GET    | `/stats`                                           | Yes  | Per-user conversation statistics                                              |
| GET    | `/folders`                                         | Yes  | List folders                                                                  |
| POST   | `/folders`                                         | Yes  | Create folder                                                                 |
| GET    | `/folders/:folderId`                               | Yes  | Folder details                                                                |
| PATCH  | `/folders/:folderId`                               | Yes  | Rename / update folder                                                        |
| DELETE | `/folders/:folderId`                               | Yes  | Soft-delete folder, cascade conversations                                     |
| GET    | `/folders/search`                                  | Yes  | Search folders                                                                |
| POST   | `/folders/reorder`                                 | Yes  | Custom sort order                                                             |
| GET    | `/folders/:folderId/path`                          | Yes  | Breadcrumb path                                                               |
| POST   | `/folders/:folderId/conversations/:conversationId` | Yes  | Add conversation to folder                                                    |
| DELETE | `/folders/:folderId/conversations/:conversationId` | Yes  | Remove conversation from folder                                               |
| GET    | `/conversations/:conversationId/folder`            | Yes  | Get folder for conversation                                                   |
| POST   | `/conversations/:conversationId/move`              | Yes  | Move conversation to another folder                                           |

**`POST /folders/reorder`** body:

```json
{
  "orderedFolderIds": ["folder_3", "folder_1", "folder_2"]
}
```

**`POST /conversations`** body:

```json
{
  "title": "My conversation",
  "messages": [{ "role": "user", "content": "Hello" }],
  "folderId": "optional-folder-id",
  "tags": ["optional"]
}
```

**`DELETE /folders/:folderId`** hard-deletes the folder and its membership
edges; with `?deleteContents=true` every conversation in it (and in its
subfolders) is hard-deleted exactly like a direct conversation delete —
no restore path. See [Deletion semantics](#deletion-semantics).

**`POST /conversations/:conversationId/messages`** body:

```json
{
  "role": "user",
  "content": "Message text",
  "queryId": "optional",
  "metadata": { "optional": true }
}
```

### 5. Analytics routes (`/api/analytics`)

**Route file**: `src/host/http/routers/analytics-routes.js` **Mount**: `/api/analytics`
(Kong `analytics-route`) **Auth required**: **Yes** on every endpoint.

| Method | Path                      | Auth | Description                     |
| ------ | ------------------------- | ---- | ------------------------------- |
| GET    | `/dashboard`              | Yes  | Aggregate dashboard metrics     |
| GET    | `/metric/:metric`         | Yes  | Single metric (generic)         |
| GET    | `/timeseries/:metricType` | Yes  | Time-bucketed series            |
| POST   | `/events`                 | Yes  | Record a custom analytics event |
| GET    | `/records`                | Yes  | Raw event records               |
| GET    | `/events`                 | Yes  | Event record list               |
| GET    | `/satisfaction/gauge`     | Yes  | Satisfaction gauge (1–5)        |
| GET    | `/satisfaction/heatmap`   | Yes  | Satisfaction by category        |

**`GET /events`** supports `limit`/`offset` pagination (default `limit=20`,
max 100); `startDate`/`endDate` filtering is not implemented on this route.

**`POST /events`** body:

```json
{
  "eventType": "pageView",
  "eventData": { "path": "/chat", "durationMs": 1234 }
}
```

### 6. Admin routes (`/api/admin`)

**Route file**: `src/host/http/routers/admin-routes.js` **Mount**: `/api/admin` (Kong
`admin-route`) **Auth required**: **Yes + realm role `admin`**
(lowercase). The router-level `requireAdmin` is applied at
`components/gov-chat-backend/src/host/http/routers/admin-routes.js:57-58`.

| Method | Path                            | Auth  | Description                                               |
| ------ | ------------------------------- | ----- | --------------------------------------------------------- |
| GET    | `/system-health`                | Admin | Deep system health probe (DB, agent tier, Redis, etc.)          |
| GET    | `/database/stats`               | Admin | ArangoDB collection statistics                            |
| GET    | `/logs`                         | Admin | Application log retrieval                                 |
| GET    | `/user-stats`                   | Admin | User statistics                                           |
| GET    | `/security-metrics`             | Admin | Security event metrics                                    |
| POST   | `/security-scan`                | Admin | Trigger security scan                                     |
| GET    | `/security/last-scan`           | Admin | Last scan result                                          |
| POST   | `/diagnostics`                  | Admin | Run a diagnostics bundle                                  |
| GET    | `/logs/summary`                 | Admin | Aggregated log stats                                      |
| GET    | `/logs/search`                  | Admin | Log search                                                |
| GET    | `/logs/debug-yesterday`         | Admin | Yesterday's debug logs                                    |
| POST   | `/database-operations/backup`   | Admin | Trigger backup — also reachable at `/api/database/backup` |
| POST   | `/database-operations/optimize` | Admin | Optimize DB — also reachable at `/api/database/optimize`  |
| GET    | `/users/search`                 | Admin | Search users                                              |
| GET    | `/queries/inspect`              | Admin | List all queries (admin view, cross-user)                 |
| GET    | `/queries/inspect/:queryId`     | Admin | Inspect a query                                           |

**Two separate implementations** share these names — they are NOT
aliases. `/api/admin/database-operations/backup` and
`/api/admin/database-operations/optimize` are handled by
`adminService.backupDatabase()` / `adminService.optimizeDatabase()`
(`components/gov-chat-backend/src/host/admin/admin-dashboard-service.js:655,760`), which export every
collection as a single JSON file. The `/api/database/backup` and
`/api/database/optimize` routes are handled by
`databaseService.backupDatabase()` / `databaseService.optimizeDatabase()`
(`components/gov-chat-backend/src/host/admin/database-operations-service.js:91,353`), which stream
JSON/JSONL to `BACKUP_DIR` with metadata. Use the admin-prefixed paths in
client code (they require an admin role; `/api/database/*` is
authenticated-only).

### 7. Service category routes (`/api/service-categories`)

**Route file**: `src/host/http/routers/service-category-routes.js` **Mount**:
`/api/service-categories` (Kong `service-category-route`) **Auth
required**: **Yes** on every endpoint.

| Method | Path                                | Auth | Description                                           |
| ------ | ----------------------------------- | ---- | ----------------------------------------------------- |
| GET    | `/categories`                       | Yes  | List service categories (hierarchical)                |
| GET    | `/categories/detailed`              | Yes  | Categories with translations + services               |
| GET    | `/categories/:categoryId`           | Yes  | Single category                                       |
| GET    | `/:categoryId/translations`         | Yes  | Translations for one category                         |
| GET    | `/services/:serviceId/translations` | Yes  | Translations for one service                          |
| GET    | `/search`                           | Yes  | Full-text search                                      |
| POST   | `/`                                 | Yes  | Create category                                       |
| DELETE | `/:categoryId`                      | Yes  | Delete category — permanent, cascades to its services |
| DELETE | `/services/:serviceId`              | Yes  | Delete service — permanent                            |
| POST   | `/:categoryId/services`             | Yes  | Add service to category                               |
| PUT    | `/:categoryId`                      | Yes  | Update category metadata                              |
| PUT    | `/services/:serviceId`              | Yes  | Update service metadata                               |

**Translation routes** (`GET /:categoryId/translations`,
`GET /services/:serviceId/translations`) return translation records
keyed `${sourceKey}_${languageCode}` (e.g. `name_en`, `name_fr`). The
translation schema is documented in the i18n section of `CHANGELOG.md`
and in [ArangoDB collections](/docs/reference/arangodb-collections/).

### 8. Service routes (`/api/services`) — DEPRECATED, redirects

**Route file**: `src/host/http/routers/service-routes.js` **Mount**: `/api/services`
(Kong `service-route`) **Auth required**: **Yes**.

Deprecated since the duplicate-prefix consolidation (#442): these three
GET routes used to carry their own handlers; the canonical implementation
lives under `/api/service-categories` (section 7). The routes are **301
redirects** to the canonical paths now — the query string is preserved —
so existing clients and the Kong `/api/services` route keep working. New
clients MUST call the canonical `/api/service-categories` paths.

| Method | Path                      | Auth | Redirects to                             |
| ------ | ------------------------- | ---- | ---------------------------------------- |
| GET    | `/categories`             | Yes  | `/api/service-categories/categories`     |
| GET    | `/categories/:categoryId` | Yes  | `/api/service-categories/categories/:id` |
| GET    | `/search`                 | Yes  | `/api/service-categories/search`         |

### 9. Translation routes (`/api/translate`)

**Route file**: `src/host/http/routers/translation-routes.js` **Mount**: `/api/translate`
(catch-all `/api` route only — no dedicated Kong route). **Auth
required**: **Yes**.

| Method | Path        | Auth | Description                            |
| ------ | ----------- | ---- | -------------------------------------- |
| POST   | `/`         | Yes  | Translate an array of text strings     |
| POST   | `/markdown` | Yes  | Translate markdown, preserve structure |

**`POST /api/translate`** body:

```json
{
  "texts": ["Hello world", "Good morning"],
  "source_lang": "en",
  "target_lang": "fr"
}
```

**Response**:

```json
{ "translated_texts": ["Bonjour le monde", "Bonjour"] }
```

**`POST /api/translate/markdown`** body:

```json
{
  "markdown": "# Title\n\nHello **world**.",
  "source_lang": "en",
  "target_lang": "fr"
}
```

Uses AST-based translation: only text leaf nodes are sent to the
translator; markdown structure (headings, lists, links) is preserved by
the skeleton.

**Refused language**: both languages travel in the request body, so both
are checked against the language map the loaded translation backend
ships. A language the map does not know is refused — it is never passed
to the model, and never guessed.

**`400` response** (same for both routes):

```json
{ "error": "UNSUPPORTED_LANGUAGE", "message": "Unsupported target language" }
```

`"Unsupported source language"` when the source is the one refused. The
message names the refused side only: the caller's value is never echoed
back into the response or into the logs. The `code` tells the client the
request was _refused_ — not that it failed — without it having to read
the message.

**Streaming translation** is ON by default
(`STREAMING_TRANSLATION_ENABLED=1`): chat-stream units are translated as
they arrive (issue #829). Set it to `0` for the English-then-flip path. See
[SSE Streaming Protocol](#sse-streaming-protocol).

### 10. Weather routes (`/api/weather`)

**Route file**: `src/host/http/routers/weather-routes.js` **Mount**: `/api/weather`
(catch-all `/api` route). **Auth required**: **Yes**.

| Method | Path | Auth | Description        |
| ------ | ---- | ---- | ------------------ |
| POST   | `/`  | Yes  | Fetch weather data |

Body: `{ "latitude": <number>, "longitude": <number> }`
Response: `{"location": "<City, Country>", "current": {"temperature": ...,
"condition": "...", "humidity": ..., "windSpeed": ...}, "forecast":
[{"date": "...", "condition": "...", "highTemp": ..., "lowTemp": ...},
...]}`.
Errors with `CITY_NOT_FOUND` (HTTP 503) when reverse-geocoding finds no
city within the lookup radius.

> **Note** — The weather route is a legacy/integration endpoint; the chat
> pipeline does not call it. Keep it in the public surface only if an
> upstream client still depends on it.

### 11. Database operations routes (`/api/database`)

**Route file**: `src/host/http/routers/database-operations-routes.js` **Mount**:
`/api/database` (Kong `database-operations-route`) **Auth required**:
**Yes — authenticated users only, not admin-restricted** (verified at
`components/gov-chat-backend/src/host/http/routers/database-operations-routes.js:8`: only `authenticate`, no
`requireAdmin`). In practice these endpoints are still mostly invoked by
admins, but a non-admin caller with a valid token will reach the handler.

| Method | Path        | Auth           | Description             |
| ------ | ----------- | -------------- | ----------------------- |
| POST   | `/backup`   | Yes (any user) | Trigger database backup |
| POST   | `/optimize` | Yes (any user) | Optimize database       |

These are **not aliases** of the `/api/admin/database-operations/*` paths
— they call a different service implementation. See Section 6 for the
full breakdown: `/api/database/*` uses `databaseService` (streamed
JSON/JSONL to `BACKUP_DIR`), while `/api/admin/database-operations/*`
uses `adminService` (single in-memory JSON file per collection). Use the
admin-prefixed variants in client code (they require an admin role;
`/api/database/*` is authenticated-only).

### 13. Document repository API (`/api/files`, `/api/labels`)

The document-repository is a **sibling service**, not part of the BFF. It
runs in `components/document-repository/`, exposes its own routes, and
authenticates with its own middleware (`authorizeRole` rather than
`keycloakAuthMiddleware`).

Quick reference:

| Path                                                                                    | Mount                   | Roles | Notes               |
| --------------------------------------------------------------------------------------- | ----------------------- | ----- | ------------------- |
| `POST /api/files/upload`                                                                | Admin                   | Admin | Single file         |
| `POST /api/files/uploads`                                                               | Admin                   | Admin | Multiple files      |
| `POST /api/files/upload-link`                                                           | Admin                   | Admin | URL-based upload    |
| `POST /api/files/crawl/schedule`                                                        | Admin                   | Admin | Web crawl           |
| `GET /api/files`, `/search`, `/search/files`, `/:fileId`                                | Any user                | —     | List/search         |
| `GET /api/files/:fileId/crawl-*`, `POST .../kill-crawl`, `POST .../kill-ingest`         | Admin                   | Admin | Crawl ops           |
| `GET /api/files/:fileId/view`, `/viewbrowser`, `/download`, `POST /api/files/downloads` | Any user                | —     | Read                |
| `DELETE /api/files/:fileId`, `DELETE /api/files/`                                       | Admin                   | Admin | Delete              |
| `PATCH /api/files/:fileId`                                                              | Admin                   | Admin | Update metadata     |
| `POST /api/files/:fileId/ingest`, `/retract`, `POST /api/files/ingest`, `/retract`      | Admin                   | Admin | RAG ingest/retract  |
| `POST /api/files/:fileId/ingestion-log`                                                 | Admin, dataprep-service | Admin | Log ingestion event |
| `GET /api/files/:fileId/ingestion-log`                                                  | Admin, dataprep-service | Admin | Get logs            |
| `PATCH /api/files/:fileId/status`                                                       | Admin, dataprep-service | Admin | Update status       |
| `/api/labels/*`                                                                         | Admin                   | Admin | Label CRUD          |

**File upload limits** (set in
`components/document-repository/src/config/appConfig.js`):

| Env var            | Default            | Notes           |
| ------------------ | ------------------ | --------------- |
| `MAX_FILE_SIZE`    | `52428800` (50 MB) | Per-file cap    |
| `MAX_FILES_UPLOAD` | `10`               | Per-request cap |
| `UPLOAD_DIR`       | `./uploads`        | Storage dir     |

**Allowed types**: `application/pdf`, `application/msword`,
`application/vnd.openxmlformats-officedocument.wordprocessingml.document`,
`application/vnd.ms-excel`,
`application/vnd.openxmlformats-officedocument.spreadsheetml.sheet`,
`text/markdown`, `text/plain`, `text/html`, `application/zip`,
`application/x-zip-compressed`. Extensions: `.pdf`, `.docx`, `.xlsx`,
`.md`, `.html`, `.txt`. ClamAV scans all uploads when
`VIRUS_SCANNING=true`; failed scans return 400 with the rejection
reason.

> **Authorization model for write ops:** all write paths require
> `authorizeRole(['Admin'])`. The three ingestion-log/status endpoints
> additionally accept the `dataprep-service` role — that role exists for
> the dataprep service-account to call back without needing an Admin JWT.

## SSE streaming protocol

**Endpoint**: `POST /api/queries/stream` (also aliased as
`/api/queries/stream` via Kong `query-stream-route`).

### Request headers

```
Content-Type: application/json
Authorization: Bearer <token>
```

### Request body

```json
{
  "question": "What does the policy say about X?",
  "context": {
    "language": "en",
    "conversationId": "optional-existing-conversation",
    "messageId": "optional-message-to-link",
    "labels": ["optional", "labels"]
  }
}
```

### Response headers

```
Content-Type: text/event-stream
Cache-Control: no-cache
Connection: keep-alive
X-Accel-Buffering: no
```

### Event types

The stream emits one or more of the following event types. Field types are
stable; renaming a field is a breaking change.

| Type          | Fields                                                                                                                                                                                                                                                                                                                                               | Notes                                                                                                                                                                                                                                                                        |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `chunk`       | `content: string`                                                                                                                                                                                                                                                                                                                                    | One streaming chunk (an English text unit by default)                                                                                                                                                                                                                        |
| `metadata`    | `queryId: string`, `responseTime: number`, `source_documents?: array`, `confidence_score?: number \| null`, `is_grounded?: boolean`, `retrieval_confidence_score?: number \| null`, `self_confidence?: number \| null`, `abstained?: boolean`, `abstention_reason?: string \| null`, `filter_labels?: string[] \| null`, `query_translation_status?: string`, `grounding_status?: string`, `insufficient_evidence?: {required: boolean, reasons: string[]}` | Captured from the run's terminal, forwarded to client (no separate backend retrieval). The verdict fields ride additively — see the metadata fields below |
| `translation` | `content: string`                                                                                                                                                                                                                                                                                                                                    | Emitted by `/api/queries/stream` on the post-stream translation path (`STREAMING_TRANSLATION_ENABLED=0`, the English-then-flip path). On the AGENTIC lane that path is the GPU-only leg: with no GPU translation API configured the leg is skipped (`gpu_not_configured`) and NO `translation` frame is emitted at all — the `done` frame still reports `translationFailed: false`. The standalone `/api/translate` endpoints answer with JSON, not with stream events                                                     |
| `chunk`       | `content: string` (translated)                                                                                                                                                                                                                                                                                                                       | Emitted by streaming-translation path — see below                                                                                                                                                                                                                            |
| `error`       | `message: string`, `code: string`                                                                                                                                                                                                                                                                                                                    | Closes the stream after emission                                                                                                                                                                                                                                             |
| `done`        | `queryId: string`, `translationFailed: boolean`, `queryTranslationStatus?: string`                                                                                                                                                                                                                                                                                                      | Always last; closes the stream. `translationFailed` is `true` when a translation was attempted and failed, and the client is showing the English original. A language the translation models do not cover is refused before the stream opens, so it never reaches this frame. On the agentic lane the frame ALSO carries `queryTranslationStatus` — the answer-side V05 status (see the metadata fields below): the `metadata` event is written before the translation settles, so the done frame is that status's live carrier. It is present only where the answer was translated AFTER the stream (the post-stream translation leg): on the per-unit relay path (the shipped default) the leg does not run, so no answer-side status is produced. Absent when nothing was translated after the stream |

Example stream (English-then-flip path):

```
data: {"type":"chunk","content":"The policy states that "}

data: {"type":"chunk","content":"applicants must..."}

data: {"type":"metadata","queryId":"abc123","responseTime":0,"source_documents":[...]}

data: {"type":"translation","content":"La politique indique que les candidats doivent..."}

data: {"type":"done","queryId":"abc123","translationFailed":false}
```

Keepalive comment lines (`: keepalive`) are emitted on a fixed interval so
intermediate proxies do not time out the connection.

#### Metadata fields

`confidence_score` is the citizen-facing value: the LLM self-grade when
`LLM_SELF_CONFIDENCE_ENABLED=1`, otherwise the retrieval confidence. The
remaining fields are diagnostics for the admin Query Inspector and post-hoc
evaluation — a chat client should render `confidence_score` only.

| Field                        | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `retrieval_confidence_score` | The legacy rank-weighted retrieval confidence. A stored turn saved before the agentic migration may carry it; an agentic turn does not (the verdict replaced the synthetic score). |
| `self_confidence`            | LLM self-grade. **Keyed by presence**: absent when `LLM_SELF_CONFIDENCE_ENABLED=0`, `null` when the feature is on but the `[[CONF:…]]` sentinel was missing or malformed. Consumers must test the key, not the value, to tell "disabled" from "no sentinel".                                                                                                                                                                                                                                                                                                                                                                                                             |
| `abstained`                  | Legacy flag on a stored turn: `true` when the legacy retrieval returned no document (`no_documents_retrieved`), the legacy reranker kept none of the matched documents (`reranker_selected_nothing`), or refused the input (`reranker_input_too_long`). On the agentic path abstention is a mechanism, not a flag — the verdict's `insufficient_evidence.required` is its successor (see that row). Defaults to `false`. |
| `filter_labels`              | The labels the retrieval filtered on, the query's scope. Empty list when the query was unfiltered. On the STORED record: absent on queries saved before this field existed, `null` when the metadata event arrived without it. Consumers must accept `null` and absent alike.                                                                        |
| `query_translation_status`   | What the query-translation step fed the embedder: `translated` (the query was translated to English before embedding), `passthrough_english` (the query is established English — declared by the client or concluded by detection), `passthrough_unknown_language` (no language could be established, so the query was embedded as-is), `fallback_timeout` (the translation service timed out; the untranslated query was embedded) or `fallback_error` (the translation failed; the untranslated query was embedded). Diagnostic only — a chat client renders the answer, not this field. **Keyed by presence**: absent on a stored turn that predates the field. |
| `answer_translation_status`  | The AGENTIC lanes' answer-side counterpart: how the answer's translation leg ended, in the same frozen V05 vocabulary as `query_translation_status` (`translated` — the answer was delivered in the requested language; `passthrough_english` / `passthrough_unknown_language` — no translation was needed, the answer stands as produced; `fallback_timeout` / `fallback_error` — the translation was attempted and failed, the English original stands). Written only by the agentic lanes, and only to the STORED record — it never rides the live `metadata` event (that frame is written before the translation settles), so its live carrier is the `done` frame's `queryTranslationStatus` — and that carrier exists only on the paths where the leg ran (the post-stream translation). On the per-unit relay path (the shipped default) the leg does not run, so no answer-side status is produced at all. **Keyed by presence**: absent when no translation was asked for — the leg never ran. A leg that RAN writes the key even when it skipped the translation (a GPU translation API that is not configured reports `passthrough_english`). **Record taxonomy**: a turn saved before the agentic migration carries `query_translation_status` (the query-side fact); an agentic turn carries `answer_translation_status` (the answer-side fact) — never both. Diagnostic only. |
| `abstention_reason`          | Machine-readable cause. `no_documents_retrieved` — the retrieval returned no document for the query (a scoped query whose label filter matched nothing); `reranker_selected_nothing` — the retrieval matched documents but the reranker kept none of them (the scope was fine; do not blame the label); `reranker_input_too_long` — the reranker refused an oversized input. (`translation_input_too_long` is a different transport: it surfaces as an HTTP 422, not as a metadata event.) Defaults to `null`.                                                                                                                                                           |
| `grounding_status`           | The tri-state verdict (`grounded` \| `ungrounded` \| `unverified`), from the verification pipeline at finalize (`docs/agentic-wire-contract.md` §3, the `verdict` kind). A turn saved before the agentic migration carries none of the verdict fields; the legacy `is_grounded` fallback decides the answer-level warning alone there. **Keyed by presence** on the wire. |
| `insufficient_evidence`      | The AGENTIC lanes' mechanical insufficiency decision (`{required: boolean, reasons: string[]}`), carried on every verdict-carrying turn. `required: true` means the delivered text is the standard insufficiency message — nothing was drafted from evidence — and the client renders the dedicated no-evidence caption keyed on this field beside `grounding_status: "unverified"`. **Keyed by presence** on the wire: a producer older than the field carries no decision, and clients treat absence exactly like `required: false`. |
| `grounding_unsupported`      | The AGENTIC lanes' judge annotation (ADR agentic-016, #2387): verbatim short quotes of the factual assertions the grounding judge could not ground in the cited passages, when the verdict is `ungrounded`. Diagnostic/measurement substrate — no client renders it yet. **Keyed by presence**: absent when the annotation is empty (a grounded verdict, a mechanical verdict, or a producer older than the field). |
| `confidence_score` (agentic) | EVERY agentic turn carries `null` — "never reported", verdict or not (a run whose verdict never arrived carries no zero either): the tri-state verdict replaced the legacy synthetic score, so no number is fabricated (a `0` would render as a measured "0 %" and poison the confidence aggregates). A stored pre-migration turn keeps its numeric value. Consumers must accept `null` and hide the confidence row on it. |
| `source_documents` (agentic) | The ANSWER'S BASIS, not the served pool (#2366): the citations the delivered answer rests on. A grounded answer lists exactly what its citations claim; an insufficiency answer's delivered text cites nothing, so the projection is EMPTY even when the run's diagnostics hold served passages (those ride the verdict's `citations` field for diagnostics, not the client panel); an ungrounded answer's rows stay as diagnostics and clients collapse the panel behind the ungrounded chip. A stored pre-migration turn's `source_documents` keeps the legacy semantics (the kept chunks). |

### Streaming translation (issue #829)

With `STREAMING_TRANSLATION_ENABLED=1` (the default) chat-stream units are
translated as they arrive, instead of buffering the full English response and
flipping at the end. When enabled:

- The backend buffers English chunks unit-by-unit (sentence / paragraph
  boundaries — see `src/domain/translation/stream-boundary.js`).
- Each complete unit is translated via
  `translationService.translateMarkdown` (AST-preserving: only text leaf
  nodes reach the model).
- Translated chunks are emitted as
  `data: {"type":"chunk","content":"..."}` events. The `translation`
  event type is NOT emitted on this path.
- If translation fails for a unit, the unit is sent in English (degraded
  path) and a warning is logged. The stream continues.
- Default `STREAMING_TRANSLATION_ENABLED=1` — the per-unit streaming path
  (on the agentic path the per-unit relay needs a GPU-backed translator).
  Set it to `0` for the English-then-flip path: the per-unit relay is off
  and the finished answer is translated at the end of the stream instead —
  on the GPU-only end-of-stream leg, which is skipped (and the answer stays
  in English) when no GPU translation API is configured — a `GPU_NODE_HOST`
  or an explicit translation endpoint (the in-cluster worker alone is
  compose’s pass-through default, not a configuration).

The flag is read by `src/domain/translation/language-request.js`
(`streamingTranslationEnabled()`) and is a **string comparison**: unset
counts as **enabled** (the parse falls back to `'1'`), and the parse is a
**whitelist** — only `'1'` or `'true'` turn the per-unit path on, so any
other value turns it off. The agent-service reads the same var with the
tolerant vocabulary (`1`/`true` on, `0`/`false` off, anything else malformed
→ the default, on, with a warning) at CONFIG LOAD, so its delta stream needs
a restart to take the change.

### Environment control

SSE is enabled by default — any value of `CHAT_STREAMING_ENABLED` other than the
literal string `'false'` enables it. Disable explicitly:

```bash
CHAT_STREAMING_ENABLED=false   # POST /api/queries/stream returns 501 STREAMING_DISABLED
```

The 501 response body:

```json
{
  "error": "STREAMING_DISABLED",
  "message": "SSE streaming is disabled. Set CHAT_STREAMING_ENABLED=true to enable."
}
```

### Failure modes (SSE)

| Symptom                                                              | Likely cause                                                                                                         |
| -------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| HTTP 501 `STREAMING_DISABLED`                                        | `CHAT_STREAMING_ENABLED=false`                                                                                               |
| HTTP 401 `UNAUTHENTICATED`                                           | Bearer token missing or invalid                                                                                      |
| HTTP 400 `UNSUPPORTED_LANGUAGE`                                      | The requested language is not one the deployment can serve. Refused before the stream opens — nothing was generated  |
| HTTP 400 (an invalid request, no envelope code)                       | The request body misses a required field. The caller's own message names it — refused before the stream opens            |
| Stream starts then stops with `AGENT_STREAM_ERROR`                 | The agent service's stream was cut before the answer completed (the service stopped, or a proxy answered 200 with an empty body). The turn is saved as interrupted |
| Stream starts then stops with `AGENT_RUN_ERROR`                    | The agent run failed. The frame's message is the agent's own                                                          |
| Stream starts then stops with `STREAM_ERROR`                         | Generic upstream stream error                                                                                        |
| Answer arrives in English, `done` carries `translationFailed: true`  | The translation backend did not answer. Not a stream failure — the answer is complete, only its language is not      |
| Answer arrives in English, `done` carries `translationFailed: false` | No translation was asked for: the request named English, named `"auto"`, or named no language at all. Nothing failed |
| Stream silently hangs and times out                                  | The agent service is not answering; check `AGENT_UPSTREAM_TIMEOUT_MS` (default 3600000 ms = 60 min)                  |

## Static & operational endpoints

These endpoints live in `components/gov-chat-backend/src/host/main.js`. They are
public (on the auth allowlist) and have no business logic.

### `GET /api/health`

```json
{ "status": "ok", "serverTime": "2026-09-18 12:34:56", "uptime": "42 seconds" }
```

Always returns 200 unless the process itself is broken. Use this for Docker
Swarm/Kubernetes/Ansible liveness probes; it is a constant-time handler
(no DB calls). See [Operations → Health checks](/docs/operate/health-checks/)
for the runtime contract.

### `GET /`

```json
{
  "message": "Welcome to the Government Services API",
  "apiDocumentation": "/api-docs",
  "availableEndpoints": [
    "/api/me",
    "/api/queries",
    "/api/services",
    "/api/service-categories",
    "/api/chat-history",
    "/api/chat",
    "/api/analytics",
    "/api/auth",
    "/api/database",
    "/api/admin",
    "/api/weather",
    "/api/translate"
  ]
}
```

Useful as a one-line smoke test after a deploy.

### `GET /robots.txt`

```
User-agent: *
Disallow: /api/
Disallow: /Uploads/
```

Blocks crawlers from `/api/` (no public content) and `/Uploads/` (private
files).

### `GET /sitemap.xml`

Empty `<urlset/>` placeholder. The frontend is a single-page app;
populating this requires server-side rendering that the project does not
currently do.

### `GET /Uploads/*`

Serves files from `UPLOAD_DIR` (default `./Uploads`). The BFF does
**not** enforce auth here — Kong is expected to block this path for
unauthenticated callers (`UPLOAD_DIR` is auth-gated at the gateway).
Most files now live in document-repository; `/Uploads` is a legacy path.

## Middleware reference

### `keycloakAuthMiddleware.authenticate`

**Location**: `components/gov-chat-backend/src/host/http/middleware/keycloak-auth-middleware.js`
**Use**: validates the Bearer token, JIT-provisions (or refreshes) the
ArangoDB user record, blocks soft-deleted users, attaches `req.user` and
`req.claims` for downstream handlers.

**Applied**: at router level (`router.use(authenticate)`) for the
analytics, chat-history, database-operations, query, service,
service-category, translation, and weather routes; per-route for the
`/api/me/*` and `/api/auth/logout` routes.

**Public allowlist**: see
[Allowlist — public paths](#allowlist--public-paths-no-auth-required).

**Failure modes**:

| Status | Code                  | Cause                                                                                |
| ------ | --------------------- | ------------------------------------------------------------------------------------ |
| 401    | `TOKEN_INVALID`       | Header missing or malformed                                                          |
| 401    | `TOKEN_EXPIRED`       | Token past expiry (also marks user deleted in ArangoDB if Keycloak reports disabled) |
| 500    | `PROVISIONING_FAILED` | JIT provisioning failed                                                              |
| 500    | `INTERNAL_ERROR`      | Unexpected middleware error                                                          |
| 403    | `FORBIDDEN`           | Soft-deleted user (`req.user.deleted === true`)                                      |

### `keycloakAuthMiddleware.requireAdmin`

**Location**: same file, lines 255-271.
**Use**: rejects callers whose JWT `realm_access.roles` does not include
the literal string `admin` (lowercase). Roles are read fresh from
`req.claims.realm_access.roles` (set on every request from the verified
JWT), never from the cached ArangoDB user document.

**Failure mode**: 403 `FORBIDDEN` with `message: 'Admin access required'`.

### `authorizeRole(['Admin'])` (document-repository only)

**Location**: `components/document-repository/src/middlewares/keycloak-auth-middleware.js:192`
**Use**: equivalent gate on the document-repository side. The middleware
reads `req.user.role` (singular, normalized to `Admin` by `mapRole` at
lines 33-58)
and compares case-insensitively against the allowed-roles list at line
203, so functionally it accepts the same `admin` role as the BFF — only
the spelling in route definitions differs. No runtime mismatch.

### Request body limits

The BFF body parser (`src/host/main.js:364`) accepts up to **50 MB** JSON /
urlencoded bodies. Multipart on `/api/me` is capped at **10 MB**
(`components/gov-chat-backend/src/host/http/routers/user-routes.js:24`). Multipart on `/api/files/*` is capped at **50 MB**
per file by default (`MAX_FILE_SIZE`).

## Pagination & filters

List endpoints (`/api/queries`, `/api/chat/conversations`,
`/api/chat/messages`, `/api/analytics/events`,
`/api/admin/users/search`) share a common pagination contract:

| Query param             | Type         | Default          | Notes                          |
| ----------------------- | ------------ | ---------------- | ------------------------------ |
| `limit`                 | int          | `20`             | Page size, min 1, max 100      |
| `offset`                | int          | `0`              | Min 0                          |
| `startDate` / `endDate` | ISO date     | —                | Inclusive range on `createdAt` |
| `sort`                  | string       | `createdAt DESC` | Field + space + direction      |
| Free filter fields      | per endpoint | —                | See endpoint table             |

There is **no `cursor` parameter** — pagination is offset-based. For very
large result sets, narrow the `startDate`/`endDate` window rather than
paging deep.

## Deletion semantics

The only soft-delete on the BFF is the user record's: `/api/me/delete`
keeps a tombstone (`deleted=true`, PII nullified). Conversations, folders,
messages, files, labels and the service-category tree are all hard-deleted
(see the table). Check the table when in doubt.

| Endpoint                                                                | Behavior                                                                                                                                                                                                                           |
| ----------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /api/me/delete`                                                   | **Soft-delete with PII nullification** — Keycloak user is deleted, ArangoDB user is marked `deleted=true` and every PII field is overwritten with `null`. Irreversible. Subsequent requests with cached tokens return `FORBIDDEN`. |
| `POST /api/me/reset-data`                                               | **Reset profile data and purge chat history** — clears custom profile fields but preserves `email`, `createdAt`, and Keycloak credentials so JIT re-bootstraps on next login (that half is reversible). It also purges the user's server-side chat history — conversations, messages, folders, queries and their feedback; analytics rows stay. The chat purge is not reversible. |
| `DELETE /api/chat/conversations/:id`                                    | **Hard delete** — the conversation, its messages, their query-message edges, its category and folder edges, its file mappings and every user edge to it (including other users' shared viewer/editor edges) are removed in one transaction. No recovery path. The per-answer Q&A records (`queries` documents — question text, turn context and the feedback they carry) are NOT part of this transaction and survive the delete; the reset-data row above removes those `queries` documents, while their analytics copy — which carries the question text verbatim — outlives even the reset. |
| `DELETE /api/chat/folders/:folderId`                                    | **Hard delete** — the folder and its membership edges (every user's user-folder edge, the folder-conversation links) are removed; subfolders are re-parented to the root. With `?deleteContents=true` every conversation in the folder and its subfolders is hard-deleted (same transaction shape as the conversation row above). No recovery path. |
| `DELETE /api/chat/conversations/:conversationId/messages/:messageId`   | **Hard delete of one saved message** — the message document, its query-message edges and its reference-document rows are removed in one transaction, and the conversation's message count is decremented. Idempotent (an already-gone message answers `deleted=false`); no recovery path. |
| `DELETE /api/files/:fileId`                                             | **Hard delete** (document-repository service) — the file's metadata document, the physical upload and its crawl job/log/metric rows are removed. A file still serving the corpus is refused (409) until it is retracted. No recovery path. |
| `DELETE /api/service-categories/:categoryId` and `/services/:serviceId` | **Hard delete** — the service/category document, its translation documents and their graph edges are permanently removed. There is no `deleted` marker and no recovery path; deleting a category cascades to all of its services.  |
| `DELETE /api/labels/:labelId`                                           | **Hard delete** (document-repository service) — the label document is removed; `/api/labels/:labelId/with-children` removes the label and all its descendants. No recovery path.                                                   |

Every delete in this table is permanent. The user erase
(`POST /api/me/delete`) keeps the tombstone (PII nullified, blocked
re-registration) but is itself irreversible; chat history and feedback
survive it — purge them first with `POST /api/me/reset-data` if that is
not the intended end state. GDPR right-to-erasure is satisfied by
`POST /api/me/delete` for the user record's PII; the content purge is
the separate `POST /api/me/reset-data` action.

## Error response format

### JSON errors (most endpoints)

```json
{
  "error": "ERROR_CODE",
  "message": "Human-readable error message",
  "details": { "field": "context" }
}
```

### Some legacy endpoints return `{ message }` only

A few older handlers return `{ "message": "..." }` without an `error`
code (e.g. `components/gov-chat-backend/src/host/http/routers/user-routes.js:91`,
`components/gov-chat-backend/src/host/http/routers/chat-history-routes.js` fall-throughs,
the sensitive-path blocker, the 404 fallback at `src/host/main.js:580`). Clients
should treat HTTP status as the primary signal and parse either field.

The full error-code table is in [Error codes](#error-codes) above.

## Rate limiting

Rate limiting is enforced by Kong's `rate-limiting` plugin
(`api-gateway-solution/new-config/kong_config.json:560` is the
chat-history-route plugin on the `/api/chat` route; `:1035` is the
service-level plugin on `express-api`). The admin-route (`/api/admin`)
has no route-level plugin — only the express-api service-level
rate-limiting applies to it.

**Default policy** (identical on both plugins):

| Window     | Limit | Policy  | Scope                              |
| ---------- | ----- | ------- | ---------------------------------- |
| per minute | 1000  | `local` | per Kong **consumer** (not per IP) |
| per hour   | 10000 | `local` | per Kong **consumer**              |

**Scope is per-consumer, not per-user, per-role, or per-IP.** There is
no tiered "admin bypass" — every Kong-authenticated consumer hits the
same limit. If you need a higher quota, create a dedicated Kong consumer
with overrides.

**429 response**:

```json
{ "message": "API rate limit exceeded" }
```

HTTP status: 429. Kong does not emit a `Retry-After` header by default
(`hide_client_headers: false`); clients should back off with exponential
delay and jitter, starting at 1 s.

**Per-route overrides**: the document-repository has its own rate-limit
settings — check the Kong config for the `document-repository` service
block before assuming the global limits apply.

## OpenAPI / Swagger documentation

Interactive API documentation is served by the BFF itself (not by Kong):

| URL                                   | Purpose                                                                         |
| ------------------------------------- | ------------------------------------------------------------------------------- |
| `http://localhost:3000/api-docs`      | Local dev Swagger UI                                                            |
| `https://<domain>/api-docs`           | Production Swagger UI (Keycloak OAuth2 + PKCE baked in via `swagger-ui` config) |
| `http://localhost:3000/api-docs.json` | Local OpenAPI 3.0 JSON                                                          |
| `https://<domain>/api-docs.json`      | Production OpenAPI JSON                                                         |

Swagger definitions are inline in route files using JSDoc comments
(`@swagger`, `@summary`, `@tags`, etc.) — `swagger-jsdoc` reads
`./http/routers/*.js` at module-load time (`src/host/main.js:60`) and assembles the spec. To add a new
endpoint to the spec, write the `@swagger` block above the route
definition; no separate spec file to edit.

## CORS configuration

CORS is configured in the **backend**
(`components/gov-chat-backend/src/host/main.js:125-169`), not Kong — the Kong
`cors` plugin entries (`kong_config.json:525, 1059`) are both
`enabled: false`.

| Setting                  | Value                                                                                                                    |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------ |
| Allowed origins          | `CORS_ALLOWED_ORIGINS` (comma-separated; each entry is matched exactly, or as a `/pattern/` regex if wrapped in slashes) |
| Allowed methods          | `GET, POST, PUT, PATCH, DELETE, OPTIONS`                                                                                 |
| Allowed headers          | `Content-Type, Authorization, X-Requested-With`                                                                          |
| Credentials              | `true`                                                                                                                   |
| `OPTIONS` success status | `204`                                                                                                                    |

> **Missing origin** is allowed (e.g. server-to-server calls with no
> `Origin` header). Set `CORS_ALLOWED_ORIGINS` to the production frontend
> origin (and any staging origins) before going live; an empty allowlist
> silently accepts no browser callers.

## Observability overhead gates

The BFF applies a per-request metrics middleware that records HTTP
counters and a duration histogram. It can be turned off for benchmarking
or ultra-lean stacks:

| Env var                | Default                   | Effect                                                                       |
| ---------------------- | ------------------------- | ---------------------------------------------------------------------------- |
| `ENABLE_METRICS`       | `true`                    | When `false`, the metrics middleware is a no-op (`components/shared/lib/metrics-middleware.js:29`) |
| `ENABLE_OBSERVABILITY` | `false` (compose default) | Enables the broader OTel Collector / Victoria* stack                         |

`ENABLE_METRICS=false` is the right knob for a load test where every µs
counts; the broader stack still works through
`OTEL_EXPORTER_OTLP_ENDPOINT`.

## Health check

`GET /api/health` returns
`{ "status": "ok", "serverTime": "<iso>", "uptime": "<n> seconds" }` when
the process is alive and dependencies are reachable. See
[Operations → Health checks](/docs/operate/health-checks/) for the runtime
contract.

## Related

- [Reference → OPEA protocol surface](/docs/reference/opea-protocol/) — the
  surviving OPEA (dataprep) contract
- [Operations → Health checks](/docs/operate/health-checks/)
- [Operations → Security hardening](/docs/operate/security-hardening/)
- [Architecture Overview](/docs/architecture/architecture/) — service
  topology and the BFF's role in the request path.
- [Observability Configuration](/docs/observe/configuration/) —
  `OTEL_EXPORTER_OTLP_ENDPOINT`, VictoriaLogs routing, Grafana
  dashboards.
- [Keycloak Admin Guide](/docs/configure/keycloak-admin-guide/) —
  realm setup, client credentials, admin user creation, ROPC
  enable/revert.
- [Troubleshooting](/docs/operate/troubleshooting/) — `docker service
logs`, security-blocker diagnostics.
- [Operations → Admin Logs](/docs/operate/admin-logs/) — the Logs tab endpoints,
  including `debug-yesterday` and the LogSQL query endpoint.
