/**
 * PORT — llm-curation store (wave W-A177, #3009).
 *
 * The reads and the one write the curation domain performs: the labelled
 * concept count, the Subject Area → KH label resolution (service categories
 * and their services), the repo's meta rows (all, or one concept), the
 * self/peer projections the link proposer needs, and the per-row curation
 * patch. Collection names and AQL text are adapter concerns.
 */
const PORT_MEMBERS = [
  'countLabelled',
  'serviceCategories',
  'servicesOfCategory',
  'conceptRows',
  'conceptRowsForPropose',
  'conceptSelf',
  'conceptPeers',
  'patchConceptMeta'
];

/**
 * @callback countLabelled — (repoId) → the curatable labelled concept count.
 * @callback serviceCategories — () → [{key, name}].
 * @callback servicesOfCategory — (categoryId) → the service names, sorted.
 * @callback conceptRows — (repoId) → every non-rejected meta row,
 *   concept_id-sorted.
 * @callback conceptRowsForPropose — (repoId, conceptId|null) → the meta rows
 *   (one concept, or the whole repo), concept_id-sorted.
 * @callback conceptSelf — (repoId, conceptId) → {concept_id, title, body,
 *   links}, or undefined.
 * @callback conceptPeers — (repoId, conceptId) → [{id, title}], sorted,
 *   capped by the adapter to the proposer's catalog bound.
 * @callback patchConceptMeta — (key, patch) → the meta-row UPDATE.
 */
module.exports = { PORT_MEMBERS };
