'use strict';

/**
 * The BFF's DDL entry (#2457): the boot indexes, with the exact
 * definitions three surfaces share (002 migration, arango-schema.json, and
 * now this file). A drift between them is silent at runtime
 * (ensureIndex-by-name keeps the first definition), so the suite pins the
 * full key set.
 */

const ddl = require('../../scripts/provision/ddl/backend');

describe('the BFF DDL entry', () => {
  test('creates exactly the pinned indexes with their pinned definitions', async () => {
    const captured = [];
    const db = {
      collection: (name) => ({
        ensureIndex: async (def) => captured.push({ name, def })
      })
    };
    await ddl.up(db);
    expect(captured.map((row) => `${row.name}:${row.def.name}`)).toEqual([
      'users:idx_users_erased_key',
      'users:idx_users_iss_sub_unique',
      'queries:idx_queries_sessionId_userId_timestamp'
    ]);
    expect(captured[0].def).toEqual({
      type: 'persistent',
      fields: ['erased_key'],
      unique: false,
      name: 'idx_users_erased_key'
    });
    expect(captured[1].def).toEqual({
      type: 'persistent',
      fields: ['iss_sub'],
      unique: true,
      sparse: true,
      name: 'idx_users_iss_sub_unique'
    });
    expect(captured[2].def).toEqual({
      type: 'persistent',
      fields: ['sessionId', 'userId', 'timestamp'],
      unique: false,
      sparse: false,
      deduplicate: false,
      name: 'idx_queries_sessionId_userId_timestamp'
    });
  });
});
