// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// PORT — the Keycloak Admin API transport (MR 3d of the okf-server
// hexagonal carry-over, #2711). The authed admin call behind
// src/domain/keycloak-access/service.js: the adapter owns the fetch, the
// bearer injection, the abort timeout and the token-expiry refresh retry;
// the domain owns every endpoint path, the response interpretation and the
// #2192 negative-role cache.
//
// Method contract:
// - invalidateTokenCache() → drop the adapter cached minter token (the
//   domain _clearTokenCache test/retry hook routes here).
// - call(method, path, body) → resolves a REDUCED response
//   { ok, status, text } (text is a function returning the body string).
//   Transport errors REJECT; HTTP status errors DO NOT — reading them is
//   the domain's policy (jsonOrThrow, the 404/502 mapping, the #2192
//   negative cache).

<<<<<<< HEAD
// #2903 — the port-member convention: ONE home (this file) for the member list
// assertPort checks; the domain and the adapter both import it.
=======
// The store port members. assertPort() checks this in the domain factory
// and the adapter, so the single contract cannot drift per consumer.
>>>>>>> origin/main
const PORT_MEMBERS = ['call', 'invalidateTokenCache'];

module.exports = { PORT_MEMBERS };
