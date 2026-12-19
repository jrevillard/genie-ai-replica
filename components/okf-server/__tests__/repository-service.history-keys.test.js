// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// The frontmatter history KEY contract: saved_at identifies a history entry
// (the Lab's revert panel keys the revert on it, and revertFrontmatter
// resolves entries with entries.find(e.saved_at === saved_at) — first match
// wins on a NEWEST-FIRST list). Two saves that land within the same
// millisecond used to mint the SAME saved_at, and a revert keyed on the
// ambiguous value hit the WRONG (newer) entry. This suite pins the fix: the
// append bumps the key past the newest entry on a collision.
//
// Drives the FACTORY directly (createRepositoryService) — the wiring shim
// has no clock injection point, and the collision needs a clock that stands
// still. Dep set copied from the shim's build; siblings run real against the
// mocked db exactly like repository-service.test.js.

jest.mock('../shared-lib/db-connection-service', () => {
  const mockDb = require('./mocks/arango-mock').createMockDb();
  return { getConnection: jest.fn(() => Promise.resolve(mockDb)), __mockDb: mockDb };
});
jest.mock('../shared-lib/logger', () => ({
  logger: { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() }
}));
jest.mock('../shared-lib/tracing', () => ({
  withSpan: jest.fn(async (name, fn) => fn({ setAttribute: jest.fn() }))
}));
jest.mock('../shared-lib/metrics', () => ({
  getMeter: () => ({ createCounter: () => ({ add: jest.fn() }) })
}));
// the update path rebuilds the routing head from the frontmatter it wrote —
// stub the TEI seam (the same reason repository-service.test.js does).
jest.mock('../services/frontmatter-service', () => ({
  buildVectorizedHead: jest.fn(() => Promise.resolve({ dim: 1024, per_field: {}, computed_at: 'now' }))
}));

const dbService = require('../shared-lib/db-connection-service');
const db = dbService.__mockDb;
const { createRepositoryService } = require('../src/domain/repository/service');
const { createRepositoryStore } = require('../src/adapters/arangodb/repository-store');
const auditService = require('../services/audit-service');
const conformanceService = require('../services/conformance-service');
const piiService = require('../services/pii-service');
const { retractRepoGraph } = require('../services/graph-retract-service');
const backingFileService = require('../services/backing-file-service');
const graphLifecycleService = require('../services/graph-lifecycle-service');
<<<<<<< HEAD
const availabilityService = require('../services/ragas-availability-service');
const conceptMetaService = require('../services/concept-meta-service');
const frontmatterService = require('../services/frontmatter-service');
const { intentName } = require('../services/slug');
=======
const availabilityService = require('../src/domain/ragas/availability-service');
const conceptMetaService = require('../services/concept-meta-service');
const frontmatterService = require('../services/frontmatter-service');
const { intentName } = require('../src/domain/repository/slug');
>>>>>>> origin/main
const { v4: uuidv4 } = require('uuid');
const nodeCrypto = require('node:crypto');

const ACTOR = { sub: 'steward-1', name: 'Steward', source_ip: '127.0.0.1' };
const FIXED = new Date('2026-12-14T12:00:00.000Z');

<<<<<<< HEAD
function makeService() {
  return createRepositoryService({
    store: createRepositoryStore(),
=======
function makeService(graceHours) {
  return createRepositoryService({
    ...(graceHours ? { deleteGraceHours: graceHours } : {}),
    store: createRepositoryStore({
      ensureTreeIndex: (d, collection, fields) => conceptMetaService.ensureTreeIndex(d, collection, fields)
    }),
>>>>>>> origin/main
    logger: require('../shared-lib/logger').logger,
    withSpan: require('../shared-lib/tracing').withSpan,
    meter: require('../shared-lib/metrics').getMeter(),
    audit: auditService,
    conformance: conformanceService,
    pii: piiService,
    graphRetract: { retractRepoGraph },
    backingFiles: backingFileService,
    graphLifecycle: graphLifecycleService,
    availability: availabilityService,
    conceptMeta: conceptMetaService,
    frontmatter: frontmatterService,
    intentName,
    uuidv4,
    mintId: () => nodeCrypto.randomUUID(),
    clock: () => FIXED // the clock STANDS STILL — every save lands in the same millisecond
  });
}

describe('frontmatter history keys (saved_at uniqueness)', () => {
  beforeEach(() => db._reset());

  test('two saves within one millisecond mint DISTINCT saved_at keys', async () => {
    const svc = makeService();
    const repo = await svc.create(
      { name: 'Social Policy', domain: 'social', acl: { required_scopes: ['okf:t:social:admin'] } },
      ACTOR
    );
    await svc.update(
      repo.repo_id,
      { frontmatter: { topic: ['screening'], scope: 'health', forbidden: [], summary: 'v1' } },
      ACTOR
    );
    await svc.update(
      repo.repo_id,
      { frontmatter: { topic: ['screening', 'cancer'], scope: 'health', forbidden: [], summary: 'v2' } },
      ACTOR
    );
    const stored = db._stores.okf_repositories[repo.repo_id];
    const hist = stored.frontmatter_history;
    expect(hist).toHaveLength(2);
    // THE contract: the key is unique per entry — a revert keyed on either
    // value must resolve exactly the entry it names.
    expect(hist[0].saved_at).not.toBe(hist[1].saved_at);
  });

  test('a revert keyed on the OLDER of two same-millisecond entries restores THAT shape', async () => {
    const svc = makeService();
    const repo = await svc.create(
      { name: 'Social Policy', domain: 'social', acl: { required_scopes: ['okf:t:social:admin'] } },
      ACTOR
    );
    await svc.update(
      repo.repo_id,
      { frontmatter: { topic: ['screening'], scope: 'health', forbidden: [], summary: 'v1' } },
      ACTOR
    );
    await svc.update(
      repo.repo_id,
      { frontmatter: { topic: ['screening', 'cancer'], scope: 'health', forbidden: [], summary: 'v2' } },
      ACTOR
    );
    const history = await svc.frontmatterHistory(repo.repo_id);
    const older = history.entries.find((e) => JSON.stringify(e.shape.topic) === JSON.stringify(['screening']));
    expect(older).toBeTruthy();
    await svc.revertFrontmatter(repo.repo_id, older.saved_at, ACTOR);
    const stored = db._stores.okf_repositories[repo.repo_id];
    // the revert restores the SCREENING shape (not the newer cancer one the
    // ambiguous key used to resolve to)
    expect(stored.frontmatter.topic).toEqual(['screening']);
  });
});
<<<<<<< HEAD
=======
describe('the delete grace window', () => {
  beforeEach(() => db._reset());

  test('the injected deleteGraceHours is honoured (not just the 168h default)', async () => {
    const svc = makeService('2');
    const repo = await svc.create({ name: 'Grace', domain: 'g', acl: { required_scopes: ['okf:t:g:admin'] } }, ACTOR);
    const res = await svc.remove(repo.repo_id, ACTOR);
    expect(Date.parse(res.delete_after) - Date.parse(res.deleted_at)).toBe(2 * 3600 * 1000);
  });
});
>>>>>>> origin/main
