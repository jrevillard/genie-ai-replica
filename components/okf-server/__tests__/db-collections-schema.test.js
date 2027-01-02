// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// #2457 - the OKF schema lives in the migrate tier now: okf-server only
// DEMANDS it. The migration's definitions are a transcription (the
// migrations image ships only the backend's scripts, so it cannot require
// these constants); this suite is the drift guard between the two.

const path = require('path');
const { COLLECTIONS, EXTRA_COLLECTIONS, INDEXES, EXTERNAL_INDEXES } = require('../src/host/db/collections');
const ddl = require(path.join(__dirname, '../../gov-chat-backend/scripts/provision/ddl/okf-server'));

describe('the migrate tier carries the OKF schema okf-server demands', () => {
  test('every demanded control-plane collection is provisioned', () => {
    for (const name of COLLECTIONS) expect(ddl.COLLECTIONS).toContain(name);
  });

  test('every extra collection is provisioned too', () => {
    // Demanded at boot since #2457: a rename on one side only would pass
    // every other test and exit 1 on a real deployment's boot.
    for (const name of EXTRA_COLLECTIONS) expect(ddl.EXTRA_COLLECTIONS).toContain(name);
    for (const name of ddl.EXTRA_COLLECTIONS) expect(EXTRA_COLLECTIONS).toContain(name);
  });

  test('the control-plane indexes are transcribed exactly', () => {
    for (const [name, indexes] of Object.entries(INDEXES)) {
      expect({ name, indexes: ddl.INDEXES[name] }).toEqual({ name, indexes });
    }
  });

  test('the fair-claim lost-ack adopt probe is index-backed (#3392)', () => {
    // The probe filters `worker_claimed_by.nonce == <uuid>` — an un-indexed
    // subattribute full-scans okf_concepts_meta INSIDE the serialized claim
    // gate, stalling every lane for the scan duration. The declared index
    // must exist (removal from both schema sides would otherwise pass the
    // transcription guard silently) and must be sparse: the claim is
    // transient, so most rows carry worker_claimed_by == null and a
    // non-sparse index would spend its entries on null keys.
    const nonceIdx = INDEXES.okf_concepts_meta.find((i) => i.fields.includes('worker_claimed_by.nonce'));
    expect(nonceIdx).toBeDefined();
    expect(nonceIdx.type).toBe('persistent');
    expect(nonceIdx.sparse).toBe(true);
  });

  test('the TTL index declares the shape ArangoDB reports (sparse, non-unique)', () => {
    // ArangoDB normalizes EVERY TTL index as sparse: true, unique: false
    // (IndexFactory::enhanceJsonIndexTtl). assertSchema compares the whole
    // definition, so a declaration missing `sparse` refuses the boot of a
    // correctly provisioned deployment.
    const ttl = INDEXES.okf_async_jobs.find((i) => i.type === 'ttl');
    expect({ type: ttl.type, fields: ttl.fields, unique: !!ttl.unique, sparse: !!ttl.sparse }).toEqual({
      type: 'ttl',
      fields: ['expires_at'],
      unique: false,
      sparse: true
    });
  });

  test('the external files indexes are transcribed exactly', () => {
    expect(ddl.EXTERNAL_INDEXES).toEqual(EXTERNAL_INDEXES);
  });

  test('the legacy-stamp one-shot derives its retention from the service constant (#2898)', () => {
    // The migrations image cannot require okf-server's own modules, so the
    // DDL carries its own copy of the job-doc retention — drift-guarded
    // here like the collections and indexes above.
    expect(ddl.JOB_DOC_TTL_SECONDS).toBe(require('../src/host/jobs/job-registry').JOB_DOC_TTL_SECONDS);
    expect(ddl.JOB_DOC_TTL_SECONDS).toBe(7 * 24 * 60 * 60);
  });
});
