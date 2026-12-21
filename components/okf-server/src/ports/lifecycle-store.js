/**
 * PORT — lifecycle store (wave W-A177, #3009).
 *
 * The repository-registry access the lifecycle state machine needs: the
 * repo doc read, the settle-lease claim/release, the plain registry patch,
 * and the three read-only projections the publish/settle legs consult
 * (concept count, stored bundle list, stored frontmatter, failed-concept
 * rows). Collection names and AQL text are adapter concerns.
 *
 * CLASSIFICATION: an absent repo doc is a RETURNED null; every other fault
 * THROWS. The registry patches answer whatever the driver returns.
 */
const PORT_MEMBERS = [
  'fetchRepo',
  'claimSettleLease',
  'releaseSettleLease',
  'patchRepo',
  'countConcepts',
  'repoBundles',
  'repoFrontmatter',
  'failedConceptRows'
];

/**
 * @callback fetchRepo — (repoId) → the registry doc, or null when absent.
 * @callback claimSettleLease — (repoId, leaseMs) → true when this settler
 *   won the conditional lease claim.
 * @callback releaseSettleLease — (repoId) → clears settle_claimed_at.
 * @callback patchRepo — (repoId, patch) → the registry UPDATE.
 * @callback countConcepts — (repoId) → the concept-meta row count.
 * @callback repoBundles — (repoId) → the stored bundles array.
 * @callback repoFrontmatter — (repoId) → the stored frontmatter, or null.
 * @callback failedConceptRows — (repoId) → [{concept_id, error}] of the
 *   failed meta rows.
 */
module.exports = { PORT_MEMBERS };
