// Unit test of the OKF retrieval-config adapter with axios mocked: the
// adapter owns URL composition, headers, timeout and the egress guard.
const mockGet = jest.fn();
jest.mock('axios', () => ({ get: mockGet }));

describe('adapters/okf retrieval-config', () => {
  let create;

  beforeEach(() => {
    jest.resetModules();
    mockGet.mockReset();
    ({ createRetrievalConfigConnector: create } = require('../../src/adapters/okf/retrieval-config'));
  });

  it('GETs base+path with the bearer and the timeout, and returns the body', async () => {
    mockGet.mockResolvedValue({ data: { engaged: true } });
    const c = create({ baseUrl: 'http://okf:3002', timeoutMs: 3000 });
    await expect(c.fetchJson('/authz/retrieval-config', 'Bearer t')).resolves.toEqual({ engaged: true });
    expect(mockGet).toHaveBeenCalledWith('http://okf:3002/authz/retrieval-config', {
      headers: { Authorization: 'Bearer t' },
      timeout: 3000
    });
  });

  it('propagates an axios rejection unchanged', async () => {
    const err = Object.assign(new Error('timeout'), { code: 'ECONNABORTED' });
    mockGet.mockRejectedValue(err);
    const c = create({ baseUrl: 'http://okf:3002', timeoutMs: 3000 });
    await expect(c.fetchJson('/x', 'Bearer t')).rejects.toBe(err);
  });

  it('rejects a non-relative path', async () => {
    const c = create({ baseUrl: 'http://okf:3002', timeoutMs: 3000 });
    await expect(c.fetchJson('http://evil.example/x', 'Bearer t')).rejects.toThrow(/non-relative path/);
    expect(mockGet).not.toHaveBeenCalled();
  });

  it.each([
    [{ timeoutMs: 3000 }],
    [{ baseUrl: '', timeoutMs: 3000 }],
    [{ baseUrl: 'http://okf:3002', timeoutMs: 0 }],
    [{ baseUrl: 'http://okf:3002', timeoutMs: 'soon' }]
  ])('refuses invalid settings %p', (settings) => {
    expect(() => create(settings)).toThrow(TypeError);
  });
});
