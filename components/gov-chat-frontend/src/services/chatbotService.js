// src/services/chatbotService.js - Chatbot Service
import { assertApiClient } from '../ports/api-client';
import httpApiClient from '../adapters/http';
import keycloakAuthService from './keycloakAuthService';

const apiClient = assertApiClient(httpApiClient, ['amend', 'create', 'urlFor']);

// The one thumb→rating mapping. The dialog's thumbs and the answer card's
// inline thumbs are the same gesture and must reach analytics as the same
// values; explicit star ratings pass through unchanged.
export const THUMB_RATINGS = { up: 5, down: 1 };

// The idle watch both stream entry points share: a silent stream never
// recovers on its own — silence past the budget aborts it and reports,
// so the UI leaves its thinking state.
function buildIdleWatch(controller, callbacks) {
  const idleMs = Number(window.APP_CONFIG?.streamIdleTimeoutMs) || 300000;
  let idleTimer = null;
  const clear = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = null;
  };
  const arm = () => {
    clear();
    idleTimer = setTimeout(() => {
      controller.abort();
      const error = new Error('The assistant is not responding — the request timed out.');
      error.code = 'STREAM_IDLE_TIMEOUT';
      callbacks.onError?.(error);
    }, idleMs);
  };
  return { arm, clear };
}

// The POST-open machinery both stream entry points share. #1820 (dead SSO
// session on the chat surface): the stream rides native fetch, not the
// axios instance — its 401s never reach the axios-instance's
// 401→refresh→escalate interceptor (adapters/http/axios-instance), so a
// session past its wall surfaced as endless processing
// errors with no login bounce. The contract, applied here: ONE silent
// refresh on a 401, one retried stream, then the same escalation arm on
// the terminal 401 — only a user the stored state reports gone/expired
// goes to login (one transient failure must never discard a good session —
// the 2026-10-11 ruling).
function openSsePost({ url, payload, controller }) {
  const token = keycloakAuthService.getAccessToken();

  const escalateDeadSession = async () => {
    try {
      const user = await keycloakAuthService.getUser();
      if ((!user || user.expired) && typeof window !== 'undefined') {
        await keycloakAuthService.login();
      }
    } catch (escalationError) {
      console.error('[ChatbotService] Session escalation failed:', escalationError.message);
    }
  };

  const recoverDeadSession = async () => {
    try {
      const refreshed = await keycloakAuthService.signinSilent();
      if (refreshed && refreshed.access_token) return refreshed.access_token;
    } catch (refreshError) {
      console.error('[ChatbotService] Token refresh failed:', refreshError.message);
    }
    return null;
  };

  const doFetch = (authToken) =>
    fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${authToken}`
      },
      body: JSON.stringify(payload),
      signal: controller.signal
    });

  const startStream = async (authToken, retried) => {
    const response = await doFetch(authToken);
    if (!response.ok) {
      // Read the body first, then throw once: the backend says why it
      // refused (an unsupported language, a validation error, a decided
      // pause), and that reason must reach the user instead of a bare
      // status code.
      //
      // The status travels with the error so the caller can tell a
      // refused request (4xx — the deployment is up, the request was not
      // acceptable) from a broken one (5xx — the deployment is down).
      const err = await response.json().catch(() => ({}));
      const error = new Error(err.message || `HTTP ${response.status}`);
      error.status = response.status;
      error.code = err.error;
      if (response.status === 401) {
        if (!retried) {
          const freshToken = await recoverDeadSession();
          if (freshToken) return startStream(freshToken, true);
        }
        // The terminal 401 — the retry's own, or the first when the
        // refresh yielded nothing. Escalate WITHOUT refreshing again: a
        // "successful" refresh carrying a clamped-to-death token lands
        // exactly here, and it must bounce, not loop.
        await escalateDeadSession();
      }
      throw error;
    }
    return response;
  };

  return startStream(token, false);
}

// The SSE frame consumption both stream entry points share: parse `data:`
// lines, dispatch on the frame type. Resolves when the stream ends.
function consumeSseStream(response, callbacks, idle) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let finished = false;

  function processChunk({ done, value }) {
    if (done) {
      // A transport-level close without a done frame is a failure —
      // otherwise the stream would sit open forever.
      if (!finished) {
        const error = new Error('The stream closed before the answer completed.');
        error.code = 'STREAM_ENDED';
        callbacks.onError?.(error);
      }
      return;
    }

    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop() || '';

    for (const line of lines) {
      const trimmed = line.trim();
      // Not a data line — SSE comments (the backend's keepalives)
      // fall through here too, and must not reset the idle watch.
      if (!trimmed.startsWith('data: ')) continue;

      try {
        const data = JSON.parse(trimmed.slice(6));
        idle.arm();
        switch (data.type) {
          case 'chunk':
            callbacks.onChunk?.(data.content);
            break;
          case 'metadata':
            callbacks.onMetadata?.(data);
            break;
          case 'translation':
            callbacks.onTranslation?.(data.content);
            break;
          case 'done':
            finished = true;
            idle.clear();
            callbacks.onDone?.(data);
            return;
          case 'error': {
            finished = true;
            idle.clear();
            // An empty frame message stays empty: the store's
            // generic floor renders it localized, and a hard-coded
            // developer string would surface as server prose. The
            // || '' keeps a JSON null from stringifying into the
            // status line.
            const error = new Error(data.message || '');
            error.fromServer = true;
            // The frame's own code rides the error: the store maps on the
            // terminal's code vocabulary.
            error.code = data.code;
            callbacks.onError?.(error);
            return;
          }
          // The additive agent-path frames:
          // forwarded to their optional callbacks and otherwise
          // inert — a client that never registered them behaves
          // exactly as the legacy client did.
          case 'agent_activity':
            callbacks.onAgentActivity?.(data);
            break;
          case 'agent_verdict':
            callbacks.onAgentVerdict?.(data);
            break;
          case 'agent_pause':
            callbacks.onAgentPause?.(data);
            break;
        }
      } catch {
        // Ignore JSON parse errors for non-data lines
      }
    }

    return reader.read().then(processChunk);
  }

  return reader.read().then(processChunk).finally(idle.clear);
}

export default {
  /**
   * Submit a query to the chatbot
   * @param {Object} queryData - Query data
   * @returns {Promise} Query result
   */
  async submitQuery(queryData) {
    try {
      const startTime = Date.now();

      const response = await apiClient.create('queries', {
        ...queryData,
        timestamp: new Date().toISOString()
      });

      if (response.data.response && response.data.response.startsWith('Error:')) {
        console.error('OPEA service error in response:', response.data.response);
        throw new Error(response.data.response);
      }

      const responseTime = Date.now() - startTime;

      const queryId = response.data.queryId;
      if (queryId) {
        await this.updateQueryResponseTime(queryId, responseTime);
        await this.markQueryAsAnswered(queryId, responseTime);
      }

      return response.data;
    } catch (error) {
      console.error(
        'Error submitting query:',
        error.message,
        error.response ? JSON.stringify(error.response.data, null, 2) : 'No response data'
      );
      throw error;
    }
  },

  /**
   * Submit a streaming query via SSE.
   * Uses native Fetch API (not axios) for streaming response support.
   * @param {Object} queryData - Query data
   * @param {Object} callbacks - { onChunk, onMetadata, onTranslation, onDone, onError,
   *   onAgentActivity, onAgentVerdict, onAgentPause } — the agent callbacks are
   *   optional; callers that do not pass them simply ignore the additive frames.
   * @returns {AbortController} Controller to cancel the stream
   */
  submitQueryStream(queryData, callbacks) {
    const controller = new AbortController();
    const baseUrl = apiClient.urlFor('');
<<<<<<< HEAD
=======
    const token = keycloakAuthService.getAccessToken();
>>>>>>> origin/main
    const url = `${baseUrl}/queries/stream`;

    // A silent stream never recovers on its own: when the assistant is
    // unreachable upstream the connection just stays open. Watch for
    // frames — any resets the watch; silence past the budget aborts the
    // stream and reports, so the UI leaves its thinking state. The
    // budget must outlast the backend's own LLM timeout (180 s) plus
    // retrieval, or a slow-but-healthy answer gets abandoned here.
    const idle = buildIdleWatch(controller, callbacks);
    idle.arm();

    const payload = {
      ...queryData,
      timestamp: new Date().toISOString()
    };

<<<<<<< HEAD
    openSsePost({ url, payload, controller })
      // openSsePost resolves only on an ok response — every refusal (and
      // the 401 recovery round's terminal 401) throws into the .catch below.
      .then((response) => consumeSseStream(response, callbacks, idle))
      .catch((error) => {
        idle.clear();
        if (error.name === 'AbortError') return;
        callbacks.onError?.(error);
=======
    // #1820 (dead SSO session on the chat surface): the stream rides native
    // fetch, not the axios instance — its 401s never reach the http adapter's
    // 401→refresh→escalate interceptor, so a session past its wall surfaced
    // as endless processing errors with no login bounce. The same contract,
    // applied here: ONE silent refresh on a 401, one retried stream, then
    // the same escalation arm on the terminal 401 — only a user the stored
    // state reports gone/expired goes to login (one transient failure must
    // never discard a good session — the 2026-10-11 ruling).
    const escalateDeadSession = async () => {
      try {
        const user = await keycloakAuthService.getUser();
        if ((!user || user.expired) && typeof window !== 'undefined') {
          await keycloakAuthService.login();
        }
      } catch (escalationError) {
        console.error('[ChatbotService] Session escalation failed:', escalationError.message);
      }
    };

    const recoverDeadSession = async () => {
      try {
        const refreshed = await keycloakAuthService.signinSilent();
        if (refreshed && refreshed.access_token) return refreshed.access_token;
      } catch (refreshError) {
        console.error('[ChatbotService] Token refresh failed:', refreshError.message);
      }
      return null;
    };

    const doFetch = (authToken) =>
      fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${authToken}`
        },
        body: JSON.stringify(payload),
        signal: controller.signal
>>>>>>> origin/main
      });

    return controller;
  },

  /**
   * Post a pause decision; the response IS the resumed run's SSE stream.
   * The same fetch contract, the same frame consumption as the question
   * stream — the resumed answer drives the exact callbacks a question's
   * stream does (the consumption code is the question flow's sibling).
   * @param {String} queryId - The paused turn's query id (the endpoint path)
   * @param {String} pauseId - The pause's id (the endpoint path)
   * @param {Object} decision - { call_index, approve?, chosen_option? }
   * @param {Object} callbacks - The same contract submitQueryStream takes,
   *   plus the optional `onAccepted`: fired once the POST returned 200 —
   *   BEFORE the first frame — and never on a refusal. The caller's reset
   *   (the card, the streaming state) rides here, not on the tap: the
   *   endpoint owns the single-use truth, and a refused decision must
   *   leave the turn exactly as it was.
   * @returns {AbortController} Controller to cancel the stream
   */
  submitDecisionStream(queryId, pauseId, decision, callbacks) {
    const controller = new AbortController();
    const baseUrl = apiClient.urlFor('');
    const url = `${baseUrl}/queries/${encodeURIComponent(queryId)}/agent-pause/${encodeURIComponent(pauseId)}/decision`;

    const idle = buildIdleWatch(controller, callbacks);
    idle.arm();

    openSsePost({ url, payload: { decision }, controller })
      // openSsePost resolves only on an ok response — onAccepted fires at
      // the server's acceptance, never on a 4xx/5xx/network failure.
      .then((response) => {
        callbacks.onAccepted?.();
        return consumeSseStream(response, callbacks, idle);
      })
      .catch((error) => {
        idle.clear();
        if (error.name === 'AbortError') return;
        callbacks.onError?.(error);
      });

    return controller;
  },

  /**
   * Update query response time
   * @param {String} queryId - Query ID
   * @param {Number} responseTime - Response time in milliseconds
   * @returns {Promise} Update result
   */
  async updateQueryResponseTime(queryId, responseTime) {
    try {
      const response = await apiClient.amend(`queries/${queryId}/responsetime`, {
        responseTime
      });
      return response.data;
    } catch (error) {
      console.error('Error updating query response time:', error);
      return null;
    }
  },

  /**
   * Mark a query as answered
   * @param {String} queryId - Query ID
   * @param {Number} responseTime - Response time in milliseconds
   * @returns {Promise} Update result
   */
  async markQueryAsAnswered(queryId, responseTime) {
    try {
      const response = await apiClient.amend(`queries/${queryId}/answered`, {
        responseTime
      });
      return response.data;
    } catch (error) {
      console.error('Error marking query as answered:', error);
      throw error;
    }
  },

  /**
   * Submit feedback for a query
   * @param {String} queryId - Query ID
   * @param {Object} feedback - Feedback data
   * @returns {Promise} Update result
   */
  async submitFeedback(queryId, feedback) {
    try {
      const response = await apiClient.create(`queries/${queryId}/feedback`, feedback);
      return response.data;
    } catch (error) {
      console.error('Error submitting feedback:', error);
      throw error;
    }
  }
};
