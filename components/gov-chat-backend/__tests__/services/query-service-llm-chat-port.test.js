// The delegation seam: QueryService.runOPEAWorker must hand { url, payload,
// headers } to the injected llm-chat connector, and the constructor must
// refuse a connector that does not implement the port.
const mockChat = jest.fn();

jest.mock('dotenv', () => ({ config: jest.fn() }));
// The shared mock re-exports the real parsePositiveInt (retrieval-config-client
// destructures it from the barrel at load time).
jest.mock('../../shared-lib', () => require('../mocks/shared-lib'), { virtual: true });
jest.mock('arangojs', () => ({ aql: jest.fn() }));

describe('QueryService llm-chat port', () => {
  beforeEach(() => {
    jest.resetModules();
    mockChat.mockReset();
  });

  it('the constructor rejects a connector that does not implement chat', () => {
    jest.doMock('../../src/adapters/opea/llm-chat', () => ({}));
    expect(() => require('../../src/host/chat/query-service')).toThrow(/does not implement the llm-chat port/);
  });
});
