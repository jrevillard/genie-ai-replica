// The delegation seam: QueryService.runOPEAWorker must hand { url, payload,
// headers } to the injected llm-chat connector, and the constructor must
// refuse a connector that does not implement the port.
const mockChat = jest.fn();

jest.mock('dotenv', () => ({ config: jest.fn() }));
jest.mock(
  '../../shared-lib',
  () => ({
    logger: { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() },
    dbService: { getConnection: jest.fn() },
    // retrieval-config-client destructures these from the barrel at load time
    parsePositiveInt: (v, d) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d)
  }),
  { virtual: true }
);
jest.mock('arangojs', () => ({ aql: jest.fn() }));

describe('QueryService llm-chat port', () => {
  beforeEach(() => {
    jest.resetModules();
    mockChat.mockReset();
  });

  it('runOPEAWorker delegates to the injected connector', async () => {
    jest.doMock('../../src/adapters/opea/llm-chat', () => ({ chat: mockChat }));
    mockChat.mockResolvedValue({ response: 'a', metadata: null, responseTime: 3 });
    const queryService = require('../../services/query-service');
    await expect(queryService.runOPEAWorker('http://u', { messages: [] }, { h: '1' })).resolves.toEqual({
      response: 'a',
      metadata: null,
      responseTime: 3
    });
    expect(mockChat).toHaveBeenCalledWith({ url: 'http://u', payload: { messages: [] }, headers: { h: '1' } });
  });

  it('the constructor rejects a connector that does not implement chat', () => {
    jest.doMock('../../src/adapters/opea/llm-chat', () => ({}));
    expect(() => require('../../services/query-service')).toThrow(/does not implement the llm-chat port/);
  });
});
