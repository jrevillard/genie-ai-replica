// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// Seam tests for the doc-repo client factory (src/adapters/doc-repo/client.js).
// The module had NO dedicated suite before the hexagon move — its three
// contracts lived only in the consumers' incidental paths. These pin them
// directly: the envelope unwrap (all four fleet shapes, #1686), the
// existence classification (#1827: 404 is definitive, everything else is
// transient), and the ONCE coercion (the importer/stamper mimetype-fallback
// union).

const { createDocRepoClient } = require('../../src/adapters/doc-repo/client');

const CONFIG = { documentRepository: { url: 'http://docrepo' } };

function make(overrides = {}) {
  const deps = {
    authedAxios: { get: jest.fn(async () => ({ data: {} })), post: jest.fn(), patch: jest.fn() },
    config: CONFIG
  };
  return createDocRepoClient({ ...deps, ...overrides });
}

describe('doc-repo client factory', () => {
  test('docRepoFileOf unwraps every envelope shape the fleet ships (#1686)', () => {
    const client = make();
    expect(client.docRepoFileOf({ data: { file: { id: 'f1' } } })).toEqual({ id: 'f1' });
    expect(client.docRepoFileOf({ data: { data: { file: { id: 'f2' } } } })).toEqual({ id: 'f2' });
    expect(client.docRepoFileOf({ data: { id: 'f3' } })).toEqual({ id: 'f3' });
    // a bare object without .data is NOT a supported shape — legacy returns {} (d = (res.data) || {})
    expect(client.docRepoFileOf({ id: 'f4' })).toEqual({});
    expect(client.docRepoFileOf(null)).toEqual({});
    expect(client.docRepoFileOf({})).toEqual({});
  });

  test('fetchDocMeta hits /api/files/:id with the encoded id and the timeout param', async () => {
    const deps = {
      authedAxios: { get: jest.fn(async () => ({ data: { file: { id: 'x' } } })), post: jest.fn(), patch: jest.fn() }
    };
    const client = createDocRepoClient({ ...deps, config: CONFIG });
    await client.fetchDocMeta('a/b c');
    expect(deps.authedAxios.get).toHaveBeenCalledWith('http://docrepo/api/files/a%2Fb%20c', { timeout: 10000 });
    await client.fetchDocMeta('x', 5000);
    expect(deps.authedAxios.get).toHaveBeenLastCalledWith('http://docrepo/api/files/x', { timeout: 5000 });
  });

  test('fetchDocMetaStatus: 404 is DEFINITIVE (missing); 403/5xx/network are TRANSIENT (#1827)', async () => {
    const err = (status) => Object.assign(new Error('x'), { response: { status } });
    const get = jest.fn();
    const client = createDocRepoClient({ authedAxios: { get }, config: CONFIG });
    get.mockRejectedValueOnce(err(404));
    await expect(client.fetchDocMetaStatus('gone')).resolves.toBe('missing');
    get.mockRejectedValueOnce(err(403));
    await expect(client.fetchDocMetaStatus('gated')).resolves.toBe('transient');
    get.mockRejectedValueOnce(err(503));
    await expect(client.fetchDocMetaStatus('down')).resolves.toBe('transient');
    get.mockRejectedValueOnce(new Error('socket hangup'));
    await expect(client.fetchDocMetaStatus('net-dead')).resolves.toBe('transient');
    get.mockResolvedValueOnce({ data: { file: { id: 'here' } } });
    await expect(client.fetchDocMetaStatus('here')).resolves.toBe('present');
  });

  test('docRepoFileFields: the mimetype-fallback union + the size coercion, ONCE', () => {
    const client = make();
    expect(
      client.docRepoFileFields({ file_name: 'a.pdf', file_type: 'application/pdf', size: 10, uploaded_date: 'd' })
    ).toEqual({
      file_name: 'a.pdf',
      file_type: 'application/pdf',
      size_bytes: 10,
      uploaded_date: 'd'
    });
    // the union fallback: an older doc-repo build ships type/mimetype
    expect(client.docRepoFileFields({ file_name: 'b', type: 't' }).file_type).toBe('t');
    expect(client.docRepoFileFields({ file_name: 'c', mimetype: 'm' }).file_type).toBe('m');
    // size coercion: file_size is what doc-repo writes (#1743) and wins; the
    // legacy spellings only matter for an older build; none finite → null
    expect(client.docRepoFileFields({ file_size: 5, size: 10, size_bytes: 7 }).size_bytes).toBe(5);
    expect(client.docRepoFileFields({ size_bytes: 7 }).size_bytes).toBe(7);
    expect(client.docRepoFileFields({ size: 'big' }).size_bytes).toBeNull();
  });
});
