// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// PORT — the service-token MINT transport (MR 3c of the okf-server
// hexagonal carry-over, #2711). The raw client_credentials mint call behind
// src/domain/service-token/client.js: the domain owns the endpoint
// precedence (#1636), the unconfigured memo, the egress allowlist (#1358)
// and the 401-retry verbs; the adapter owns the HTTP call, its timeout and
// the TLS skip-verify escape hatches. JSDoc-only — the contract is the
// shape, asserted by assertPort at the factory ends.
//
// Method contracts:
// - mintAt(endpoint) → resolves the token response body ({ access_token,
//   ... }). Errors REJECT — the shared minter (cache + single-flight +
//   endpoint failover) owns the fallback and the error shaping.
// - request(method, url, body, opts) → the raw HTTP call (the authedAxios
//   verbs' inner leg). Errors REJECT — the domain inspects 401s for the
//   retry-once contract.

const PORT_MEMBERS = ['mintAt', 'request'];

module.exports = { PORT_MEMBERS };
