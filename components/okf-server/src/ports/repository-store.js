'use strict';

// The repository-store port (MR 2 of the hexagonal carry-over, #2711) — the
// interface for the storage capability the repository domain names, shaped
// from ITS need and never from arangojs's vocabulary: no cursors, no
// firstExample, no `aql` fragments cross this boundary. Implementations live
// under src/adapters/ (the arangodb adapter is the only one today); the
// domain receives the connector through createRepositoryService(deps) and
// asserts its shape with assertPort at construction.
//
// Error contract: absence is a RETURNED null (never a thrown arango 404);
// the adapter classifies the DB's absence shapes (ARANGO_NOT_FOUND twins)
// and rethrows everything else untouched — transient errors surface, never
// masked as absence.
//
// The AQL text each op carries moved VERBATIM from services/repository-service.js
// (MR 2's Review Focus: a "cleaned up" query is a behavior change — the #2191
// projections and the #2193+#2200 marker query are the fragile ones).

/**
 * A repository registry document, as stored (arango internals stripped by
 * the domain's toResponse, not by the store).
 * @typedef {object} RepoDoc
 * @property {string} repo_id
 * @property {string} name
 * @property {string} domain
 * @property {string|null} source
 * @property {string} graph_name
 * @property {string} okf_version
 * @property {string} lifecycle_state
 * @property {string|null} version
 * @property {object|null} curator
 * @property {object} acl
 * @property {object|null} retention
 * @property {string} created_at
 * @property {string} updated_at
 * @property {string|null} deleted_at
 * @property {string|null} delete_after
 * @property {{repo_id: string, version: string|null}|undefined} cloned_from
 * @property {string|null} [ingested_at]
 * @property {object} [frontmatter]
 * @property {Array<{saved_at: string, actor: string, shape: object}>} [frontmatter_history]
 * @property {object} [head]
 * @property {object} [topic_links]
 */

/**
 * @typedef {object} RepositoryStore
 * @property {(repoId: string) => Promise<RepoDoc|null>} findDoc
 *   The raw document read by _key (getById/update/remove/frontmatterHistory/
   revertFrontmatter all start here). Absence (incl. soft-delete-naive read)
   → null; transient DB errors rethrow.
 * @property {(example: object) => Promise<RepoDoc|null>} findByExample
 *   firstExample semantics with the no-match-as-null classification (the
 *   create dup-check and the rename clash — the "no match" throw shape the
 *   API smoke test caught).
 * @property {(doc: object) => Promise<void>} insert
 *   Registry save; a unique-index violation is RETHROWN (the domain maps it
 *   to DUPLICATE_REPO — it owns the message with the name in it).
 * @property {(repoId: string, setFields: object) => Promise<void>} updateFields
 *   Partial doc update (the update path's collection.update); a unique-index
 *   violation (rename clash racing the app-layer check) is RETHROWN.
 * @property {(repoId: string) => Promise<{existed: boolean}>} removeDoc
 *   Hard registry delete; a racing-delete "not found" classifies to
 *   {existed:false} (the idempotent success — the domain logs it) — the
 *   adapter throws only real failures.
 * @property {(opts: {domain: string|undefined, authzIds: string[]|null, cursorTs: string|null, cursorId: string|null, limit: number, summaryFields: string[]|null}) => Promise<RepoDoc[]>} listPage
 *   The list query VERBATIM (created_at DESC, repo_id ASC, the cursor
 *   predicate, LIMIT, the KEEP projection when summaryFields is given).
 *   authzIds null = unrestricted; [] never reaches the store (the domain
 *   short-circuits default-deny first).
 * @property {(opts: {domain: string|undefined, authzIds: string[]|null}) => Promise<string|null>} catalogueMarker
 *   The #2193+#2200 SHA512-over-(repo_id, _rev, counts) marker — the counts
 *   leg over okf_concepts_meta included (a marker over the docs alone would
 *   certify a body whose counts moved mid-drain). Null when the set is empty.
 * @property {(opts: {ids: string[], status: string|undefined}) => Promise<Array<{repo_id: string, n: number}>>} metaCounts
 *   The ONE grouped COUNT over okf_concepts_meta the three attach
 *   enrichers share (#2191/#2340-era: indexing_pending, failed_count,
 *   concept_count) — status filters when given, all-rows when not.
 * @property {(repoId: string) => Promise<object[]>} conceptsByRepo
 *   The clone's source read: every okf_concepts_meta row of the source repo.
 * @property {(copy: object) => Promise<void>} insertConceptMetaRow
 *   One copied meta row (the clone's verbatim copy loop; the (repo_id,
 *   concept_id) unique index guards it).
 * @property {(cloneId: string) => Promise<void>} purgeConceptMeta
 *   REMOVE every meta row of the clone (the copy-loop compensation).
 * @property {(repoId: string) => Promise<{existed: boolean}>} removeStudioDraft
 *   The remove()'s wizard-draft orphan sweep (raw collection remove; the
 *   no-draft-stored absence classifies to {existed:false} — the debug-level
 *   non-event, not a cascade failure).
 * @property {(repoId: string) => Promise<{name: string|null}>} nameOf
 *   The ledger read's KEEP(d,"name") projection (an unknown repo → null —
 *   the domain turns that into REPO_NOT_FOUND).
 * @property {(repoId: string) => Promise<object[]>} ledgerRowsForRepo
 *   FOR r IN okf_head_tuning_ledger FILTER repo_id SORT applied_at DESC.
 * @property {(since: string) => Promise<object[]>} ledgerRowsSince
 *   The bulk cross-repo read (applied_at >= since, ASC).
 * @property {() => Promise<Array<{repo_id: string, name: string|null}>>} repoNames
 *   The bulk names read the TSV export rides.
 * @property {(rows: object[]) => Promise<void>} appendLedgerRows
 *   The applied-edit ledger append (row-by-row save, AFTER the doc write —
 *   the domain owns that ordering).
 */

// The port file imports NOTHING (C2): the typedefs above are the contract;
// the connector's shape is asserted at construction (assertPort).

<<<<<<< HEAD
// #2903 — the port-member convention: ONE home (this file) for the member list
// assertPort checks; the domain and the adapter both import it.
const PORT_MEMBERS = [
  'findDoc',
  'findByExample',
  'insert',
  'updateFields',
  'removeDoc',
  'listPage',
  'catalogueMarker',
  'metaCounts',
  'conceptsByRepo',
  'insertConceptMetaRow',
  'purgeConceptMeta',
  'removeStudioDraft',
  'nameOf',
  'ledgerRowsForRepo',
  'ledgerRowsSince',
  'repoNames',
  'appendLedgerRows'
];

module.exports = { PORT_MEMBERS };
=======
module.exports = {};
>>>>>>> origin/main
