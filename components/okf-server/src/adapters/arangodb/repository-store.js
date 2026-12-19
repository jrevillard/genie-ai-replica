'use strict';

// The arangodb connector of the repository-store port (MR 2 of the hexagonal
// carry-over, #2711). The AQL text, the collection names, the cursor paging
// and the absence classification moved VERBATIM from
// services/repository-service.js — a "cleaned up" query is a behavior change
// (MR 2's Review Focus: the #2191 projections and the #2193+#2200 marker
// query are the fragile ones).
//
// What the adapter OWNS here: the collection names, the arangojs `aql`
// fragments (scopeFilters — the two FILTER clauses every scoped reader uses),
// the absence/unique-violation classification (the ARANGO_* twins), the
// shared-driver connection cache, and the query round trips. What it does
// NOT own: the business rules (naming SSOT, lifecycle guards, projections'
// consumers, cursor codec, ledger row shapes) — those live in
// src/domain/repository/ and arrive here as plain data.
//
// C3: this file imports arangojs (its tool library), the port's sibling
// domain errors are NOT imported (the domain's RepoError stays the domain's;
// absence is a RETURNED null per the port's error contract) and the shared
// driver is a logical spec (target null — legal here).

const { aql } = require('arangojs');
const dbService = require('../../../shared-lib/db-connection-service');
const { assertPort } = require('../../domain/port-check');
<<<<<<< HEAD
const { PORT_MEMBERS } = require('../../ports/repository-store');
=======
const { isArangoUniqueViolation: ARANGO_UNIQUE_VIOLATION } = require('./absence');
>>>>>>> origin/main

const COLLECTION = 'okf_repositories';
// #2335 WI-4a — the head-tuning ledger: append-only applied-edit rows.
const LEDGER_COLLECTION = 'okf_head_tuning_ledger';
// The concept meta rows — the per-repo counts the list's body carries
// (concept_count, failed_count, indexing_pending). The catalogue's marker
// covers them too, or a 304 would certify a body whose counts moved.
const META_COLLECTION = 'okf_concepts_meta';

// ArangoDB error codes used for control flow.
// Absence-classifier twin 3 of 3 — the LAX legacy one (review 84589).
// bare-404 and /not found/i count here, which the strict rule in
// okf-server/services/arango-errors.js (control-flow owner; shared/lib
// db-connection-service.js is the log-severity twin) deliberately refuses.
// Kept for the registry CRUD paths' back-stop semantics; see the twins
// comment there for the lockstep-edit rule and the #1350 unification item.
const ARANGO_NOT_FOUND = (err) => err && (err.code === 404 || err.errorNum === 1204 || err.statusCode === 404);
<<<<<<< HEAD
const ARANGO_UNIQUE_VIOLATION = (err) =>
  err && (err.errorNum === 1210 || err.errorNum === 1185 || err.code === 409 || err.statusCode === 409);
=======
>>>>>>> origin/main

/** firstExample that treats a no-match as null (real arangojs + the shared db
 * wrapper THROW "no match"; the unit mock returns null). API smoke test caught
 * this divergence in repo-create's dup-check — a no-match caused a 500. */
// A unique-index violation is the TOOL's vocabulary — the adapter classifies
// it (ARANGO_UNIQUE_VIOLATION) and rejects with an Error whose .name is
// 'StoreUniqueViolation' (a STRING convention documented on the port; the
// domain maps it to its own DUPLICATE_REPO without importing anything from
// this side). The original error rides as .cause.
function asUniqueViolation(err) {
  if (ARANGO_UNIQUE_VIOLATION(err)) {
    throw Object.assign(new Error('unique index violation'), {
      name: 'StoreUniqueViolation',
      code: 'STORE_UNIQUE_VIOLATION',
      cause: err
    });
  }
  return err;
}

function notFoundAsNull(err) {
  return err && (ARANGO_NOT_FOUND(err) || (err.message && /no match|not found/i.test(String(err.message))));
}

/**
 * The SCOPE filters — the two AQL fragments every reader that scopes by
 * `domain` and/or `authz` uses. VERBATIM from the legacy scopeFilters; the
 * authz arrives as an ARRAY here (the port's spelling — the domain spreads
 * its Set once at the call boundary, the adapter never sees the Set type).
 *
 * @param {object} opts { domain?, authzIds?: string[]|null }
 * @returns {{domainFilter: *, authzFilter: *}} the AQL fragments
 */
function scopeFilters({ domain, authzIds } = {}) {
  const domainFilter = domain ? aql`FILTER d.domain == ${domain}` : aql``;
  const authzFilter = Array.isArray(authzIds) ? aql`FILTER d.repo_id IN ${authzIds}` : aql``;
  return { domainFilter, authzFilter };
}

/**
 * @param {object} [deps]
 * @param {() => Promise<object>} [deps.getDb] - the resolved database handle
 *   provider; defaults to the SHARED db-connection-service (components/
 *   shared/lib) — no reinvented connection, no ORM. The shared service
 *   manages the connection lifecycle (pooling, self-healing, recovery). The
 *   resolved PROXY is cached (not the promise), mirroring gov-chat-backend's
 *   chat-history-service: on failure the cache stays empty, so the next call
 *   retries (a transient boot-time outage does NOT permanently wedge the
 *   store, unlike caching a rejected promise).
<<<<<<< HEAD
=======
 * @param {(db: object, collection: string, fields: string[]) => Promise<void>} deps.ensureTreeIndex
 *   The concept-meta index guarantee the catalogueMarker's counts leg relies
 *   on (concept-meta-service.ensureTreeIndex today; the legacy lazy require
 *   dodged the load cycle with ingest-service). Injected — an adapter cannot
 *   reach a legacy sibling (C3); the legacy wiring passes it until that
 *   service's own migration slice.
>>>>>>> origin/main
 */
function createRepositoryStore(deps = {}) {
  const getDb =
    deps.getDb ||
    (() => {
      let _db = null;
      return async () => {
        if (_db) return _db;
        _db = await dbService.getConnection('default');
        return _db;
      };
    })();
<<<<<<< HEAD
=======
  // Required, not defaulted: the catalogueMarker's counts leg scales with the
  // corpus without this index, and a silent no-op would hide a composition
  // root that forgot to inject it.
  assertPort(deps, 'repository-store', ['ensureTreeIndex']);
  const ensureTreeIndex = deps.ensureTreeIndex;
>>>>>>> origin/main

  const store = {
    async findDoc(repoId) {
      const db = await getDb();
      try {
        return await db.collection(COLLECTION).document(repoId);
      } catch (err) {
        if (!ARANGO_NOT_FOUND(err)) throw err; // transient — surface, don't mask as absence
        return null;
      }
    },

    async findByExample(example) {
      const db = await getDb();
      try {
        return await db.collection(COLLECTION).firstExample(example);
      } catch (err) {
        if (!notFoundAsNull(err)) throw err; // transient — surface, don't mask
        return null;
      }
    },

    async insert(doc) {
      const db = await getDb();
      try {
        await db.collection(COLLECTION).save(doc);
      } catch (err) {
        throw asUniqueViolation(err);
      }
    },

    async updateFields(repoId, setFields) {
      const db = await getDb();
      try {
        await db.collection(COLLECTION).update(repoId, setFields);
      } catch (err) {
        throw asUniqueViolation(err);
      }
    },

    async removeDoc(repoId) {
      const db = await getDb();
      try {
        await db.collection(COLLECTION).remove(repoId);
        return { existed: true };
      } catch (err) {
        // notFoundAsNull = this file's 404-class predicate (codes AND
        // message-only shapes — the DB wrapper rethrows plain Errors that
        // lost statusCode). The racing-delete is an idempotent success —
        // classified to {existed:false} so the DOMAIN can log it (the
        // legacy info line: "registry entry already gone (racing delete)
        // — idempotent success"); real failures rethrow.
        if (!notFoundAsNull(err)) throw err;
        return { existed: false };
      }
    },

    async listPage({ domain, authzIds, cursorTs, cursorId, limit, summaryFields }) {
      const db = await getDb();
      const { domainFilter, authzFilter } = scopeFilters({ domain, authzIds });
      // Sort is created_at DESC, repo_id ASC — so "after the cursor" within the same
      // created_at means repo_id STRICTLY GREATER than the cursor's repo_id.
      const cursorFilter = cursorTs
        ? aql`FILTER d.created_at < ${cursorTs} OR (d.created_at == ${cursorTs} AND d.repo_id > ${cursorId})`
        : aql``;

      // The catalogue's MARKER is NOT computed here (#2193 + #2200): the list
      // stays ONE query. The marker lives in catalogueMarker (the domain's
      // catalogueVersion calls it only when the caller asks for the
      // catalogue's version).

      // #2191 — project IN THE QUERY, not in Node: the ArangoDB → okf-server
      // leg is the hot-path cost the issue measured, and the codebase's own
      // pattern (internal-controller KEEP, ingestWorker CLAIM_KEEP_FIELDS)
      // projects in AQL. One allowlist serves both the RETURN and the
      // Node-side toSummary (the enrichers run after either shape).
      const returnClause = summaryFields ? aql`RETURN KEEP(d, ${summaryFields})` : aql`RETURN d`;
      const query = aql`
        FOR d IN ${db.collection(COLLECTION)}
          FILTER d.deleted_at == null
          ${domainFilter}
          ${authzFilter}
          ${cursorFilter}
          SORT d.created_at DESC, d.repo_id ASC
          LIMIT ${limit}
          ${returnClause}
      `;
      const result = await db.query(query);
      return await result.all();
    },

    async catalogueMarker({ domain, authzIds }) {
      const db = await getDb();
      const { domainFilter, authzFilter } = scopeFilters({ domain, authzIds });
<<<<<<< HEAD
      // The counts leg reads the concept meta rows BY repository, index-served
      // on repo_id by the migrate tier's schema (#2457: the service creates no
      // index at runtime).
=======
      // The counts leg reads the concept meta rows BY repository — the same
      // index-served read every sibling reader of that collection takes first
      // (concept-meta-service's ensureTreeIndex: the index is created when the
      // collection predates it, and the verdict is cached per process). The
      // marker reads the WHOLE authorised set on every poll, so an un-indexed
      // read here is the one read in this service that scales with the corpus.
      await ensureTreeIndex(db, META_COLLECTION, ['repo_id']);
>>>>>>> origin/main
      const query = aql`
        LET scope = (
          FOR d IN ${db.collection(COLLECTION)}
            FILTER d.deleted_at == null
            ${domainFilter}
            ${authzFilter}
            SORT d.repo_id
            RETURN { repo_id: d.repo_id, rev: d._rev }
        )
        LET ids = (FOR s IN scope RETURN s.repo_id)
        LET parts = (FOR s IN scope RETURN CONCAT(s.repo_id, ':', s.rev))
        LET counts = (
          FOR m IN ${db.collection(META_COLLECTION)}
            FILTER m.repo_id IN ids
            COLLECT repo_id = m.repo_id, st = (m.index_status == null ? 'none' : m.index_status) WITH COUNT INTO n
            SORT repo_id, st
            RETURN CONCAT(repo_id, ':', st, ':', n)
        )
        RETURN SHA512(CONCAT(parts, counts, ''))
      `;
      const cursor = await db.query(query);
      const rows = await cursor.all();
      return rows.length ? rows[0] : null;
    },

    async metaCounts({ ids, status }) {
      const db = await getDb();
      // The three counts are INDEPENDENT reads over the same page (each one
      // filters the concept meta rows by its own status), so the domain runs
      // them TOGETHER: one round trip's latency instead of three. The status
      // filter's presence selects between the two verbatim query texts.
      const text =
        status === undefined
          ? 'FOR m IN okf_concepts_meta FILTER m.repo_id IN @ids ' +
            'COLLECT repo_id = m.repo_id WITH COUNT INTO n RETURN { repo_id, n }'
          : 'FOR m IN okf_concepts_meta FILTER m.index_status == @st AND m.repo_id IN @ids ' +
            'COLLECT repo_id = m.repo_id WITH COUNT INTO n RETURN { repo_id, n }';
      const counts = await (await db.query(text, status === undefined ? { ids } : { st: status, ids })).all();
      return counts;
    },

    async conceptsByRepo(repoId) {
      const db = await getDb();
      return await (
        await db.query('FOR m IN okf_concepts_meta FILTER m.repo_id == @source_id RETURN m', { source_id: repoId })
      ).all();
    },

    async insertConceptMetaRow(copy) {
      const db = await getDb();
      await db.collection(META_COLLECTION).save(copy);
    },

    async purgeConceptMeta(repoId) {
      const db = await getDb();
      await db.query('FOR m IN okf_concepts_meta FILTER m.repo_id == @clone_id REMOVE m IN okf_concepts_meta', {
        clone_id: repoId
      });
    },

    async removeStudioDraft(repoId) {
      const db = await getDb();
      try {
        await db.collection('okf_studio_drafts').remove(repoId);
        return { existed: true };
      } catch (err) {
        // "No draft stored" is the overwhelmingly common case (most repos are
        // never opened in the wizard) and is NOT a cascade failure — the
        // domain keeps it at debug so a warn always means something went
        // genuinely wrong.
        if (ARANGO_NOT_FOUND(err)) return { existed: false };
        throw err;
      }
    },

    async nameOf(repoId) {
      const db = await getDb();
      // #2335 /simplify: project the ONE scalar in the query (#2191 house
      // rule) — the repo doc carries a ~162 KB head payload this read never
      // needed; an unknown repo still answers null (FIRST → null), which the
      // domain turns into REPO_NOT_FOUND.
      const named = await (
        await db.query('FOR d IN okf_repositories FILTER d._key == @k LIMIT 1 RETURN KEEP(d, "name")', {
          k: repoId
        })
      ).all();
      return named.length && named[0] ? { name: named[0].name || null } : null;
    },

    async ledgerRowsForRepo(repoId) {
      const db = await getDb();
      return await (
        await db.query('FOR r IN okf_head_tuning_ledger FILTER r.repo_id == @k SORT r.applied_at DESC RETURN r', {
          k: repoId
        })
      ).all();
    },

    async ledgerRowsSince(since) {
      const db = await getDb();
      return await (
        await db.query('FOR r IN okf_head_tuning_ledger FILTER r.applied_at >= @since SORT r.applied_at ASC RETURN r', {
          since
        })
      ).all();
    },

    async repoNames() {
      const db = await getDb();
      return await (await db.query('FOR r IN okf_repositories RETURN KEEP(r, "repo_id", "name")', {})).all();
    },

    async appendLedgerRows(rows) {
      const db = await getDb();
      const ledgerCol = db.collection(LEDGER_COLLECTION);
      for (const row of rows) await ledgerCol.save(row);
    }
  };

<<<<<<< HEAD
  assertPort(store, 'repository-store', PORT_MEMBERS);
=======
  assertPort(store, 'repository-store', [
    'findDoc',
    'findByExample',
    'insert',
    'updateFields',
    'removeDoc',
    'listPage',
    'catalogueMarker',
    'metaCounts',
    'conceptsByRepo',
    'insertConceptMetaRow',
    'purgeConceptMeta',
    'removeStudioDraft',
    'nameOf',
    'ledgerRowsForRepo',
    'ledgerRowsSince',
    'repoNames',
    'appendLedgerRows'
  ]);
>>>>>>> origin/main
  return store;
}

module.exports = { createRepositoryStore, COLLECTION, LEDGER_COLLECTION, META_COLLECTION };
