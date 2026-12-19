'use strict';
// The doc-repo producer-source adapter: the three HTTP legs. The download cap
// is enforced on ACCUMULATION (content-length is often absent), and the
// ingestion-log mirror is non-fatal by design.
const { EventEmitter } = require('events');
const { createProducerSource } = require('../../src/adapters/doc-repo/producer-source');

const CONFIG = { documentRepository: { url: 'https://dr.internal' } };
const logger = { warn: jest.fn(), info: jest.fn(), error: jest.fn() };

function fakeAxios(over = {}) {
  const calls = [];
  return {
    calls,
    patch: jest.fn(async (...a) => {
      calls.push(['patch', ...a]);
      return {};
    }),
    get: jest.fn(async (...a) => {
      calls.push(['get', ...a]);
      if (over.getError) throw over.getError;
      return { data: over.stream || streamOf(['abc']) };
    }),
    post: jest.fn(async (...a) => {
      calls.push(['post', ...a]);
      if (over.postError) throw over.postError;
      return {};
    })
  };
}

function streamOf(chunks, { endAfter = true } = {}) {
  const s = new EventEmitter();
  setImmediate(async () => {
    for (const c of chunks) s.emit('data', Buffer.from(c));
    if (endAfter) s.emit('end');
  });
  s.destroy = () => {};
  return s;
}

test('patchFileMeta encodes the id and sends the body with a 10s timeout', async () => {
  const ax = fakeAxios();
  const src = createProducerSource({ authedAxios: ax, config: CONFIG, logger });
  await src.patchFileMeta('f/1', { okf_repo_id: 'r1' });
  expect(ax.patch).toHaveBeenCalledWith(
    'https://dr.internal/api/files/f%2F1',
    { okf_repo_id: 'r1' },
    { timeout: 10000 }
  );
});

test('downloadBuffer accumulates the stream into one Buffer', async () => {
  const ax = fakeAxios({ stream: streamOf(['ab', 'cd']) });
  const src = createProducerSource({ authedAxios: ax, config: CONFIG, logger });
  await expect(src.downloadBuffer('f1', 1000)).resolves.toEqual(Buffer.from('abcd'));
  expect(ax.get).toHaveBeenCalledWith('https://dr.internal/api/files/f1/download', {
    responseType: 'stream',
    timeout: 120000,
    maxContentLength: Infinity,
    maxBodyLength: Infinity
  });
});

test('downloadBuffer enforces the cap on ACCUMULATED bytes, never on content-length', async () => {
  const ax = fakeAxios({ stream: streamOf(['aaaa', 'bbbb', 'cccc'], { endAfter: false }) });
  const src = createProducerSource({ authedAxios: ax, config: CONFIG, logger });
  await expect(src.downloadBuffer('f1', 9)).rejects.toMatchObject({
    code: 'DOC_SOURCE_TOO_LARGE',
    message: expect.stringContaining('Raise OKF_MAX_CRAWL_SOURCE_MB')
  });
});

test('a stream error rejects the download', async () => {
  const stream = new EventEmitter();
  stream.destroy = () => {};
  setImmediate(() => stream.emit('error', new Error('socket hang up')));
  const ax = fakeAxios({ stream });
  const src = createProducerSource({ authedAxios: ax, config: CONFIG, logger });
  await expect(src.downloadBuffer('f1', 1000)).rejects.toThrow('socket hang up');
});

test('a failed ingestion-log mirror is non-fatal and names the status and body', async () => {
  const postError = Object.assign(new Error('request failed'), {
    response: { status: 503, data: { detail: 'maintenance' } }
  });
  const ax = fakeAxios({ postError });
  const src = createProducerSource({ authedAxios: ax, config: CONFIG, logger });
  await expect(src.mirrorIngestionLog('f1', 'a warning')).resolves.toBeUndefined();
  const msg = logger.warn.mock.calls[0][0];
  expect(msg).toContain('[f1]');
  expect(msg).toContain('status=503');
  expect(msg).toContain('maintenance');
});
