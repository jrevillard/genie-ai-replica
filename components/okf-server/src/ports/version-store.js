'use strict';

// The version-store port (MR 4i of the hexagonal carry-over, #2711) — the
// storage capability the version-mint domain names: the repo-doc read, the
// concept snapshot and fingerprint rows, the keyed manifest reads/writes
// (the D-V3 INSERT-only ledger), the counter bump, the Pending-bundle gate
// probe, the per-version modification-ledger rows and the WS3 list. No
// cursors and no AQL fragments cross this boundary; the collections are the
// adapter's.
//
// The query texts moved VERBATIM from services/version-service.js — the
// through-shim suite sequences mockDb.query responses by call order (gate ->
// snapshot -> ledger), so the ORDER of these ops inside the domain is part
// of the contract.
//
// CLASSIFICATION RULE: absence is a RETURNED null / {absent:true}; the
// manifest save classifies the unique-index violation as a thrown
// Error{code:'STORE_CONFLICT'} (the retrieval-config convention) — the
// domain's self-heal keys on it; everything else THROWS.

/** The repo doc (okf_repositories) — null when absent (strict: a real fault
 * still throws; tombstones are the DOMAIN's REPO_NOT_FOUND decision). */
// fetchRepoDoc(repoId)

/** The live meta rows the fingerprint reads (concept_id, content_hash,
 * pii_state, conformance_issues, pii_hits_summary). */
// fetchCurrentFingerprintRows(repoId)

/** The manifest doc by its DETERMINISTIC key — null when absent (strict). */
// fetchManifest(key)

/** The Pending bundle-zip gate probe rows (LIMIT 1 query, verbatim). */
// hasPendingBundles(repoId)

/** The concept snapshot (SORT concept_id ASC + KEEP, verbatim). Hashes are
 * the STORED canonical content_hash — single source of truth. Carries
 * conformance_issues + pii_state too (Story 4.8-amend) so the publish gate can
 * be enforced on the snapshot AND the manifest records per-concept
 * conformance/PII. */
// snapshotConcepts(repoId)

/** The modification-ledger rows (the pii_resolutions join, verbatim — the
 * since-cutoff is applied CLIENT-SIDE, the bind vars declare exactly what
 * the AQL uses). */
// collectLedgerRows(repoId)

/** INSERT the manifest (the D-V3 ledger). A unique-index violation throws
 * Error{code:'STORE_CONFLICT'}; any other fault rethrows untouched. */
// saveManifest(manifest)

/** Bump the repo counter + stamp the tag (mint is the SOLE writer of
 * `version`). Throws. */
// bumpRepoCounter(repoId, patch)

/** The WS3 manifest list, newest first (the KEEP query verbatim). */
// listManifests(repoId)

/** Guarded manifest patch (the WS3 link/settle writes). Absence reads
 * {absent:true} (best-effort by contract); a real fault THROWS. */
// updateManifest(key, patch)

<<<<<<< HEAD
// #2903 — the port-member convention: ONE home (this file) for the member list
// assertPort checks; the domain and the adapter both import it.
const PORT_MEMBERS = [
  'fetchRepoDoc',
  'fetchCurrentFingerprintRows',
  'fetchManifest',
  'hasPendingBundles',
  'snapshotConcepts',
  'collectLedgerRows',
  'saveManifest',
  'bumpRepoCounter',
  'listManifests',
  'updateManifest'
];

module.exports = { PORT_MEMBERS };
=======
module.exports = {};
>>>>>>> origin/main
