'use strict';
// The doc-repo client against the REAL document-repository service (a running
// deployment, reached over HTTP with a real bearer token from the genie realm)
// - no stub server: the service's own answers are the contract.
// Self-skips unless DOCREPO_TEST_URL, DOCREPO_TEST_TOKEN and
// DOCREPO_TEST_FILE_ID name a running venue and one existing file.
const axios = require('axios');
const { createDocRepoClient } = require('../../src/adapters/doc-repo/client');

const URL_BASE = process.env.DOCREPO_TEST_URL;
const TOKEN = process.env.DOCREPO_TEST_TOKEN;
const FILE_ID = process.env.DOCREPO_TEST_FILE_ID;

const describeWithDocRepo = URL_BASE && TOKEN && FILE_ID ? describe : describe.skip;

jest.setTimeout(60_000);

const authedAxios = {
  get: (url, opts = {}) =>
    axios.get(url, { ...opts, headers: { Authorization: `Bearer ${TOKEN}`, ...(opts.headers || {}) } })
};

describeWithDocRepo('doc-repo client against the real document-repository', () => {
  const client = () => createDocRepoClient({ authedAxios, config: { documentRepository: { url: URL_BASE } } });

  test('fetchDocMeta reads a real file', async () => {
    const meta = await client().fetchDocMeta(FILE_ID);
    expect(meta).toMatchObject({ file_id: FILE_ID });
    expect(typeof meta.file_name === 'string' || meta.file_name === null).toBe(true);
  });

  test('fetchDocMetaStatus: a real file is present, an unknown id is the real 404', async () => {
    await expect(client().fetchDocMetaStatus(FILE_ID)).resolves.toBe('present');
    await expect(client().fetchDocMetaStatus('no-such-id-okf-it')).resolves.toBe('missing');
  });

  test('fetchDocMeta on an unknown id rejects with the real 404 response', async () => {
    // The axios error carries the request object (circular): assert on the
    // extracted status, never hand the raw error to jest's report.
    let status = null;
    try {
      await client().fetchDocMeta('no-such-id-okf-it');
    } catch (err) {
      status = err && err.response && err.response.status;
    }
    expect(status).toBe(404);
  });
});
