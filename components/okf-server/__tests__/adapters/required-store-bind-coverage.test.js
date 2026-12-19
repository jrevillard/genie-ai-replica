'use strict';
// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// Bind-coverage pins for the six adapters that domain suites already require
// directly (#2980, follow-up of #2899). Once a suite replaces db.query with
// the capture, the mock's own refusals (unbound value AND collection binds)
// never run, so an AQL text declaring a placeholder without binding it (the
// concept-rename `@new` class) stays green everywhere until production throws.
// Each store is driven through every port member with captureQueries
// installed, every issued query must be fully bind-covered, and a member
// added to the port later fails the driven-set assertion until it is driven.
const { aql } = require('arangojs');
const { createMockDb, missingCollectionBindParams } = require('../mocks/arango-mock');
const { unboundValuePlaceholders, captureQueries } = require('../helpers/bind-coverage');
const { createBackingFileStore } = require('../../src/adapters/arangodb/backing-file-store');
const { PORT_MEMBERS: BACKING_FILE_MEMBERS } = require('../../src/ports/backing-file-store');
const { createVersionStore } = require('../../src/adapters/arangodb/version-store');
const { PORT_MEMBERS: VERSION_MEMBERS } = require('../../src/ports/version-store');
const { createIngestStore } = require('../../src/adapters/arangodb/ingest-store');
const { PORT_MEMBERS: INGEST_MEMBERS } = require('../../src/ports/ingest-store');
const { createProducerDocumentsStore } = require('../../src/adapters/arangodb/producer-documents-store');
const { PORT_MEMBERS: PRODUCER_DOCUMENTS_MEMBERS } = require('../../src/ports/producer-documents-store');
const { createRepositoryStore } = require('../../src/adapters/arangodb/repository-store');
const { PORT_MEMBERS: REPOSITORY_MEMBERS } = require('../../src/ports/repository-store');
const { createGraphLifecycleStore } = require('../../src/adapters/arangodb/graph-lifecycle-store');
const { PORT_MEMBERS: GRAPH_LIFECYCLE_MEMBERS } = require('../../src/ports/graph-lifecycle-store');

/** Every captured query must bind every value AND collection placeholder its text declares. */
function expectCovered(issued) {
  for (const q of issued) {
    expect(unboundValuePlaceholders(q.text, q.bindVars)).toEqual([]);
    expect(missingCollectionBindParams(q.text, q.bindVars)).toEqual([]);
  }
}

/** Record which port members the test actually reached (see the header). */
function drive(store) {
  const called = new Set();
  const proxy = new Proxy(store, {
    get(target, key) {
      const value = target[key];
      if (typeof value !== 'function') return value;
      called.add(key);
      return (...args) => value.apply(target, args);
    }
  });
  return { store: proxy, called };
}

function expectDriven(called, members) {
  expect([...called].sort()).toEqual([...members].sort());
}

describe('adapters/arangodb backing-file-store', () => {
  function make() {
    const db = createMockDb();
    const { issued } = captureQueries(db);
    const { store, called } = drive(createBackingFileStore({ getDb: async () => db }));
    return { db, issued, store, called };
  }

  test('every port member is driven and every query is fully bind-covered', async () => {
    const { issued, store, called } = make();
    await store.listFilesByRepoId('r1');
    await store.listFilesByOkfRepoId('r1');
    await store.fetchRepoDoc('r1'); // a document() read, not AQL
    await store.findFileById('f1');
    await store.otherLiveRepo('r1', 'f1');
    await store.clearOkfRepoStamp('r1', 'f1');
    expect(issued).toHaveLength(5);
    expectCovered(issued);
    expectDriven(called, BACKING_FILE_MEMBERS);
  });
});

describe('adapters/arangodb version-store', () => {
  function make() {
    const db = createMockDb();
    const { issued } = captureQueries(db);
    const { store, called } = drive(createVersionStore({ getDb: async () => db }));
    return { db, issued, store, called };
  }

  test('every port member is driven and every query is fully bind-covered', async () => {
    const { db, issued, store, called } = make();
    await db.collection('okf_repositories').save({ repo_id: 'r1' });
    await store.fetchRepoDoc('r1');
    await store.fetchCurrentFingerprintRows('r1');
    await store.fetchManifest('absent'); // document() read → null
    await store.hasPendingBundles('r1');
    await store.snapshotConcepts('r1');
    await store.collectLedgerRows('r1');
    await store.saveManifest({ _key: 'v1' });
    await store.bumpRepoCounter('r1', { counter: 1 });
    await store.listManifests('r1');
    await store.updateManifest('absent', { a: 1 }); // absent → { absent: true }
    expect(issued).toHaveLength(5);
    expectCovered(issued);
    expectDriven(called, VERSION_MEMBERS);
  });
});

describe('adapters/arangodb ingest-store', () => {
  function make() {
    const db = createMockDb();
    const { issued } = captureQueries(db);
    // the production `aql` template: interpolated values become bind vars
    const { store, called } = drive(createIngestStore({ getDb: async () => db, aql }));
    return { db, issued, store, called };
  }

  test('every port member is driven and every query is fully bind-covered', async () => {
    const { db, issued, store, called } = make();
    await db.collection('okf_repositories').save({ repo_id: 'r1' });
    await store.countConceptMeta('r1');
    await store.countUnscannedConceptMeta('r1');
    await store.updateRepoDoc('r1', { x: 1 });
    await store.mergeConversionRecord('r1', { a: 1 });
    await store.updateRepoClassification('r1', 'c');
    await store.updateRepoCuration('r1', { c: 1 });
    await store.collectRowGraphNames('r1');
    await store.removeRepoConceptRows('r1');
    await store.truncateGraphCollections(['g1']);
    await store.fetchConceptChunkIds('g1', 'c1');
    await store.removeHasSourceEdges('g1', ['k1']);
    await store.removeSourceChunks('g1', ['k1']);
    await store.removeLinksToEdges('g1', 'v1');
    await store.removeEntityVertex('g1', 'v1');
    await store.sweepReverseLinks('r1', 'c1');
    await store.purgeConceptLogRows('r1', 'c1');
    // truncateGraphCollections is a handle op, not AQL: pin the truncates it issued
    for (const suffix of ['_SOURCE', '_ENTITY', '_HAS_SOURCE', '_LINKS_TO']) {
      expect(db.collection(`g1${suffix}`).truncate).toHaveBeenCalledTimes(1);
    }
    expect(issued).toHaveLength(14);
    expectCovered(issued);
    expectDriven(called, INGEST_MEMBERS);
  });
});

describe('adapters/arangodb producer-documents-store', () => {
  function make() {
    const db = createMockDb();
    const { issued } = captureQueries(db);
    const { store, called } = drive(createProducerDocumentsStore({ getDb: async () => db }));
    return { db, issued, store, called };
  }

  test('every port member is driven and every query is fully bind-covered', async () => {
    const { db, issued, store, called } = make();
    await store.patchConversionReturningOld('r1', { a: 1 }, 'now');
    await store.patchConversion('r1', { a: 1 }, 'now');
    await store.fetchRepoDoc('r1'); // document() read → null
    await store.repoDocExists('r1', db);
    await store.upsertSourceDocuments('r1', ['f1'], [{ file_id: 'f1' }], 'now');
    await store.fetchDuplicateContentRow('r1', ['h1'], db);
    expect(issued).toHaveLength(4);
    expectCovered(issued);
    expectDriven(called, PRODUCER_DOCUMENTS_MEMBERS);
  });
});

describe('adapters/arangodb repository-store', () => {
  function make() {
    const db = createMockDb();
    const { issued } = captureQueries(db);
    const { store, called } = drive(createRepositoryStore({ getDb: async () => db }));
    return { db, issued, store, called };
  }

  test('every port member is driven and every query is fully bind-covered', async () => {
    const { issued, store, called } = make();
    await store.findDoc('r1'); // document() read → null
    await store.findByExample({}); // firstExample() read → null
    await store.insert({ repo_id: 'r1', name: 'N' });
    await store.updateFields('r1', { name: 'M' });
    await store.removeDoc('r1');
    await store.removeDoc('r1'); // racing delete → { existed: false }
    await store.listPage({ limit: 10, summaryFields: ['name'] });
    await store.listPage({ domain: 'd', authzIds: ['r1'], cursorTs: 't', cursorId: 'r1', limit: 5 });
    await store.catalogueMarker({ domain: 'd', authzIds: ['r1'] });
    await store.metaCounts({ ids: ['r1'] });
    await store.metaCounts({ ids: ['r1'], status: 'indexed' });
    await store.conceptsByRepo('r1');
    await store.insertConceptMetaRow({ concept_id: 'c1' });
    await store.purgeConceptMeta('r1');
    await store.removeStudioDraft('r1'); // absent → { existed: false }
    await store.nameOf('r1');
    await store.ledgerRowsForRepo('r1');
    await store.ledgerRowsSince('t');
    await store.repoNames();
    await store.appendLedgerRows([{ a: 1 }, { a: 2 }]);
    expect(issued).toHaveLength(11);
    expectCovered(issued);
    expectDriven(called, REPOSITORY_MEMBERS);
  });
});

describe('adapters/arangodb graph-lifecycle-store', () => {
  function make() {
    const db = createMockDb();
    const { issued } = captureQueries(db);
    const { store, called } = drive(createGraphLifecycleStore({ getDb: async () => db }));
    return { db, issued, store, called };
  }

  test('every port member is driven and every query is fully bind-covered', async () => {
    const { db, issued, store, called } = make();
    await expect(store.collectionExists('x')).resolves.toBe(false);
    await expect(store.dropGraphDefinition('g')).resolves.toEqual({ dropped: true });
    await db.createCollection('g_old');
    await store.renameCollection('g_old', 'g_new');
    await db.createCollection('g_drop');
    await store.dropCollection('g_drop');
    await store.rewriteEdgeEndpoints({
      '@edge': 'g_ENTITY',
      from: 'a',
      legacy: 'b',
      bareTo: 'c',
      toFrom: 'g_ENTITY',
      toTo: 'g_ENTITY'
    });
    await store.createGraph('g', []);
    await expect(store.graphDefinitionExists('g')).resolves.toBe(false);
    await expect(store.dropGraphCascade('g')).resolves.toEqual({ dropped: true });
    await store.drainedGraphNames('r1');
    await store.refreshMetaGraphNames('r1', 'g');
    expect(issued).toHaveLength(3);
    expectCovered(issued);
    expectDriven(called, GRAPH_LIFECYCLE_MEMBERS);
  });
});
