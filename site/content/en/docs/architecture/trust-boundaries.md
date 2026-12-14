---
title: "Trust Boundaries & Security Architecture"
description: "Authentication, JWT validation, JWKS caching, gateway header chain, and the failure modes every deployer needs to know."
weight: 3
section: "architecture"
mode: explanation
persona: developer
owner: "docs-stewards"
last_reviewed: 2026-12-14
---

# Trust Boundaries & Security Architecture

How GENIE.AI decides *who can do what*, where each trust boundary lives, and what happens when one is misconfigured. This is the security-side companion to the [Architecture Overview](/docs/architecture/architecture/).

> **Audience:** Deployers and security reviewers. For user management procedures, see the [Keycloak Admin Guide]({{< relref "/docs/configure/keycloak-admin-guide" >}}).

---

## 1. The Trust Boundary Model

GENIE.AI has **four trust boundaries**, each enforced independently:

```mermaid
graph TB
    subgraph Boundary1["Boundary 1 — Browser → Gateway"]
        B1[NGINX TLS termination<br/>cert validation, HSTS, security headers]
    end

    subgraph Boundary2["Boundary 2 — Gateway → Backend services"]
        B2[Kong routing<br/>CORS allowlist, rate limiting, no JWT validation]
    end

    subgraph Boundary3["Boundary 3 — Service-to-service (JWT)"]
        B3[Each service validates Bearer independently<br/>via Keycloak JWKS<br/>No shared trust at the gateway]
    end

    subgraph Boundary4["Boundary 4 — Dataprep service account"]
        B4[client_credentials grant<br/>scoped to ingestion endpoints]
    end

    B1 --> B2 --> B3
    B4 -.->|admin scope| B3
```

| # | Boundary | What's enforced | What is NOT enforced |
|---|----------|-----------------|----------------------|
| 1 | Browser → NGINX | TLS, HSTS, security headers, cert chain validation | Authentication (anyone can hit `/`) |
| 2 | NGINX → Kong → Backend | CORS, rate limit, path routing | **No JWT validation** at the gateway — every service does it itself |
| 3 | Service-to-service | Each service validates Bearer via JWKS, extracts `sub`/`roles`, enforces per-route authz | The gateway does not gate auth; a misconfigured service that skips validation is the failure mode to watch |
| 4 | Dataprep service account | `client_credentials` grant; the service account has its own client ID + secret, separate from any user | It cannot impersonate users — its scope is limited to the ingestion endpoints |

> **Why this shape?** Defense in depth: a misconfigured Kong (rate-limit off, wrong CORS) cannot bypass authentication. A compromised user token cannot reach services it has no role for. The gateway is treated as untrusted.

---

## 2. JWT Validation & JWKS Caching

Every service that touches a Bearer token validates it independently. There is **no shared trust at the gateway**, and no session store the backend has to consult — the JWT is the source of truth.

### 2.1 What each service validates

| Claim | Required | Where it's checked | Failure → |
|-------|----------|---------------------|-----------|
| `iss` (issuer) | yes | Must equal Keycloak's issuer (derived from `KEYCLOAK_URL` + realm path) | 401, code `TOKEN_INVALID` |
| `aud` (audience) | opt-in | Checked only where the service asks for it (RFC 8707): the OKF server binds `OKF_AUDIENCE` when it is set, the backend and the document repository accept any audience of the trusted issuer | 401, code `TOKEN_INVALID` |
| `exp` (expiry) | yes | Rejected if past; clock skew tolerance is implementation-defined | 401, code `TOKEN_EXPIRED` |
| `sub` (subject) | yes | Combined with `iss` as `iss#sub` for JIT user identity | Treated as new user if absent from DB |
| `realm_access.roles` | route-dependent | Admin routes check `realm_access.roles` includes `admin` | 403, code `FORBIDDEN` |
| Signature | yes | RS256 only (the verifier pins the algorithm): a token signed with another algorithm is rejected, and a realm publishing no RSA signing key is an outage | 401, code `TOKEN_INVALID` (503 for the broken realm) |

### 2.2 JWKS caching

Keycloak publishes its public keys at `/realms/<REALM>/protocol/openid-connect/certs` (the JWKS endpoint). Each service caches these locally.

```
GET <KEYCLOAK_URL>/realms/<REALM>/protocol/openid-connect/certs
→ { "keys": [ { "kid": "...", "kty": "RSA", "n": "...", "e": "..." }, ... ] }
```

The deployment runs **three validator implementations**, and each carries its own cache policy. They share the skeleton — a cache miss fetches the JWKS, the cache TTL is 5 minutes, concurrent misses coalesce into one fetch, a token naming an unknown `kid` forces a bounded refetch (rotation recovery), and a fetch failure never wipes a cached set — but the numbers and the failure verdicts differ. Know which validator a surface runs before changing a realm's key policy:

| | Shared verifier | Fleet validator | Agent ingress |
|---|---|---|---|
| **Runs on** | the backend, the document repository, the OKF server | ChatQnA | the agent service (`POST /v1/runs`) |
| **Implementation** | `components/shared/lib/keycloak-auth-service.js` (jose's remote key set) | `genie-ai-overlay/chatqna/keycloak_token_validator.py` | `components/agent-service/auth.py` |
| **Forced refetch on unknown `kid`, floored to** | 1 per second per issuer | 1 per 10 s | 1 per 10 s |
| **Fetch failure with a cached set** | the request whose refresh fails answers 5xx | the cached set keeps serving; a `kid` miss during the outage answers 503 | the cached set keeps serving; refetch attempts are floored to one per TTL window; a `kid` miss during the outage answers 503 |
| **Fetch failure with a cold cache** | 503 (outage) | 503 (outage) — but an unusable answer answers 401 | 503 (outage) |
| **An unusable answer** (the realm answered with no usable key) | outage — 503 | no distinct verdict: an empty answer keeps the cached set, an all-unreadable one replaces it and re-arms the TTL, and a `kid` miss still answers 401 | the TTL is NOT re-armed and the realm's key set is marked unknown; a `kid` miss against that set answers 503 |
| **A token that names no `kid`** | verified against ≤ 3 published candidates | rejected (401) | rejected (401) |

**The shared OIDC verifier** (the backend, the document repository, the OKF server) — the cache is jose's own remote key set, one per issuer:

- **Cache miss** → service fetches the JWKS over HTTPS, caches keys keyed by `kid`.
- **Cache hit but unknown `kid`** (e.g. Keycloak rotated the signing key) → service refreshes the JWKS. The refresh is floored to one per second per issuer, so junk tokens cannot make the service hammer the realm's certificate endpoint; a rotation that lands inside that window is observed by the NEXT refresh.
- **Cache TTL** — 5 minutes. The re-read is LAZY: it happens on the next verification after the cached set is that old, so an idle service holds its key set past the TTL and observes a rotation only when its next request arrives.
- **Refresh under failure** — JWKS HTTP errors do not invalidate the cache, but a request whose refresh fails is answered 5xx: the cached keys are kept, not used for that request. The cached keys keep serving until the cache TTL is reached.
- **A broken realm** — a realm that publishes no usable signing key, or publishes the same key id twice, is reported as an outage (503), not as a rejected token.
- **A token that names no key id** — RFC 7515 makes `kid` optional, so a token may carry none. Such a token is verified against the published candidate keys, at most three of them; the first one whose signature matches wins. When the realm publishes more candidates than that cap, the trial stops after three: a token that none of the three tried could resolve is rejected (401), and the log names the realm's key set as the reason. A token signed by one of the three tried is still accepted.
- **A key id that is not a string** — RFC 7515 types `kid` as a string, so a token carrying a number or `null` there is malformed, not a token that names no key id. It is rejected without being resolved against the published keys: under some builds of the token library a key id that is not a string matches every published key, so resolving it would accept a token whose key binding the realm never expressed.

**The fleet validator** (ChatQnA) — a process-global key list with a single-flight lock. What the table compresses:

- The forced refetch is bounded to one per **10 seconds** (anchored on the last fetch of any kind, the TTL refresh included); inside that window the cached set answers and the miss stands.
- A failed fetch sets a failure marker, and the cached keys keep serving the requests whose key they carry. While the marker stands, a `kid` miss whose forced refetch lands inside the 10-second window answers **503** — an identity-provider outage is never misread as a bad token — and so does the forced refetch itself when it runs and fails. A successful fetch clears the marker.
- The marker carries no time window of its own: an outage that outlasts the 5-minute TTL costs one JWKS attempt **per request**.
- An unusable ANSWER (the realm answered, but the document carries no usable key) is not a distinct shape: an empty document keeps the cached set, a document whose keys are present but unusable replaces it and re-arms the TTL — and either way a `kid` miss answers 401.
- A token naming no `kid` is rejected (401); the shared verifier's candidate trial does not exist here.

**The agent ingress validator** (the agent service) — the fleet's shape (process-global cache, single-flight lock) with a hardened failure model:

- The forced refetch is bounded to one per **10 seconds**, the fleet's number.
- A TRANSPORT failure (the realm unreachable, an HTTP error, a body that is not JSON) arms a **30-second outage window**: inside it a cold cache answers 503 without a fetch, and a cached set keeps serving whatever its age. The failed attempt also counts as a fetch, so a sustained outage costs one attempt per TTL window — never one per request. (Once an unusable answer has marked the set unreadable, the timestamp stops moving and the 30-second window is the retry bound.)
- An unusable ANSWER (an empty document, a JSON body that carries no key list, or one whose every key fails to parse) never re-arms the TTL — the warm set keeps its true age — and marks the realm's CURRENT key set unknown. A `kid` miss against that known-unreadable set answers **503**: a stale set cannot claim the realm does not serve the key. The mark is cleared by the next successful refresh, and then the 401 is the true verdict of the set that stands.
- The forced refetch a `kid` miss forces answers 503 when it fails: a realm that cannot be reached cannot say the key is not served.
- A token naming no `kid` is rejected (401), like the fleet's.

> **Verify JWKS is reachable from each service.** If a service is deployed with the wrong `KEYCLOAK_URL` (e.g. `http://keycloak:8080` instead of the public `https://.../auth`), it cannot fetch the JWKS and every request answers 503 `AUTH_SERVICE_UNAVAILABLE`.

### 2.3 Why per-service validation?

If the gateway were the only validator, then a backend bug that forwards the raw token without re-checking could escalate privileges; and a service compromise would let an attacker mint tokens against any other service. Independent validation means each service enforces its own contract.

| Failure mode | What happens |
|--------------|-------------|
| Kong routing misconfigured (sends request to wrong upstream) | Wrong upstream returns 401 (its own JWKS validation rejects the token's `aud` claim) — the user sees a clean auth error, not silent escalation |
| Backend JWT validation disabled by a bug | Document Repository still validates; OPEA ChatQnA still validates; the user cannot reach the LLM with a forged token |
| Keycloak unreachable | Services continue to validate against cached keys; once keys expire or the cache is cold, every request fails 5xx — graceful degradation up to the cache TTL |
| Keycloak rotated signing keys mid-session | Old tokens still validate against the cached old key (until expiry); new tokens use the new key. The next cache refresh pulls both |

---

## 3. The Frontend Token Lifecycle

```mermaid
sequenceDiagram
    participant Vue as Vue Frontend
    participant KC as Keycloak

    Note over Vue: App start
    Vue->>KC: init (read config from window.APP_CONFIG)
    Vue->>KC: load user from session (silent SSO if Keycloak session alive)
    alt User not logged in
        Vue->>KC: loginRedirect (OIDC authorization code + PKCE)
        KC->>Vue: authorization code (callback)
        Vue->>KC: token exchange (code → tokens)
    end
    Note over Vue: Tokens held in JS memory (no localStorage)

    Note over Vue: access_token near expiry
    Vue->>KC: silent renew (hidden iframe + prompt=none)
    KC->>KC: check active session
    alt Session alive
        KC->>Vue: new access_token
        Vue->>Vue: swap in-memory token
    else Session expired
        KC->>Vue: login_required
        Vue->>Vue: redirect to /login
    end

    Note over User: User clicks logout
    Vue->>KC: signoutRedirect (id_token_hint)
    KC->>KC: revoke session + tokens
    KC->>Vue: redirect to post-logout URL
    Vue->>Vue: clear in-memory tokens
```

### 3.1 Why in-memory (mostly)?

The token set lives in JS memory, with two documented disk footprints: `oidc-client-ts`'s per-tab user store (`sessionStorage`) and the cross-tab silent-renew handoff (`localStorage`, `genie.renew.user`) — see the [Frontend auth flow](../frontend/auth-flow/) and the threat summary in section 6. The reasons the storage options were ranked as they are:

| Storage | XSS theft risk | Survives page reload |
|---------|----------------|----------------------|
| `localStorage` | High (any injected script can read) | Yes |
| `sessionStorage` | High | Until tab close |
| **JS memory (current)** | **Low** (must read it during the same tick as the XSS) | **No — silent SSO on next load via Keycloak session cookie** |

The trade-off: every page reload requires a silent SSO round-trip. That round-trip is essentially free when the Keycloak session cookie is alive (the iframe flow), and degrades to a login redirect when the session is gone.

### 3.2 Silent renew failure modes

| Symptom | Cause | Fix |
|---------|-------|-----|
| User bounced to login on every page reload | Keycloak session cookie not present (third-party cookie blocked, or session expired) | Check browser cookie settings; verify Keycloak is on the same eTLD+1 as the frontend (otherwise third-party cookies are blocked by default in modern browsers) |
| User stuck on "renewing…" screen | Hidden iframe fails because Keycloak rejects `prompt=none` from an unknown origin | Add the frontend origin to Keycloak's `Web origins` allowlist (`KEYCLOAK_WEB_ORIGINS` in `.env`) |
| Renew succeeds but token is immediately rejected by backend | Clock skew between browser host and backend host | Sync clocks via NTP |

---

## 4. Service Account: Dataprep

Dataprep is the only service that uses `client_credentials` instead of a Bearer token from a user session.

```mermaid
sequenceDiagram
    participant DR as Document Repository
    participant DP as Dataprep
    participant KC as Keycloak
    participant ADB as ArangoDB

    DR->>DP: POST /v1/dataprep/ingest_file (forwarded user Bearer)
    DP->>KC: POST /realms/<REALM>/protocol/openid-connect/token<br/>grant_type=client_credentials<br/>client_id=KC_DATAPREP_CLIENT_ID<br/>client_secret=KC_DATAPREP_CLIENT_SECRET
    KC->>DP: { access_token, expires_in }
    DP->>KC: (later) call /admin/realms/<REALM>/users (with service token)
    Note over DP: All ingestion operations use this service token,<br/>NOT the user's Bearer token
```

### 4.1 Why a separate service account?

- **Auditability** — Dataprep actions appear in Keycloak logs under the service account, not under whichever user happened to trigger the ingest. This matters for compliance audits.
- **Permission scoping** — the service account has the minimum scopes needed for ingestion (read service categories, write chunks/edges, emit ingestion log). It cannot, for example, read other users' chat history.
- **Independence** — the service account keeps working even when no user is logged in (batch ingestion, admin re-indexing).

### 4.2 Service account security checklist

| Setting | Recommended | Why |
|---------|-------------|-----|
| Client secret length | ≥ 32 random bytes (`openssl rand -hex 32`) | Brute-force resistance |
| Client secret rotation | Every 90 days | Limit blast radius of a leak |
| Service account roles | Minimum: `dataprep-service` role with `service-category:read` + `dataprep:write` | Least privilege |
| Session timeout | No refresh token — short-lived access tokens only | Service-to-service doesn't need long sessions |
| Audit logging | Enabled in Keycloak (`Events > Login` + `Events > Admin`) | Trace every ingestion action |

---

## 5. Network Trust Posture

The deployment assumes the internal Docker network is trusted between services — there is **no mTLS** between services. The trust model is:

```mermaid
graph LR
    subgraph Untrusted["Untrusted network"]
        U[Browser / external clients]
    end

    subgraph DMZ["DMZ (NGINX + Kong, exposed to internet)"]
        NGINX
        KONG
    end

    subgraph Internal["Internal network (no inbound from internet)"]
        BE[Backend]
        DR[Document Repository]
        KC[Keycloak]
        OPEA[OPEA services]
        ADB[(ArangoDB)]
        PG[(PostgreSQL)]
        REDIS[(Redis<br/>(translation cache + provisioning invalidation))]
    end

    U -->|TLS 443| NGINX
    NGINX --> KONG
    KONG --> BE
    KONG --> DR
    KONG --> KC
    KONG -.->|forbidden in prod| OPEA
    BE --> ADB
    DR --> ADB
    BE --> REDIS
    KC --> PG
    KONG --> PG
    OPEA --> ADB
```

| Surface | Exposed | Authentication |
|---------|---------|----------------|
| NGINX :80 / :443 | yes (internet) | TLS |
| Kong :8000 | **no** (internal only, behind NGINX) | TLS from NGINX |
| Backend :3000 | no | JWT (validated by every service) |
| Document Repository :3001 | no | JWT |
| Dataprep :5000 | no | `client_credentials` |
| ChatQnA :8888 | no | JWT |
| ArangoDB :8529 | **yes** (host port `ARANGO_PORT`, for ops) | `ARANGO_USER` / `ARANGO_PASSWORD` |
| Keycloak :8080 | no (behind NGINX at `/auth/`) | n/a — it IS the IdP |
| Redis :6379 | no | `TRANSLATION_CACHE_PASSWORD` |
| PostgreSQL :5432 | no | `POSTGRES_PASSWORD` |

> **Operational rule:** never expose the internal services directly. If a tool (e.g. a database admin UI) needs to reach ArangoDB, use `docker exec <container> curl ...` from a container on the overlay network, or a WireGuard/Site-to-Site VPN.

---

## 6. Threat Model Summary

| Threat | Mitigation |
|--------|------------|
| **XSS in the Vue frontend** | Tokens live in JS memory and in `oidc-client-ts`'s per-tab `sessionStorage` store; the cross-tab silent-renew handoff additionally publishes the renewed token set in the same-origin `localStorage` entry `genie.renew.user` (see [Frontend auth flow](../frontend/auth-flow/)). CSP via `CSP_CONNECT_SRC` restricts outbound script sources. |
| **Stolen refresh token** | The frontend stores the token set in memory, in the per-tab `sessionStorage` store, and in the cross-tab handoff entry `genie.renew.user` (`localStorage`) — which rests on disk until the renewal-driven cleanup drops it (at the next renew entry once the access token it carries has expired) or until logout. The entry's at-rest window is bounded by the access token's expiry **in a browser that keeps renewing** — the cleanup runs only at renewal entries, so an entry can rest a while past its token's expiry until the next renewal or a logout. What the TTL cannot shorten at all is the usable life of a refresh token already lifted from it: a **refresh token stolen from that entry outlives it** and remains usable for the realm's SSO session (idle and max — see [Keycloak admin guide](../../configure/keycloak-admin-guide/)), which is what actually bounds a stolen refresh token. |
| **Compromised user with admin role** | All admin actions audit-logged to ArangoDB `ingestion_log` and VictoriaLogs. `realm_access.roles` is the only authz source — no other privilege escalation path. |
| **Compromised OPEA service** | Cannot reach Keycloak admin endpoints (it only does JWKS read + ingestion write); cannot read other services' tokens (each service has its own audience). Blast radius limited to its own contract surface. |
| **Misconfigured Kong** | Each service still validates JWT — Kong cannot bypass auth by mis-routing. |
| **Clock skew** | NTP on all nodes; tokens include `exp` and `nbf`; services reject out-of-window tokens. |
| **Replay (stolen short-lived access_token)** | Short token lifetime (default 5 minutes). High-value operations can be rate-limited at the service level (Kong applies coarse limits; per-endpoint limits live in the backend). |
| **Service account secret leak** | Dataprep's `KC_DATAPREP_CLIENT_SECRET` is scoped to ingestion only; rotate via Keycloak admin. The leak does not give user impersonation. |
| **JWT algorithm confusion (alg=none)** | All services accept RS256 only and reject `none` and every other algorithm. A realm configured to sign access tokens with another algorithm (e.g. PS256) stops verifying. |
| **Path traversal / open redirect on the OIDC callback** | `KEYCLOAK_VALID_REDIRECT_URIS` whitelist; OIDC redirect URI strictly validated. |

---

## 7. Security Headers & Transport

NGINX sets the following on every response:

| Header | Value (default) | Purpose |
|--------|-----------------|---------|
| `Strict-Transport-Security` | `max-age=31536000; includeSubDomains` | Force HTTPS |
| `X-Content-Type-Options` | `nosniff` | Prevent MIME sniffing |
| `X-Frame-Options` | `DENY` (default); `SAMEORIGIN` on `/auth/` and `/grafana/` (iframable admin consoles) | Prevent clickjacking |
| `Referrer-Policy` | `no-referrer-when-downgrade` | Limit Referer leakage |
| `Content-Security-Policy` | `default-src 'self'; connect-src ...` (`CSP_CONNECT_SRC`) | Restrict script and outbound connections |
| `Permissions-Policy` | (deny dangerous features) | Disable camera/mic/geolocation etc. by default |

`CSP_CONNECT_SRC` is the **most important** one for an LLM app — it controls which origins the browser will `fetch` to (and thus which origins can leak the JWT to). Override per deployment via `CSP_CONNECT_SRC` and `VUE_APP_CSP_CONNECT_SRC` in `.env`.

---

## 8. Verifying the Trust Boundaries After Install

```bash
# 1. Public surface — only NGINX :80 / :443 should respond
nmap -p 1-65535 <NGINX_PUBLIC_DOMAIN> --open -T4
# Expected: only 80, 443 open

# 2. Gateway → backend — Kong does NOT validate JWT
curl -sk https://<NGINX_PUBLIC_DOMAIN>/api/me
# Expected: 401 from the BACKEND (with code TOKEN_INVALID), not from Kong

# 3. Keycloak reachable only through /auth prefix
curl -skI https://<NGINX_PUBLIC_DOMAIN>/auth/realms/<KEYCLOAK_REALM>
# Expected: 200 with JSON
curl -skI https://<NGINX_PUBLIC_DOMAIN>/realms/<KEYCLOAK_REALM>
# Expected: 404 (no direct Keycloak exposure)

# 4. JWKS fetchable
curl -sk https://<NGINX_PUBLIC_DOMAIN>/auth/realms/<KEYCLOAK_REALM>/protocol/openid-connect/certs | jq '.keys | length'
# Expected: ≥ 1 (Keycloak has at least one active signing key)

# 5. Security headers present
curl -skI https://<NGINX_PUBLIC_DOMAIN>/ | grep -iE "strict-transport|content-security|x-frame|x-content-type|referrer-policy"
# Expected: all five headers present

# 6. Dataprep service account present and usable
docker exec $(docker ps --format "{{.Names}}" | grep dataprep | head -1) \
  sh -c "curl -sk -X POST http://keycloak:8080/realms/$REALM/protocol/openid-connect/token \
    -d grant_type=client_credentials \
    -d client_id=$KC_DATAPREP_CLIENT_ID \
    -d client_secret=$KC_DATAPREP_CLIENT_SECRET | jq .access_token"
# Expected: a long JWT string
```

A failure on any of these is a **deploy-day blocker**, not a "we'll fix it later" item — proceed only after every check passes.

---

## 9. Where to Go Next

| Concern | Where |
|---------|-------|
| Architecture overview | [Architecture Overview](/docs/architecture/architecture/) |
| OPEA service-level contracts | [OPEA Microservices](/docs/architecture/opea-microservices/) |
| User & role management | [Keycloak Admin Guide]({{< relref "/docs/configure/keycloak-admin-guide" >}}) |
| External IdP (Google, Microsoft, SAML) | [External IdP Integration Guide]({{< relref "/docs/configure/external-idp-integration-guide" >}}) |
| HTTP API auth requirements | [API Contracts — Backend]({{< relref "/docs/reference/api-contracts" >}}) |
| Deployment hardening | [Docker Compose Setup]({{< relref "/docs/deploy/docker-compose-setup" >}}) or [Docker Swarm Setup]({{< relref "/docs/deploy/docker-swarm-setup" >}}) |
