'use strict';
// The crawl-conversion store: the MERGE patch (never a replace), the
// TERMINAL-based boot sweep (enumerate terminal, never active - the
// 2026-10-12 lesson), the source stamp and the repo read.
const { createCrawlConversionStore } = require('../../src/adapters/arangodb/crawl-conversion-store');

const REPO = 'repo-1';

function fakeDb() {
  const calls = [];
  return {
    calls,
    collection: () => ({
      document: async (id) => {
        if (id === 'missing') throw { errorNum: 1202, message: 'document not found' };
        return { _key: id };
      }
    }),
    async query(aql, binds) {
      calls.push({ aql: String(aql), binds: binds || {} });
      return { all: async () => [] };
    }
  };
}

test('patchConversionRecord MERGES into the existing conversion (never replaces it)', async () => {
  const db = fakeDb();
  const store = createCrawlConversionStore({ getDb: async () => db });
  await store.patchConversionRecord(REPO, { status: 'running' });
  const [{ aql, binds }] = db.calls;
  expect(aql).toContain('MERGE(IS_NULL(doc.conversion) ? {} : doc.conversion, @patch)');
  expect(aql).not.toMatch(/conversion:\s*@patch/);
  expect(binds).toEqual({ repo_id: REPO, patch: { status: 'running' } });
});

test('stampSourceRow binds every stamped field and touches updated_at', async () => {
  const db = fakeDb();
  const store = createCrawlConversionStore({ getDb: async () => db });
  const fields = {
    kind: 'crawl',
    file_id: 'f1',
    file_name: 'n.html',
    size_bytes: 10,
    file_type: 'text/html',
    uploaded_date: 'u',
    url: 'https://x',
    crawl_job_id: 'j1',
    generated_at: 'g'
  };
  // a caller field can never redirect the DOCUMENT lookup: the argument wins
  await store.stampSourceRow(REPO, { ...fields, repo_id: 'someone-else' });
  const [{ aql, binds }] = db.calls;
  // kind is the adapter's literal, never a bind: an unused bind is a server
  // error and the domain's stamp is fail-soft
  const { kind, ...read } = fields;
  expect(kind).toBe('crawl');
  expect(binds).toEqual({ ...read, repo_id: REPO });
  expect(binds.kind).toBeUndefined();
  expect(aql).toContain('@repo_id');
  // kind is the adapter's literal ('crawl'), every other stamped field is a bind
  expect(aql).toContain("kind: 'crawl'");
  for (const k of Object.keys(fields).filter((k) => k !== 'kind')) expect(aql).toContain(`@${k}`);
  expect(aql).toContain('updated_at: @generated_at');
});

test('sweepInterrupted excludes the TERMINAL states it is given (never a list of active ones)', async () => {
  const db = fakeDb();
  const store = createCrawlConversionStore({ getDb: async () => db });
  await store.sweepInterrupted(['done', 'failed']);
  const [{ aql, binds }] = db.calls;
  expect(binds).toEqual({ terminal: ['done', 'failed'] });
  expect(aql).toContain('r.conversion.status NOT IN @terminal');
  expect(aql).toContain("status: 'failed'");
  expect(aql).toContain("code: 'CONVERSION_FAILED'");
});
