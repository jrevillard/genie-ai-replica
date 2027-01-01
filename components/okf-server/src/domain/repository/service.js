'use strict';

// The repository domain service (MR 2 of the hexagonal carry-over, #2711) —
// the orchestration halves of services/repository-service.js over the
// repository-store port: naming SSOT, lifecycle guards, projections'
// consumers, cursor paging policy, audit rows, the ledger diff — with every
// I/O hand (shared-lib logger/tracing/metrics, the shared driver, the
// sibling services, uuid, the clock) arriving by INJECTION (R1: the domain
// imports nothing beyond the port and its own model).
//
// The AQL lives in adapters/arangodb/repository-store.js; the business rules
// and their issue citations travel verbatim (the #2660 lesson: the fixes
// move WITH the code). The legacy module is deleted in this slice's MR; its
// callers wire the factory with the arangodb adapter until the
// composition-root slice collapses the wiring into src/host/main.js (H1).

const {
  LIFECYCLE_STATES,
  INITIAL_STATE,
  IMMUTABLE_FIELDS,
  UPDATABLE_FIELDS,
  HEAD_REBUILD_BUDGET_MS,
  FRONTMATTER_HISTORY_LIMIT,
  SUMMARY_FIELDS,
  RepoError,
  toResponse,
  toSummary,
  encodeCursor,
  decodeCursor,
  ledgerRowsFor
} = require('./model');

/**
 * @param {object} deps
 * @param {object} deps.store - the repository-store port (asserted here — a
 *        connector missing a member is a wiring defect at construction,
 *        never at the first request)
 * @param {object} deps.logger - the shared logger
 * @param {(name: string, fn: (span: object) => Promise<any>) => Promise<any>} deps.withSpan
 * @param {object} deps.meter - the MELT meter (no-op when observability is off)
 * @param {object} deps.audit - audit-service ({ writeAudit })
 * @param {object} deps.conformance - conformance-service ({ getRepoMetrics })
 * @param {object} deps.pii - pii-service ({ getRepoDocumentReferences })
 * @param {object} deps.graphRetract - graph-retract-service ({ retractRepoGraph })
 * @param {object} deps.backingFiles - backing-file-service ({ hardDelete })
 * @param {object} deps.graphLifecycle - graph-lifecycle-service ({ workingGraphName, renameForRepoNameChange })
 * @param {object} deps.availability - ragas-availability-service ({ assess })
 * @param {object} deps.conceptMeta - concept-meta-service ({ purgeConceptIngestionLogs })
 * @param {object} deps.frontmatter - frontmatter-service ({ buildVectorizedHead })
 * @param {(name: string) => string|null} deps.intentName - the naming SSOT (src/domain/repository/slug.js)
 * @param {() => string} deps.uuidv4
 * @param {() => string} deps.mintId - the ledger row _key mint (node:crypto in the wiring)
 * @param {() => Date} [deps.clock] - defaults to the real clock
 * @param {() => string} [deps.deleteGraceHours] - the OKF_DELETE_GRACE_HOURS
 *   knob, read LAZILY by the wiring (the domain parses; the env read lives in
 *   the shim and re-evaluates per delete)
 */
function createRepositoryService(deps) {
  const { store } = deps;
  // The CONVERSION lease is internal (#2625): every response-shaped read
  // strips it through the shared vocabulary, injected by the host.
  const stripLease = deps.stripLease ? (doc) => deps.stripLease(doc, deps.conversionLeaseField) : null;
  const assertPort = require('../port-check').assertPort;
  const { PORT_MEMBERS } = require('../../ports/repository-store');
  assertPort(store, 'repository-store', PORT_MEMBERS);

  // MELT — OKF business operations counter (no-op when observability is off).
  const opsCounter = deps.meter.createCounter('okf_repo_operations_total', {
    description: 'OKF repository operations (create/list/get/update/delete)'
  });

  function recordOp(operation, status) {
    try {
      opsCounter.add(1, { operation, status });
    } catch {
      /* meter is a no-op when observability is disabled — ignore */
    }
  }

  // The legacy stamps are Luxon's toUTC().toISO() — verified against the
  // pinned luxon 3.7.2 it spells UTC as Z (always with .SSS), byte-identical
  // to Date.toISOString(). A format drift here would change every
  // created_at/updated_at this service writes (the !1491 review round caught
  // exactly that drift in the first draft).
  function isoUtc(d) {
    return d.toISOString();
  }

  function nowIso() {
    return isoUtc(deps.clock ? deps.clock() : new Date());
  }

  /**
   * The authorisation TYPE check — ONE definition for every reader that
   * scopes by `authz` (Story 6.1, G3).
   *
   * A wrong-typed authz must never fail open to unrestricted. The rule lives
   * here, once: `list`, `getById` and the catalogue's VERSION all scope by
   * the same set, and a copy that drifts would let one read's scope leak
   * into another's.
   */
  function assertAuthzSet(authz) {
    if (authz != null && !(authz instanceof Set)) {
      throw new RepoError('AUTHZ_TYPE_ERROR', 'authz must be a Set of repo_ids or null', 500);
    }
  }

  /**
   * The naming rule at the write boundary (issue #1774): a name of only spaces
   * is NO name. The naming SSOT is intentName — the same rule the convert
   * endpoints apply. The Joi schema validates SHAPE, not naming (min(1)
   * accepts '   '), so the rule is enforced here: a repository is REFUSED,
   * never stored under a blank name and never silently renamed. A name of the
   * wrong TYPE is its own error — the Joi layer rejects it at the route, so
   * only an internal caller reaches it, and "a name of only spaces" would
   * send it looking for whitespace in a number.
   *
   * WHY A REFUSAL AND NOT A DERIVED NAME: the boundaries that HAVE a default
   * derive one — the convert endpoints and the clone fall back to the source's
   * name (#1699). The registry write boundary has no default to fall back to:
   * a repository created here IS the name the steward will read in the list, so
   * a blank one is refused rather than invented.
   */
  function assertValidName(name, op) {
    const message =
      typeof name !== 'string'
        ? 'name must be a string'
        : deps.intentName(name)
          ? null
          : 'a name of only spaces is no name';
    if (message) {
      recordOp(op, 'validation');
      throw new RepoError('VALIDATION_ERROR', message, 400);
    }
  }

  // The three counts are INDEPENDENT reads over the same page (each one
  // filters the concept meta rows by its own status), so they run
  // TOGETHER: one round trip's latency instead of three. One attach core:
  // the empty guard, the fail-soft catch and the row mutation are the same;
  // the status filter, the field and the warn label vary.
  async function attachCount(rows, field, status, label) {
    if (!Array.isArray(rows) || rows.length === 0) return;
    try {
      const query = { ids: rows.map((r) => r.repo_id) };
      if (status) query.status = status;
      const counts = await store.metaCounts(query);
      const byRepo = new Map(counts.map((c) => [c.repo_id, c.n]));
      for (const r of rows) r[field] = byRepo.get(r.repo_id) || 0;
    } catch (err) {
      deps.logger.warn(`${label} attach failed (non-fatal)`, { error: err.message });
    }
  }

  const attachIndexingPending = (rows) => attachCount(rows, 'indexing_pending', 'parsed', 'indexing_pending');
  const attachFailedCounts = (rows) => attachCount(rows, 'failed_count', 'failed', 'failed_count');
  const attachConceptCounts = (rows) => attachCount(rows, 'concept_count', null, 'concept_count');

  const service = {
    LIFECYCLE_STATES,

    async catalogueVersion({ domain, authz } = {}) {
      return deps.withSpan('okf.repo.catalogueVersion', async (span) => {
        span.setAttribute('okf.operation', 'catalogueVersion');
        if (domain) span.setAttribute('okf.domain', domain);
        assertAuthzSet(authz);
        if (authz instanceof Set && authz.size === 0) {
          // Nothing is reachable — the marker would certify an empty set, and
          // an empty set's marker is indistinguishable from "never computed".
          span.setAttribute('okf.catalogue_version', '');
          recordOp('catalogueVersion', 'success');
          deps.logger.info('OKF catalogue version computed (empty authorized set)', { marker: null });
          return { catalogue_version: null };
        }
        const marker = await store.catalogueMarker({ domain, authzIds: authz ? [...authz] : null });
        span.setAttribute('okf.catalogue_version', marker || '');
        recordOp('catalogueVersion', 'success');
        deps.logger.info('OKF catalogue version computed', { marker: marker || null });
        return { catalogue_version: marker };
      });
    },

    async create(input, actor, opts = {}) {
      return deps.withSpan('okf.repo.create', async (span) => {
        span.setAttribute('okf.operation', 'create');
        span.setAttribute('okf.domain', input.domain);
        // Review fix (4.8): the additive opts are a public API surface now — validate
        // them so a typo'd lifecycle_state or malformed cloned_from can never persist
        // an out-of-invariant registry doc (the clone path itself is hardcoded safe).
        if (opts.lifecycle_state != null && !LIFECYCLE_STATES.includes(opts.lifecycle_state)) {
          throw new RepoError(
            'VALIDATION_ERROR',
            `invalid lifecycle_state '${opts.lifecycle_state}' (must be one of ${LIFECYCLE_STATES.join('|')})`,
            400
          );
        }
        if (opts.cloned_from != null && typeof opts.cloned_from.repo_id !== 'string') {
          throw new RepoError('VALIDATION_ERROR', 'cloned_from.repo_id must be a string', 400);
        }
        assertValidName(input.name, 'create');
        deps.logger.info('Creating OKF repository', { name: input.name, domain: input.domain });

        // App-layer dup-check (clean 409 fast path). firstExample may return a soft-deleted
        // tombstone (deleted_at set) — that does NOT block re-create; the DB index is the
        // authoritative guard for the live-uniqueness invariant.
        const dup = await store.findByExample({ name: input.name, domain: input.domain });
        if (dup && !dup.deleted_at) {
          recordOp('create', 'duplicate');
          throw new RepoError(
            'DUPLICATE_REPO',
            `Repository "${input.name}" already exists in domain "${input.domain}"`,
            409
          );
        }

        const repo_id = deps.uuidv4();
        const graph_name = `OKF_${repo_id}`;
        const ts = nowIso();
        const doc = {
          _key: repo_id, // repo_id AS the document _key
          repo_id,
          name: input.name,
          domain: input.domain,
          source: input.source || null,
          graph_name,
          // D3 (okf-046): NEW repos are born v0.3; EXISTING registry docs keep
          // their stored value (the clone's fallback below stays '0.2' for the
          // legacy docs that predate the field). A bundle that declares its own
          // okf_version re-declares at ingest (ingestBundleMetadata).
          okf_version: opts.okf_version || '0.3',
          lifecycle_state: opts.lifecycle_state || INITIAL_STATE, // Story 4.8: the clone enters 'draft' (additive; default = register)
          version: null,
          curator: actor ? { sub: actor.sub || null, name: actor.name || null } : null,
          acl: input.acl || {},
          retention: input.retention || null,
          created_at: ts,
          updated_at: ts,
          deleted_at: null,
          delete_after: null
        };
        // Story 4.8 (D-V5): a clone records its origin lineage. Additive — a regular
        // create carries NO cloned_from field, so its doc shape is byte-identical.
        if (opts.cloned_from) {
          doc.cloned_from = opts.cloned_from;
        }
        try {
          await store.insert(doc);
        } catch (err) {
          // Race-proof backstop: a concurrent create that raced past the app-layer check
          // hits the DB unique index → unique-violation → clean 409. The adapter
          // classifies the tool's violation as 'StoreUniqueViolation' (the port's
          // string convention).
          if (err && err.name === 'StoreUniqueViolation') {
            recordOp('create', 'duplicate');
            throw new RepoError(
              'DUPLICATE_REPO',
              `Repository "${input.name}" already exists in domain "${input.domain}"`,
              409
            );
          }
          throw err;
        }
        span.setAttribute('okf.repo_id', repo_id);

        await deps.audit.writeAudit({
          actor: (actor && actor.sub) || 'system',
          actor_name: (actor && actor.name) || null,
          action: opts.audit_action || 'repo.create', // Story 4.8: the clone audits 'repo.clone' (additive)
          repo_id,
          source_ip: (actor && actor.source_ip) || null,
          description:
            opts.audit_action === 'repo.clone'
              ? 'Cloned repository as "' + input.name + '" (domain ' + input.domain + ')'
              : 'Created repository "' + input.name + '" in domain "' + input.domain + '"'
        });
        recordOp('create', 'success');
        deps.logger.info('OKF repository created', { repo_id, graph_name, domain: input.domain });
        return toResponse(doc, stripLease);
      });
    },

    async cloneRepository(source_id, input, actor) {
      return deps.withSpan('okf.repo.clone', async (span) => {
        span.setAttribute('okf.operation', 'clone');
        span.setAttribute('okf.source_repo_id', source_id);

        // Resolve the source — the same getById semantics (404 when missing or
        // soft-deleted; transient DB errors surface, never masked). The controller's
        // authz-aware getById pre-gate ran FIRST (anti-enumeration); this fetch is
        // the authoritative existence check + the derivation fields.
        const source = await service.getById(source_id);

        // Target identity (D-V5 §8.1): defaults `<source> (clone)` + the source's
        // domain + the source's ACL (a fork keeps the source's access policy). The
        // (name, domain, deleted_at) unique index + create()'s dup-check backstop
        // enforce the D-V2 unique-registry invariant → 409 DUPLICATE_REPO.
        // Review fix (4.8): the fork does NOT inherit the source's external
        // `source` (git/s3 origin + syncSchedule) or `retention` — D-V5 says
        // "upstream updates never propagate automatically"; a clone is an in-app
        // fork with no external origin and its own lifecycle.
        // The derived name is clamped to the 200-char registry bound (a source
        // named at the Joi max would otherwise derive a 209-char name past it).
        const derivedName = String(source.name || '').slice(0, 190) + ' (clone)';
        const target = {
          // A blank name is no name (#1699): the clone keeps the derived default
          // instead of being refused — the same rule the convert endpoints apply.
          name: deps.intentName(input && input.name) || derivedName,
          domain: (input && input.domain) || source.domain,
          acl: (input && input.acl) || source.acl || {}
        };

        // New registry entry via the shared create() registry logic — additive opts
        // (lifecycle_state='draft', cloned_from lineage, audit 'repo.clone',
        // okf_version from the source).
        const clone = await service.create(target, actor, {
          lifecycle_state: 'draft',
          cloned_from: { repo_id: source_id, version: source.version != null ? source.version : null },
          audit_action: 'repo.clone',
          okf_version: source.okf_version || '0.2'
        });

        // Copy the source's concepts + meta VERBATIM into the clone's repo. The
        // (repo_id, concept_id) unique index guards each inserted row. Bounded: a
        // source's concept set is ingest-capped (OKF_INGEST_MAX_CONCEPTS per ingest),
        // so the sequential copy is bounded per-repo in practice (review note).
        // COMPENSATION (review fix, 4.8): create() commits the registry entry before
        // the copy — a mid-copy failure must NEVER leave an orphaned partial fork.
        // On any error we hard-delete the fresh registry doc + any copied rows and
        // rethrow (with a clone failure metric), so a retry starts clean.
        let copied = 0;
        try {
          const sourceRows = await store.conceptsByRepo(source_id);
          const ts = nowIso();
          for (const row of sourceRows) {
            const copy = { ...row };
            delete copy._key;
            delete copy._id;
            delete copy._rev;
            copy.repo_id = clone.repo_id;
            // Born-right: the clone's rows drain into the clone's OWN versioned
            // draft graph (its first publish mints version+1 — the same name).
            copy.graph_name = deps.graphLifecycle.workingGraphName(clone);
            copy.updated_at = ts; // created_at preserved (the content's origin lineage)
            await store.insertConceptMetaRow(copy);
            copied += 1;
          }
        } catch (err) {
          try {
            await store.removeDoc(clone.repo_id);
            await store.purgeConceptMeta(clone.repo_id);
            deps.logger.warn('OKF clone compensated (rolled back partial fork)', { source_id, repo_id: clone.repo_id });
          } catch (cleanupErr) {
            deps.logger.error('OKF clone compensation cleanup failed', {
              source_id,
              repo_id: clone.repo_id,
              error: cleanupErr.message
            });
          }
          recordOp('clone', 'error');
          throw err;
        }

        span.setAttribute('okf.clone.repo_id', clone.repo_id);
        span.setAttribute('okf.clone.copied_concepts', copied);
        recordOp('clone', 'success');
        deps.logger.info('OKF repository cloned', { source_id, repo_id: clone.repo_id, copied_concepts: copied });
        // concept_count rides the response too (David, 2026-09-30): the wizard's
        // Choose step patches the draft straight from it — the bare
        // copied_concepts spelling left the draft at "0 topics" until the next
        // full list refresh.
        return { ...clone, copied_concepts: copied, concept_count: copied };
      });
    },

    async list({ domain, authz, cursor, limit, projection } = {}) {
      return deps.withSpan('okf.repo.list', async (span) => {
        span.setAttribute('okf.operation', 'list');
        if (projection) span.setAttribute('okf.projection', projection);
        if (domain) span.setAttribute('okf.domain', domain);
        assertAuthzSet(authz);
        // Fail fast on a typo'd projection (code review !1095): an unknown value
        // must not silently mean "full document" — that resurfaces the 5.2 MB
        // body with nothing in the logs, while the span claims the projection.
        if (projection !== undefined && projection !== 'summary') {
          throw new RepoError(
            'VALIDATION_ERROR',
            `unknown projection '${projection}' (only 'summary' is defined)`,
            400
          );
        }
        // Default-deny (Story 6.1, G3): an EMPTY authorized set sees NOTHING —
        // short-circuit before the query; it must never fall through to the full
        // catalog. authz = null/absent ⇒ unrestricted (super-admin / internal).
        if (authz instanceof Set && authz.size === 0) {
          span.setAttribute('okf.result_count', 0);
          recordOp('list', 'success');
          deps.logger.info('OKF repositories listed (empty authorized set)', { count: 0 });
          return { items: [], next_cursor: null };
        }

        const safeLimit = Math.max(1, Math.min(parseInt(limit, 10) || 50, 100));
        let cursorTs = null;
        let cursorId = null;
        if (cursor) {
          const c = decodeCursor(cursor);
          cursorTs = c.ts;
          cursorId = c.id;
        }

        // #2554 - the READ-PATH self-heal, BEFORE the page is fetched: the
        // row the caller receives then carries the closed record. The heal is
        // bounded (one pass per freshness window per process) and fail-soft,
        // so a list is never delayed by it for long and never fails because
        // of it.
        await service.healStrandedConversions();
        const docs = await store.listPage({
          domain,
          authzIds: authz ? [...authz] : null,
          cursorTs,
          cursorId,
          limit: safeLimit,
          summaryFields: projection === 'summary' ? SUMMARY_FIELDS : null
        });
        // projection:'summary' — the list endpoint's card projection (#2191).
        // Absent ⇒ the full document (internal callers unchanged; additive-first).
        const items = docs.map(
          projection === 'summary'
            ? (d) => toSummary(d, deps.availability.assess, stripLease)
            : (d) => toResponse(d, stripLease)
        );
        await Promise.all([attachIndexingPending(items), attachConceptCounts(items), attachFailedCounts(items)]);
        const next_cursor =
          items.length === safeLimit && items.length > 0
            ? encodeCursor(items[items.length - 1].created_at, items[items.length - 1].repo_id)
            : null;
        span.setAttribute('okf.result_count', items.length);
        recordOp('list', 'success');
        deps.logger.info('OKF repositories listed', { count: items.length, domain: domain || 'all' });
        return { items, next_cursor };
      });
    },

    /**
     * #2554 - the READ-PATH self-heal, public: the list route calls it BEFORE
     * the catalogue's marker is computed, so a stranded conversion closes on
     * the poll that would otherwise answer 304 with the card still spinning.
     * FAIL-SOFT: a read must never fail because the self-heal could not run.
     */
    async healStrandedConversions() {
      try {
        await deps.healStrandedConversions();
      } catch (err) {
        deps.logger.warn('Conversion self-heal failed (non-fatal) - the next read retries it', {
          error: err.message
        });
      }
    },

    async getById(repo_id, { domain, authz, lean = false } = {}) {
      return deps.withSpan('okf.repo.getById', async (span) => {
        span.setAttribute('okf.operation', 'get');
        span.setAttribute('okf.repo_id', repo_id);
        span.setAttribute('okf.lean', lean);
        assertAuthzSet(authz);
        // #2554 - the READ-PATH self-heal: a conversion record whose holder
        // is gone is closed on the read that finds it (the read that shows
        // the card), so the strand does not wait for the next sweep. It runs
        // BEFORE the document is fetched, so the response carries the closed
        // record. FAIL-SOFT: the repository is already the point of the read,
        // and the strand is closed by the next read or the sweep either way.
        await service.healStrandedConversions();
        const doc = await store.findDoc(repo_id);
        // authz (Story 6.1): a repo outside the caller's authorized set is
        // indistinguishable from a missing one (same 404 — anti-enumeration).
        const outsideAuthz = authz instanceof Set && !authz.has(repo_id);
        if (!doc || doc.deleted_at || (domain && doc.domain !== domain) || outsideAuthz) {
          recordOp('get', 'not_found');
          throw new RepoError('REPO_NOT_FOUND', `Repository ${repo_id} not found`, 404);
        }
        recordOp('get', 'success');
        const repo = toResponse(doc, stripLease);
        // #2340 — the LEAN mode: callers whose contract is only the throw /
        // exists+authz verdict above (the head-suite/head-test pre-flights, the
        // explain and run polls — 2s/2.5s ticks re-verifying a repo that passed
        // the identical gate at begin()) skip the enrichment: attachIndexingPending
        // (a count query), the conformance metrics COLLECT over all concept rows,
        // and the pii document-references AQL. Everything toResponse carries
        // (name, head, version, ingested_graph_name, lifecycle_state,
        // frontmatter) is still there — only the controllers' response-shaped
        // extras are not, and those are the editor's product, not the polls'.
        if (lean) return repo;
        await attachIndexingPending([repo]);
        try {
          repo.metrics = await deps.conformance.getRepoMetrics(repo_id);
        } catch (err) {
          deps.logger.warn('Failed to compute repo metrics (non-fatal)', { repo_id, error: err.message });
          repo.metrics = null;
        }
        // FR-28: stable document references (doc-repo view/download URLs) for the
        // repo's uploaded files. Non-fatal — a doc-repo blip must not 404 the repo.
        try {
          repo.document_references = await deps.pii.getRepoDocumentReferences(repo_id);
        } catch (err) {
          deps.logger.warn('Failed to list document references (non-fatal)', { repo_id, error: err.message });
          repo.document_references = [];
        }
        return repo;
      });
    },

    // W5.1 (SPEC §8.1, ADR okf-046 D3, #3288): the bundle-root index.md's
    // frontmatter lands on the registry doc. Authorial title/description/
    // license are stored VERBATIM in the additive `bundle_metadata` map — a
    // later import MERGES (absent keys never clobber; a present key overwrites
    // with the newer authorial value; "a producer that regenerates index.md
    // MUST keep the existing frontmatter"). An authorial `okf_version` string
    // is DECLARED on the repo doc as-is — never parsed (§12 is best-effort; a
    // consumer that cannot read the string gates conservatively via
    // versionAllowsRootRetry). Import-only write path, NOT the editor's
    // update(): no immutable-field dance, no serving lock (a re-import of a
    // serving repo carries the same authorial frontmatter it always had, and
    // §8.1's merge keeps whatever the curator saved verbatim).
    // KNOWN GAP (code-review round, accepted): the read-merge-write here is
    // not serialized — POST /:repo_id/import has no guard against a
    // concurrent import (the documented BUG-17 class), and two interleaved
    // imports could each write a bundle_metadata map missing the other's
    // keys. Accepted because the same concurrency already races the concept
    // rows wholesale; the merge bias is the LAST import's view, and the
    // remedy (serialize per-repo imports) is BUG-17's remedy, not this
    // method's.
    async ingestBundleMetadata(repo_id, bundleMeta, _actor) {
      return deps.withSpan('okf.repo.ingestBundleMetadata', async (span) => {
        span.setAttribute('okf.repo_id', repo_id);
        const meta = bundleMeta && typeof bundleMeta === 'object' ? bundleMeta : {};
        const existing = await store.findDoc(repo_id);
        if (!existing || existing.deleted_at) {
          recordOp('ingestBundleMetadata', 'not_found');
          throw new RepoError('REPO_NOT_FOUND', `Repository ${repo_id} not found`, 404);
        }
        // ONE validity rule for an authorial value — present, a non-empty
        // string — applied to the §8.1 keys and to the DECLARATION alike
        // (relaxing it later is a one-line edit here, not a two-guard drift).
        const KEYS = ['okf_version', 'title', 'description', 'license'];
        const authorialValue = (k) =>
          Object.prototype.hasOwnProperty.call(meta, k) && typeof meta[k] === 'string' && meta[k] ? meta[k] : null;
        const declared = authorialValue('okf_version');
        const merged = { ...(existing.bundle_metadata || {}) };
        let touched = false;
        for (const k of KEYS) {
          const v = authorialValue(k);
          if (v) {
            merged[k] = v;
            touched = true;
          }
        }
        const setFields = {};
        if (touched) setFields.bundle_metadata = merged;
        // The DECLARED version: the authorial string wins verbatim over the
        // registry default (a re-declaration with the same string is a no-op).
        if (declared && declared !== existing.okf_version) {
          setFields.okf_version = declared;
        }
        if (!Object.keys(setFields).length) {
          recordOp('ingestBundleMetadata', 'noop');
          return toResponse(existing, stripLease);
        }
        setFields.updated_at = nowIso();
        await store.updateFields(repo_id, setFields);
        recordOp('ingestBundleMetadata', 'success');
        const doc = await store.findDoc(repo_id);
        return toResponse(doc, stripLease);
      });
    },

    async update(repo_id, patch, actor) {
      return deps.withSpan('okf.repo.update', async (span) => {
        span.setAttribute('okf.operation', 'update');
        span.setAttribute('okf.repo_id', repo_id);

        const attempted = IMMUTABLE_FIELDS.filter((f) => Object.prototype.hasOwnProperty.call(patch, f));
        if (attempted.length) {
          recordOp('update', 'immutable');
          throw new RepoError('FIELD_IMMUTABLE', `Immutable fields cannot be changed: ${attempted.join(', ')}`, 409);
        }

        const existing = await store.findDoc(repo_id);
        if (!existing || existing.deleted_at) {
          recordOp('update', 'not_found');
          throw new RepoError('REPO_NOT_FOUND', `Repository ${repo_id} not found`, 404);
        }

        // A rename to a name of only spaces is NO name (issue #1774) — the same
        // SSOT (intentName), the same refusal. A patch WITHOUT a name is not a
        // rename and is untouched. The check sits BEFORE the serving-repo
        // read-only gate, so the same malformed request gets the same answer
        // whatever the repository's lifecycle state is.
        if (Object.prototype.hasOwnProperty.call(patch, 'name')) {
          assertValidName(patch.name, 'update');
        }

        // SERVING MAINTENANCE (1-8g-q, David 2026-10-11: "I see it as a
        // maintenance operation, similar to indexing a database"): a serving
        // repo accepts HEAD/METADATA patches — `frontmatter`, the tag-set the
        // vectorized head is built from; the Testing Lab + advisor exist to
        // tune exactly this, and the old blanket lock (2026-08-30) froze the
        // whole editor on every ingested repo, making the tuning loop
        // read-only for the only repos that are actually serving. Still
        // rejected while serving: everything that would desync the versioned
        // serving graph or its NAME — a rename orphans `OKF_<name-slug>_v<N>`,
        // and content/structure mutations belong to retract → edit → publish.
        if (existing.ingested_at) {
          const disallowed = Object.keys(patch).filter((k) => k !== 'frontmatter' && k !== 'ledger_meta');
          if (disallowed.length) {
            recordOp('update', 'read_only');
            throw new RepoError(
              'REPO_READ_ONLY',
              'repository is serving (ingested): only head/metadata (frontmatter) ' +
                `maintenance is allowed — retract it to change: ${disallowed.join(', ')}`,
              409
            );
          }
          recordOp('update', 'frontmatter_maintenance');
        }

        // If renaming, reject collision with another LIVE repo in the same domain.
        if (Object.prototype.hasOwnProperty.call(patch, 'name') && patch.name !== existing.name) {
          const clash = await store.findByExample({ name: patch.name, domain: existing.domain });
          if (clash && !clash.deleted_at && clash.repo_id !== repo_id) {
            recordOp('update', 'duplicate');
            throw new RepoError(
              'DUPLICATE_REPO',
              `Repository "${patch.name}" already exists in domain "${existing.domain}"`,
              409
            );
          }
        }

        // Studio wizard resume pointer (3.4 Amendment A, A4): an optional int
        // 0..9 or null. Anything else is a client bug — refuse with 400 rather
        // than silently clamp (a bogus pointer would desync the wizard's lock
        // model). Serving repos never reach here (READ-ONLY above) — by design:
        // a serving repo has nothing left to draft, so its pointer is inert.
        if (Object.prototype.hasOwnProperty.call(patch, 'studio_step')) {
          const step = patch.studio_step;
          const validStep = step === null || (Number.isInteger(step) && step >= 0 && step <= 9);
          if (!validStep) {
            recordOp('update', 'validation');
            throw new RepoError('VALIDATION_ERROR', 'studio_step must be an integer 0-9 or null', 400);
          }
        }

        const setFields = {};
        for (const f of UPDATABLE_FIELDS) {
          if (Object.prototype.hasOwnProperty.call(patch, f)) setFields[f] = patch[f];
        }
        // Tag-array dedup at the WRITE BOUNDARY (2026-10-09): the LLM suggester
        // once emitted "mental-health" 5x inside one forbidden array and it rode
        // through client + validator into the stored doc. No write path — manual
        // chips, advisor apply, teach loop, revert of a legacy dup payload — may
        // persist duplicate tags again. Case-insensitive, first occurrence wins,
        // order preserved.
        if (setFields.frontmatter && typeof setFields.frontmatter === 'object') {
          for (const field of ['topic', 'entity', 'keyword', 'forbidden']) {
            const list = setFields.frontmatter[field];
            if (Array.isArray(list)) {
              const seen = new Set();
              setFields.frontmatter[field] = list.filter((v) => {
                const k = String(v).toLowerCase();
                if (seen.has(k)) return false;
                seen.add(k);
                return true;
              });
            }
          }
          // The save timestamp is a SERVER invariant, not a client courtesy:
          // every frontmatter write through update() restamps updated_at. The
          // 2026-10-10 live bug: chip-panel saves replaced frontmatter without
          // updated_at, so okf_repositories.frontmatter.updated_at kept the
          // IMPORT-time stamp — the Lab's stale badge (fm.updated_at vs
          // head.computed_at) and any freshness consumer read a 14h-old lie.
          setFields.frontmatter.updated_at = nowIso();
        }
        // Story 1-8d — bounded frontmatter save history (the Lab's Revert-tags
        // panel). Every save that CHANGES frontmatter snapshots the shape; the
        // teaching loop's cycle (add tags -> rebuild -> test) is then reversible
        // in one click (David 2026-10-09: "we can revert the changes if
        // necessary in the lab"). Capped at 10 entries.
        const ledgerActor = (actor && (actor.sub || actor.user_id || actor.name)) || 'system';
        if (Object.prototype.hasOwnProperty.call(setFields, 'frontmatter')) {
          const prev = Array.isArray(existing.frontmatter_history) ? existing.frontmatter_history : [];
          // saved_at is the history KEY (the revert panel keys on it, and
          // revertFrontmatter resolves entries.find(e.saved_at === saved_at)
          // over a NEWEST-FIRST list). Two saves within the same millisecond
          // used to mint the same key and a revert on the ambiguous value hit
          // the WRONG (newer) entry — the snapshot key must be unique per
          // entry, so a collision bumps 1ms past the newest existing entry.
          let savedAt = nowIso();
          if (prev.length && prev[0].saved_at >= savedAt) {
            savedAt = new Date(Date.parse(prev[0].saved_at) + 1).toISOString();
          }
          setFields.frontmatter_history = [
            {
              saved_at: savedAt,
              actor: ledgerActor,
              shape: setFields.frontmatter
            },
            ...prev
          ].slice(0, FRONTMATTER_HISTORY_LIMIT);
        }
        const ledgerMeta = patch.ledger_meta && typeof patch.ledger_meta === 'object' ? patch.ledger_meta : null;
        const nameChanged = Object.prototype.hasOwnProperty.call(setFields, 'name') && setFields.name !== existing.name;
        const oldName = existing.name;
        setFields.updated_at = nowIso();
        try {
          await store.updateFields(repo_id, setFields);
        } catch (err) {
          // Race-proof backstop for the rename dup-check (DB unique index on [name,domain,deleted_at]).
          if (err && err.name === 'StoreUniqueViolation') {
            recordOp('update', 'duplicate');
            throw new RepoError('DUPLICATE_REPO', `Repository name already exists in this domain`, 409);
          }
          throw err;
        }

        // #2335 WI-4a — the APPLIED-EDIT ledger: one row per field change,
        // written only AFTER the doc write landed (a failed save must never
        // leave phantom audit rows — the ledger is append-only, no correction
        // path). patch.ledger_meta is the knowing caller's evidence envelope
        // (the Lab's chip apply, teach loop and advisor passes
        // run_key/query/rationale; the plain editor save omits it →
        // 'editor-save'). UPDATABLE_FIELDS never persists it; the serving-repo
        // gate above allows the envelope through (it is maintenance metadata,
        // not a content mutation). Fail-soft: the ledger is an audit surface —
        // its own failure must not fail the curator's save. NOTE (contract):
        // the lifecycle publish's LLM auto-suggest write-through
        // (frontmatter-service.writeFrontmatterToRepoDoc) does NOT produce
        // ledger rows by design — the ledger records APPLIED GUI EDITS, the
        // publish path is lifecycle territory; the exported TSV therefore
        // reproduces the GUI-edit history, not wholesale auto-suggested sets.
        // runs ONLY on a real frontmatter write: a bare ledger_meta PATCH
        // (no frontmatter) must be a clean no-op — running the diff with
        // newFm undefined would mint phantom "remove" rows for every field
        if (Object.prototype.hasOwnProperty.call(setFields, 'frontmatter')) {
          const rows = ledgerRowsFor(
            repo_id,
            existing.frontmatter,
            setFields.frontmatter,
            ledgerMeta,
            ledgerActor,
            nowIso(),
            deps.mintId
          );
          if (rows.length) {
            try {
              await store.appendLedgerRows(rows);
              deps.logger.info('OKF head-tuning ledger rows appended', {
                repo_id,
                rows: rows.length,
                rationale: (ledgerMeta && ledgerMeta.rationale) || 'editor-save'
              });
            } catch (err) {
              deps.logger.error('okf.repo.ledger_write_failed', { repo_id, error: err.message });
            }
          }
        }

        // THE HEAD MUST TRACK THE FRONTMATTER (David, 2026-10-12: "the test still
        // sits at 80%... it is not suggesting any further improvements").
        //
        // The head is the gate vector the retriever scores queries against, and
        // buildVectorizedHead is its only writer besides the explicit rebuild
        // endpoint and publish. update() wrote the frontmatter and never told it,
        // so the head stayed frozen while the tag set grew underneath it. Live
        // proof on the Alphabet repo: four saves at 04:15/04:17/04:17/04:19, the
        // head recomputed ONCE at 04:15:37 and never again, and three Lab runs
        // then scored bit-identically (avg_margin equal to 17 decimal places)
        // against an unchanged gate while the forbidden list grew 5->6->7->8. The
        // advisor reported "no safe tag lever" because it had nothing new to
        // simulate — it was reasoning over a stale corpus, not failing to help.
        //
        // Two more repos were frozen the same way (www-gov-uk-full-crawl, NCD
        // Information), so this is systemic, not an Alphabet quirk.
        //
        // BOUNDED, NOT BLOCKING. Awaiting this outright — the first cut of this
        // fix — made every tag save hostage to the shared remote GPU node: TEI
        // embed is a network call with a 30s axios timeout and three retries, so
        // a slow embedding endpoint pushed the PATCH past the gateway's read
        // timeout and the curator got a 504 for a write that had actually
        // succeeded. Live 2026-10-12: PATCH /api/okf/repos/:id returned
        // 504 Gateway Time-out while the frontmatter persisted correctly.
        //
        // So the rebuild gets HEAD_REBUILD_BUDGET_MS and then the response goes
        // regardless. buildVectorizedHead writes the head in ONE update at the
        // very end, so an overrun means "not written yet", never a half-written
        // head — the late write still lands. A failure never rolls the save back
        // (the frontmatter is already durable, and losing a curator's tag edit
        // over an embedding blip is strictly worse than a stale head); it logs at
        // error, and the Lab's existing stale badge (frontmatter.updated_at vs
        // head.computed_at) is the designed detector.
        if (Object.prototype.hasOwnProperty.call(setFields, 'frontmatter')) {
          const headActor = (actor && actor.sub) || 'system';
          const rebuild = deps.frontmatter
            .buildVectorizedHead(repo_id, setFields.frontmatter, { actor: headActor, version: existing.version })
            .then((head) => {
              deps.logger.info('OKF repo updated: head rebuilt from the new frontmatter', {
                repo_id,
                dim: head && head.dim
              });
            })
            .catch((headErr) => {
              deps.logger.error('OKF repo updated: HEAD REBUILD FAILED — the gate is now stale', {
                repo_id,
                error: headErr && headErr.message,
                code: (headErr && headErr.code) || null
              });
            });
          await Promise.race([
            rebuild,
            new Promise((resolve) => {
              const timer = setTimeout(resolve, HEAD_REBUILD_BUDGET_MS);
              if (timer.unref) timer.unref();
            })
          ]);
        }

        // BORN-RIGHT RENAME (David, 2026-09-02): the graph name derives from the
        // repo NAME — a rename must move the graph (same versions, new slug), or
        // the next drain would create a differently-named graph and orphan the
        // drained content. Runs AFTER the registry write; a failure throws (no
        // silent split — the audit trail shows the rename attempt and a follow-up
        // update heals via the drained-graph authority).
        if (nameChanged) {
          try {
            const refreshedForGraph = await store.findDoc(repo_id);
            await deps.graphLifecycle.renameForRepoNameChange(refreshedForGraph, oldName, actor);
          } catch (err) {
            recordOp('update', 'graph_rename_failed');
            deps.logger.error('OKF repo rename: graph move failed', {
              repo_id,
              from: oldName,
              to: setFields.name,
              error: err.message
            });
            throw err;
          }
          await deps.audit.writeAudit({
            actor: (actor && actor.sub) || 'system',
            actor_name: (actor && actor.name) || null,
            action: 'repo.rename',
            repo_id,
            source_ip: (actor && actor.source_ip) || null,
            description: 'Renamed repository "' + oldName + '" to "' + setFields.name + '"'
          });
        }

        await deps.audit.writeAudit({
          actor: (actor && actor.sub) || 'system',
          actor_name: (actor && actor.name) || null,
          action: 'repo.update',
          repo_id,
          source_ip: (actor && actor.source_ip) || null,
          description:
            'Updated repository fields: ' +
            Object.keys(setFields)
              .filter((f) => f !== 'updated_at')
              .join(', '),
          details: { fields: Object.keys(setFields).filter((f) => f !== 'updated_at') }
        });
        recordOp('update', 'success');
        deps.logger.info('OKF repository updated', { repo_id, fields: Object.keys(setFields) });
        const refreshed = await store.findDoc(repo_id);
        // A concurrent DELETE that lands between the registry write and this
        // re-read must surface loudly (the legacy arango error → 500), never
        // as a 200 with a null body (!1491 review round).
        if (!refreshed) {
          throw new RepoError('REPO_NOT_FOUND', `Repository ${repo_id} not found`, 404);
        }
        // Same strip as create/get/list: a repo updated mid-conversion
        // carries a fresh conversion_liveness stamp — the holding
        // instance's id never leaves the host (#2625).
        return toResponse(refreshed, stripLease);
      });
    },

    async remove(repo_id, actor, opts = {}) {
      return deps.withSpan('okf.repo.delete', async (span) => {
        span.setAttribute('okf.operation', 'delete');
        span.setAttribute('okf.repo_id', repo_id);

        // W8 deletion_reason (#925): trim + cap, whitespace-only is not a reason.
        const rawReason = typeof opts.reason === 'string' ? opts.reason.trim().slice(0, 500) : '';
        const deletion_reason = rawReason || null;

        const existing = await store.findDoc(repo_id);
        if (!existing || existing.deleted_at) {
          recordOp('delete', 'not_found');
          throw new RepoError('REPO_NOT_FOUND', `Repository ${repo_id} not found`, 404);
        }

        // Story #978 lifecycle (David, 2026-08-28): an INGESTED repository is
        // serving content — deletion is blocked until the steward retracts it
        // (retract clears ingested_at; then delete is allowed and cascades fully).
        if (existing.ingested_at) {
          recordOp('delete', 'ingested-block');
          throw new RepoError(
            'INGESTED_DELETE_BLOCKED',
            'repository has an ingested version — retract it before deleting',
            409
          );
        }

        // A non-numeric value DEGRADES to the default (the legacy Luxon
        // NaN → invalid-DateTime → null spelling): a garbage knob must not
        // abort the delete before the cascade runs (!1491 review round).
        // The knob arrives INJECTED as a GETTER (#2901): the wiring reads
        // OKF_DELETE_GRACE_HOURS lazily (a value staged after the shim
        // builds still applies — the service-token env convention); the
        // domain only parses it.
        const graceHoursParsed = parseInt(deps.deleteGraceHours && deps.deleteGraceHours(), 10);
        const graceHours = Number.isFinite(graceHoursParsed) && graceHoursParsed >= 0 ? graceHoursParsed : 168;
        const now = deps.clock ? deps.clock() : new Date();
        const ts = isoUtc(now);
        // The grace window rides the SAME injected clock as ts — a clock
        // fixture controls both, never the wall clock (!1491 review round).
        const delete_after = isoUtc(new Date(now.getTime() + graceHours * 3600 * 1000));

        // HARD-DELETE THE BACKING FILES FIRST (David, 2026-10-12). Order matters:
        // this MUST run before retractRepoGraph below, because that sweep removes
        // the files DOCS with a raw Arango REMOVE (`FOR f IN files FILTER
        // f.repo_id == repo_id`) — once the docs are gone, this service has no
        // file_id left to hand document-repository, and the upload BYTES stay
        // orphaned in the storage dir forever (no FK, no reclamation path).
        //
        // Going through doc-repo's DELETE route is what actually unlinks the bytes
        // and purges the crawl/ingestion log rows. It also fixes a coverage hole:
        // that sweep filters files.repo_id, but SOURCE documents are stamped
        // files.okf_repo_id — so deleting a document-built repo orphaned every
        // upload it was built from. backingFileService covers both stamps.
        //
        // Files still backing ANOTHER live repository are skipped (never deleted),
        // and a file whose "still in use" check errors is kept — failing closed on
        // a data-loss check. Best-effort: the registry entry is what must go.
        try {
          await deps.backingFiles.hardDelete(repo_id, { actor });
        } catch (backingErr) {
          deps.logger.warn('Backing file hard-delete failed (non-fatal)', {
            repo_id,
            error: backingErr && backingErr.message
          });
        }

        // W8 (EPIC-8 slice 1): purge the concept-keyed ingestion_log rows BEFORE
        // the graph retract sweeps the meta rows (that enumeration is the purge's
        // source of `mine`). 1:1-safe: rows whose concept_id another live repo
        // holds survive. Best-effort like every cascade step.
        try {
          const purged = await deps.conceptMeta.purgeConceptIngestionLogs(repo_id);
          span.setAttribute('okf.log_purge_count', (purged && purged.purged && purged.purged.length) || 0);
        } catch (err) {
          deps.logger.warn('Concept ingestion-log purge failed (non-fatal)', { repo_id, error: err.message });
        }

        // Cascade retract FIRST — retractRepoGraph reads the registry doc for the
        // graph_name, so the registry entry must still exist while it runs. It drops
        // the per-repo graph (definition + 4 collections) + the repo's meta rows +
        // dangling files docs + version manifests. Never fatal (best-effort).
        try {
          await deps.graphRetract.retractRepoGraph(repo_id);
        } catch (err) {
          deps.logger.warn('Graph retract failed (non-fatal)', { repo_id, error: err.message });
        }

        // Story 10.5 — ORPHAN CASCADE for the wizard's resumable curation draft.
        // Best-effort and placed AFTER the graph retract (the draft must not
        // outlive its repo). A draft that does outlive one is dead weight, never a
        // correctness problem, and must NEVER fail a DELETE — hence the same
        // try/catch + logger.warn shape as the retract above. The sweep's orphan
        // pass is the safety net if this ever misses. (remove() only runs for a
        // non-ingested repo — an ingested one 409s above — so a serving repo is
        // never draft-cascaded.)
        // Best-effort like every cascade step: a transient DB failure in the
        // sweep must NEVER fail the delete (the legacy warn-and-continue
        // contract — the graph retract already ran above).
        try {
          const draft = await store.removeStudioDraft(repo_id);
          if (!draft.existed) {
            // "No draft stored" is the overwhelmingly common case (most repos are
            // never opened in the wizard) and is NOT a cascade failure — keep it at
            // debug so a warn here always means something went genuinely wrong.
            deps.logger.debug('Studio draft cascade: no draft stored (nothing to remove)', { repo_id });
          }
        } catch (err) {
          deps.logger.warn('Studio draft cascade failed (non-fatal)', { repo_id, error: err.message });
        }

        // Then remove the registry entry entirely — the delete service cleans
        // everything up (no tombstone). Re-create of the same identity is now
        // allowed (no unique-index tombstone collision).
        // IDEMPOTENT (David's 2026-09-06 deletes 500): a double-fired DELETE races —
        // both requests pass the existence check above, the faster one removes the
        // doc first, and the loser's remove() hits "not found" mid-cascade. That is
        // not a failure: the end state is exactly what both callers asked for, so
        // a 404-class error here resolves as success. Real failures (auth,
        // connectivity, permission) still throw. (Live-verified 2026-09-05 17:57:
        // trace e6fa84b4 lost the race to fb521fc0 → "Unhandled OKF error" 500
        // after the delete had fully landed.) The adapter classifies the
        // absence to {existed:false}; the idempotent outcome keeps its legacy
        // info line (!1491 review round — the comment previously claimed a
        // log that did not exist).
        const removed = await store.removeDoc(repo_id);
        if (!removed.existed) {
          deps.logger.info('OKF repository delete: registry entry already gone (racing delete) — idempotent success', {
            repo_id
          });
        }

        await deps.audit.writeAudit({
          actor: (actor && actor.sub) || 'system',
          actor_name: (actor && actor.name) || null,
          action: 'repo.delete',
          repo_id,
          source_ip: (actor && actor.source_ip) || null,
          description: deletion_reason
            ? `Deleted the repository with its concepts, graph, bundle artifacts and manifests — reason: ${deletion_reason}`
            : 'Deleted the repository with its concepts, graph, bundle artifacts and manifests',
          details: { deletion_reason }
        });
        recordOp('delete', 'success');
        deps.logger.info('OKF repository deleted (fully cleaned)', { repo_id, deletion_reason });
        return { repo_id, deleted_at: ts, delete_after, status: 'deleted', deletion_reason };
      });
    },

    /**
     * Story 1-8d — read the bounded frontmatter save history (the Lab's
     * Revert-tags panel). Entries are newest-first; each carries the FULL
     * frontmatter shape so a revert is an exact restore.
     */
    async frontmatterHistory(repo_id) {
      return deps.withSpan('okf.repo.frontmatter_history', async (span) => {
        span.setAttribute('okf.repo_id', repo_id);
        const existing = await store.findDoc(repo_id);
        if (!existing) throw new RepoError('REPO_NOT_FOUND', `Repository ${repo_id} not found`, 404);
        const entries = Array.isArray(existing.frontmatter_history) ? existing.frontmatter_history : [];
        return {
          repo_id,
          entries: entries.map((e) => ({
            saved_at: e.saved_at,
            actor: e.actor || 'system',
            forbidden_count: Array.isArray(e.shape && e.shape.forbidden) ? e.shape.forbidden.length : null,
            shape: e.shape || null
          }))
        };
      });
    },

    /**
     * Story 1-8d — revert frontmatter to a history entry. Goes back through
     * update(), so the revert itself is snapshotted (revert-of-revert works)
     * and every writer shares one code path.
     */
    async revertFrontmatter(repo_id, saved_at, actor) {
      return deps.withSpan('okf.repo.frontmatter_revert', async (span) => {
        span.setAttribute('okf.repo_id', repo_id);
        span.setAttribute('okf.revert_to', String(saved_at));
        const existing = await store.findDoc(repo_id);
        if (!existing) throw new RepoError('REPO_NOT_FOUND', `Repository ${repo_id} not found`, 404);
        const entries = Array.isArray(existing.frontmatter_history) ? existing.frontmatter_history : [];
        const entry = entries.find((e) => e.saved_at === saved_at);
        if (!entry || !entry.shape) {
          throw new RepoError('HISTORY_ENTRY_NOT_FOUND', `no frontmatter history entry at ${saved_at}`, 404);
        }
        await service.update(
          repo_id,
          { frontmatter: entry.shape, ledger_meta: { rationale: 'revert', reverted_to: saved_at } },
          actor
        );
        deps.logger.info('OKF frontmatter reverted', { repo_id, to: saved_at, actor: (actor && actor.sub) || null });
        return { repo_id, reverted_to: saved_at, frontmatter: entry.shape };
      });
    },

    /** Per-repo ledger read: recent first, with the repo display name. */
    async headTuningLedger(repo_id, _opts = {}) {
      // #2335 /simplify: project the ONE scalar in the query (#2191 house
      // rule) — the repo doc carries a ~162 KB head payload this read never
      // needed; an unknown repo still answers REPO_NOT_FOUND (the store's
      // null).
      const named = await store.nameOf(repo_id);
      if (!named) {
        throw new RepoError('REPO_NOT_FOUND', 'Repository ' + repo_id + ' not found', 404);
      }
      const rows = await store.ledgerRowsForRepo(repo_id);
      return { repo_id, repo_name: named.name || null, rows };
    },

    /** Bulk cross-repo read (the ROUTE gates the caller — superadmin posture). */
    async headTuningLedgerSince(since, _opts = {}) {
      const rows = await store.ledgerRowsSince(since);
      // the TSV contract names REPOS by their display name — one names read
      // rides the bulk export
      const nameRows = await store.repoNames();
      const nameById = {};
      for (const r of nameRows) nameById[r.repo_id] = r.name || null;
      return { rows, nameById };
    }
  };

  return service;
}

module.exports = { createRepositoryService };
