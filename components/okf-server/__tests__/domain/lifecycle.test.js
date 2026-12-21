'use strict';

// Seam suite for the DOMAIN lifecycle factory (giant wave L16, #2711).
// Requires the real factory directly and injects fakes for every
// collaborator: the per-op DB connection (an AQL router + document/update
// recorder), logger, withSpan, the absence pair, both clocks, the env-int
// policy, the keyed gate (the REAL domain module — the one-home rule), the
// sibling service shims, the ceiling fn and the three LAZY call-time
// thunks (crawl-conversion, doc-repo client, frontmatter). The 61K legacy
// suite drives the composed instance through the shim; this suite pins the
// injection surface and the decision contracts at the factory boundary.

const { createLifecycle, TRANSITIONS, ACTIONS, LifecycleError } = require('../../src/domain/lifecycle/service');
const { createLifecycleStore } = require('../../src/adapters/arangodb/lifecycle-store');
// (the keyed gate is a DOMAIN-INTERNAL import of the factory — the seam
// asserts the factory surface, the real gate rides inside)

// An AQL router over the query texts the legacy pass sends, plus an
// arangojs-shaped collection facade that records document reads/updates.
function fakeDb(routes) {
  const calls = { queries: [], updates: [], docs: {} };
  const db = {
    query: async (q, bind) => {
      calls.queries.push({ q, bind });
      for (const [frag, answer] of routes) {
        if (q.includes(frag)) {
          const rows = typeof answer === 'function' ? answer(bind || {}) : answer;
          return { all: async () => rows };
        }
      }
      throw new Error('fakeDb: no route for query: ' + q.slice(0, 90));
    },
    collection: (name) => ({
      document: async (id) => {
        if (!calls.docs[id]) {
          const e = new Error('document not found (fakeDb)');
          e.errorNum = 404;
          e.message = 'document not found: ' + id;
          throw e;
        }
        return calls.docs[id];
      },
      update: async (id, patch) => {
        calls.updates.push({ name, id, patch });
        calls.docs[id] = { ...(calls.docs[id] || {}), ...patch };
        return { id };
      }
    })
  };
  return { db, calls };
}

function make({ routes, repo, env, crawlTerminal = true, docMeta, docMetaError } = {}) {
  const calls = { warns: [], infos: [], errors: [], audits: [], spans: {}, updates: [], queries: [] };
  const logger = {
    warn: (...a) => calls.warns.push(a),
    info: (...a) => calls.infos.push(a),
    error: (...a) => calls.errors.push(a),
    debug: () => {}
  };
  const withSpan = (name, fn) =>
    fn({
      setAttribute(k, v) {
        calls.spans[k] = v;
        (calls.spans['@name'] = calls.spans['@name'] || []).push(name);
      }
    });
  const { db, calls: dbCalls } = fakeDb(routes || []);
  if (repo) dbCalls.docs[repo._key || 'r1'] = repo; // seed the registry read
  // Mirror collection writes into make()'s calls (fakeDb keeps its own).
  const rawCollection = db.collection.bind(db);
  db.collection = (name) => {
    const c = rawCollection(name);
    return {
      ...c,
      update: async (id, patch) => {
        calls.updates.push({ name, id, patch });
        return c.update(id, patch);
      }
    };
  };
  const getDb = async () => db;
  const auditService = {
    writeAudit: async (row) => {
      calls.audits.push(row);
      return {};
    }
  };
  const svc = createLifecycle({
    store: createLifecycleStore({ getDb }),
    logger,
    withSpan,
    isArangoLockTimeout: () => false,
    nowIso: () => '2026-12-18T00:00:00.000Z',
    now: (() => {
      let t = 1_000_000;
      return () => (t += 7);
    })(),
    parsePositiveInt: (v, d, o) => {
      const n = parseInt(v, 10);
      if (Number.isFinite(n) && (n > 0 || (o && o.min === 0 && n === 0))) return n;
      return d;
    },
    auditService,
    versionService: {
      currentFingerprint: async () => 'fp-live',
      fingerprintOfCurrentVersion: async () => 'fp-live',
      mintVersion: async () => (calls.minted = (calls.minted || 0) + 1),
      updateVersionIngestStatus: async () => {}
    },
    ackCurrency: {
      countRepoPiiHits: async () => 0,
      isRepoPiiAckCurrentForRepo: async () => true
    },
    bundleExportService: {
      exportBundle: async (fresh) => {
        calls.exported = fresh.version;
        return { file_id: 'f1', file_name: 'b.zip', bundle_version: fresh.version, stored_at: 't' };
      }
    },
    graphLifecycle: {
      promoteGraph: async () => 'OKF_r_v1',
      dropServingGraph: async () => ({ dropped: true }),
      versionedGraphName: () => 'OKF_r_v1',
      draftGraphName: () => 'OKF_r'
    },
    graphRetract: {
      dropRepoGraphsForRepo: async () => ['g']
    },
    backingFileService: {
      markIngested: async () => {},
      retractBackingFiles: async () => {}
    },
    conceptMetaService: {
      countByIndexStatus: async (rid, status) => (status === 'indexed' ? 3 : 0),
      listOverCeiling: async () => ({ count: 0, offenders: [] }),
      requeueRepoForRedrain: async () => 5,
      requeueFailedForReingest: async () => ({ requeued: 2, conceptIds: ['c1', 'c2'] }),
      stampRepoGraphName: async () => {}
    },
    effectiveCeiling: () => ({ ceiling: 250000, source: 'derived' }),
    crawlConversion: () => ({
      // terminal is 'done' | 'failed' (the single-sourced contract); the
      // crawlTerminal:false fixture makes NOTHING terminal (mid-import).
      isTerminal: (conv) =>
        crawlTerminal ? ['done', 'failed'].includes(String((conv && (conv.status || conv.stage)) || '')) : false
    }),
    docRepoClient: () => ({
      fetchDocMeta: async () => {
        if (docMetaError) throw docMetaError;
        return docMeta || { dataprep: { status: 'Retracted' } };
      }
    }),
    frontmatter: () => ({
      writeFrontmatterToRepoDoc: async () => {},
      buildVectorizedHead: async () => {},
      suggestTags: async () => ({ topic: ['a', 'b', 'c'], forbidden: ['x'] }),
      validateFrontmatter: async () => ({ validated: true, inconsistencies: [] })
    }),
    env: env || {}
  });
  return { svc, calls, db };
}

const REPO = (over) =>
  Object.assign(
    {
      _key: 'r1',
      repo_id: 'r1',
      name: 'r',
      lifecycle_state: 'review',
      version: 1
    },
    over
  );

describe('lifecycle domain factory (L16)', () => {
  test('pins the static surface: the state machine, the action list, the error identity', () => {
    expect(TRANSITIONS.submit.from).toContain('retracted');
    expect(TRANSITIONS.publish.to).toBe('publish');
    expect(ACTIONS).toEqual(Object.keys(TRANSITIONS));
    const e = new LifecycleError('X', 'boom', 409);
    expect(e).toBeInstanceOf(Error);
    expect(e.code).toBe('X');
    expect(e.status).toBe(409);
  });

  test('transition validates the action and refuses invalid ones with the allowed list (#1630)', async () => {
    const { svc } = make({ repo: REPO({ lifecycle_state: 'draft' }) });
    await expect(svc.transition('r1', 'explode', {})).rejects.toMatchObject({ code: 'VALIDATION_ERROR', status: 400 });
    // a retracted repo's ONLY exit is submit — the Kenya ruling
    const retracted = make({ repo: REPO({ lifecycle_state: 'retracted' }) });
    await expect(retracted.svc.transition('r1', 'publish', { sub: 's1' })).rejects.toMatchObject({
      code: 'INVALID_TRANSITION'
    });
    expect(retracted.calls.spans['okf.lifecycle.blocked']).toBeUndefined();
  });

  test('the submit path writes the state and audits through the injected world', async () => {
    const { svc, calls } = make({ repo: REPO({ lifecycle_state: 'draft' }) });
    const res = await svc.transition('r1', 'submit', { sub: 's1', name: 'Stew' });
    expect(res).toMatchObject({ ok: true, action: 'submit', lifecycle_state: 'review' });
    expect(calls.updates[0].patch.lifecycle_state).toBe('review');
    expect(calls.audits[0].action).toBe('repo.submit');
    expect(calls.audits[0].actor).toBe('s1');
  });

  test('buildingBlocker: a non-terminal conversion blocks and a live drain freezes (retract exempt at the caller)', async () => {
    const { svc } = make({ crawlTerminal: false });
    const blocked = await svc.buildingBlocker({ conversion: { stage: 'parsing' } });
    expect(blocked).toMatchObject({ code: 'BUILD_IN_PROGRESS', status: 409 });
    const frozen = await svc.buildingBlocker({ rag_drain_active: true });
    expect(frozen).toMatchObject({ code: 'DRAIN_IN_PROGRESS' });
    const settled = make(); // the default fixture: terminal means 'done'|'failed'
    await expect(settled.svc.buildingBlocker({ conversion: { status: 'done' } })).resolves.toBeNull();
  });

  test('sourcesBusyBlocker: a serving source fails closed, a gone doc is skipped (W8)', async () => {
    const serving = make({ docMeta: { dataprep: { status: 'Ingested' }, file_name: 'a.pdf' } });
    const busy = await serving.svc.sourcesBusyBlocker({ source_documents: [{ file_id: 'f1' }] });
    expect(busy).toMatchObject({ code: 'SOURCES_NOT_RETRACTED' });
    // a retracted source passes
    const clear = make({ docMeta: { dataprep: { status: 'Retracted' } } });
    await expect(clear.svc.sourcesBusyBlocker({ source_documents: [{ file_id: 'f1' }] })).resolves.toBeNull();
    // W8: a hand-deleted source doc (404) is SKIPPED, not a permanent block
    const gone = make({ docMetaError: { response: { status: 404 } } });
    await expect(gone.svc.sourcesBusyBlocker({ source_documents: [{ file_id: 'f1' }] })).resolves.toBeNull();
    expect(gone.calls.warns.some((a) => String(a[0]).includes('no longer exists in doc-repo'))).toBe(true);
    // fail-closed: a non-404 outage still blocks (an outage is not evidence the content is gone)
    const outage = make({ docMetaError: new Error('doc-repo down') });
    const failClosed = await outage.svc.sourcesBusyBlocker({ source_documents: [{ file_id: 'f1' }] });
    expect(failClosed).toMatchObject({ code: 'SOURCES_NOT_RETRACTED' });
    // crawl repos are structurally unaffected
    await expect(make().svc.sourcesBusyBlocker({})).resolves.toBeNull();
  });

  test('assertWritable and assertReingestable are the complementary guards (David, 2026-10-14)', () => {
    const { svc } = make();
    expect(() => svc.assertWritable({ ingested_at: 't' })).toThrow(LifecycleError);
    expect(() => svc.assertWritable({ ingested_at: 't' })).toThrow(/READ ONLY/);
    expect(() => svc.assertWritable({ rag_drain_active: true })).toThrow(/DRAIN_IN_PROGRESS|drain/);
    expect(() => svc.assertWritable({})).not.toThrow();
    expect(() => svc.assertReingestable({})).toThrow(/NOT_INGESTED|not been ingested/);
    expect(() => svc.assertReingestable({ ingested_at: 't', rag_drain_active: true })).toThrow(
      /DRAIN_IN_PROGRESS|drain/
    );
    expect(() => svc.assertReingestable({ ingested_at: 't' })).not.toThrow();
  });

  test('reingestFailed refuses a missing repo id and serializes through the repo gate', async () => {
    const { svc } = make({ repo: REPO({ lifecycle_state: 'publish', ingested_at: 't', rag_drain_active: false }) });
    await expect(svc.reingestFailed('', {}, {})).resolves.toMatchObject({ ok: false, code: 'REPO_ID_REQUIRED' });
    // the happy path exercises the gate + the guards + BOTH audits
    // (armRagDrain audits repo.rag_drain_armed first, then repo.reingest).
    const m2 = make({ repo: REPO({ lifecycle_state: 'publish', ingested_at: 't', rag_drain_active: false }) });
    const res = await m2.svc.reingestFailed('r1', { conceptId: 'c9' }, { sub: 's1' });
    expect(res).toMatchObject({ ok: true, requeued: 2 });
    expect(m2.calls.audits[m2.calls.audits.length - 2].action).toBe('repo.rag_drain_armed'); // armRagDrain's own row
    expect(m2.calls.audits[m2.calls.audits.length - 1].action).toBe('repo.reingest');
  });

  test('the hold bound rides the injected env (0 disables; garbage falls back)', async () => {
    // parseHoldBoundMs reads env.OKF_TRANSITION_HOLD_BOUND_MS per call — the
    // legacy per-call read the lifecycle suite mutates per test. The seam
    // pins the wiring: a bounded hold answers 503 through the injected gate.
    const slow = make({
      repo: REPO({ lifecycle_state: 'draft' }),
      env: { OKF_TRANSITION_HOLD_BOUND_MS: '1' }
    });
    slow.db.collection = (name) => ({
      document: async () => {
        await new Promise((r) => setTimeout(r, 30));
        return REPO({ lifecycle_state: 'draft' });
      },
      update: async (id, patch) => {
        slow.calls.updates.push({ name, id, patch });
        return {};
      }
    });
    await expect(slow.svc.transition('r1', 'submit', {})).rejects.toMatchObject({
      code: 'TRANSITION_HOLD_BOUND',
      status: 503
    });
    // the work still settles and the gate RELEASES: after the work settles,
    // a follow-up transition on the SAME factory instance acquires (a fast
    // repo now — the gate did not stay held by the timed-out caller)
    await new Promise((r) => setTimeout(r, 60));
    slow.db.collection = (name) => ({
      document: async () => REPO({ lifecycle_state: 'draft' }),
      update: async (id, patch) => {
        slow.calls.updates.push({ name, id, patch });
        return {};
      }
    });
    await expect(slow.svc.transition('r1', 'submit', {})).resolves.toMatchObject({ ok: true });
    const m2 = make({ repo: REPO({ lifecycle_state: 'draft' }), env: { OKF_TRANSITION_HOLD_BOUND_MS: '0' } });
    await expect(m2.svc.transition('r1', 'submit', {})).resolves.toMatchObject({ ok: true });
  });
});
