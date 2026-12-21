'use strict';

// Closure-based references for jest.mock hoisting compatibility
const mockGet = jest.fn();
const mockPost = jest.fn();
const mockPut = jest.fn();
const mockDelete = jest.fn();
const mockPatch = jest.fn();

jest.mock('@/adapters/http', () =>
  require('@/__tests__/helpers/httpAdapterMock').createHttpAdapterMock({
    read: (...args) => mockGet(...args),
    create: (...args) => mockPost(...args),
    replace: (...args) => mockPut(...args),
    remove: (...args) => mockDelete(...args),
    amend: (...args) => mockPatch(...args)
  })
);

// Mock keycloakAuthService — file-level import triggers module load
const mockSigninSilent = jest.fn();
const mockAuthGetUser = jest.fn();
const mockAuthLogin = jest.fn();
jest.mock('@/services/keycloakAuthService', () => ({
  __esModule: true,
  default: {
    getAccessToken: jest.fn().mockReturnValue('mock-token'),
    signinSilent: (...args) => mockSigninSilent(...args),
    getUser: (...args) => mockAuthGetUser(...args),
    login: (...args) => mockAuthLogin(...args)
  }
}));

const chatbotService = require('@/services/chatbotService').default;

describe('chatbotService', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    // Polyfill TextEncoder and TextDecoder for Node.js test environment
    if (typeof global.TextEncoder === 'undefined') {
      global.TextEncoder = require('util').TextEncoder;
    }
    if (typeof global.TextDecoder === 'undefined') {
      global.TextDecoder = require('util').TextDecoder;
    }
  });

  // ---------------------------------------------------------------------------
  // submitQuery
  // ---------------------------------------------------------------------------
  describe('submitQuery', () => {
    it('posts to /queries with correct payload and timestamp', async () => {
      mockPost.mockResolvedValue({
        data: { queryId: 'q-1', response: 'Here is your answer' }
      });
      mockPatch.mockResolvedValue({ data: {} });

      await chatbotService.submitQuery({ query: 'test question' });

      expect(mockPost).toHaveBeenCalledWith(
        'queries',
        expect.objectContaining({
          query: 'test question',
          timestamp: expect.any(String)
        })
      );
    });

    it('returns response.data on success', async () => {
      const responseData = { queryId: 'q-1', response: 'Answer text' };
      mockPost.mockResolvedValue({ data: responseData });
      mockPatch.mockResolvedValue({ data: {} });

      const result = await chatbotService.submitQuery({ query: 'test' });

      expect(result).toEqual(responseData);
    });

    it('updates query response time after successful submission', async () => {
      mockPost.mockResolvedValue({
        data: { queryId: 'q-1', response: 'Answer' }
      });
      mockPatch.mockResolvedValue({ data: {} });

      await chatbotService.submitQuery({ query: 'test' });

      expect(mockPatch).toHaveBeenCalledWith(
        'queries/q-1/responsetime',
        expect.objectContaining({
          responseTime: expect.any(Number)
        })
      );
    });

    it('marks query as answered after successful submission', async () => {
      mockPost.mockResolvedValue({
        data: { queryId: 'q-2', response: 'Answer' }
      });
      mockPatch.mockResolvedValue({ data: {} });

      await chatbotService.submitQuery({ query: 'test' });

      expect(mockPatch).toHaveBeenCalledWith(
        'queries/q-2/answered',
        expect.objectContaining({
          responseTime: expect.any(Number)
        })
      );
    });

    it('throws and rejects when response starts with "Error:"', async () => {
      mockPost.mockResolvedValue({
        data: { queryId: 'q-1', response: 'Error: OPEA service unavailable' }
      });

      await expect(chatbotService.submitQuery({ query: 'test' })).rejects.toThrow('Error: OPEA service unavailable');
    });

    it('throws when API fails with network error', async () => {
      const networkError = new Error('Network Error');
      mockPost.mockRejectedValue(networkError);

      await expect(chatbotService.submitQuery({ query: 'test' })).rejects.toThrow('Network Error');
    });
  });

  // ---------------------------------------------------------------------------
  // updateQueryResponseTime
  // ---------------------------------------------------------------------------
  describe('updateQueryResponseTime', () => {
    it('sends PATCH to /queries/{id}/responsetime with responseTime', async () => {
      mockPatch.mockResolvedValue({ data: { success: true } });

      const result = await chatbotService.updateQueryResponseTime('q-123', 250);

      expect(mockPatch).toHaveBeenCalledWith('queries/q-123/responsetime', { responseTime: 250 });
      expect(result).toEqual({ success: true });
    });

    it('returns null on API failure', async () => {
      mockPatch.mockRejectedValue(new Error('Server error'));

      const result = await chatbotService.updateQueryResponseTime('q-123', 250);

      expect(result).toBeNull();
    });
  });

  // ---------------------------------------------------------------------------
  // markQueryAsAnswered
  // ---------------------------------------------------------------------------
  describe('markQueryAsAnswered', () => {
    it('sends PATCH to /queries/{id}/answered with responseTime', async () => {
      mockPatch.mockResolvedValue({ data: { success: true } });

      const result = await chatbotService.markQueryAsAnswered('q-456', 300);

      expect(mockPatch).toHaveBeenCalledWith('queries/q-456/answered', { responseTime: 300 });
      expect(result).toEqual({ success: true });
    });

    it('throws on API failure', async () => {
      mockPatch.mockRejectedValue(new Error('Server error'));

      await expect(chatbotService.markQueryAsAnswered('q-456', 300)).rejects.toThrow('Server error');
    });
  });

  // ---------------------------------------------------------------------------
  // submitFeedback
  // ---------------------------------------------------------------------------
  describe('submitFeedback', () => {
    it('sends POST to /queries/{id}/feedback with feedback data', async () => {
      const feedback = { rating: 5, comment: 'Great!' };
      mockPost.mockResolvedValue({ data: { success: true } });

      const result = await chatbotService.submitFeedback('q-789', feedback);

      expect(mockPost).toHaveBeenCalledWith('queries/q-789/feedback', feedback);
      expect(result).toEqual({ success: true });
    });

    it('throws on API failure', async () => {
      mockPost.mockRejectedValue(new Error('Server error'));

      await expect(chatbotService.submitFeedback('q-789', { rating: 1 })).rejects.toThrow('Server error');
    });
  });

  // ---------------------------------------------------------------------------
  // submitQueryStream
  // ---------------------------------------------------------------------------
  describe('submitQueryStream', () => {
    beforeEach(() => {
      // Mock window.APP_CONFIG
      global.window = {
        APP_CONFIG: { apiUrl: 'http://localhost:3000/api' }
      };
    });

    afterEach(() => {
      global.fetch.mockRestore?.();
      delete global.window;
    });

    it('creates AbortController and initiates SSE stream with native fetch', () => {
      const mockFetch = jest.fn();
      global.fetch = mockFetch;

      const mockReader = {
        read: jest
          .fn()
          .mockResolvedValueOnce({ done: false, value: new Uint8Array([]) })
          .mockResolvedValueOnce({ done: true })
      };

      const mockResponse = {
        ok: true,
        body: { getReader: () => mockReader }
      };

      mockFetch.mockResolvedValue(mockResponse);

      const callbacks = {
        onChunk: jest.fn(),
        onMetadata: jest.fn(),
        onTranslation: jest.fn(),
        onDone: jest.fn(),
        onError: jest.fn()
      };

      const controller = chatbotService.submitQueryStream({ query: 'test' }, callbacks);

      expect(controller).toBeInstanceOf(AbortController);
      expect(mockFetch).toHaveBeenCalledWith(
        '/api/queries/stream',
        expect.objectContaining({
          method: 'POST',
          headers: expect.objectContaining({
            'Content-Type': 'application/json',
            Authorization: 'Bearer mock-token'
          }),
          signal: controller.signal
        })
      );
    });

    it('aborts and reports an error when the stream stays silent past the idle timeout', async () => {
      jest.useFakeTimers();
      // The budget is pinned, not the default: this test owns the
      // watchdog mechanism, and the default is a config value.
      window.APP_CONFIG = { ...(window.APP_CONFIG || {}), streamIdleTimeoutMs: 120000 };
      try {
        const neverReader = { read: jest.fn(() => new Promise(() => {})) };
        global.fetch = jest.fn().mockResolvedValue({ ok: true, body: { getReader: () => neverReader } });

        const onError = jest.fn();
        const onDone = jest.fn();
        const controller = chatbotService.submitQueryStream({ query: 'test' }, { onError, onDone });

        jest.advanceTimersByTime(120000);
        await Promise.resolve();
        await Promise.resolve();

        expect(controller.signal.aborted).toBe(true);
        expect(onError).toHaveBeenCalledTimes(1);
        expect(onError.mock.calls[0][0].message).toMatch(/timed out/i);
        expect(onDone).not.toHaveBeenCalled();
      } finally {
        delete window.APP_CONFIG.streamIdleTimeoutMs;
        jest.useRealTimers();
      }
    });

    it('keeps the stream alive while frames keep arriving', async () => {
      jest.useFakeTimers();
      window.APP_CONFIG = { ...(window.APP_CONFIG || {}), streamIdleTimeoutMs: 120000 };
      try {
        // Frames arrive spaced 30s apart (faked timers), like a slow
        // generation — the watch must re-arm at each one.
        const delay = (ms, value) => new Promise((resolve) => setTimeout(() => resolve(value), ms));
        const payload = () => ({
          done: false,
          value: new TextEncoder().encode('data: {"type":"chunk","content":"x"}\n\n')
        });
        let frameCount = 0;
        const reader = {
          read: jest.fn(() => {
            frameCount += 1;
            return frameCount <= 3 ? delay(30000, payload()) : new Promise(() => {});
          })
        };
        global.fetch = jest.fn().mockResolvedValue({ ok: true, body: { getReader: () => reader } });

        const onError = jest.fn();
        const controller = chatbotService.submitQueryStream({ query: 'test' }, { onError });

        const flush = async () => {
          for (let i = 0; i < 20; i++) await Promise.resolve();
        };
        // Three frames land at t=30/60/90 — inside the budget each time.
        // advanceTimersByTime is synchronous, so each segment flushes the
        // frame's microtasks before the next segment runs.
        jest.advanceTimersByTime(30000);
        await flush();
        jest.advanceTimersByTime(30000);
        await flush();
        jest.advanceTimersByTime(30000);
        await flush();
        jest.advanceTimersByTime(50000);
        await flush();
        expect(controller.signal.aborted).toBe(false);
        expect(onError).not.toHaveBeenCalled();
        // Silence past one full budget from the last frame fires it.
        jest.advanceTimersByTime(120000);
        await flush();
        expect(controller.signal.aborted).toBe(true);
        expect(onError).toHaveBeenCalledTimes(1);
      } finally {
        delete window.APP_CONFIG.streamIdleTimeoutMs;
        jest.useRealTimers();
      }
    });

    // #1820 — dead SSO session on the stream path: ONE silent-refresh round
    // trip, then the apiClient escalation contract (login only when the
    // stored user is gone/expired). Never a loop.
    describe('#1820 dead-session recovery', () => {
      const okResponse = () => {
        const reader = {
          read: jest
            .fn()
            .mockResolvedValueOnce({
              done: false,
              value: new TextEncoder().encode('data: {"type":"done","queryId":"q-9"}\n\n')
            })
            .mockResolvedValueOnce({ done: true })
        };
        return { ok: true, body: { getReader: () => reader } };
      };
      const unauthorized = () => ({
        ok: false,
        status: 401,
        json: async () => ({ message: 'Unauthorized' })
      });
      const flush = async () => {
        for (let i = 0; i < 30; i++) await Promise.resolve();
      };

      afterEach(() => {
        mockSigninSilent.mockReset();
        mockAuthGetUser.mockReset();
        mockAuthLogin.mockReset();
      });

      it('refreshes once on a 401 and retries the stream with the new token', async () => {
        const mockFetch = jest.fn().mockResolvedValueOnce(unauthorized()).mockResolvedValueOnce(okResponse());
        global.fetch = mockFetch;
        mockSigninSilent.mockResolvedValue({ access_token: 'fresh-token' });

        const onDone = jest.fn();
        const onError = jest.fn();
        chatbotService.submitQueryStream({ query: 'test' }, { onDone, onError });
        await flush();

        expect(mockSigninSilent).toHaveBeenCalledTimes(1);
        expect(mockAuthLogin).not.toHaveBeenCalled();
        expect(mockFetch).toHaveBeenCalledTimes(2);
        expect(mockFetch.mock.calls[1][1].headers.Authorization).toBe('Bearer fresh-token');
        expect(onDone).toHaveBeenCalledTimes(1);
        expect(onError).not.toHaveBeenCalled();
      });

      it('escalates to login when the refresh fails and the stored user is expired', async () => {
        const mockFetch = jest.fn().mockResolvedValue(unauthorized());
        global.fetch = mockFetch;
        mockSigninSilent.mockRejectedValue(new Error('session dead'));
        mockAuthGetUser.mockResolvedValue({ expired: true });

        const onDone = jest.fn();
        const onError = jest.fn();
        chatbotService.submitQueryStream({ query: 'test' }, { onDone, onError });
        await flush();

        expect(mockSigninSilent).toHaveBeenCalledTimes(1);
        expect(mockAuthLogin).toHaveBeenCalledTimes(1);
        // The refusal still reaches the caller — the redirect IS the feedback.
        expect(onError).toHaveBeenCalledTimes(1);
        expect(onError.mock.calls[0][0].status).toBe(401);
        // ONE attempt at most — no loop against a dead session.
        expect(mockFetch).toHaveBeenCalledTimes(1);
      });

      it('does not loop when a refresh "succeeds" with a token that is already dead', async () => {
        // Keycloak clamps a token minted inside the session's final seconds
        // to the session end: the refresh grant SUCCEEDS, the retry 401s
        // anyway — and the retried call must escalate, not refresh again.
        const mockFetch = jest.fn().mockResolvedValue(unauthorized());
        global.fetch = mockFetch;
        mockSigninSilent.mockResolvedValue({ access_token: 'clamped-token' });
        mockAuthGetUser.mockResolvedValue({ expired: true });

        const onError = jest.fn();
        chatbotService.submitQueryStream({ query: 'test' }, { onError });
        await flush();

        expect(mockFetch).toHaveBeenCalledTimes(2);
        expect(mockFetch.mock.calls[1][1].headers.Authorization).toBe('Bearer clamped-token');
        expect(mockSigninSilent).toHaveBeenCalledTimes(1);
        expect(mockAuthLogin).toHaveBeenCalledTimes(1);
        expect(onError).toHaveBeenCalledTimes(1);
      });

      it('does not escalate a good session: a live user is left alone', async () => {
        const mockFetch = jest.fn().mockResolvedValue(unauthorized());
        global.fetch = mockFetch;
        mockSigninSilent.mockRejectedValue(new Error('transient'));
        mockAuthGetUser.mockResolvedValue({ expired: false });

        const onError = jest.fn();
        chatbotService.submitQueryStream({ query: 'test' }, { onError });
        await flush();

        expect(mockAuthLogin).not.toHaveBeenCalled();
        expect(onError).toHaveBeenCalledTimes(1);
      });

      it('a non-401 refusal never touches the recovery path', async () => {
        const mockFetch = jest.fn().mockResolvedValue({
          ok: false,
          status: 500,
          json: async () => ({ message: 'boom' })
        });
        global.fetch = mockFetch;

        const onError = jest.fn();
        chatbotService.submitQueryStream({ query: 'test' }, { onError });
        await flush();

        expect(mockSigninSilent).not.toHaveBeenCalled();
        expect(mockAuthLogin).not.toHaveBeenCalled();
        expect(onError).toHaveBeenCalledTimes(1);
        expect(onError.mock.calls[0][0].status).toBe(500);
      });
    });

    it('calls onChunk callback when receiving chunk data', async () => {
      const mockFetch = jest.fn();
      global.fetch = mockFetch;

      let chunkCallCount = 0;
      const mockReader = {
        read: jest.fn().mockImplementation(() => {
          chunkCallCount++;
          if (chunkCallCount === 1) {
            return Promise.resolve({
              done: false,
              value: new TextEncoder().encode('data: {"type":"chunk","content":"Hello "}\n\n')
            });
          } else if (chunkCallCount === 2) {
            return Promise.resolve({
              done: false,
              value: new TextEncoder().encode('data: {"type":"chunk","content":"World"}\n\n')
            });
          } else {
            return Promise.resolve({ done: true });
          }
        })
      };

      const mockResponse = {
        ok: true,
        body: { getReader: () => mockReader }
      };

      mockFetch.mockResolvedValue(mockResponse);

      const onChunk = jest.fn();
      const onDone = jest.fn();

      chatbotService.submitQueryStream({ query: 'test' }, { onChunk, onDone });

      // Wait a bit for async processing
      await new Promise((resolve) => setTimeout(resolve, 100));

      expect(onChunk).toHaveBeenCalledWith('Hello ');
      expect(onChunk).toHaveBeenCalledWith('World');
    });

    it('calls onMetadata callback when receiving metadata', async () => {
      const mockFetch = jest.fn();
      global.fetch = mockFetch;

      const mockReader = {
        read: jest
          .fn()
          .mockResolvedValueOnce({
            done: false,
            value: new TextEncoder().encode('data: {"type":"metadata","queryId":"q-123"}\n\n')
          })
          .mockResolvedValueOnce({ done: true })
      };

      const mockResponse = {
        ok: true,
        body: { getReader: () => mockReader }
      };

      mockFetch.mockResolvedValue(mockResponse);

      const onMetadata = jest.fn();
      const onDone = jest.fn();

      chatbotService.submitQueryStream({ query: 'test' }, { onMetadata, onDone });

      await new Promise((resolve) => setTimeout(resolve, 100));

      expect(onMetadata).toHaveBeenCalledWith({ type: 'metadata', queryId: 'q-123' });
    });

    it('calls onTranslation callback when receiving translation', async () => {
      const mockFetch = jest.fn();
      global.fetch = mockFetch;

      const mockReader = {
        read: jest
          .fn()
          .mockResolvedValueOnce({
            done: false,
            value: new TextEncoder().encode('data: {"type":"translation","content":"Translated"}\n\n')
          })
          .mockResolvedValueOnce({ done: true })
      };

      const mockResponse = {
        ok: true,
        body: { getReader: () => mockReader }
      };

      mockFetch.mockResolvedValue(mockResponse);

      const onTranslation = jest.fn();
      const onDone = jest.fn();

      chatbotService.submitQueryStream({ query: 'test' }, { onTranslation, onDone });

      await new Promise((resolve) => setTimeout(resolve, 100));

      expect(onTranslation).toHaveBeenCalledWith('Translated');
    });

    it('calls onDone callback when stream completes', async () => {
      const mockFetch = jest.fn();
      global.fetch = mockFetch;

      const mockReader = {
        read: jest
          .fn()
          .mockResolvedValueOnce({
            done: false,
            value: new TextEncoder().encode('data: {"type":"done"}\n\n')
          })
          .mockResolvedValueOnce({ done: true })
      };

      const mockResponse = {
        ok: true,
        body: { getReader: () => mockReader }
      };

      mockFetch.mockResolvedValue(mockResponse);

      const onDone = jest.fn();

      chatbotService.submitQueryStream({ query: 'test' }, { onDone });

      await new Promise((resolve) => setTimeout(resolve, 100));

      expect(onDone).toHaveBeenCalledWith({ type: 'done' });
    });

    it('calls onError callback when receiving error from stream', async () => {
      const mockFetch = jest.fn();
      global.fetch = mockFetch;

      const mockReader = {
        read: jest
          .fn()
          .mockResolvedValueOnce({
            done: false,
            value: new TextEncoder().encode('data: {"type":"error","message":"Stream failed"}\n\n')
          })
          .mockResolvedValueOnce({ done: true })
      };

      const mockResponse = {
        ok: true,
        body: { getReader: () => mockReader }
      };

      mockFetch.mockResolvedValue(mockResponse);

      const onError = jest.fn();

      chatbotService.submitQueryStream({ query: 'test' }, { onError });

      await new Promise((resolve) => setTimeout(resolve, 100));

      expect(onError).toHaveBeenCalledWith(expect.any(Error));
    });

    it('an error frame without a message carries empty prose, marked from the server', async () => {
      const mockFetch = jest.fn();
      global.fetch = mockFetch;

      // The frame the backend sends when its own error has nothing to
      // say: no message field at all. The transport must not invent a
      // developer string for it — the store's localized floor is what
      // the user reads.
      const mockReader = {
        read: jest
          .fn()
          .mockResolvedValueOnce({ done: false, value: new TextEncoder().encode('data: {"type":"error"}\n\n') })
          .mockResolvedValueOnce({ done: true })
      };

      const mockResponse = {
        ok: true,
        body: { getReader: () => mockReader }
      };

      mockFetch.mockResolvedValue(mockResponse);

      const onError = jest.fn();

      chatbotService.submitQueryStream({ query: 'test' }, { onError });

      await new Promise((resolve) => setTimeout(resolve, 100));

      expect(onError).toHaveBeenCalledTimes(1);
      const error = onError.mock.calls[0][0];
      expect(error).toBeInstanceOf(Error);
      expect(error.message).toBe('');
      expect(error.fromServer).toBe(true);
    });

    it('an error frame carries its code: the terminal vocabulary the store maps on', async () => {
      const mockFetch = jest.fn();
      global.fetch = mockFetch;

      const mockReader = {
        read: jest
          .fn()
          .mockResolvedValueOnce({
            done: false,
            value: new TextEncoder().encode(
              'data: {"type":"error","code":"AGENT_RESUME_REFUSED","message":"the pause path is not served"}\n\n'
            )
          })
          .mockResolvedValueOnce({ done: true })
      };

      mockFetch.mockResolvedValue({ ok: true, body: { getReader: () => mockReader } });

      const onError = jest.fn();
      chatbotService.submitQueryStream({ query: 'test' }, { onError });

      await new Promise((resolve) => setTimeout(resolve, 100));

      // Without the code the store cannot tell a re-decidable pause from an
      // ordinary failure (#2419).
      const error = onError.mock.calls[0][0];
      expect(error.code).toBe('AGENT_RESUME_REFUSED');
      expect(error.message).toBe('the pause path is not served');
      expect(error.fromServer).toBe(true);
    });

    it('carries the status and the backend reason on a server error', async () => {
      const mockFetch = jest.fn();
      global.fetch = mockFetch;

      const mockResponse = {
        ok: false,
        status: 500,
        json: async () => ({ message: 'Internal Server Error' })
      };

      mockFetch.mockResolvedValue(mockResponse);

      const onError = jest.fn();

      chatbotService.submitQueryStream({ query: 'test' }, { onError });

      await new Promise((resolve) => setTimeout(resolve, 100));

      // The status travels with the error: the caller tells a refused request
      // from a broken deployment by it.
      const error = onError.mock.calls[0][0];
      expect(error).toBeInstanceOf(Error);
      expect(error.message).toBe('Internal Server Error');
      expect(error.status).toBe(500);
    });

    it('surfaces the backend message when the response is not ok', async () => {
      const mockFetch = jest.fn();
      global.fetch = mockFetch;

      const mockResponse = {
        ok: false,
        status: 400,
        json: async () => ({ error: 'UNSUPPORTED_LANGUAGE', message: 'Unsupported target language' })
      };

      mockFetch.mockResolvedValue(mockResponse);

      const onError = jest.fn();

      chatbotService.submitQueryStream({ query: 'test' }, { onError });

      await new Promise((resolve) => setTimeout(resolve, 100));

      // The backend says why it refused; the user has to be able to read it,
      // and the caller has to be able to tell a refusal from a failure.
      const error = onError.mock.calls[0][0];
      expect(error).toBeInstanceOf(Error);
      expect(error.message).toBe('Unsupported target language');
      expect(error.code).toBe('UNSUPPORTED_LANGUAGE');
      expect(error.status).toBe(400);
    });

    it('falls back to the status when the error body carries no message', async () => {
      const mockFetch = jest.fn();
      global.fetch = mockFetch;

      const mockResponse = {
        ok: false,
        status: 502,
        json: async () => {
          throw new Error('not json');
        }
      };

      mockFetch.mockResolvedValue(mockResponse);

      const onError = jest.fn();

      chatbotService.submitQueryStream({ query: 'test' }, { onError });

      await new Promise((resolve) => setTimeout(resolve, 100));

      const error = onError.mock.calls[0][0];
      expect(error).toBeInstanceOf(Error);
      expect(error.message).toBe('HTTP 502');
      expect(error.status).toBe(502);
    });

    it('handles abort signal and does not call onError', async () => {
      const mockFetch = jest.fn();
      global.fetch = mockFetch;

      const mockReader = {
        read: jest.fn().mockImplementation(() => {
          const error = new Error('Aborted');
          error.name = 'AbortError';
          return Promise.reject(error);
        })
      };

      const mockResponse = {
        ok: true,
        body: { getReader: () => mockReader }
      };

      mockFetch.mockResolvedValue(mockResponse);

      const onError = jest.fn();

      chatbotService.submitQueryStream({ query: 'test' }, { onError });

      await new Promise((resolve) => setTimeout(resolve, 100));

      expect(onError).not.toHaveBeenCalled();
    });

    it('ignores SSE comment lines', async () => {
      const mockFetch = jest.fn();
      global.fetch = mockFetch;

      const mockReader = {
        read: jest
          .fn()
          .mockResolvedValueOnce({
            done: false,
            value: new TextEncoder().encode(': keep-alive\n\ndata: {"type":"chunk","content":"Real data"}\n\n')
          })
          .mockResolvedValueOnce({ done: true })
      };

      mockFetch.mockResolvedValue({ ok: true, body: { getReader: () => mockReader } });

      const onChunk = jest.fn();
      chatbotService.submitQueryStream({ query: 'test' }, { onChunk });

      await new Promise((resolve) => setTimeout(resolve, 100));

      expect(onChunk).toHaveBeenCalledWith('Real data');
      expect(onChunk).toHaveBeenCalledTimes(1);
    });

    it('ignores malformed JSON and processes valid lines', async () => {
      const mockFetch = jest.fn();
      global.fetch = mockFetch;

      const mockReader = {
        read: jest
          .fn()
          .mockResolvedValueOnce({
            done: false,
            value: new TextEncoder().encode('data: {invalid json}\n\ndata: {"type":"chunk","content":"Valid"}\n\n')
          })
          .mockResolvedValueOnce({ done: true })
      };

      mockFetch.mockResolvedValue({ ok: true, body: { getReader: () => mockReader } });

      const onChunk = jest.fn();
      chatbotService.submitQueryStream({ query: 'test' }, { onChunk });

      await new Promise((resolve) => setTimeout(resolve, 100));

      expect(onChunk).toHaveBeenCalledWith('Valid');
      expect(onChunk).toHaveBeenCalledTimes(1);
    });

    it('calls onError when fetch throws non-AbortError', async () => {
      const mockFetch = jest.fn();
      global.fetch = mockFetch;

      mockFetch.mockRejectedValue(new Error('Network failure'));

      const onError = jest.fn();
      chatbotService.submitQueryStream({ query: 'test' }, { onError });

      await new Promise((resolve) => setTimeout(resolve, 100));

      expect(onError).toHaveBeenCalledWith(expect.any(Error));
    });

    it('attaches abort controller signal to fetch request', () => {
      const mockFetch = jest.fn().mockResolvedValue({
        ok: true,
        body: { getReader: () => ({ read: jest.fn().mockResolvedValue({ done: true }) }) }
      });
      global.fetch = mockFetch;

      const controller = chatbotService.submitQueryStream({ query: 'test' }, {});

      expect(mockFetch).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ signal: controller.signal })
      );
    });

    // The additive agent-path frames: forwarded to their optional
    // callbacks, inert without them, and never a disturbance to the five
    // legacy cases.
    describe('the additive agent frames', () => {
      const streamOf = (body) => {
        const mockFetch = jest.fn().mockResolvedValue({
          ok: true,
          body: {
            getReader: () => ({
              read: jest
                .fn()
                .mockResolvedValueOnce({ done: false, value: new TextEncoder().encode(body) })
                .mockResolvedValueOnce({ done: true })
            })
          }
        });
        global.fetch = mockFetch;
      };

      it('forwards agent_activity to onAgentActivity', async () => {
        streamOf(
          'data: {"type":"agent_activity","version":1,"status":"started","operation":"search_knowledge","callId":"c1"}\n\n'
        );
        const onAgentActivity = jest.fn();
        chatbotService.submitQueryStream({ query: 'test' }, { onAgentActivity });
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(onAgentActivity).toHaveBeenCalledTimes(1);
        expect(onAgentActivity.mock.calls[0][0]).toEqual({
          type: 'agent_activity',
          version: 1,
          status: 'started',
          operation: 'search_knowledge',
          callId: 'c1'
        });
      });

      it('forwards agent_pause to onAgentPause (the paused turn’s display frame)', async () => {
        // Production mutation flipped red: dropping the agent_pause case
        // from the dispatch switch leaves the pause frame undelivered —
        // the store never learns the turn paused.
        streamOf(
          'data: {"type":"agent_pause","version":1,"pauseId":"p1","kind":"input","items":[{"tool":"book_slot","label":"Book","argument_summary":"slot=10:00"}],"options":["10:00"],"mintedAt":1700000000,"lifetimeS":3600}\n\n'
        );
        const onAgentPause = jest.fn();
        chatbotService.submitQueryStream({ query: 'test' }, { onAgentPause });
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(onAgentPause).toHaveBeenCalledTimes(1);
        expect(onAgentPause.mock.calls[0][0]).toEqual({
          type: 'agent_pause',
          version: 1,
          pauseId: 'p1',
          kind: 'input',
          items: [{ tool: 'book_slot', label: 'Book', argument_summary: 'slot=10:00' }],
          options: ['10:00'],
          mintedAt: 1700000000,
          lifetimeS: 3600
        });
      });

      it('forwards agent_verdict to onAgentVerdict', async () => {
        streamOf(
          'data: {"type":"agent_verdict","version":1,"grounding_status":"grounded","is_grounded":true,"translation_mode":"none"}\n\n'
        );
        const onAgentVerdict = jest.fn();
        chatbotService.submitQueryStream({ query: 'test' }, { onAgentVerdict });
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(onAgentVerdict).toHaveBeenCalledTimes(1);
        expect(onAgentVerdict.mock.calls[0][0]).toEqual({
          type: 'agent_verdict',
          version: 1,
          grounding_status: 'grounded',
          is_grounded: true,
          translation_mode: 'none'
        });
      });

      it('both frames ride with the legacy frames and every callback fires', async () => {
        streamOf(
          'data: {"type":"agent_activity","version":1,"status":"started","operation":"read_source"}\n\n' +
            'data: {"type":"chunk","content":"partial"}\n\n' +
            'data: {"type":"agent_verdict","version":1,"grounding_status":"unverified"}\n\n' +
            'data: {"type":"metadata","confidence_score":0.9}\n\n' +
            'data: {"type":"done","queryId":"q9"}\n\n'
        );
        const callbacks = {
          onChunk: jest.fn(),
          onMetadata: jest.fn(),
          onAgentActivity: jest.fn(),
          onAgentVerdict: jest.fn(),
          onDone: jest.fn(),
          onError: jest.fn()
        };
        chatbotService.submitQueryStream({ query: 'test' }, callbacks);
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(callbacks.onChunk).toHaveBeenCalledWith('partial');
        expect(callbacks.onMetadata).toHaveBeenCalledTimes(1);
        expect(callbacks.onAgentActivity).toHaveBeenCalledTimes(1);
        expect(callbacks.onAgentVerdict).toHaveBeenCalledTimes(1);
        expect(callbacks.onDone).toHaveBeenCalledTimes(1);
        expect(callbacks.onError).not.toHaveBeenCalled();
      });

      it('the frames are inert when no agent callbacks were registered', async () => {
        streamOf(
          'data: {"type":"agent_activity","version":1,"status":"started","operation":"read_source"}\n\n' +
            'data: {"type":"chunk","content":"still delivered"}\n\n' +
            'data: {"type":"done","queryId":"q1"}\n\n'
        );
        const onChunk = jest.fn();
        const onDone = jest.fn();
        const onError = jest.fn();
        chatbotService.submitQueryStream({ query: 'test' }, { onChunk, onDone, onError });
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(onChunk).toHaveBeenCalledWith('still delivered');
        expect(onDone).toHaveBeenCalledTimes(1);
        expect(onError).not.toHaveBeenCalled();
      });

      it('an unknown frame type falls through silently (additive-safe for the future)', async () => {
        streamOf(
          'data: {"type":"agent_hologram","version":1,"whatever":true}\n\n' +
            'data: {"type":"chunk","content":"unaffected"}\n\n' +
            'data: {"type":"done","queryId":"q2"}\n\n'
        );
        const onChunk = jest.fn();
        const onDone = jest.fn();
        const onError = jest.fn();
        chatbotService.submitQueryStream({ query: 'test' }, { onChunk, onDone, onError });
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(onChunk).toHaveBeenCalledWith('unaffected');
        expect(onDone).toHaveBeenCalledTimes(1);
        expect(onError).not.toHaveBeenCalled();
      });
    });
  });

  // -----------------------------------------------------------------------
  // submitQuery — branches
  // -----------------------------------------------------------------------
  describe('submitQuery — missing queryId and error logging', () => {
    it('skips updateQueryResponseTime when queryId is absent', async () => {
      mockPost.mockResolvedValue({
        data: { response: 'Answer without queryId' }
      });

      const result = await chatbotService.submitQuery({ query: 'test' });

      expect(mockPatch).not.toHaveBeenCalled();
      expect(result.response).toBe('Answer without queryId');
    });

    it('logs error with response data on failure', async () => {
      const spy = jest.spyOn(console, 'error').mockImplementation();
      const apiError = new Error('Request failed');
      apiError.response = { data: { error: 'INVALID_INPUT' } };
      mockPost.mockRejectedValue(apiError);

      await expect(chatbotService.submitQuery({ query: 'test' })).rejects.toThrow('Request failed');

      expect(spy).toHaveBeenCalledWith(
        'Error submitting query:',
        'Request failed',
        JSON.stringify({ error: 'INVALID_INPUT' }, null, 2)
      );
      spy.mockRestore();
    });

    it('logs error without response data on network failure', async () => {
      const spy = jest.spyOn(console, 'error').mockImplementation();
      mockPost.mockRejectedValue(new Error('Network Error'));

      await expect(chatbotService.submitQuery({ query: 'test' })).rejects.toThrow('Network Error');

      expect(spy).toHaveBeenCalledWith('Error submitting query:', 'Network Error', 'No response data');
      spy.mockRestore();
    });
  });

  // -----------------------------------------------------------------------
  // submitDecisionStream — the pause decision's resumed stream
  // -----------------------------------------------------------------------
  describe('submitDecisionStream', () => {
    beforeEach(() => {
      global.window = {
        APP_CONFIG: { apiUrl: 'http://localhost:3000/api' }
      };
    });

    afterEach(() => {
      global.fetch.mockRestore?.();
      delete global.window;
    });

    const flush = () => new Promise((resolve) => setTimeout(resolve, 100));

    it('POSTs the decision to the decision endpoint and consumes the resumed stream', async () => {
      // Production mutation flipped red: a wrong URL (the question
      // endpoint, an unencoded id, a missing /decision segment) misses the
      // endpoint the BFF contract pins; a body without the { decision }
      // wrapper earns DECISION_REQUIRED from the route.
      const mockFetch = jest.fn().mockResolvedValue({
        ok: true,
        body: {
          getReader: () => ({
            read: jest
              .fn()
              .mockResolvedValueOnce({
                done: false,
                value: new TextEncoder().encode(
                  'data: {"type":"agent_activity","status":"started","operation":"book_slot"}\n\n'
                )
              })
              .mockResolvedValueOnce({
                done: false,
                value: new TextEncoder().encode('data: {"type":"chunk","content":"resumed"}\n\n')
              })
              .mockResolvedValueOnce({
                done: false,
                value: new TextEncoder().encode('data: {"type":"done","queryId":"q-resumed"}\n\n')
              })
              .mockResolvedValueOnce({ done: true })
          })
        }
      });
      global.fetch = mockFetch;

      const onAgentActivity = jest.fn();
      const onChunk = jest.fn();
      const onDone = jest.fn();
      const onError = jest.fn();
      const controller = chatbotService.submitDecisionStream(
        'q-turn-1',
        'pause-1',
        { call_index: 0, approve: true },
        { onAgentActivity, onChunk, onDone, onError }
      );

      expect(controller).toBeInstanceOf(AbortController);
      await flush();

      expect(mockFetch).toHaveBeenCalledWith(
        // The base rides the adapter's ONE resolution (the same frozen base
        // every other call site in this service posts against).
        '/api/queries/q-turn-1/agent-pause/pause-1/decision',
        expect.objectContaining({
          method: 'POST',
          headers: expect.objectContaining({
            'Content-Type': 'application/json',
            Authorization: 'Bearer mock-token'
          }),
          body: JSON.stringify({ decision: { call_index: 0, approve: true } }),
          signal: controller.signal
        })
      );
      // The resumed stream drives the exact callbacks a question's stream
      // does — the consumption code is the question flow's sibling.
      expect(onAgentActivity).toHaveBeenCalledTimes(1);
      expect(onChunk).toHaveBeenCalledWith('resumed');
      expect(onDone).toHaveBeenCalledWith(expect.objectContaining({ type: 'done', queryId: 'q-resumed' }));
      expect(onError).not.toHaveBeenCalled();
    });

    it('a refusal (4xx) surfaces onError with the status', async () => {
      // Production mutation flipped red: swallowing the status (or treating
      // a 4xx as transport failure) breaks the caller's refused-vs-broken
      // contract the question stream already carries.
      global.fetch = jest.fn().mockResolvedValue({
        ok: false,
        status: 409,
        json: async () => ({ error: 'PAUSE_ALREADY_DECIDED', message: 'this pause was already decided — single use' })
      });

      const onError = jest.fn();
      const onDone = jest.fn();
      chatbotService.submitDecisionStream('q-turn-1', 'pause-1', { call_index: 0, approve: true }, { onError, onDone });
      await flush();

      expect(onError).toHaveBeenCalledTimes(1);
      const error = onError.mock.calls[0][0];
      expect(error.status).toBe(409);
      expect(error.message).toBe('this pause was already decided — single use');
      expect(onDone).not.toHaveBeenCalled();
    });

    it('handles abort signal and fires neither onAccepted nor onError', async () => {
      // Production invariant pinned: the store's deciding window (#2810)
      // rests on this catch swallowing the AbortError BEFORE any callback —
      // abortStream's clear is the only terminal of a POST aborted
      // mid-flight, and a callback here would race it.
      global.fetch = jest.fn().mockRejectedValue(Object.assign(new Error('Aborted'), { name: 'AbortError' }));

      const onAccepted = jest.fn();
      const onError = jest.fn();
      chatbotService.submitDecisionStream(
        'q-turn-1',
        'pause-1',
        { call_index: 0, approve: true },
        {
          onAccepted,
          onError
        }
      );
      await flush();

      expect(onAccepted).not.toHaveBeenCalled();
      expect(onError).not.toHaveBeenCalled();
    });
  });
});
