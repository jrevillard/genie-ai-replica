'use strict';

// #2615: the duplicate-name answer has ONE home (components/shared/lib), and
// the schema creator's collection and view branches read it.
//
// Three things are proved here, and none was provable before:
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
//
//   3. The loader's two failure paths: the checkout spelling is the
//      fallback when the image spelling is missing, and when BOTH are
//      missing the error that surfaces is the FIRST one raised — the
//      loader's own comment states the order (the image spelling first,
//      so a broken image hears the `shared-lib` path that actually failed;
//      the checkout path never existed in the container). The ORDER itself
//      is a documented preference, not a contract: both spellings resolve
//      the same module, so swapping them changes only which path the
//      double-failure error names.
//
// The graph, analyzer and AQL-function branches still classify inline: they
// are other ArangoDB numbers on other objects, tracked in #2652.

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

// The loader's two spellings resolve to the SAME module file, so one mock
// serves both: the first call is the image spelling, the second the checkout
// spelling (the loader tries the image first, then falls back). The counter
// relies on two jest behaviours: a factory that throws caches nothing, so
// the next require calls the factory again; and both spellings collapse to
// one registry entry.
function moduleNotFound(message) {
  const error = new Error(message);
  error.code = 'MODULE_NOT_FOUND';
  return error;
}

function mockSharedRule(firstError, secondError) {
  let calls = 0;
  jest.doMock('../../shared-lib/arango-duplicate-name', () => {
    calls += 1;
    if (calls === 1) throw firstError;
    if (secondError) throw secondError;
    return { isArangoDuplicateName: () => true };
  });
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

  it('falls back to the checkout spelling when the image spelling is missing', () => {
    jest.isolateModules(() => {
      mockSharedRule(moduleNotFound("Cannot find module '../../shared-lib/arango-duplicate-name'"));

      const Creator = require('../../scripts/new-schema-scripts/arango-schema-creator');
      expect(typeof Creator).toBe('function');
    });
  });

  it('reports the FIRST spelling when both are missing', () => {
    jest.isolateModules(() => {
      mockSharedRule(
        moduleNotFound("Cannot find module '../../shared-lib/arango-duplicate-name'"),
        moduleNotFound("Cannot find module '../../../shared/lib/arango-duplicate-name'")
      );

      expect(() => require('../../scripts/new-schema-scripts/arango-schema-creator')).toThrow(
        "Cannot find module '../../shared-lib/arango-duplicate-name'"
      );
    });
  });

  it("reports the fallback's own failure when the module itself is broken", () => {
    jest.isolateModules(() => {
      mockSharedRule(
        moduleNotFound("Cannot find module '../../shared-lib/arango-duplicate-name'"),
        new SyntaxError('Unexpected identifier')
      );

      expect(() => require('../../scripts/new-schema-scripts/arango-schema-creator')).toThrow(SyntaxError);
    });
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
