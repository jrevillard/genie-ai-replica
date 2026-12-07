// Unit test of the OPEA llm-chat adapter with the worker thread mocked: the
// adapter's contract is "post the request, map the worker answer or error".
const mockPostMessage = jest.fn();

jest.mock('worker_threads', () => {
  const { EventEmitter } = require('events');
  return {
    Worker: jest.fn().mockImplementation(() => {
      const worker = new EventEmitter();
      worker.postMessage = mockPostMessage;
      worker.terminate = jest.fn();
      return worker;
    })
  };
});

describe('adapters/opea llm-chat', () => {
  let Opea, Worker;

  beforeEach(() => {
    jest.resetModules();
    mockPostMessage.mockClear();
    Opea = require('../../src/adapters/opea/llm-chat');
    ({ Worker } = require('worker_threads'));
  });

  it('resolves the worker answer, posts url/payload/headers, and terminates', async () => {
    const promise = Opea.chat({ url: 'http://opea:8888/v1/chatqna', payload: { messages: [] }, headers: { a: 'b' } });
    const worker = Worker.mock.results[0].value;
    worker.emit('message', { status: 'success', data: { response: 'hi', metadata: { m: 1 }, responseTime: 7 } });
    await expect(promise).resolves.toEqual({ response: 'hi', metadata: { m: 1 }, responseTime: 7 });
    expect(mockPostMessage).toHaveBeenCalledWith({
      url: 'http://opea:8888/v1/chatqna',
      payload: { messages: [] },
      headers: { a: 'b' }
    });
    expect(worker.terminate).toHaveBeenCalled();
  });

  it('rejects with the worker error message', async () => {
    const promise = Opea.chat({ url: 'http://opea:8888/v1/chatqna', payload: {} });
    const worker = Worker.mock.results[0].value;
    worker.emit('message', { status: 'error', error: { message: 'boom' } });
    await expect(promise).rejects.toThrow('boom');
  });

  it('rejects and terminates on a worker error event', async () => {
    const promise = Opea.chat({ url: 'http://opea:8888/v1/chatqna', payload: {} });
    const worker = Worker.mock.results[0].value;
    worker.emit('error', new Error('spawn failed'));
    await expect(promise).rejects.toThrow('spawn failed');
    expect(worker.terminate).toHaveBeenCalled();
  });

  it('rejects when the worker exits nonzero', async () => {
    const promise = Opea.chat({ url: 'http://opea:8888/v1/chatqna', payload: {} });
    const worker = Worker.mock.results[0].value;
    worker.emit('exit', 3);
    await expect(promise).rejects.toThrow('Worker stopped with exit code 3');
  });
});
