// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
//
// The #1744 content-claim registry — the DUPLICATE-CONTENT gate's
// check-then-act window closer. One registry per process (composition builds
// it once): the writer-agnostic shared home for BOTH writers (#3400) —
// producer-documents claims the content keys before writing and releases
// them when the run settles; the crawl start claims its source's file id
// and content hash the same way; a second repository claiming the same key
// while the first is in flight gets DUPLICATE_CONTENT_IN_FLIGHT (409).
//
// Every key is `<kind>:<value>`; the owning repo_id is the value.

'use strict';

function createContentClaims({ warn }) {
  const claims = new Map(); // claim key -> owning repo_id

  function claimContent(repoId, kind, values) {
    const keys = values.map((value) => `${kind}:${value}`);
    for (const key of keys) {
      const owner = claims.get(key);
      if (owner !== undefined && owner !== repoId) {
        warn('Content claim refused — the same content is in flight into another repository', {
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

  function resetContentClaims() {
    claims.clear();
  }

  function releaseContent(repoId, keys) {
    if (!keys) return;
    for (const key of keys) {
      if (claims.get(key) === repoId) claims.delete(key);
    }
  }

  return { claimContent, releaseContent, resetContentClaims };
}

module.exports = { createContentClaims };
