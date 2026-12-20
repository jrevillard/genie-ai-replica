'use strict';
// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// Direct suite for the doc-repo producer-source adapter (#2899). The
// import's HTTP legs: the stamped PATCH URL, the stream-to-Buffer download
// with the HARD ACCUMULATED byte cap (the content-length is often absent —
// the cap fires on accumulation and destroys the stream), and the
// non-fatal ingestion-log mirror (a failed mirror never aborts an import).
const { createProducerSource } = require('../../src/adapters/doc-repo/producer-source');
const { EventEmitter } = require('node:events');

const CONFIG = { documentRepository: { url: 'http://doc-repo:3001' } };

function streamOf() {
  const s = new EventEmitter();
  s.destroy = jest.fn(() => {
    s.destroyed = true;
  });
  return s;
}

function make() {
  const logger = { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() };
  const authedAxios = { get: jest.fn(), patch: jest.fn(), post: jest.fn() };
  const store = createProducerSource({ authedAxios, config: CONFIG, logger });
  return { logger, authedAxios, store };
}

describe('adapters/doc-repo producer-source', () => {
  test('patchFileMeta PATCHes the encoded file id with a 10s timeout', async () => {
    const { authedAxios, store } = make();
    authedAxios.patch.mockResolvedValue({});
    await store.patchFileMeta('f 1/x', { okf_repo_id: 'r1' });
    expect(authedAxios.patch).toHaveBeenCalledWith(
      'http://doc-repo:3001/api/files/f%201%2Fx',
      { okf_repo_id: 'r1' },
      {
        timeout: 10000
      }
    );
  });

  test('downloadBuffer concatenates the stream under the cap', async () => {
    const { authedAxios, store } = make();
    const chunks = ['aaaa', 'bbbb'];
    const s = streamOf();
    authedAxios.get.mockResolvedValue({ data: s });
    const p = store.downloadBuffer('f1', 1000);
    await new Promise((r) => setImmediate(r)); // the handlers attach after the GET await
    for (const c of chunks) s.emit('data', Buffer.from(c));
    s.emit('end');
    const buf = await p;
    expect(buf.toString()).toBe('aaaabbbb');
    expect(authedAxios.get).toHaveBeenCalledWith('http://doc-repo:3001/api/files/f1/download', {
      responseType: 'stream',
      timeout: 120000,
      maxContentLength: Infinity,
      maxBodyLength: Infinity
    });
  });

  test('downloadBuffer enforces the cap on ACCUMULATED bytes, never on content-length', async () => {
    const { authedAxios, store } = make();
    const s = streamOf();
    authedAxios.get.mockResolvedValue({ data: s });
    const p = store.downloadBuffer('f1', 9);
    await new Promise((r) => setImmediate(r));
    s.emit('data', Buffer.from('aaaa'));
    s.emit('data', Buffer.from('bbbb')); // 8 bytes, under cap
    s.emit('data', Buffer.from('cccc')); // 12 bytes > cap 9
    await expect(p).rejects.toMatchObject({
      code: 'DOC_SOURCE_TOO_LARGE',
      message: expect.stringContaining('OKF_MAX_CRAWL_SOURCE_MB')
    });
    expect(s.destroy).toHaveBeenCalled();
  });

  test('downloadBuffer rejects on a stream error', async () => {
    const { authedAxios, store } = make();
    const s = streamOf();
    authedAxios.get.mockResolvedValue({ data: s });
    const p = store.downloadBuffer('f1', null);
    await new Promise((r) => setImmediate(r));
    const boom = new Error('socket hang up');
    s.emit('error', boom);
    await expect(p).rejects.toBe(boom);
  });

  test('mirrorIngestionLog posts the WARN mirror; a failure is a logged non-fatal', async () => {
    const { logger, authedAxios, store } = make();
    authedAxios.post.mockResolvedValueOnce({});
    await store.mirrorIngestionLog('f1', 'converted');
    const [url, body, config] = authedAxios.post.mock.calls[0];
    expect(url).toBe('http://doc-repo:3001/api/files/f1/ingestion-log');
    expect(body).toEqual({ level: 'WARN', stage: 'OKF topics', message: 'converted' });
    expect(config.timeout).toBe(10000);
    const err = new Error('boom');
    err.response = { status: 503, data: { detail: 'maintenance' } };
    authedAxios.post.mockRejectedValueOnce(err);
    await expect(store.mirrorIngestionLog('f1', 'again')).resolves.toBeUndefined();
    const msg = logger.warn.mock.calls[0][0];
    expect(msg).toContain('Ingestion-log mirror failed');
    expect(msg).toContain('[f1]');
    expect(msg).toContain('status=503');
    expect(msg).toContain('maintenance');
  });
});
