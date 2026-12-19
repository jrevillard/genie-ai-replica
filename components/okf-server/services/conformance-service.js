'use strict';

// Lazy Proxy shim at the LEGACY path (MR 4conf, #2711) — the 17th slice of
// the hexagonal carry-over. Doctrine (16 prior slices): lazy then-guard,
// write-through MUTABLE STATIC_VALUES, ownKeys dedupe, gOPD VALUE
// descriptors, NO bind in the get trap.

const STATIC_VALUES = {};
let cached = null;
const promote = (name) =>
  function () {
    const { svc } = build();
    return svc[name].apply(svc, arguments);
  };

function build() {
  if (cached) return cached;
  const dbService = require('../shared-lib/db-connection-service');
  const { logger } = require('../shared-lib/logger');
  const { withSpan } = require('../shared-lib/tracing');
  const { getMeter } = require('../shared-lib/metrics');
  const { aql } = require('arangojs');
  const { createConformanceStore } = require('../src/adapters/arangodb/conformance-store');
  const domain = require('../src/domain/conformance/service');

  const meter = getMeter();
  const opsCounter = meter.createCounter('okf_conformance_operations_total', {
    description: 'OKF conformance validation + metrics operations'
  });
  const recordOp = (operation, status) => {
    try {
      opsCounter.add(1, { operation, status });
    } catch {
      /* no-op when observability off */
    }
  };

  const store = createConformanceStore({ getDb: () => dbService.getConnection('default'), aql });
  const svc = domain.createConformanceService({
    store,
    conceptMeta: () => require('./concept-meta-service'),
    statusValues: require('../src/domain/repository/okf-vocabulary').STATUS_VALUES,
    utcToday: () => require('luxon').DateTime.now().toUTC().toISODate(),
    recordOp,
    withSpan,
    logger
  });
<<<<<<< HEAD
}

/**
 * Aggregate per-repo quality metrics from okf_concepts_meta (read-time).
 * @param {string} repo_id
 * @returns {object} { concept_count, conformance_issue_count, stale_concept_count, pii_hit_count, has_reserved_index }
 */
async function getRepoMetrics(repo_id) {
  return withSpan('okf.conformance.metrics', async (span) => {
    span.setAttribute('okf.repo_id', repo_id);
    span.setAttribute('okf.operation', 'metrics');
    const db = await getDb();
    const today = DateTime.now().toUTC().toISODate();
    // #1647 ride-along: the FILTER d.repo_id read below is index-served by
    // the migrate tier's schema (#2457: no runtime index creation).

    // pii_hit_count counts concepts that are SCANNED, CARRY findings, and have
    // NO resolution recorded — i.e. work a curator still has to action. It was
    // previously a hardcoded literal 0, so the metric read a healthy zero on
    // repos where every concept had findings (measured on Bali: 1113/1113
    // concepts carrying hits while the metric reported 0). `pii_state` alone
    // cannot express this: it reads 'clean' both before and after a bulk
    // accept, because accepting RESOLVES the findings rather than removing
    // them, so the discriminator has to be the presence of pii_resolutions.
    // The findings discriminator reads the OCCURRENCES array, not the
    // pii_findings OBJECT (#948 review, found live): pii-service persists
    // `pii_findings = {content_sig, occurrences, ...}` for EVERY scan — clean
    // scans included — and ArangoDB's LENGTH of an OBJECT counts its keys,
    // so LENGTH(pii_findings) was 2+ for every scanned-clean concept and the
    // metric counted scanned-clean rows as debt.
    //
    // broken_link_count was removed rather than implemented. The product has no
    // broken-link concept anywhere: validation-service's issue types are
    // conformance / orphan / near_duplicate / citation, and no route, component
    // or service read this field. A fabricated zero is worse than an absent
    // field, so the field is gone until something defines it.
    // #1648: the scan-time COLLECT AGGREGATE projection — the doc is never
    // materialized into a `docs` array (the old shape built the full row
    // list, then computed five aggregates over it: ~380 ms on Bali; the
    // same lesson getDebtByRepos below applies first-class). Same field
    // names, same discriminators — the shape is the contract.
    const cursor = await db.query(aql`
      FOR d IN ${db.collection(COLLECTION)}
      FILTER d.repo_id == ${repo_id}
      COLLECT AGGREGATE
        concept_count = COUNT(),
        conformance_issue_count = SUM(LENGTH(d.conformance_issues || [])),
        stale_concept_count = SUM((d.stale_after != null && d.stale_after <= ${today}) ? 1 : 0),
        index_docs = SUM((d.concept_id == 'index') ? 1 : 0),
        pii_hits = SUM((LENGTH(d.pii_findings.occurrences || []) > 0 && LENGTH(d.pii_resolutions || []) == 0) ? 1 : 0)
      RETURN {
        concept_count: concept_count || 0,
        conformance_issue_count: conformance_issue_count || 0,
        stale_concept_count: stale_concept_count || 0,
        has_reserved_index: index_docs > 0,
        pii_hit_count: pii_hits || 0
      }
    `);
    const result = await cursor.all();
    const metrics = (result && result[0]) || {
      concept_count: 0,
      conformance_issue_count: 0,
      stale_concept_count: 0,
      has_reserved_index: false,
      pii_hit_count: 0
    };
    recordOp('metrics', 'success');
    logger.info('Repo metrics computed', { repo_id, ...metrics });
    return metrics;
=======
  Object.assign(STATIC_VALUES, {
    HARD_ERROR_CODES: domain.HARD_ERROR_CODES,
    validateConcept: promote('validateConcept'),
    persistConformanceIssues: promote('persistConformanceIssues'),
    getRepoMetrics: promote('getRepoMetrics'),
    getDebtByRepos: promote('getDebtByRepos')
>>>>>>> origin/main
  });
  cached = { svc };
  return cached;
}

<<<<<<< HEAD
/** Cross-repo conformance debt (#948, David's 2026-11-05 disposition — the
 * narrowed Story 10.4): ONE read-only aggregation over the CALLER'S readable
 * repos. The row shape mirrors the per-repo getRepoMetrics exactly (same
 * field names, same discriminators) so the Studio panel's numbers agree with
 * the wizard's per-repo block. NO mutations live here — the per-repo popups
 * remain the remediation surface.
 *
 * The COLLECT-INTO projection computes each row's booleans/lengths AT SCAN
 * TIME so no full meta doc is ever materialized into the aggregation (the
 * #1648 lesson, applied first-class here); the repo_id persistent index
 * (W9 lazy ensure below, cached per process) serves the IN-list.
 * The PII discriminator reads pii_findings.OCCURRENCES (not the object —
 * ArangoDB LENGTH of an object counts its keys, and pii-service persists a
 * findings object for EVERY scan, clean ones included; the per-repo
 * getRepoMetrics carries the same fix in this MR so the two surfaces stay
 * in one vocabulary). */
async function getDebtByRepos(repoIds) {
  if (!Array.isArray(repoIds) || repoIds.length === 0) return [];
  return withSpan('okf.conformance.debt', async (span) => {
    span.setAttribute('okf.operation', 'debt-aggregation');
    span.setAttribute('okf.repo_count', repoIds.length);
    const db = await getDb();
    const today = DateTime.now().toUTC().toISODate();
    // The repo_id filter below is index-served by the migrate tier's
    // schema (#2457: no runtime index creation).
    const cursor = await db.query(aql`
      LET ids = ${repoIds}
      FOR d IN ${db.collection(COLLECTION)}
      FILTER d.repo_id IN ids
      COLLECT repo = d.repo_id INTO g = {
        ci: LENGTH(d.conformance_issues || []),
        stale: (d.stale_after != null && d.stale_after <= ${today}) ? 1 : 0,
        pii: (LENGTH(d.pii_findings.occurrences || []) > 0 && LENGTH(d.pii_resolutions || []) == 0) ? 1 : 0,
        isIndex: (d.concept_id == 'index') ? 1 : 0
=======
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
>>>>>>> origin/main
      }
      if (cached && prop in cached.svc) {
        return { value: cached.svc[prop], writable: true, enumerable: true, configurable: true };
      }
      return undefined;
    }
  }
);
module.exports = proxy;
