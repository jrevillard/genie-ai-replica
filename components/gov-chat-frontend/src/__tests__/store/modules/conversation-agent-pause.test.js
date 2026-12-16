'use strict';

// The agent_pause frame's store intake: the pause state lands on the
// STREAMING message verbatim, the decision action re-enters the streaming
// state and drives the resumed stream through the service, and the pause
// surface never reaches persistence (a reload loses the card by design —
// the pause lives on the queries record, never on a conversation).
const mockSubmitQueryStream = jest.fn(() => ({ abort: jest.fn(), signal: {} }));
const mockSubmitDecisionStream = jest.fn(() => ({ abort: jest.fn(), signal: {} }));

jest.mock('@/services/chatbotService', () => ({
  __esModule: true,
  default: {
    submitQueryStream: (...a) => mockSubmitQueryStream(...a),
    submitDecisionStream: (...a) => mockSubmitDecisionStream(...a)
  }
}));
jest.mock('@/services/documentFileService', () => ({
  __esModule: true,
  default: { getFileMetadata: jest.fn().mockRejectedValue(new Error('mocked')) }
}));
jest.mock('@/services/conceptService', () => ({
  __esModule: true,
  default: { resolveRepo: jest.fn().mockRejectedValue(new Error('mocked')) }
}));

const { createStore } = require('vuex');
const conversationModule = require('@/store/modules/conversation.js').default;
const { persistConversation, rehydrateConversation, STORAGE_KEY } = require('@/store/modules/conversation.js');
// The REAL status module — sendStream's metadata path commits its
// mutations, and the sibling conversation suite wires it the same way.
const statusModule = require('@/store/modules/status.js').default;

// The frame the BFF projects (Task 1's shape): the envelope is camelCase,
// the items stay the core's snake_case, forwarded verbatim.
const PAUSE_FRAME = {
  type: 'agent_pause',
  version: 1,
  pauseId: 'pause-1',
  kind: 'input',
  items: [{ tool: 'book_slot', label: 'Book the slot', argument_summary: 'slot=2026-12-01T10:00; room=alpha' }],
  options: ['10:00', '11:00'],
  mintedAt: 1700000000.5,
  lifetimeS: 3600
};

function createStoreWithConversation() {
  const store = createStore({
    modules: {
      conversation: { ...conversationModule, state: () => conversationModule.state() },
      status: { ...statusModule, state: () => ({ ...statusModule.state }) }
    }
  });
  return store;
}

function seedStreamingTurn(store) {
  store.commit('conversation/appendUserMessage', { sender: 'user', content: 'q', isSaved: false });
  store.commit('conversation/appendBotMessage', {
    sender: 'bot',
    content: '',
    timestamp: '2026-11-22T00:00:00.000Z',
    isSaved: false,
    metadata: {},
    isStreaming: true,
    translationFailed: false
  });
}

function lastMessage(store) {
  return store.state.conversation.conversations[store.state.conversation.openId].messages.at(-1);
}

// Dispatch sendStream and hand back the callbacks the service captured —
// the tests drive the stream through them exactly as the parser would.
async function startStream(store) {
  seedStreamingTurn(store);
  await store.dispatch('conversation/sendStream', { text: 'q' });
  expect(mockSubmitQueryStream).toHaveBeenCalledTimes(1);
  return mockSubmitQueryStream.mock.calls.at(-1)[1];
}

// A paused turn: the frame has been fed, and the done frame delivered the
// turn's queryId — the state a decision click reads.
async function startPausedTurn(store) {
  const callbacks = await startStream(store);
  callbacks.onAgentPause(PAUSE_FRAME);
  callbacks.onDone({ queryId: 'q-turn-1' });
  return callbacks;
}

describe('conversation store — agent pause', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    sessionStorage.clear();
  });

  describe('the frame intake', () => {
    it('an agent_pause frame sets the turn’s pause state on the streaming message', async () => {
      const store = createStoreWithConversation();
      const callbacks = await startStream(store);
      callbacks.onAgentPause(PAUSE_FRAME);
      const pause = lastMessage(store).agentPause;
      // The six scalars/collections the card renders, verbatim: the items
      // stay the core's snake_case rows (the client never re-derives).
      expect(pause.pauseId).toBe('pause-1');
      expect(pause.kind).toBe('input');
      expect(pause.items).toEqual(PAUSE_FRAME.items);
      expect(pause.options).toEqual(PAUSE_FRAME.options);
      expect(pause.mintedAt).toBe(1700000000.5);
      expect(pause.lifetimeS).toBe(3600);
    });

    it('a frame arriving with no bot message in flight writes nothing', () => {
      // Production mutation flipped red: dropping the last-is-bot guard
      // would write the pause onto a user message (or crash on an empty
      // transcript).
      const store = createStoreWithConversation();
      store.commit('conversation/appendUserMessage', { sender: 'user', content: 'q', isSaved: false });
      expect(() => store.commit('conversation/agentPauseFrame', PAUSE_FRAME)).not.toThrow();
      expect(lastMessage(store).agentPause).toBeUndefined();
    });
  });

  describe('the decision action', () => {
    it('the decision dispatch posts through the service; the reset lands on the SERVER’s acceptance', async () => {
      const store = createStoreWithConversation();
      await startPausedTurn(store);
      expect(mockSubmitDecisionStream).not.toHaveBeenCalled();

      store.dispatch('conversation/decideAgentPause', {
        queryId: 'q-turn-1',
        pauseId: 'pause-1',
        decision: { call_index: 0, approve: true }
      });

      // NOTHING moved yet: the card and the turn are exactly as the user
      // left them until the endpoint answers (production bug flipped red:
      // the reset ran BEFORE the POST, so any refusal left an empty errored
      // bubble and an unrecoverable turn while the server-side pause was
      // still live).
      expect(mockSubmitDecisionStream).toHaveBeenCalledTimes(1);
      const [queryId, pauseId, decision, callbacks] = mockSubmitDecisionStream.mock.calls.at(-1);
      expect(queryId).toBe('q-turn-1');
      expect(pauseId).toBe('pause-1');
      expect(decision).toEqual({ call_index: 0, approve: true });
      expect(callbacks.onChunk).toBeInstanceOf(Function);
      expect(callbacks.onDone).toBeInstanceOf(Function);
      let msg = lastMessage(store);
      expect(msg.agentPause).toBeDefined();
      expect(msg.isStreaming).toBe(false);
      const entry = store.state.conversation.conversations[store.state.conversation.openId];
      expect(entry.isStreaming).toBe(false);

      // The acceptance (the POST returned 200 — the resumed stream's start)
      // is what replaces the turn: streaming again, the pause surface gone,
      // the content reset (the beginAgentResume contract — dropping any of
      // these leaves a stale card or stale text streaming).
      callbacks.onAccepted();
      msg = lastMessage(store);
      expect(msg.agentPause).toBeUndefined();
      expect(msg.isStreaming).toBe(true);
      expect(msg.content).toBe('');
      expect(entry.isStreaming).toBe(true);
      expect(entry.streamingQueryId).toBeNull();
    });

    it('a refusal (409) leaves the card and the partial content intact — the pause stays live, a retry is possible', async () => {
      // Production mutation flipped red: the pre-POST reset wiped the card
      // and the partial text before the endpoint refused, and failStream
      // filled the emptied bubble with the error — an unrecoverable empty
      // errored turn.
      const store = createStoreWithConversation();
      await startPausedTurn(store);
      lastMessage(store).content = 'Let me check the calendar…';

      store.dispatch('conversation/decideAgentPause', {
        queryId: 'q-turn-1',
        pauseId: 'pause-1',
        decision: { call_index: 0, approve: true }
      });
      const callbacks = mockSubmitDecisionStream.mock.calls.at(-1)[3];
      const refused = new Error('this pause was already decided — single use');
      refused.status = 409;
      refused.code = 'PAUSE_ALREADY_DECIDED';
      callbacks.onError(refused);

      const msg = lastMessage(store);
      expect(msg.agentPause).toBeDefined();
      expect(msg.content).toBe('Let me check the calendar…');
      expect(msg.isStreaming).toBe(false);
      const entry = store.state.conversation.conversations[store.state.conversation.openId];
      expect(entry.isStreaming).toBe(false);
    });

    it('a network error leaves the card and the partial content intact', async () => {
      const store = createStoreWithConversation();
      await startPausedTurn(store);
      lastMessage(store).content = 'Let me check the calendar…';

      store.dispatch('conversation/decideAgentPause', {
        queryId: 'q-turn-1',
        pauseId: 'pause-1',
        decision: { call_index: 0, approve: true }
      });
      const callbacks = mockSubmitDecisionStream.mock.calls.at(-1)[3];
      callbacks.onError(new TypeError('Failed to fetch'));

      const msg = lastMessage(store);
      expect(msg.agentPause).toBeDefined();
      expect(msg.content).toBe('Let me check the calendar…');
    });

    it('an incomplete dispatch is refused before any state moves', async () => {
      // Production mutation flipped red: dropping the payload guard would
      // flip the turn into streaming and wipe the pause with no request
      // ever sent — an unrecoverable turn.
      const store = createStoreWithConversation();
      await startPausedTurn(store);
      store.dispatch('conversation/decideAgentPause', { pauseId: 'pause-1', decision: { call_index: 0 } });
      expect(mockSubmitDecisionStream).not.toHaveBeenCalled();
      expect(lastMessage(store).agentPause).toBeDefined();
      expect(lastMessage(store).isStreaming).toBe(false);
    });

    it('the resumed stream’s frames drive the same intake as a question’s', async () => {
      const store = createStoreWithConversation();
      await startPausedTurn(store);
      store.dispatch('conversation/decideAgentPause', {
        queryId: 'q-turn-1',
        pauseId: 'pause-1',
        decision: { call_index: 0, chosen_option: '10:00' }
      });
      const callbacks = mockSubmitDecisionStream.mock.calls.at(-1)[3];
      callbacks.onAccepted();
      callbacks.onChunk('the resumed answer');
      callbacks.onMetadata({ confidence_score: 0.9, source_documents: [] });
      callbacks.onDone({ queryId: 'q-resumed' });
      const msg = lastMessage(store);
      expect(msg.content).toBe('the resumed answer');
      expect(msg.queryId).toBe('q-resumed');
      expect(msg.isStreaming).toBe(false);
      const entry = store.state.conversation.conversations[store.state.conversation.openId];
      expect(entry.isStreaming).toBe(false);
      expect(entry.streamingQueryId).toBe('q-resumed');
    });

    // ── r2: the decision surface against concurrent turns and double-taps ──

    it('the in-flight flag is set on dispatch and cleared on the acceptance and on the refusal', async () => {
      const store = createStoreWithConversation();
      await startPausedTurn(store);

      store.dispatch('conversation/decideAgentPause', {
        queryId: 'q-turn-1',
        pauseId: 'pause-1',
        decision: { call_index: 0, approve: true }
      });
      // Set synchronously on the dispatch — the window the card's buttons
      // disable over and the send guard reads.
      expect(store.state.conversation.agentPauseDeciding).toBe(true);

      const callbacks = mockSubmitDecisionStream.mock.calls.at(-1)[3];
      callbacks.onAccepted();
      expect(store.state.conversation.agentPauseDeciding).toBe(false);

      // A second decision on the same card surface (another pause later in
      // the session): the flag clears on the refusal too — a stuck flag
      // would lock the composer and the card forever.
      store.commit('conversation/agentPauseFrame', PAUSE_FRAME);
      store.dispatch('conversation/decideAgentPause', {
        queryId: 'q-turn-1',
        pauseId: 'pause-1',
        decision: { call_index: 0, approve: true }
      });
      expect(store.state.conversation.agentPauseDeciding).toBe(true);
      mockSubmitDecisionStream.mock.calls.at(-1)[3].onError(
        Object.assign(new Error('the pause expired — its minted lifetime was 3600 seconds'), {
          status: 410,
          code: 'PAUSE_EXPIRED'
        })
      );
      expect(store.state.conversation.agentPauseDeciding).toBe(false);
    });

    it('a duplicate decision (409 already decided) terminates silently — the winner owns the stream', async () => {
      // Production bug flipped red: the double-tap loser's shared onError
      // ran failStream on the WINNER's in-flight resumed stream —
      // isError:true mid-answer, the spinner gone, a Retry button over a
      // successful booking (finishStream never re-ran on the corrupted
      // turn). The already-decided answer is a no-op terminate: the loser
      // never opened an SSE, the winner's state is untouched.
      const store = createStoreWithConversation();
      await startPausedTurn(store);

      // The winning decision is accepted; the resumed stream is in flight.
      store.dispatch('conversation/decideAgentPause', {
        queryId: 'q-turn-1',
        pauseId: 'pause-1',
        decision: { call_index: 0, approve: true }
      });
      mockSubmitDecisionStream.mock.calls.at(-1)[3].onAccepted();
      const entry = store.state.conversation.conversations[store.state.conversation.openId];
      expect(entry.isStreaming).toBe(true);
      lastMessage(store).content = 'the resumed answer so far…';

      // The double-tap loser's POST answers 409 already decided.
      store.dispatch('conversation/decideAgentPause', {
        queryId: 'q-turn-1',
        pauseId: 'pause-1',
        decision: { call_index: 0, approve: false }
      });
      mockSubmitDecisionStream.mock.calls.at(-1)[3].onError(
        Object.assign(new Error('this pause was already decided — single use'), {
          status: 409,
          code: 'PAUSE_ALREADY_DECIDED'
        })
      );

      const msg = lastMessage(store);
      expect(msg.isError).toBeFalsy();
      expect(msg.isStreaming).toBe(true);
      expect(msg.content).toBe('the resumed answer so far…');
      expect(entry.isStreaming).toBe(true);
    });

    it('a decision refusal (410) renders the backend’s reason on the card and never arms the question Retry', async () => {
      // Production bug flipped red: a refusal outside already-decided fell
      // through to the shared 4xx branch — the generic processingError
      // wording (the backend's deliberate reason dropped) plus isError,
      // which renders the question's Retry affordance over a card that IS
      // the retry.
      const store = createStoreWithConversation();
      await startPausedTurn(store);
      lastMessage(store).content = 'Let me check the calendar…';

      store.dispatch('conversation/decideAgentPause', {
        queryId: 'q-turn-1',
        pauseId: 'pause-1',
        decision: { call_index: 0, approve: true }
      });
      mockSubmitDecisionStream.mock.calls.at(-1)[3].onError(
        Object.assign(new Error('the pause expired — its minted lifetime was 3600 seconds'), {
          status: 410,
          code: 'PAUSE_EXPIRED'
        })
      );

      const msg = lastMessage(store);
      expect(msg.agentPause).toBeDefined();
      // The backend's reason, verbatim — the mobile twin shows it too.
      expect(msg.agentPause.refusal).toBe('the pause expired — its minted lifetime was 3600 seconds');
      // The card stays; the question's Retry affordance (isError) is not
      // armed — the retry IS the card.
      expect(msg.isError).toBeFalsy();
      expect(msg.isStreaming).toBe(false);
      const entry = store.state.conversation.conversations[store.state.conversation.openId];
      expect(entry.isStreaming).toBe(false);
    });

    it('the resume reset targets the pause-carrying message, never a newer turn’s placeholder', async () => {
      // Production bug flipped red: beginAgentResume reset .at(-1), so a
      // message newer than the card (a send that raced the decision) took
      // the wipe — its placeholder emptied and the resumed answer written
      // over it.
      const store = createStoreWithConversation();
      await startPausedTurn(store);
      store.commit('conversation/appendBotMessage', {
        sender: 'bot',
        content: 'a newer turn in flight',
        isSaved: false,
        metadata: {},
        isStreaming: true,
        translationFailed: false
      });

      store.dispatch('conversation/decideAgentPause', {
        queryId: 'q-turn-1',
        pauseId: 'pause-1',
        decision: { call_index: 0, approve: true }
      });
      mockSubmitDecisionStream.mock.calls.at(-1)[3].onAccepted();

      const entry = store.state.conversation.conversations[store.state.conversation.openId];
      const msgs = entry.messages;
      const pauseMsg = msgs[msgs.length - 2];
      const newer = msgs[msgs.length - 1];
      // The PAUSE-carrying message is the one reset.
      expect(pauseMsg.agentPause).toBeUndefined();
      expect(pauseMsg.content).toBe('');
      expect(pauseMsg.isStreaming).toBe(true);
      // The newer placeholder untouched.
      expect(newer.content).toBe('a newer turn in flight');
    });

    // ── #2419 half b: the in-stream refusal re-opens the pause ──

    it('an AGENT_RESUME_REFUSED terminal restores the card with the reason and the pause is decidable again', async () => {
      // The decision was accepted (card dismissed), then the resumed run
      // refused in-stream: the server reverted the decision, so the client
      // must put the card back instead of losing it.
      const store = createStoreWithConversation();
      await startPausedTurn(store);
      store.dispatch('conversation/decideAgentPause', {
        queryId: 'q-turn-1',
        pauseId: 'pause-1',
        decision: { call_index: 0, approve: true }
      });
      const callbacks = mockSubmitDecisionStream.mock.calls.at(-1)[3];
      callbacks.onAccepted();
      // The acceptance dismissed the card.
      expect(lastMessage(store).agentPause).toBeUndefined();

      callbacks.onError(
        Object.assign(new Error('the pause path is not served by this deployment'), {
          fromServer: true,
          code: 'AGENT_RESUME_REFUSED'
        })
      );

      const msg = lastMessage(store);
      expect(msg.agentPause).toBeDefined();
      expect(msg.agentPause.pauseId).toBe('pause-1');
      expect(msg.agentPause.refusal).toBe('the pause path is not served by this deployment');
      expect(msg.isStreaming).toBe(false);
      // No error affordance: the card IS the retry.
      expect(msg.isError).toBeFalsy();
      const entry = store.state.conversation.conversations[store.state.conversation.openId];
      expect(entry.isStreaming).toBe(false);
      // The deployment answered, so the status stays online.
      expect(store.state.status.online).toBe(true);
      // Nothing is set aside anymore: a second refusal has nothing to restore.
      expect(store.state.conversation.resumePause).toBeNull();
    });

    it('a refusal restores the partial answer the acceptance wiped', async () => {
      const store = createStoreWithConversation();
      await startPausedTurn(store);
      lastMessage(store).content = 'Let me check the calendar…';
      store.dispatch('conversation/decideAgentPause', {
        queryId: 'q-turn-1',
        pauseId: 'pause-1',
        decision: { call_index: 0, approve: true }
      });
      const callbacks = mockSubmitDecisionStream.mock.calls.at(-1)[3];
      callbacks.onAccepted();
      // The acceptance reset the turn for the resumed answer.
      expect(lastMessage(store).content).toBe('');

      callbacks.onError(
        Object.assign(new Error('the pause path is not served'), { fromServer: true, code: 'AGENT_RESUME_REFUSED' })
      );

      // What the user had already read is back, beside the card.
      expect(lastMessage(store).content).toBe('Let me check the calendar…');
      expect(lastMessage(store).agentPause).toBeDefined();
    });

    it('a late AGENT_RESUME_REFUSED after a Stop stays online and restores nothing', async () => {
      // Stop abandoned the set-aside pause; the refusal frame is delivered
      // anyway. It is still a server-sent refusal: the deployment answered,
      // so it must never be marked offline.
      const store = createStoreWithConversation();
      await startPausedTurn(store);
      store.dispatch('conversation/decideAgentPause', {
        queryId: 'q-turn-1',
        pauseId: 'pause-1',
        decision: { call_index: 0, approve: true }
      });
      const callbacks = mockSubmitDecisionStream.mock.calls.at(-1)[3];
      callbacks.onAccepted();
      store.dispatch('conversation/abortStream');
      expect(store.state.conversation.resumePause).toBeNull();
      // A previous failure marked the deployment offline: the refusal is
      // still a server answer and must bring the pill back online.
      store.commit('status/setOffline', 'down', { root: true });
      expect(store.state.status.online).toBe(false);

      callbacks.onError(
        Object.assign(new Error('the pause path is not served'), { fromServer: true, code: 'AGENT_RESUME_REFUSED' })
      );

      expect(store.state.status.online).toBe(true);
      for (const msg of store.state.conversation.conversations[store.state.conversation.openId].messages) {
        expect(msg.agentPause).toBeUndefined();
      }
    });

    it('an ordinary failure after the acceptance spends the set-aside pause', async () => {
      const store = createStoreWithConversation();
      await startPausedTurn(store);
      store.dispatch('conversation/decideAgentPause', {
        queryId: 'q-turn-1',
        pauseId: 'pause-1',
        decision: { call_index: 0, approve: true }
      });
      const callbacks = mockSubmitDecisionStream.mock.calls.at(-1)[3];
      callbacks.onAccepted();
      callbacks.onError(new TypeError('Failed to fetch'));

      // The ordinary path handles the turn; the card does not resurface.
      expect(lastMessage(store).agentPause).toBeUndefined();
      expect(store.state.conversation.resumePause).toBeNull();
    });

    it('a completed resumed run spends the set-aside pause', async () => {
      const store = createStoreWithConversation();
      await startPausedTurn(store);
      store.dispatch('conversation/decideAgentPause', {
        queryId: 'q-turn-1',
        pauseId: 'pause-1',
        decision: { call_index: 0, approve: true }
      });
      const callbacks = mockSubmitDecisionStream.mock.calls.at(-1)[3];
      callbacks.onAccepted();
      callbacks.onChunk('the resumed answer');
      callbacks.onDone({ queryId: 'q-resumed' });

      expect(store.state.conversation.resumePause).toBeNull();
    });

    it('a fresh send abandons the set-aside resume: a late refusal cannot resurrect the card', async () => {
      const store = createStoreWithConversation();
      await startPausedTurn(store);
      store.dispatch('conversation/decideAgentPause', {
        queryId: 'q-turn-1',
        pauseId: 'pause-1',
        decision: { call_index: 0, approve: true }
      });
      const staleCallbacks = mockSubmitDecisionStream.mock.calls.at(-1)[3];
      staleCallbacks.onAccepted();
      expect(store.state.conversation.resumePause).not.toBeNull();

      // The user moves on: a new question supersedes the resumed stream.
      await store.dispatch('conversation/sendStream', { text: 'a different question' });
      expect(store.state.conversation.resumePause).toBeNull();

      // The superseded stream's refusal arrives late: nothing re-opens.
      staleCallbacks.onError(
        Object.assign(new Error('the pause path is not served'), { code: 'AGENT_RESUME_REFUSED' })
      );
      for (const msg of store.state.conversation.conversations[store.state.conversation.openId].messages) {
        expect(msg.agentPause).toBeUndefined();
      }
    });
  });

  describe('the abandoned pause', () => {
    it('a fresh send abandons a pending pause', async () => {
      // Production mutation flipped red: dropping abandonAgentPause from
      // sendStream leaves the old card rendered under the new turn.
      const store = createStoreWithConversation();
      await startPausedTurn(store);
      await store.dispatch('conversation/sendStream', { text: 'a different question' });
      expect(lastMessage(store).agentPause).toBeUndefined();
    });

    it('abandons the pause on the message that HOLDS it, never only the last one', async () => {
      // Production bug flipped red: abandonAgentPause deleted agentPause only
      // from the LAST message, but the send flow pushes the user message and
      // the new bot placeholder BEFORE dispatching sendStream. With a pending
      // pause, the holder is never last: the stale card survived, stayed
      // decidable, and deciding it wrote the resumed answer into the newer
      // turn's placeholder (appendChunk writes messages.at(-1)).
      const store = createStoreWithConversation();
      await startPausedTurn(store);
      const messages = store.state.conversation.conversations[store.state.conversation.openId].messages;
      const holder = messages.find((m) => m.agentPause);
      expect(holder).toBeDefined();
      // The send flow (ChatBotComponent) pushes the user message and the new
      // bot placeholder BEFORE dispatching sendStream.
      store.commit('conversation/appendUserMessage', { sender: 'user', content: 'next', isSaved: false });
      store.commit('conversation/appendBotMessage', {
        sender: 'bot',
        content: '',
        isSaved: false,
        metadata: {},
        isStreaming: true,
        translationFailed: false
      });
      expect(holder).not.toBe(messages.at(-1));

      await store.dispatch('conversation/sendStream', { text: 'a different question' });

      expect(holder.agentPause).toBeUndefined();
      for (const m of messages) expect(m.agentPause).toBeUndefined();
    });

    it('an abort abandons a pending pause', async () => {
      // Production mutation flipped red: dropping abandonAgentPause from
      // abortStream leaves the card up on a turn whose stream is dead.
      const store = createStoreWithConversation();
      await startPausedTurn(store);
      store.dispatch('conversation/abortStream');
      expect(lastMessage(store).agentPause).toBeUndefined();
    });
  });

  describe('the nothing-persisted guarantee (the reload posture)', () => {
    it('the stored payload never carries the pause surface', async () => {
      // Production mutation flipped red: dropping the agentPause strip from
      // persistConversation puts the card back after a reload — exactly the
      // persistence the posture forbids.
      const store = createStoreWithConversation();
      await startPausedTurn(store);
      persistConversation(store.state.conversation);
      const payload = JSON.parse(sessionStorage.getItem(STORAGE_KEY));
      const stored = payload.conversations[store.state.conversation.openId].messages;
      for (const msg of stored) expect(msg.agentPause).toBeUndefined();
    });

    it('a payload that somehow carried a pause rehydrates without it', async () => {
      // Production mutation flipped red: dropping the rehydrate strip makes
      // a legacy/foreign payload resurrect the card.
      const store = createStoreWithConversation();
      seedStreamingTurn(store);
      sessionStorage.setItem(
        STORAGE_KEY,
        JSON.stringify({
          openId: store.state.conversation.openId,
          conversations: {
            [store.state.conversation.openId]: {
              messages: [
                { sender: 'user', content: 'q', timestamp: '2026-11-22T00:00:00.000Z' },
                {
                  sender: 'bot',
                  content: '',
                  timestamp: '2026-11-22T00:00:01.000Z',
                  agentPause: { pauseId: 'pause-1', kind: 'input', items: [], options: [] }
                }
              ],
              relatedDocuments: [],
              selectedContextItems: [],
              lastSavedState: { messages: [], contextItems: [] },
              conversationId: null,
              title: '',
              isStreaming: false
            }
          }
        })
      );
      rehydrateConversation(store.state.conversation);
      for (const msg of store.state.conversation.conversations[store.state.conversation.openId].messages) {
        expect(msg.agentPause).toBeUndefined();
      }
    });
  });
});
