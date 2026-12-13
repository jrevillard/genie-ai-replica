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

  it('setLlmChat rejects a connector that does not implement chat', () => {
    const service = require('../../src/host/chat/query-service');
    expect(() => service.setLlmChat({})).toThrow(/llm-chat does not implement the port/);
  });

  it('hands {url, payload, headers} to the connector and returns its answer', async () => {
    const service = require('../../src/host/chat/query-service');
    service.setLlmChat({ chat: mockChat });
    const answer = { response: 'hi', metadata: { model: 'm' }, responseTime: 3 };
    mockChat.mockResolvedValue(answer);

    await expect(
      service.runOPEAWorker('http://opea:8888/v1/chatqna', { messages: [] }, { Authorization: 'Bearer t' })
    ).resolves.toBe(answer);

    expect(mockChat).toHaveBeenCalledWith({
      url: 'http://opea:8888/v1/chatqna',
      payload: { messages: [] },
      headers: { Authorization: 'Bearer t' }
    });
  });

  it('passes no headers when the caller declares none', async () => {
    const service = require('../../src/host/chat/query-service');
    service.setLlmChat({ chat: mockChat });
    mockChat.mockResolvedValue({ response: 'hi', metadata: null, responseTime: 1 });

    await service.runOPEAWorker('http://opea/v1/chatqna', {});

    expect(mockChat).toHaveBeenCalledWith({ url: 'http://opea/v1/chatqna', payload: {}, headers: null });
  });
});
