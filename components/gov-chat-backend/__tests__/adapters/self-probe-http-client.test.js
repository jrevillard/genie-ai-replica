'use strict';

// The self-probe http-client connector: axios owns the transport, so the
// contract pinned here is the config it BUILDS (validateStatus only when the
// caller tolerates any status) and the response it projects.
const mockGet = jest.fn();
const mockRequest = jest.fn();

jest.mock('axios', () => Object.assign((...args) => mockRequest(...args), { get: (...args) => mockGet(...args) }));

const { probe } = require('../../src/adapters/self-probe/http-client');

describe('adapters/self-probe http-client', () => {
  beforeEach(() => {
    mockGet.mockReset();
    mockRequest.mockReset();
  });

  it('projects the axios response and leaves the status validation to axios by default', async () => {
    mockGet.mockResolvedValue({ status: 200, headers: { a: 'b' }, data: { ok: true } });

    await expect(probe('http://localhost:3000')).resolves.toEqual({
      status: 200,
      headers: { a: 'b' },
      data: { ok: true }
    });

    const [url, config] = mockGet.mock.calls[0];
    expect(url).toBe('http://localhost:3000');
    expect(config).not.toHaveProperty('validateStatus');
  });

  it('tolerates any status when the caller asks for it', async () => {
    mockGet.mockResolvedValue({ status: 503, headers: {}, data: 'down' });

    const result = await probe('http://localhost:3000', { tolerateStatus: true });

    expect(result.status).toBe(503);
    const validateStatus = mockGet.mock.calls[0][1].validateStatus;
    // The whole point of the branch: a non-2xx answer resolves instead of
    // rejecting, so the caller can classify it.
    expect(validateStatus(503)).toBe(true);
    expect(validateStatus(200)).toBe(true);
  });

  it('uses the axios function form for a non-GET method and forwards headers', async () => {
    mockRequest.mockResolvedValue({ status: 204, headers: {}, data: null });

    await probe('http://localhost:3000', { method: 'HEAD', headers: { 'X-Probe': '1' } });

    expect(mockGet).not.toHaveBeenCalled();
    expect(mockRequest).toHaveBeenCalledWith({
      method: 'HEAD',
      url: 'http://localhost:3000',
      headers: { 'X-Probe': '1' }
    });
  });
});
