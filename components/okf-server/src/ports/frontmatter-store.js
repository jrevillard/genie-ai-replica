'use strict';

// The frontmatter-store port (MR 4n of the hexagonal carry-over, #2711) —
// the read/write capabilities the frontmatter domain names: the repo-doc
// read, the label-stratified concept-meta sample, the frontmatter/head
// writes onto the repo doc, the frontmatter read, and the retired
// frontmatter collections the migration-window fall-through still reads
// (list/create/index + the legacy row query). No cursors and no AQL
// cross this boundary; the collections are the adapter's.
//
// CLASSIFICATION RULE: every op answers a plain value (a row array,
// nothing) and THROWS on a real fault — the DOMAIN owns the failure
// vocabulary (FrontmatterError).

/** The raw db.listCollections() rows (the ensureCollections sentinel). */
// listCollectionNames()

/** Create a collection by name (the retired collections lazy ensure). */
// createCollection(name)

/** The index rows of one collection (name/type/fields). */
// collectionIndexes(name)

/** Ensure one index definition on one collection. */
// ensureIndex(name, indexDef)

/** The okf_repositories doc by _key, or an empty list when absent. */
// getRepoById(repoId)

/** The label-stratified concept-meta sample: ONE row per primary label —
 * { label, total, sample[] } — the complete per-label distribution and
 * a bounded per-label sample in one pass (the 1-8g-m contract). */
// sampleConceptsByLabel(repoId, perLabel)

/** A deterministic spread sample of up to n concept-meta rows (hash-ordered
 * by concept_id) for the frontmatter consistency check:
 * [{ body, truncated, title, tags, labels, summary }], body capped at 1500
 * chars and `truncated` true when the stored body was longer. Rows without a
 * body are skipped. */
// sampleConceptBodies(repoId, n)

/** The plain update of ONE top-level field on the okf_repositories doc
 * (frontmatter — Story 1.7 — and head — Story 1.7a). Throws on a real
 * fault. */
// updateRepoField(repoId, field, value)

/** The repo frontmatter doc field, or an empty list when absent. */
// readRepoFrontmatter(repoId)

/** The rows of the RETIRED frontmatter collection (the migration-window
 * fall-through in getFrontmatter; the collection name is the caller). */
// queryRetiredFrontmatterRows(repoId, collection)

const PORT_MEMBERS = [
  'listCollectionNames',
  'createCollection',
  'collectionIndexes',
  'ensureIndex',
  'getRepoById',
  'sampleConceptsByLabel',
  'sampleConceptBodies',
  'updateRepoField',
  'readRepoFrontmatter',
  'queryRetiredFrontmatterRows'
];

module.exports = { PORT_MEMBERS };
