'use strict';

// The in-process CONTENT-CLAIM registry (wave W-A177, #3011): one claim key
// (`<kind>:<value>`) maps to the repository importing it, closing the
// duplicate-content gate's check-then-act window. It moved out of the
// composition barrel into its owning domain; the barrel composes the ONE
// instance so the import and the duplicate check share it.

function createContentClaims({ logger }) {
  const claims = new Map(); // claim key -> owning repo_id

  function claimContent(repoId, kind, values) {
    const keys = values.map((value) => `${kind}:${value}`);
    for (const key of keys) {
      const owner = claims.get(key);
      if (owner !== undefined && owner !== repoId) {
        logger.warn('Content claim refused — the same content is in flight into another repository', {
          repo_id: repoId,
          claimed_by: owner
        });
        // Its own code: DUPLICATE_CONTENT means "already imported — retract or
        // delete that repository", and that remedy is WRONG for a run that is
        // still in flight. The message says "in flight" so the web client
        // shows its wait-for-the-run advice instead.
        throw Object.assign(
          new Error('the same content is in flight into another OKF repository — wait for that import to finish'),
          { code: 'DUPLICATE_CONTENT_IN_FLIGHT', status: 409 }
        );
      }
    }
    for (const key of keys) claims.set(key, repoId);
    return keys;
  }

  function releaseContent(repoId, keys) {
    if (!keys) return;
    for (const key of keys) {
      if (claims.get(key) === repoId) claims.delete(key);
    }
  }

  function resetContentClaims() {
    claims.clear();
  }

  return { claimContent, releaseContent, resetContentClaims };
}

module.exports = { createContentClaims };
