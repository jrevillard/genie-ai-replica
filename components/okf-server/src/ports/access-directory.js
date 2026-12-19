// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// PORT — the ACCESS DIRECTORY (MR 3e of the okf-server hexagonal
// carry-over, #2711). The two Keycloak reads behind
// src/domain/access/holders.js: the domain owns the per-level memo, the
// generation counter and the merge shapes; the directory (the keycloak-access
<<<<<<< HEAD
// hexagon facility) owns the HTTP. JSDoc-only — the contract is the shape,
=======
// hexagon facility) owns the HTTP. One runtime export (PORT_MEMBERS); the rest is JSDoc — the contract is the shape,
>>>>>>> origin/main
// asserted by assertPort at the factory end.
//
// Method contracts:
// - usersWithAttribute(scope) → EVERY user holding the scope entry as a
//   server-side attribute (paginated; no cap). Errors REJECT.
// - roleMembers(scope) → { users, groups, roleExists } — a role that does
//   not exist is the ANSWER ({ roleExists: false }, empty members), not an
//   error (the #2192 negative cache inside the directory).

<<<<<<< HEAD
// #2903 — the port-member convention: ONE home (this file) for the member list
// assertPort checks; the domain and the adapter both import it.
=======
// The store port members. assertPort() checks this in the domain factory
// and the adapter, so the single contract cannot drift per consumer.
>>>>>>> origin/main
const PORT_MEMBERS = ['usersWithAttribute', 'roleMembers'];

module.exports = { PORT_MEMBERS };
