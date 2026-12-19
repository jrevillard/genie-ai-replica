// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// PORT — the bundle CONCEPT ROWS (MR 4a of the okf-server hexagonal
// carry-over, #2711). The okf_concepts_meta read behind
// src/domain/bundle-export/service.js: the domain owns the zip assembly,
// the store call and the non-fatal branches; the adapter owns the AQL.
<<<<<<< HEAD
// JSDoc-only — the contract is the shape, asserted by assertPort at the
=======
// One runtime export (PORT_MEMBERS); the rest is JSDoc — the contract is the shape, asserted by assertPort at the
>>>>>>> origin/main
// factory end.
//
// Method contract:
// - fetchConceptRows(repoId) → every concept row of the repository, SORTed
//   by concept_id ASC, projected to KEEP(m, ["concept_id", "title",
//   "frontmatter", "body", "is_index"]). Errors REJECT.

<<<<<<< HEAD
// #2903 — the port-member convention: ONE home (this file) for the member list
// assertPort checks; the domain and the adapter both import it.
=======
// The store port members. assertPort() checks this in the domain factory
// and the adapter, so the single contract cannot drift per consumer.
>>>>>>> origin/main
const PORT_MEMBERS = ['fetchConceptRows'];

module.exports = { PORT_MEMBERS };
