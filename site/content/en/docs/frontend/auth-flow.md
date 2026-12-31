---
title: "Auth Flow"
description: "End-to-end Keycloak OIDC sequence in the web frontend — login redirect, callback, token storage (in memory, plus the per-tab and cross-tab handoff footprints), silent renew, and the genie_post_logout flag."
weight: 4
mode: reference
persona: developer
owner: "docs-stewards"
last_reviewed: 2026-11-06
---

> **For frontend developers and operators.** The full OIDC sequence from "user clicks Sign in" through token rotation to logout, including the token storage policy and the post-logout re-auth block.

## Prerequisites

- Keycloak realm `genie` is reachable at the URL the frontend is configured to use (see [Configuration](#configuration)).
- The OIDC client `genie-app` is enabled in that realm with the standard authorization-code flow + `openid profile email roles` scope.
- For local development: `cp env .env` at the repo root and fill in `KEYCLOAK_*` values, then bring up the stack with `docker compose up -d keycloak kong backend frontend`.

## Overview

The web frontend authenticates against Keycloak using [oidc-client-ts](https://github.com/authts/oidc-client-ts)'s `UserManager`. The configuration wrapper lives at `src/services/keycloakAuthService.js`; the Vuex glue is at `src/store/modules/auth.js`. Three properties define the contract:

1. **Tokens live in memory, with two documented disk footprints.** `oidc-client-ts` keeps the token set in its own per-tab user store (`sessionStorage` by default), and the cross-tab silent-renew handoff publishes the renewed user in same-origin `localStorage` under `genie.renew.user` so a second tab can adopt it instead of spending a second grant on a refresh token the first tab already rotated away. That entry is wiped at logout and by the cleanup at each renew entry, which drops it once the access token it carries is no longer usable — so a handoff can be adopted for as long as that token lives (`KEYCLOAK_ACCESS_TOKEN_LIFESPAN`, 5 minutes by default) and no longer; the entry itself rests on disk until that cleanup runs, and the "Reset User Data" flow deliberately preserves it so a renew in flight is not orphaned. Silent renew uses an iframe against Keycloak's session cookie (browser-controlled, HttpOnly).
2. **There is a `genie_post_logout` session flag.** Once set, the app refuses to silently re-authenticate until the user explicitly logs back in. This prevents the silent-renew iframe from resurrecting a session the user just terminated.
3. **The OIDC config is hierarchical.** `window.APP_CONFIG.keycloak` (runtime) wins over `VUE_APP_KEYCLOAK_*` (build-time) which wins over hardcoded localhost defaults.

## Configuration

`src/config/oidcConfig.js` resolves the OIDC client settings in this order:

| Source | Used for | Example |
|--------|----------|---------|
| `window.APP_CONFIG.keycloak.*` (runtime-injected from `/config/genie-ai-config.json`) | Everything | `{ "keycloak": { "url": "https://kc.example.org/auth", "realm": "genie", "client_id": "genie-app" } }` |
| `process.env.VUE_APP_KEYCLOAK_URL` / `VUE_APP_KEYCLOAK_CLIENT_ID` (build-time) | URL and client_id only | Set in `env` / `.env` and baked into the image at build. |
| Built-in defaults | URL only | Falls back to `${origin}/auth` then `http://localhost:8080` for dev. |

Final config returned to `oidc-client-ts`:

```javascript
{
  authority: `${keycloakUrl}/realms/${realm}`,   // e.g. https://kc.example.org/auth/realms/genie
  client_id: 'genie-app',
  redirect_uri: `${window.location.origin}/callback`,
  post_logout_redirect_uri: window.location.origin,
  response_type: 'code',
  scope: 'openid profile email roles',
  automaticSilentRenew: true,
  // realm is fixed at 'genie' — see oidcConfig.js for the override order
}
```

> `automaticSilentRenew: true` means `oidc-client-ts` opens a hidden iframe against Keycloak's session cookie to rotate the access token before it expires. The iframe relies on Keycloak's first-party cookie being present — it does **not** store anything itself.

## Login sequence

```mermaid
sequenceDiagram
    participant U as User
    participant R as Router
    participant V as LoginView
    participant A as auth.js
    participant S as oidc-client-ts
    participant K as Keycloak
    participant C as CallbackView
    participant App as App.vue

    U->>R: click "Sign in"
    Note over R: meta.requiresAuth=true<br/>if no currentUser → router.push('/login')
    R->>V: dispatches auth/login({ returnUrl })
    V->>A: keycloakAuthService.login(options)
    Note over A: sessionStorage.removeItem('genie_post_logout')<br/>(clears any prior logout block)
    A->>S: getUserManager().signinRedirect({ state: { returnUrl } })
    S->>K: redirect browser to Keycloak login
    Note over U,K: User authenticates<br/>(username + password, MFA, IdP redirect, ...)
    K-->>U: redirect to {origin}/callback?code=...&state=...
    U->>C: CallbackView mounts
    C->>A: dispatch('handleCallback')
    A->>A: sessionStorage.removeItem('genie_post_logout')
    A->>S: userManager.signinRedirectCallback()<br/>exchanges code for tokens
    A->>A: commit('setAuth', { isAuthenticated: true, user, accessToken })
    A->>A: registerAccessTokenUpdatedCallback<br/>(silent renew path)
    Note over App: v-else-if guards become true<br/>authenticated shell renders
    R->>U: push returnUrl from state, or /dashboard
```

The `returnUrl` flow: the router guard stores `route.fullPath` in the state passed to `signinRedirect`. After the callback, the auth store reads it back via `keycloakAuthService` and pushes the user to their original destination. If the state is missing or invalid, `/dashboard` is used.

## Callback handling

`/callback` is registered in the router with `meta.requiresAuth: false` so the page is reachable while unauthenticated. The handler is intentionally small — `dispatch('handleCallback')` does the work.

```
Route: /callback
  ↓
CallbackView mounts
  ↓
store.dispatch('handleCallback')
  ↓
on success → router.replace(returnUrl ?? '/dashboard')
on failure → router.replace('/')
```

The callback is also where the `setInitialized` mutation fires (via the `try / finally` in `auth.initialize`). The store is treated as bootstrapped after the first callback attempt — even on failure — so components don't loop on a half-initialised auth state.

## Token storage policy

| Token | Where | Why |
|-------|-------|-----|
| Access token | `keycloakAuthService.currentUser.access_token` (in memory) and `oidc-client-ts`'s per-tab user store (`sessionStorage`); the cross-tab handoff entry (`localStorage`, `genie.renew.user`) carries it for the other tabs | XSS exposure: a stolen access token is short-lived (5 min by default) and limited to the API scopes. |
| ID token | Same `currentUser` object and the same per-tab user store; the cross-tab handoff entry carries it as part of the renewed token set | The per-tab store is the browser's session storage; the handoff entry is the auth service's one `localStorage` entry that carries TOKENS (its other key, the renewal lease `genie.renew.lease`, and the `oidc.`-prefixed state keys in this table's last row carry none), and it is wiped at logout and by the cleanup once the access token it carries is no longer usable. |
| Refresh token | Same `currentUser` object and the same per-tab user store; rotated by Keycloak on every silent renew. The cross-tab handoff entry (`localStorage`, `genie.renew.user`) carries the renewed token set for the other tabs — wiped at logout and by the cleanup at each renew entry, which drops it once the access token it carries is no longer usable | RFC 6749 §10.4 — refresh tokens for SPAs SHOULD be sender-constrained or rotated; we rotate. The handoff is what keeps a second tab from spending a second grant on an already-rotated refresh token. |
| Session cookie (Keycloak) | Browser-managed, HttpOnly | Set by Keycloak on the auth flow; the silent-renew iframe uses it. |
| OIDC state / nonce | `oidc-client-ts`'s state store — the library default is the origin's `localStorage` (its `oidc.`-prefixed keys), written for the authorize round-trip | Persisted for the redirect and removed when the callback consumes it. A round-trip that never reaches its callback leaves the entry until `clearStaleState` prunes it — this app runs that at logout, and the library prunes only entries older than its stale-state age (15 minutes by default, not overridden here), so a just-failed round-trip survives a logout. |

What the Vuex store exposes:

```javascript
computed: {
  ...mapGetters(['isAuthenticated', 'currentUser', 'accessToken', 'isAuthInitialized'])
}
```

`currentUser` is the profile projection from `mapOidcUserToState` (`store/modules/auth.js:11-33`): it strips the noisy `default-roles-*`, `offline_access`, and `uma_authorization` roles and exposes `{ sub, iss, email, name, preferred_username, roles, iss_sub }`.

## Silent renew

`automaticSilentRenew: true` causes `oidc-client-ts` to schedule a renewal ~60 s before access-token expiry. It opens a hidden iframe to Keycloak's `/realms/{realm}/protocol/openid-connect/auth` endpoint with `prompt=none`. If Keycloak's session is still alive, the iframe completes the flow, `oidc-client-ts` swaps the new tokens into memory, and emits `userLoaded`.

The auth store listens via:

```javascript
silentRenewCallback = (refreshedUser) => {
  const updatedUser = mapOidcUserToState(refreshedUser);
  if (updatedUser) {
    commit('updateAccessToken', { accessToken: refreshedUser.access_token, user: updatedUser });
  }
};
keycloakAuthService.onAccessTokenUpdated(silentRenewCallback);
```

If Keycloak reports `session lost` or the iframe times out, `oidc-client-ts` fires `addSilentRenewError` and the service triggers `login()` — i.e. full redirect to the Keycloak login page. The auth store does not override this; the user just sees the login screen.

## Logout sequence

```
[ User clicks "Log out" ]
         │
         ▼
App.vue emits @logout → dispatch('logout')
         │
         ▼
```

```mermaid
sequenceDiagram
    participant U as User
    participant A as auth.js
    participant S as oidc-client-ts
    participant K as Keycloak
    participant B as Browser

    U->>A: trigger logout
    A->>A: 1. commit('clearError')
    A->>A: 2. localStorage.removeItem('user')<br/>(legacy pre-OIDC)
    A->>A: 3. localStorage.removeItem('auth_token')<br/>(legacy pre-OIDC)
    A->>A: 4. sessionStorage.setItem('genie_post_logout', 'true')<br/>(the block flag)
    A->>A: 5. removeAccessTokenUpdatedCallback<br/>(detach silent renew)
    A->>A: 6. keycloakAuthService.logout()
    A->>S: signoutRedirect({ id_token_hint })
    S->>K: terminate session
    K-->>B: redirect to origin<br/>Keycloak end-session endpoint completes
    Note over A: commit('clearAuth') runs<br/>even if redirect throws (try/catch)
```

The `try/catch` around the redirect matters: `signoutRedirect` navigates away from the page, so the `commit('clearAuth')` after it may not execute. The `catch` branch guarantees the local state is cleared even if the redirect itself fails.

### The `genie_post_logout` block

Setting `sessionStorage.genie_post_logout = 'true'` is what prevents the silent-renew iframe from re-authenticating the user right after they logged out. The flow:

1. User clicks Log out → flag is set → Keycloak redirect → local session cleared.
2. Some time later, `auth.initialize` runs (e.g. on a fresh tab that opens `/callback`).
3. The first thing `initialize` does:
   ```javascript
   if (sessionStorage.getItem('genie_post_logout')) {
     commit('clearAuth');
     commit('setInitialized');
     return;
   }
   ```
4. The user stays logged out — no silent iframe, no token refresh, no `oidc-client-ts` work.
5. When the user explicitly clicks Sign in, `auth.login` removes the flag:
   ```javascript
   sessionStorage.removeItem('genie_post_logout');
   ```
6. The callback also removes the flag (so a fresh successful auth always allows subsequent auto-restore).

> The flag is in `sessionStorage` (not `localStorage`) on purpose: clearing browser tabs wipes it. That is acceptable because the user's intent is also gone.

## Failure modes & troubleshooting

| Symptom | Likely cause | Fix |
|---------|--------------|-----|
| Stuck on `/callback` after Keycloak redirects | `redirect_uri` mismatch — Keycloak expects `https://app.example.org/callback` but the frontend is hosted at `https://app.example.org/anything/else/callback` | Check the `Valid Redirect URIs` list in the Keycloak client config. For sub-paths, the deployment must use HashRouter or a catch-all rewrite. |
| Login loops — keeps redirecting back to Keycloak | `state` parameter missing or invalid. Often: `automaticSilentRenew` error fired too early. | Inspect browser DevTools → Application → Cookies — Keycloak session cookie should still be present. If it's gone, the silent renew legitimately failed; that's expected. |
| Silent renew fires but user gets bounced to login anyway | Keycloak session cookie expired or was cleared. | Re-login is the correct behaviour. Nothing to fix. |
| `Error: User is missing` from `chatHistory.moveChat` | `currentUser` getter returned `undefined` — usually means `auth.initialize` hasn't run yet, or the user is on the login page. | Make sure the call site is inside a `v-if="currentUser"` guard or behind a route guard. |
| `INVALID_NONCE` or `invalid_state` errors | The OIDC state written to the origin's `localStorage` before the redirect is gone when the callback returns — private browsing with storage disabled, a storage-clearing policy or extension, or the callback landing on a different origin than the one that started the flow. | In DevTools → Application → Local Storage, confirm an `oidc.`-prefixed state entry exists after the authorize redirect starts, and that the callback URL's origin is identical to the origin that initiated the flow. The app does not configure the state store: `oidc-client-ts` uses `localStorage` by default and has no cookie-store option. |
| Logout returns to app but `isAuthenticated` is still `true` | `commit('clearAuth')` didn't run because `signoutRedirect` succeeded but then the user came back via the iframe before `clearAuth` could fire. | The next `setAuth` / `setInitialized` cycle will reconcile. If reproducible, manually reload the page after logout. |
| Expanding back-channel logout (RFC 8962) | Out of scope of the current implementation. | Use front-channel logout redirect (which is what we do). For back-channel, add a `backchannel_logout_uri` to the Keycloak client and a `/logout/backchannel` endpoint to the BFF. |

## Programmatic API

```javascript
// In a Vue component
import { mapActions, mapGetters } from 'vuex';

export default {
  computed: {
    ...mapGetters(['isAuthenticated', 'currentUser', 'isAuthInitialized'])
  },
  methods: {
    ...mapActions(['login', 'logout']),

    signIn() {
      this.login({ returnUrl: this.$route.fullPath });
    },
    signOut() {
      this.logout();
    }
  }
};
```

For deep programmatic access (e.g. refreshing a token manually), use the service directly:

```javascript
import keycloakAuthService from '@/services/keycloakAuthService';

const token = await keycloakAuthService.getAccessToken();      // null if expired/invalid
const claims = keycloakAuthService.getAccessTokenClaims();     // decoded JWT payload
```

## Related

- [State Management](/docs/frontend/state-management-frontend/) — the `auth` Vuex module that consumes this service.
- [Keycloak Admin Guide](/docs/configure/keycloak-admin-guide/) — server-side configuration of the realm and the `genie-app` client.
- [External IdP Integration](/docs/configure/external-idp-integration-guide/) — federating external identity providers.
- [Deployment: Docker Compose](/docs/deploy/docker-compose-setup/) — running the stack with `KEYCLOAK_*` env vars.
