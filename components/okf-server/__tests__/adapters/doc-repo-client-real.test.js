'use strict';
// The doc-repo client against a REAL HTTP server through a REAL axios -
// the URL composition and encoding, the timeout option, the field fallbacks
// and the presence verdicts (404 missing, everything else transient).
const http = require('node:http');
const axios = require('axios');
const { createDocRepoClient } = require('../../src/adapters/doc-repo/client');

jest.setTimeout(30_000);

let server;
let baseUrl;
let requested;
let responder;

beforeAll(
  () =>
    new Promise((resolve) => {
      server = http.createServer((req, res) => {
        requested.push(req.url);
        const { status, body, delayMs = 0 } = responder(req.url);
        setTimeout(() => {
          res.writeHead(status, { 'Content-Type': 'application/json' });
          res.end(body === undefined ? '' : JSON.stringify(body));
        }, delayMs);
      });
      server.listen(0, '127.0.0.1', () => {
        baseUrl = `http://127.0.0.1:${server.address().port}`;
        resolve();
      });
    })
);
afterAll(() => new Promise((resolve) => server.close(resolve)));

beforeEach(() => {
  requested = [];
  responder = () => ({ status: 200, body: { file_id: 'f1', file_name: 'n.pdf', size: 10, uploaded_date: 'u' } });
});

const makeClient = () =>
  createDocRepoClient({
    authedAxios: axios,
    config: { documentRepository: { url: baseUrl } }
  });

test('fetchDocMeta composes and encodes the URL, then maps the fields', async () => {
  const client = makeClient();
  const meta = await client.fetchDocMeta('a/b c');
  expect(requested).toEqual(['/api/files/a%2Fb%20c']);
  // the raw unwrapped file object - the coercion belongs to docRepoFileFields
  expect(meta).toEqual({ file_id: 'f1', file_name: 'n.pdf', size: 10, uploaded_date: 'u' });
});

test('every shipped response envelope unwraps to the same file', async () => {
  const file = { file_id: 'f3', file_name: 'x.pdf' };
  for (const body of [{ file }, { data: { file } }, { data: file }, file]) {
    responder = () => ({ status: 200, body });
    await expect(makeClient().fetchDocMeta('f3')).resolves.toEqual(file);
  }
});

test('the timeout option is applied by the real transport', async () => {
  responder = () => ({ status: 200, body: {}, delayMs: 300 });
  await expect(makeClient().fetchDocMeta('slow', 50)).rejects.toMatchObject({ code: 'ECONNABORTED' });
});

test('fetchDocMetaStatus: 200 present, 404 missing, 403 and 5xx transient', async () => {
  const client = makeClient();
  await expect(client.fetchDocMetaStatus('ok')).resolves.toBe('present');
  responder = () => ({ status: 404 });
  await expect(client.fetchDocMetaStatus('gone')).resolves.toBe('missing');
  responder = () => ({ status: 403 });
  await expect(client.fetchDocMetaStatus('gated')).resolves.toBe('transient');
  responder = () => ({ status: 500 });
  await expect(client.fetchDocMetaStatus('outage')).resolves.toBe('transient');
});
