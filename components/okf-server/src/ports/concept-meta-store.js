'use strict';

// The concept-meta-store port (MR 4o of the hexagonal carry-over, #2711) —
// the okf_concepts_meta capabilities the domain names: the upsert family
// (find/update/save/remove + the repo-doc read for the label recompose),
// the drain requeue/stamp AQL, the editor list/tree/links reads (with the
// lazy scale indexes), the purge, the ceiling and status counts, and the
// bundle-manifest family. No cursors and no AQL cross this boundary; the
// collections are the adapter's.
//
// CLASSIFICATION RULE: every op answers a plain value and THROWS on a
// real fault — the DOMAIN owns the failure vocabulary. findConceptDoc
// swallows ONLY the not-found classifier (absence.js); a transient fault
// surfaces.

/** The meta row for (repo_id, concept_id), or null when absent (the
 * not-found classifier is swallowed; transient faults THROW). */
// findConceptDoc(repoId, conceptId)

/** UPDATE one meta row by _key with the caller's patch. */
// updateRow(key, patch)

/** SAVE a new meta doc (the upsert create; save's _key/_id/_rev ride the
 * answer). */
// saveRow(doc)

/** REMOVE one meta row by _key. */
// removeRow(key)

/** The okf_repositories doc by id — THROWS not-found (the domain
 * classifies; the patch path's fail-soft is the domain's). */
// getRepoDoc(repoId)

/** Requeue EVERY meta row of a repo for a full re-drain (#1020 contract);
 * the optional versioned graph name re-stamps graph_name. Answers the row
 * count. */
// requeueRepoForRedrain(repoId, graphName)

/** Requeue the repo's FAILED rows (optionally scoped to one concept). The
 * bind params MUST match the query exactly (the @cid ternary is
 * load-bearing — the repo-wide query never declares @cid). Answers the
 * requeued concept ids. */
// requeueFailedForReingest(repoId, conceptId)

/** Stamp every meta row's graph_name + bundle_version to the drain's
 * serving name. Answers the stamped count. */
// stampRepoGraphName(repoId, graphName, bundleVersion)

/** The legacy FULL list (KEEP projection, failed/parsed-first sort). */
// listConceptsMetaAll(repoId)

/** COLLECT WITH COUNT over the repo's meta rows. */
// countRepoConcepts(repoId)

/** One LIMIT page of the KEEP projection (same sort). */
// listConceptsMetaPage(repoId, offset, limit)

/** Ensure a persistent index exists on [fields]; never throws. Answers
 * true when the index is (now) present, else the failure message — the
 * DOMAIN caches on true only (a failure retries on the next call) and
 * warns with the message. */
// ensureTreeIndex(collection, fields)

/** .exists() BARE — an absent collection answers false, a transient DB
 * fault THROWS (the house precedent; never swallow). */
// collectionExists(name)

/** One page of the concept tree; edgeName null = the link-less degrade,
 * a name = the batched author-edges join (backtick collection
 * interpolation verbatim). */
// conceptTreePage(repoId, offset, limit, edgeName)

/** The meta row by concept_id across ALL repos (KEEP projection, LIMIT 2;
 * the domain folds ambiguity to null). */
// getConceptMetaFromAnyRepo(conceptId)

/** EVERY repo_id whose meta rows hold concept_id (the #1817 candidate
 * list — NOT folded). */
// listReposForConcept(conceptId)

/** The W8 ingestion_log purge (the 1:1 sole-holder rule, verbatim). */
// purgeConceptIngestionLogs(repoId)

/** The ids among concept_ids that exist in the repo (one roundtrip). */
// conceptIdsExist(repoId, conceptIds)

/** The over-ceiling count (LENGTH(m.body) > ceiling). */
// listOverCeilingCount(repoId, ceiling)

/** The over-ceiling offenders (concept_id + chars, LIMIT). */
// listOverCeilingOffenders(repoId, ceiling, limit)

/** The repo's meta rows at one index_status (index-served count). */
// countByIndexStatus(repoId, status)

/** The link summary aggregate (concept_count + link_count). */
// repoLinkSummary(repoId)

/** The per-concept links KEEP rows (the projection normalizes + pages in
 * the domain). */
// repoLinkRows(repoId)

/** The manifest meta KEEP rows. */
// metaRowsForManifest(repoId)

/** The repo's identifying KEEP fields (name/domain/okf_tag/…). */
// repoIdentFields(repoId)

/** The bundle manifest row by _key, or an empty list when absent. */
// readManifestRow(repoId)

/** The lazy-summary cache write (keepNull:false verbatim). */
// updateManifestSummary(repoId, patch)

/** Overwrite-save the manifest doc ({ overwrite: true }). */
// saveManifest(doc)

/** Every manifest row (the discovery scan). */
// listManifests()

/** The autocorrect scan — the aql tagged template interpolating the
 * collection handle, verbatim. */
// listRepoMetaRows(repoId)

const PORT_MEMBERS = [
  'findConceptDoc',
  'updateRow',
  'saveRow',
  'removeRow',
  'getRepoDoc',
  'requeueRepoForRedrain',
  'requeueFailedForReingest',
  'stampRepoGraphName',
  'listConceptsMetaAll',
  'countRepoConcepts',
  'listConceptsMetaPage',
  'ensureTreeIndex',
  'collectionExists',
  'conceptTreePage',
  'getConceptMetaFromAnyRepo',
  'listReposForConcept',
  'purgeConceptIngestionLogs',
  'conceptIdsExist',
  'listOverCeilingCount',
  'listOverCeilingOffenders',
  'countByIndexStatus',
  'repoLinkSummary',
  'repoLinkRows',
  'metaRowsForManifest',
  'repoIdentFields',
  'readManifestRow',
  'updateManifestSummary',
  'saveManifest',
  'listManifests',
  'listRepoMetaRows'
];

module.exports = { PORT_MEMBERS };
