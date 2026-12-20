'use strict';

// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
//
// The ArangoDB frontmatter-store adapter (MR 4n of the hexagonal carry-
// over, #2711) — the queries moved VERBATIM from
// services/frontmatter-service.js. `getDb` is INJECTED per op (the
// 13-slice convention — no memoized connection); every op answers a
// plain value and THROWS on a real fault — the domain owns the failure
// vocabulary (FrontmatterError).

const { assertPort } = require('../../domain/port-check');
const { ELIGIBLE_ROW } = require('../../domain/eligible-row');

function createFrontmatterStore({ getDb }) {
  async function listCollectionNames() {
    return (await getDb()).listCollections();
  }

  async function createCollection(name) {
    return (await getDb()).createCollection(name);
  }

  async function collectionIndexes(name) {
    return (await getDb()).collection(name).indexes();
  }

  async function ensureIndex(name, indexDef) {
    return (await getDb()).collection(name).ensureIndex(indexDef);
  }

  async function getRepoById(repoId) {
    const db = await getDb();
    const q = await db.query(`FOR r IN okf_repositories FILTER r._key == @rid LIMIT 1 RETURN r`, { rid: repoId });
    return q.all();
  }

  async function sampleConceptsByLabel(repoId, perLabel) {
    const db = await getDb();
    const cq = await db.query(
      `FOR m IN okf_concepts_meta FILTER ${ELIGIBLE_ROW}
       LET primary = (LENGTH(m.labels) > 0 && m.labels[0] != null) ? m.labels[0] : "(unlabeled)"
       COLLECT label = primary INTO rows = m
       LET s = (
         FOR r2 IN rows SORT r2._key LIMIT @perLabel
         RETURN { concept_id: r2.concept_id, title: r2.title, type: r2.type,
                  tags: r2.tags, labels: r2.labels, summary: r2.summary }
       )
       RETURN { label: label, total: LENGTH(rows), sample: s }`,
      { r: repoId, perLabel }
    );
    return cq.all();
  }

  async function sampleConceptBodies(repoId, n) {
    const db = await getDb();
    const cq = await db.query(
      `FOR m IN okf_concepts_meta FILTER ${ELIGIBLE_ROW} AND m.body != null AND LENGTH(m.body) > 0
       LET cut = LENGTH(m.body) > 1500
       SORT cut ASC, MD5(m.concept_id) LIMIT @n
       RETURN { body: LEFT(m.body, 1500), truncated: cut,
                title: m.title, tags: m.tags, labels: m.labels, summary: m.summary }`,
      { r: repoId, n }
    );
    return cq.all();
  }

  async function updateRepoField(repoId, field, value) {
    const db = await getDb();
    return db.collection('okf_repositories').update(repoId, { [field]: value });
  }

  async function readRepoFrontmatter(repoId) {
    const db = await getDb();
    const q = await db.query('FOR r IN okf_repositories FILTER r._key == @rid RETURN r.frontmatter', { rid: repoId });
    return q.all();
  }

  async function queryRetiredFrontmatterRows(repoId, collection) {
    const db = await getDb();
    const q = await db.query(`FOR d IN ${collection} FILTER d.repo_id == @rid RETURN d`, { rid: repoId });
    return q.all();
  }

  const port = {
    listCollectionNames,
    createCollection,
    collectionIndexes,
    ensureIndex,
    getRepoById,
    sampleConceptsByLabel,
    sampleConceptBodies,
    updateRepoField,
    readRepoFrontmatter,
    queryRetiredFrontmatterRows
  };
  assertPort(port, 'frontmatter-store', [
    'listCollectionNames',
    'createCollection',
    'collectionIndexes',
    'ensureIndex',
    'getRepoById',
    'sampleConceptsByLabel',
    'sampleConceptBodies',
    'updateRepoField',
    'readRepoFrontmatter',
    'queryRetiredFrontmatterRows'
  ]);
  return port;
}

module.exports = { createFrontmatterStore };
