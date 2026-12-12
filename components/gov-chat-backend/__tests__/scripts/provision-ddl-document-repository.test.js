'use strict';

/**
 * The document repository's DDL entry (#2457): the files bundle lookup
 * index, with the service's exact definition. The service no longer ensures
 * it at runtime, so this file is the only declaration besides the migration
 * history.
 */

const ddl = require('../../scripts/provision/ddl/document-repository');

describe('the document-repository DDL entry', () => {
  test('creates the files bundle index under its pinned name', async () => {
    const captured = [];
    const db = {
      collection: (name) => ({
        ensureIndex: async (def) => captured.push({ name, def })
      })
    };
    await ddl.up(db);
    expect(captured).toEqual([
      {
        name: 'files',
        def: {
          type: 'persistent',
          fields: ['repo_id', 'bundle_version'],
          name: 'idx_files_repo_id_bundle_version',
          sparse: false
        }
      }
    ]);
  });
});
