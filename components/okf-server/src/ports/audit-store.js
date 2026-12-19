// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// PORT — the audit SINK (MR 3b of the okf-server hexagonal carry-over,
// #2711). The audit row store behind src/domain/audit/service.js: the
// domain owns the best-effort contract, the clamps and the spans; the
<<<<<<< HEAD
// adapter owns the AQL and the ArangoDB handle. JSDoc-only — the contract
=======
// adapter owns the AQL and the ArangoDB handle. One runtime export (PORT_MEMBERS); the rest is JSDoc — the contract
>>>>>>> origin/main
// is the shape, and createAuditStore asserts it at the end of its factory
// (the src/domain/port-check.js convention from MR2).
//
// Row shape (okf_audit_logs): { actor, actor_name, action, repo_id,
// concept_id, version, description, details, ts, source_ip, trace_id } —
// the COLLECTION RENAME history lives on the adapter (the old
// 'okf_audit' collection keeps its legacy rows; new writes land in
// 'okf_audit_logs').
//
// Method contracts:
// - append(row) → resolves the Arango save result (write metadata —
//   {_key, _id, _rev}; the domain ignores it). Storage errors REJECT — the
//   caller (the domain's writeAudit) owns the best-effort catch.
// - listByRepo({ repoId, limit }) → newest-first rows (the adapter's AQL
//   sorts DESC and projects the reader's field set). limit arrives ALREADY
//   clamped (the domain owns the 1..500 default-200 rule).
// - listByAction({ action, limit }) → newest-first rows filtered by ACTION,
//   never by repo (the retrieval config's governance trail lives under the
//   '_system' pseudo-repo — #995). limit arrives ALREADY clamped (the
//   domain owns the 1..200 floored default-50 rule).
//
<<<<<<< HEAD
// JSDoc-only: no runtime exports (C2 — ports import nothing and are
// required by nothing; the contract is the shape, asserted by assertPort
// at the adapter's and the domain's factory ends).
=======
// One runtime export (PORT_MEMBERS); the rest is JSDoc (C2 bounds what a
// port IMPORTS - nothing - not who requires it: both the domain factory and
// the adapter require PORT_MEMBERS, and assertPort checks it at each end).

// The store port members. assertPort() checks this in the domain factory
// and the adapter, so the single contract cannot drift per consumer.
const PORT_MEMBERS = ['append', 'listByRepo', 'listByAction'];
>>>>>>> origin/main

/**
 * @typedef {Function} AuditStoreAppend
 * @param {object} row the full audit row (see the shape above)
 * @returns {Promise<object>} the stored row
 */

/**
 * @typedef {Function} AuditStoreListByRepo
 * @param {{repoId: string, limit: number}} q
 * @returns {Promise<Array<object>>} newest-first projected rows
 */

/**
 * @typedef {Function} AuditStoreListByAction
 * @param {{action: string, limit: number}} q
 * @returns {Promise<Array<object>>} newest-first projected rows
 */

<<<<<<< HEAD
// #2903 — the port-member convention: ONE home (this file) for the member list
// assertPort checks; the domain and the adapter both import it.
const PORT_MEMBERS = ['append', 'listByRepo', 'listByAction'];

=======
>>>>>>> origin/main
module.exports = { PORT_MEMBERS };
