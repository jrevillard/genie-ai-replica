'use strict';

// #2615: the duplicate-name answer has ONE home (components/shared/lib), and
// the schema creator's collection and view branches read it.
//
// What is proved here:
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
//      that row resolves.
//
//   3. The loader's failure paths — in a REAL node process, in a fixture
//      tree (see the note on the second block below).
//
// #2652: the graph branch joins the shared rule (a graph whose name is taken
// answers errorNum 1925 — ERROR_GRAPH_DUPLICATE — a different ArangoDB
// number than the objects' own 1207). The analyzer and AQL-function branches
// had NO duplicate arm to fix: the server re-creates both idempotently
// (measured on the 3.12 handler source — an identical POST /_api/analyzer or
// /_api/aqlfunction body answers HTTP 200, not a duplicate error), so those
// dead arms are removed and any analyzer/function fault stays an honest
// "Error creating …" log line.

const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ArangoSchemaCreator = require('../../scripts/new-schema-scripts/arango-schema-creator');

const SCRIPT = path.resolve(__dirname, '../../scripts/new-schema-scripts/arango-schema-creator.js');

// The measured ArangoDB shape: the body carries the HTTP status in `code`
// and the ArangoDB error number in `errorNum`.
function arangoError(errorNum, code, message) {
  const error = new Error(message);
  error.errorNum = errorNum;
  error.code = code;
  return error;
}

const duplicateNameError = () => arangoError(1207, 409, 'duplicate name');
const graphDuplicateError = () => arangoError(1925, 409, 'graph name already taken');
const collectionAbsentError = () => arangoError(1203, 404, 'collection or view not found');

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

  it('reads a graph name already taken as "already exists" (errorNum 1925, not the HTTP status)', async () => {
    const creator = creatorWith({
      graph: () => ({
        create: async () => {
          throw graphDuplicateError();
        }
      })
    });

    await creator.createGraphs([{ name: 'knows_graph', edgeDefinitions: [] }]);

    expect(log.mock.calls.flat().join('\n')).toContain('Graph already exists: knows_graph');
    expect(errorLog.mock.calls.flat().join('\n')).not.toContain('Error creating graph');
  });

  it('reports a conflicting analyzer redefinition as a fault — the server has no duplicate-analyzer answer', async () => {
    // Measured on the 3.12 server source: an identical POST /_api/analyzer
    // body answers HTTP 200 (the create succeeds), and a redefinition that
    // differs answers errorNum 10 (ERROR_BAD_PARAMETER, HTTP 400) — there is
    // no duplicate-analyzer error number, so the arm the dead 1650 test
    // carried has no honest replacement and any fault stays a fault.
    const creator = creatorWith({
      request: async () => {
        throw arangoError(10, 400, 'Name collision detected while registering an arangosearch analyzer');
      }
    });

    await creator.createAnalyzers([{ name: 'text_en_coll', type: 'text', properties: {}, features: [] }]);

    expect(errorLog.mock.calls.flat().join('\n')).toContain('Error creating analyzer');
    expect(log.mock.calls.flat().join('\n')).not.toContain('Analyzer already exists');
  });

  it('reports an AQL-function registration fault as a fault — the server replaces an existing function', async () => {
    // Measured on the 3.12 server source: POST /_api/aqlfunction with the
    // name of an existing function REPLACES it (HTTP 200, isNewlyCreated
    // false) — there is no duplicate-function error number, so the arm the
    // dead 1582 test carried has no honest replacement either.
    const creator = creatorWith({
      request: async () => {
        throw arangoError(10, 400, 'invalid function code');
      }
    });

    await creator.createFunctions([{ name: 'MY::FN', code: 'RETURN 1', isDeterministic: true }]);

    expect(errorLog.mock.calls.flat().join('\n')).toContain('Error creating function');
    expect(log.mock.calls.flat().join('\n')).not.toContain('Function already exists');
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

// The loader resolves the shared rule through TWO spellings: the image's
// `../../shared-lib/…` and the checkout's `../../../shared/lib/…`. At runtime
// they are DIFFERENT files (components/CLAUDE.md), while Jest's mapper
// collapses them onto ONE — and jest caches a MODULE_NOT_FOUND per resolved
// path, so under Jest the fallback require re-throws the FIRST error and the
// two failure modes cannot be told apart. Only a real process can show which
// path is named, so the loader is exercised in a fixture tree: the script is
// copied in (the copy is the CURRENT source), the two spellings get their
// own module files, and `arangojs` — the script's only external require —
// gets a stub.
describe('the loader — in a real node process', () => {
  const roots = [];

  afterEach(() => {
    while (roots.length) {
      fs.rmSync(roots.pop(), { recursive: true, force: true });
    }
  });

  // The four module shapes the loader has to tell apart: the rule, a module
  // broken by its own missing dependency, a module that does not export the
  // rule, and no module at all.
  const MODULE_KINDS = {
    ok: 'module.exports = { isArangoDuplicateName: () => true };\n',
    broken: "require('./missing-dep');\nmodule.exports = { isArangoDuplicateName: () => true };\n",
    wrong: 'module.exports = { duplicateName: () => true };\n'
  };

  function writeModule(file, kind) {
    if (kind === 'absent') return;
    if (!Object.prototype.hasOwnProperty.call(MODULE_KINDS, kind)) {
      throw new Error(`unknown module kind: ${kind}`);
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, MODULE_KINDS[kind]);
  }

  function runLoader({ image, checkout }) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'schema-creator-loader-'));
    roots.push(root);

    const scriptDir = path.join(root, 'app/scripts/new-schema-scripts');
    fs.mkdirSync(scriptDir, { recursive: true });
    fs.copyFileSync(SCRIPT, path.join(scriptDir, 'arango-schema-creator.js'));

    const stub = path.join(root, 'app/node_modules/arangojs');
    fs.mkdirSync(stub, { recursive: true });
    fs.writeFileSync(path.join(stub, 'package.json'), '{"name":"arangojs","main":"index.js"}');
    fs.writeFileSync(path.join(stub, 'index.js'), 'class Database {}\nmodule.exports = { Database };\n');

    writeModule(path.join(root, 'app/shared-lib/arango-duplicate-name.js'), image);
    writeModule(path.join(root, 'shared/lib/arango-duplicate-name.js'), checkout);

    try {
      execFileSync(
        process.execPath,
        ['-e', `require(${JSON.stringify(path.join(scriptDir, 'arango-schema-creator.js'))})`],
        {
          stdio: 'pipe'
        }
      );
      return { loaded: true, stderr: '' };
    } catch (err) {
      return { loaded: false, stderr: String(err.stderr || '') };
    }
  }

  it('loads when the image spelling is present', () => {
    expect(runLoader({ image: 'ok', checkout: 'ok' }).loaded).toBe(true);
  });

  it('falls back to the checkout spelling when the image spelling is missing', () => {
    expect(runLoader({ image: 'absent', checkout: 'ok' }).loaded).toBe(true);
  });

  it('names the FIRST spelling when both are missing', () => {
    const out = runLoader({ image: 'absent', checkout: 'absent' });
    expect(out.loaded).toBe(false);
    expect(out.stderr).toContain("Cannot find module '../../shared-lib/arango-duplicate-name'");
    // and NOT the checkout one — the first spelling is the one reported
    expect(out.stderr).not.toContain("'../../../shared/lib/");
  });

  // The remaining failure shapes: the loader must name the REAL cause — the
  // module's own missing dependency, or the missing export — not the file
  // that was absent. The image-broken rows also cover the case where the
  // checkout copy WOULD load: falling back would hide the image's cause.
  const FAILURES = [
    {
      name: "names the checkout module's own missing dependency, not the missing file",
      image: 'absent',
      checkout: 'broken',
      stderrContains: "Cannot find module './missing-dep'"
    },
    {
      name: "names the image module's own missing dependency, not the missing file",
      image: 'broken',
      checkout: 'absent',
      stderrContains: "Cannot find module './missing-dep'"
    },
    {
      name: "names the image module's own missing dependency even when the checkout copy would load",
      image: 'broken',
      checkout: 'ok',
      stderrContains: "Cannot find module './missing-dep'"
    },
    {
      name: 'names the missing export when the module loads but does not export the rule',
      image: 'wrong',
      checkout: 'ok',
      stderrContains: 'the shared duplicate-name rule does not export isArangoDuplicateName'
    },
    {
      name: 'names the missing export on the CHECKOUT spelling too',
      image: 'absent',
      checkout: 'wrong',
      stderrContains: 'the shared duplicate-name rule does not export isArangoDuplicateName'
    }
  ];

  it.each(FAILURES)('$name', ({ image, checkout, stderrContains }) => {
    const out = runLoader({ image, checkout });
    expect(out.loaded).toBe(false);
    expect(out.stderr).toContain(stderrContains);
  });
});
