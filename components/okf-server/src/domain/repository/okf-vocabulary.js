// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
//
// SINGLE SOURCE OF TRUTH for the OKF frontmatter vocabulary.
//
// Both vocabularies below were copied into several places and had drifted apart
// from what the product actually writes and what the tests assert.
//
// ── type ──────────────────────────────────────────────────────────────────────
// The bundle root is written with type 'index' (crawl-conversion-service) and
// may carry the authorial type 'BundleRoot' (David's convention).
// concept-meta-service recognises both AS the index by IDENTITY — path
// 'index.md' or concept_id 'index' — and deliberately does not let the
// authorial type block detection (see the comment at concept-meta-service.js:
//154-157). But every enum that validated the type knew only the five content
// types, so autocorrect raised INVALID_TYPE on the product's OWN reserved page
// with no remedy offered. A dead end for the curator. BUG-11 / !1077.
//
// ── status ────────────────────────────────────────────────────────────────────
// `active|draft|retired' lived in AUTOCORRECT_STATUS_ENUM; 'draft|stable|
// deprecated' lived in conformance-service and LIFECYCLE_STATUSES. There is no
// spec document declaring either — the tests and the live corpus are the truth,
// and both say the SAME list:
//
//   • conformance-service.test.js asserts draft|stable|deprecated are VALID.
//   • concept-meta-service.test.js carries an explicit REGRESSION test that
//     `status: 'retired'' falls back to 'draft' — retired is NOT valid.
//   • parser-service.test.js / ingest-service.test.js both exercise
//     `status: 'stable''.
//   • Live corpus (2,979 concepts, measured): frontmatter.status is 2,860
//     draft / 5 stable / 114 absent. `active' and `retired' occur ZERO times.
//
// So the two lists were the same field read two ways, and autocorrect was the
// one reading it wrongly — it rejected the `stable' the corpus actually
// contains and accepted the `active'/`retired' that nothing produces. That is
// the defect this module fixes.
//
// ONE field, ONE vocabulary. `lifecycle_status' is derived from the same
// `status' value (concept-meta-service.js:122), so it uses the same list rather
// than a second one that can drift again.

/** Types an author may assign to a concept page. */
const CONTENT_TYPES = ['topic', 'entity', 'process', 'event', 'source'];

/**
 * The reserved type the bundle root carries. Recognised, never inferred, and
 * never autocorrected away — the root is identified by identity
 * (path === 'index.md' || concept_id === 'index'), not by its type.
 */
const RESERVED_INDEX_TYPES = ['index', 'BundleRoot'];

/** Everything the product will accept as a `type` value. */
const ALL_TYPES = [...CONTENT_TYPES, ...RESERVED_INDEX_TYPES];

/**
 * Everything the product will accept as a `status` value — the author-declared
 * frontmatter status, and equally the source of the derived `lifecycle_status`.
 */
const STATUS_VALUES = ['draft', 'stable', 'deprecated'];

/**
 * SPEC v0.3 §3.1 reserved basenames that are NEVER a concept: `log.md` is
 * the crawl/bundle run log at every level, and the zip intake drops it
 * silently (never a concept, never an error). `index.md` is ALSO reserved —
 * but as IDENTITY (the bundle root imports as a concept, concept_id
 * 'index'), so it deliberately does NOT appear in this intake-filter set.
 */
const RESERVED_NON_CONCEPT_BASENAMES = ['log.md'];

/**
 * THE BUNDLE-ROOT identity — the BARE concept_id `'index'` (W5.1, ADR okf-046
 * §8.1). Deliberately narrower than concept-meta's `is_index` disjunction
 * (which also accepts path 'index.md' and the authorial types): the zip
 * intake's `uniquifySlug` guarantees exactly ONE entry per import carries the
 * bare id — any second index.md in the tree gets a hash suffix — so this
 * predicate names the BUNDLE ROOT whatever folder the producer wrapped it in
 * (the live Kenya class: `kenya-okf/index.md` imports flattened with a
 * non-empty dir), while a section index never collides. Consumers today: the
 * two §8.1 gates in ingest/_importOneConcept (frontmatter merge + metadata
 * landing) and the controller's index-is-the-head maintenance gate.
 *
 * @param {string} conceptId
 * @returns {boolean}
 */
function isRootConceptId(conceptId) {
  return conceptId === 'index';
}

module.exports = {
  CONTENT_TYPES,
  RESERVED_INDEX_TYPES,
  ALL_TYPES,
  STATUS_VALUES,
  RESERVED_NON_CONCEPT_BASENAMES,
  isRootConceptId
};
