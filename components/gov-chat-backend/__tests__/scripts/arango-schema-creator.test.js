'use strict';

// #2615: the duplicate-name answer has ONE home (components/shared/lib), and
// the schema creator's "already exists" branches read it.
//
// Two things are proved here, and neither was provable before:
//
//   1. The VIEW branch used to test `error.code === 1207` — the HTTP-status
//      field, which never carries an ArangoDB error number. A view name
//      already taken therefore never reached "View already exists": it was
//      logged as a creation error. The rule keys on `errorNum` (1207), and
//      the branch now fires on the shape the driver really produces.
//
//   2. The script reaches the shared rule through a DEEP import
//      (`../../shared-lib/arango-duplicate-name`), whose Jest mapping is a
//      mapper row in package.json. Requiring the script under Jest proves
//      that row resolves; without it the require would fall back to the
//      checkout spelling and the image path would stay unproven here.

const ArangoSchemaCreator = require('../../scripts/new-schema-scripts/arango-schema-creator');

// The measured ArangoDB shape: the body carries the HTTP status in `code`
// and the ArangoDB error number in `errorNum`.
function duplicateNameError() {
  const error = new Error('duplicate name');
  error.errorNum = 1207;
  error.code = 409;
  return error;
}

function collectionAbsentError() {
  const error = new Error('collection or view not found');
  error.errorNum = 1203;
  error.code = 404;
  return error;
}

function creatorWith(db) {
  const creator = new ArangoSchemaCreator({
    url: 'http://127.0.0.1:8529',
    database: 'genie-ai',
    auth: { username: 'u', password: 'p' }
  });
  creator.db = db;
  return creator;
}

describe('arango-schema-creator — the duplicate-name branches', () => {
  let log;
  let errorLog;

  beforeEach(() => {
    log = jest.spyOn(console, 'log').mockImplementation(() => {});
    errorLog = jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    log.mockRestore();
    errorLog.mockRestore();
  });

  it('resolves the shared rule through the Jest mapping of the deep import', () => {
    expect(require.resolve('../../shared-lib/arango-duplicate-name')).toContain('shared/lib/arango-duplicate-name.js');
  });

  it('reads a collection name already taken as "already exists"', async () => {
    const creator = creatorWith({
      collection: () => ({
        create: async () => {
          throw duplicateNameError();
        }
      })
    });

    await creator.createCollections([
      {
        name: 'things',
        type: 'document',
        properties: { waitForSync: false, keyOptions: { type: 'traditional', allowUserKeys: true } }
      }
    ]);

    expect(log.mock.calls.flat().join('\n')).toContain('Collection already exists: things');
  });

  it('reads a view name already taken as "already exists" (the branch the dead arm disabled)', async () => {
    const creator = creatorWith({
      view: () => ({
        create: async () => {
          throw duplicateNameError();
        }
      })
    });

    await creator.createViews([{ name: 'chunks_view', properties: {}, type: 'arangosearch' }]);

    expect(log.mock.calls.flat().join('\n')).toContain('View already exists: chunks_view');
    expect(errorLog.mock.calls.flat().join('\n')).not.toContain('Error creating view');
  });

  it('still reports a fault as a fault — a missing collection is not a taken name', async () => {
    const creator = creatorWith({
      collection: () => ({
        create: async () => {
          throw collectionAbsentError();
        }
      })
    });

    await expect(
      creator.createCollections([
        {
          name: 'things',
          type: 'document',
          properties: { waitForSync: false, keyOptions: { type: 'traditional', allowUserKeys: true } }
        }
      ])
    ).rejects.toThrow('collection or view not found');
  });
});
