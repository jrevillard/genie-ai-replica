'use strict';

// Lazy Proxy shim at the LEGACY path (leaf wave L11, #2711) — the
// validation ladder's DOMAIN factory lives in
// src/domain/validation/service.js; the full design commentary follows,
// verbatim from the pre-move module.
// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
/**
 * services/validation-service.js
 *
 * Step-7 VALIDATION REPORT (David, 2026-10-02 — issues #1030 + #1036): the
 * wizard's Validate step must LIST every issue with concept, severity and the
 * remedy process — never a percentage. One service composes the unified issue
 * list from four check families:
 *
 *   conformance   — the per-concept frontmatter issues conformance-service
 *                   already persists on the meta row (MISSING_TYPE,
 *                   BAD_ACTOR_PREFIX, ...), mapped to severity + remedy.
 *   orphan        — zero links out AND zero links in on the AUTHOR graph
 *                   (okf_concepts_meta.links[] — the markdown-link projection,
 *                   the same graph the editor renders). A real-content orphan
 *                   is unreachable by graph retrieval; the remedy is link
 *                   suggestions (llm-curation.proposeLinks) or manual edits.
 *   near_duplicate— near-identical bodies (same-length window + shingle
 *                   Jaccard ≥ 0.9). Near-copies dilute retrieval; remedy is
 *                   keep-one-delete-the-rest.
 *   citation      — pages carrying frontmatter citations (sources[]) that are
 *                   not yet linked to the repo's Sources hub page. David's
 *                   rule: wherever a document is cited it must be LINKED, so
 *                   the citation rides into the OKF repo and the ArangoDB
 *                   graph at ingest. The hub does not need to exist in the
 *                   bundle — wireCitationHub generates it from the union of
 *                   the citing pages' own metadata.
 *
 * All checks are read-only; the only mutations live in wireCitationHub
 * (hub creation through the SAME import pipeline — born right) and the
 * frontmatter links[] appends (patchConceptFields — the channel that
 * survives every body save and feeds both projections).
 */
//
// Doctrine (24 prior slices): lazy then-guard, write-through MUTABLE
// STATIC_VALUES (none here — every legacy export is a function),
// ownKeys dedupe, gOPD VALUE descriptors, NO bind in the get trap — and
// ONE composed instance per process. The deps inject at first touch:
// the three giant services (repository, ingest, concept-meta — their own
// lazy shims, required inside build() so a jest.mock of their paths
// binds), the DB connection (a call-time thunk — the db-connection mock
// binds the same way), the logger and withSpan (shared-lib).

const STATIC_VALUES = {};
let cached = null;
const promote = (name) =>
  function () {
    const { svc } = build();
    return svc[name].apply(svc, arguments);
  };

function build() {
  if (cached) return cached;
  const { withSpan } = require('../shared-lib/tracing');
  const { logger } = require('../shared-lib/logger');
  const { createValidation } = require('../src/domain/validation/service');
  const svc = createValidation({
    repositoryService: require('./repository-service'),
    ingestService: require('./ingest-service'),
    conceptMeta: require('./concept-meta-service'),
    getDb: (...args) => require('../shared-lib/db-connection-service').getConnection(...args),
    logger,
    withSpan
  });
  Object.assign(STATIC_VALUES, {
    getValidationReport: promote('getValidationReport'),
    wireCitationHub: promote('wireCitationHub'),
    computeReport: promote('computeReport'),
    findOrphans: promote('findOrphans'),
    findNearDuplicateGroups: promote('findNearDuplicateGroups'),
    findNearDuplicateGroupsDetailed: promote('findNearDuplicateGroupsDetailed'),
    citationState: promote('citationState')
  });
  cached = { svc };
  return cached;
}

const proxy = new Proxy(
  {},
  {
    get(target, prop) {
      if (prop === 'util.inspect.custom' || prop === '__esModule') return undefined;
      build();
      if (prop in STATIC_VALUES) return STATIC_VALUES[prop];
      const { svc } = cached;
      if (prop in svc) return svc[prop];
      return undefined;
    },
    set(target, prop, value) {
      // write-through: jest.spyOn / manual rewrites land in STATIC_VALUES so
      // later reads see them.
      build();
      STATIC_VALUES[prop] = value;
      return true;
    },
    has(target, prop) {
      build();
      if (prop in STATIC_VALUES) return true;
      return prop in cached.svc;
    },
    ownKeys() {
      build();
      return [...new Set([...Reflect.ownKeys(STATIC_VALUES), ...Reflect.ownKeys(cached.svc)])];
    },
    getOwnPropertyDescriptor(target, prop) {
      build();
      if (prop in STATIC_VALUES) {
        return { value: STATIC_VALUES[prop], writable: true, enumerable: true, configurable: true };
      }
      if (cached && prop in cached.svc) {
        return { value: cached.svc[prop], writable: true, enumerable: true, configurable: true };
      }
      return undefined;
    }
  }
);
module.exports = proxy;
