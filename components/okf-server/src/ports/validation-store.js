/**
 * PORT — validation store (wave W-A177, #3009).
 *
 * The two meta projections the validation domain reads: the full report scan
 * (a 24K body head per concept, enough for the shingle fingerprint) and the
 * citation-wiring projection (the frontmatter sources + links only). The
 * collection name (okf_concepts_meta), the rejected-index filter and the
 * ordering are adapter concerns — the domain passes the repo id only.
 */
const PORT_MEMBERS = ['metaRowsForValidation', 'metaRowsForCitationWiring'];

/**
 * @callback metaRowsForValidation — the Step-7 report rows
 *   ({concept_id, title, is_index, links, issues, sources, body_head,
 *   body_len}), sorted by concept_id.
 * @callback metaRowsForCitationWiring — the citation rows
 *   ({concept_id, title, is_index, links, sources, fm_links}).
 */
module.exports = { PORT_MEMBERS };
