'use strict';

// The ingest-store port (MR 4m of the hexagonal carry-over, #2711) —
// the write-side storage capabilities the import/delete domain names:
// the repo-doc counters and patches (the ingest summary, the PII scan
// marker, the classification/curation stamps), the zip conversion-record
// MERGE write, the repo wipe (row graphs collected + rows removed + the
// graph collections truncated), and the per-concept delete cascade (the
// SOURCE/HAS_SOURCE/LINKS_TO/ENTITY sweep, the reverse-links sweep and
// the ingestion_log purge). No cursors and no AQL cross this boundary;
// the collections are the adapter's.
//
// CLASSIFICATION RULE: every op answers a plain value (a count, a row
// array, nothing) and THROWS on a real fault — the DOMAIN owns the
// failure vocabulary (the delete cascade's partial-cleanup WARN, the
// non-fatal summary surfacing).

/** The repo's concept-meta row count (the ingest summary refresh). */
// countConceptMeta(repoId)

/** The repo's concept-meta rows with no PII state (the repo-level scan
 * completeness marker). */
// countUnscannedConceptMeta(repoId)

/** The plain MERGE patch onto the okf_repositories doc (last_ingest_summary,
 * concept_count, pii_scan_status). Throws on a real fault. */
// updateRepoDoc(repoId, patch)

/** The zip conversion-record MERGE write (the shared conversion slot —
 * the record is MERGEed, never replaced). Throws on a real fault; the
 * DOMAIN owns the fail-soft wrapper. */
// mergeConversionRecord(repoId, patch)

/** Stamp the import classification onto the repo doc (fail-soft in the
 * domain — the import never blocks on it). */
// updateRepoClassification(repoId, classification)

/** The curation progress write onto the repo's TOP-LEVEL curation key
 * (the Studio card reads it; NEVER merged into conversion). */
// updateRepoCuration(repoId, curation)

/** The graph names the repo's concept-meta rows carry (the source of
 * truth for the wipe — collected BEFORE the rows are removed). */
// collectRowGraphNames(repoId)

/** REMOVE every okf_concepts_meta row for the repo. */
// removeRepoConceptRows(repoId)

/** Truncate the four graph collections of EVERY candidate graph name
 * (row graphs + the working name + the legacy anchor). A missing
 * collection is swallowed per-collection (a fresh repo's normal state). */
// truncateGraphCollections(graphNames)

/** The SOURCE chunk ids of ONE concept (file_id == concept_id). */
// fetchConceptChunkIds(graphName, conceptId)

/** REMOVE the HAS_SOURCE edges touching the concept's chunks; the deleted
 * count. */
// removeHasSourceEdges(graphName, chunkIds)

/** REMOVE the concept's SOURCE chunks; the deleted count. */
// removeSourceChunks(graphName, chunkIds)

/** REMOVE the LINKS_TO edges touching the concept's ENTITY vertex; the
 * deleted count. */
// removeLinksToEdges(graphName, vertexId)

/** REMOVE the concept's ENTITY vertex; the deleted count. */
// removeEntityVertex(graphName, vertexId)

/** The #2230 G1 reverse-links sweep (meta rows whose links[] named the
 * deleted concept); the swept row count. */
// sweepReverseLinks(repoId, conceptId)

/** The #2230 G2 ingestion_log purge (guarded: rows in ANOTHER repo with
 * the same concept_id keep their log); the purged row count. */
// purgeConceptLogRows(repoId, conceptId)

<<<<<<< HEAD
// #2903 — the port-member convention: ONE home (this file) for the member list
// assertPort checks; the domain and the adapter both import it.
const PORT_MEMBERS = [
  'countConceptMeta',
  'countUnscannedConceptMeta',
  'updateRepoDoc',
  'mergeConversionRecord',
  'updateRepoClassification',
  'updateRepoCuration',
  'collectRowGraphNames',
  'removeRepoConceptRows',
  'truncateGraphCollections',
  'fetchConceptChunkIds',
  'removeHasSourceEdges',
  'removeSourceChunks',
  'removeLinksToEdges',
  'removeEntityVertex',
  'sweepReverseLinks',
  'purgeConceptLogRows'
];

module.exports = { PORT_MEMBERS };
=======
module.exports = {};
>>>>>>> origin/main
