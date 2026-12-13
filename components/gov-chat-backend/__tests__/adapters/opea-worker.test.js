'use strict';

// The WORKER side of the llm-chat thread protocol. The parent side
// (src/adapters/opea/llm-chat.js) is covered in opea-llm-chat.test.js with the
// Worker itself mocked; here the parentPort is the mock and worker.js's own
// message handler is executed, so the shapes the two sides exchange cannot
// drift apart silently.
const { EventEmitter } = require('events');

const mockParentPort = new EventEmitter();
mockParentPort.postMessage = jest.fn();
const mockAxiosPost = jest.fn();

jest.mock('worker_threads', () => ({ parentPort: mockParentPort }));
jest.mock('axios', () => ({ create: () => ({ post: (...args) => mockAxiosPost(...args) }) }));

require('../../src/adapters/opea/worker');
const messageHandler = mockParentPort.listeners('message')[0];

describe('adapters/opea worker', () => {
  beforeEach(() => {
    mockAxiosPost.mockReset();
    mockParentPort.postMessage.mockClear();
  });

  it('posts the upstream answer as {response, metadata, responseTime}', async () => {
    mockAxiosPost.mockResolvedValue({ data: { response: 'hi', metadata: { model: 'm' } } });

    await messageHandler({
      url: 'http://opea:8888/v1/chatqna',
      payload: { messages: [] },
      headers: { Authorization: 'Bearer t' }
    });

    // Content-Type is the worker's, the caller's headers ride on top.
    expect(mockAxiosPost).toHaveBeenCalledWith(
      'http://opea:8888/v1/chatqna',
      { messages: [] },
      {
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer t' }
      }
    );
    expect(mockParentPort.postMessage).toHaveBeenCalledWith({
      status: 'success',
      data: { response: 'hi', metadata: { model: 'm' }, responseTime: expect.any(Number) }
    });
  });

  it('defaults the forwarded headers to none', async () => {
    mockAxiosPost.mockResolvedValue({ data: { response: 'hi', metadata: null } });

    await messageHandler({ url: 'http://opea/v1/chatqna', payload: {} });

    expect(mockAxiosPost.mock.calls[0][2]).toEqual({ headers: { 'Content-Type': 'application/json' } });
  });

  it('serializes an upstream failure into {message, code, response}', async () => {
    mockAxiosPost.mockRejectedValue(
      Object.assign(new Error('upstream exploded'), {
        code: 'ECONNREFUSED',
        response: { status: 502, data: { detail: 'bad gateway' } }
      })
    );

    await messageHandler({ url: 'http://opea/v1/chatqna', payload: {} });

    expect(mockParentPort.postMessage).toHaveBeenCalledWith({
      status: 'error',
      error: {
        message: 'upstream exploded',
        code: 'ECONNREFUSED',
        response: { status: 502, data: { detail: 'bad gateway' } }
      }
    });
  });

  it('reports a response-less failure as UNKNOWN with a null response', async () => {
    mockAxiosPost.mockRejectedValue(new Error('socket hang up'));

    await messageHandler({ url: 'http://opea/v1/chatqna', payload: {} });

    expect(mockParentPort.postMessage).toHaveBeenCalledWith({
      status: 'error',
      error: { message: 'socket hang up', code: 'UNKNOWN', response: null }
    });
  });
});
