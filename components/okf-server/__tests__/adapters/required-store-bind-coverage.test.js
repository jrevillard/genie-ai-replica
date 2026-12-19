'use strict';
// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// Bind-coverage pins for the six adapters that domain suites already require
// directly (#2980, follow-up of #2899). The arango mock refuses only unbound
// COLLECTION binds by default, so an AQL text declaring a VALUE placeholder
// without binding it (the concept-rename `@new` class) stays green everywhere
// until production throws. Each store is driven through every op with
// captureQueries installed, and every issued query must be fully bind-covered.
const { aql } = require('arangojs');
const { createMockDb } = require('../mocks/arango-mock');
const { unboundValuePlaceholders, captureQueries } = require('../helpers/bind-coverage');
const { createBackingFileStore } = require('../../src/adapters/arangodb/backing-file-store');
const { createVersionStore } = require('../../src/adapters/arangodb/version-store');
const { createIngestStore } = require('../../src/adapters/arangodb/ingest-store');
const { createProducerDocumentsStore } = require('../../src/adapters/arangodb/producer-documents-store');
const { createRepositoryStore } = require('../../src/adapters/arangodb/repository-store');
const { createGraphLifecycleStore } = require('../../src/adapters/arangodb/graph-lifecycle-store');

/** Every captured query must bind every value placeholder its text declares. */
function expectCovered(issued) {
  for (const q of issued) {
    expect(unboundValuePlaceholders(q.text, q.bindVars)).toEqual([]);
  }
}

describe('adapters/arangodb backing-file-store', () => {
  function make() {
    const db = createMockDb();
    const { issued } = captureQueries(db);
    const store = createBackingFileStore({ getDb: async () => db });
    return { db, issued, store };
  }

  test('every query op is fully bind-covered', async () => {
    const { issued, store } = make();
    await store.listFilesByRepoId('r1');
    await store.listFilesByOkfRepoId('r1');
    await store.fetchRepoDoc('r1'); // a document() read, not AQL
    await store.findFileById('f1');
    await store.otherLiveRepo('r1', 'f1');
    await store.clearOkfRepoStamp('r1', 'f1');
    expect(issued).toHaveLength(5);
    expectCovered(issued);
  });
});

describe('adapters/arangodb version-store', () => {
  function make() {
    const db = createMockDb();
    const { issued } = captureQueries(db);
    const store = createVersionStore({ getDb: async () => db });
    return { db, issued, store };
  }

  test('every query op is fully bind-covered', async () => {
    const { db, issued, store } = make();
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
  });
});

describe('adapters/arangodb ingest-store', () => {
  function make() {
    const db = createMockDb();
    const { issued } = captureQueries(db);
    // the production `aql` template: interpolated values become bind vars
    const store = createIngestStore({ getDb: async () => db, aql });
    return { db, issued, store };
  }

  test('every query op is fully bind-covered', async () => {
    const { db, issued, store } = make();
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
    // truncateGraphCollections is a handle op, not AQL: pin the collections it reached
    for (const suffix of ['_SOURCE', '_ENTITY', '_HAS_SOURCE', '_LINKS_TO']) {
      expect(db.collection).toHaveBeenCalledWith(`g1${suffix}`);
    }
    expect(issued).toHaveLength(14);
    expectCovered(issued);
  });
});

describe('adapters/arangodb producer-documents-store', () => {
  function make() {
    const db = createMockDb();
    const { issued } = captureQueries(db);
    const store = createProducerDocumentsStore({ getDb: async () => db });
    return { db, issued, store };
  }

  test('every query op is fully bind-covered', async () => {
    const { db, issued, store } = make();
    await store.patchConversionReturningOld('r1', { a: 1 }, 'now');
    await store.patchConversion('r1', { a: 1 }, 'now');
    await store.fetchRepoDoc('r1'); // document() read → null
    await store.repoDocExists('r1', db);
    await store.upsertSourceDocuments('r1', ['f1'], [{ file_id: 'f1' }], 'now');
    await store.fetchDuplicateContentRow('r1', ['h1'], db);
    expect(issued).toHaveLength(4);
    expectCovered(issued);
  });
});

describe('adapters/arangodb repository-store', () => {
  function make() {
    const db = createMockDb();
    const { issued } = captureQueries(db);
    const store = createRepositoryStore({ getDb: async () => db });
    return { db, issued, store };
  }

  test('every query op is fully bind-covered', async () => {
    const { issued, store } = make();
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
  });
});

describe('adapters/arangodb graph-lifecycle-store', () => {
  function make() {
    const db = createMockDb();
    const { issued } = captureQueries(db);
    const store = createGraphLifecycleStore({ getDb: async () => db });
    return { db, issued, store };
  }

  test('every query op is fully bind-covered', async () => {
    const { db, issued, store } = make();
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
  });
});
