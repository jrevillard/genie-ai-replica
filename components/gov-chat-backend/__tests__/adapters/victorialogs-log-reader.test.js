// Runtime test of the VictoriaLogs log-reader adapter: single-flight
// construction, reset on failure, injected client.
const mockConstructor = jest.fn();

jest.mock(
  '../../shared-lib/melt',
  () => ({
    VictoriaLogsClient: jest.fn().mockImplementation((opts) => {
      mockConstructor(opts);
      return { query: jest.fn(), count: jest.fn() };
    })
  }),
  { virtual: true }
);

describe('adapters/victorialogs log-reader', () => {
  let reader;

  beforeEach(() => {
    jest.resetModules();
    mockConstructor.mockClear();
    reader = require('../../src/adapters/victorialogs/log-reader');
    reader.setClient(null);
  });

  it('constructs once for concurrent first callers', async () => {
    const [a, b] = await Promise.all([reader.getClient(), reader.getClient()]);
    expect(a).toBe(b);
    expect(mockConstructor).toHaveBeenCalledTimes(1);
  });

  it('retries construction after a failure instead of staying stuck', async () => {
    const melt = require('../../shared-lib/melt');
    melt.VictoriaLogsClient.mockImplementationOnce(() => {
      throw new Error('boom');
    });
    await expect(reader.getClient()).rejects.toThrow('boom');
    await expect(reader.getClient()).resolves.toBeDefined();
    expect(mockConstructor).toHaveBeenCalledTimes(1); // the second attempt succeeded
  });

  it('returns an injected client synchronously and forgets it on null', async () => {
    const injected = { query: jest.fn(), count: jest.fn() };
    reader.setClient(injected);
    await expect(reader.getClient()).resolves.toBe(injected);
    expect(mockConstructor).not.toHaveBeenCalled();
    reader.setClient(null); // rebuilding after a reset
    await expect(reader.getClient()).resolves.not.toBe(injected);
  });
});
