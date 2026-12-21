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
const {
  persistConversation,
  rehydrateConversation,
  isStorableTurn,
  STORAGE_KEY
} = require('@/store/modules/conversation.js');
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

    it('the frame’s own queryId survives a terminal that carries none', async () => {
      // The decision endpoint is keyed by BOTH ids. The message used to learn
      // its queryId only from the terminal `done`, which a newer send can
      // legally preempt (abortStream, keepPause) — the card then stayed
      // disabled forever. The frame carries the key, so the intake stamps it
      // and the card is decidable as soon as the turn settles.
      const store = createStoreWithConversation();
      const callbacks = await startStream(store);
      callbacks.onAgentPause({ ...PAUSE_FRAME, queryId: 'q-turn-1' });
      callbacks.onDone({ queryId: undefined });
      const msg = lastMessage(store);
      expect(msg.queryId).toBe('q-turn-1');
      expect(store.getters['conversation/agentPauseDecidable'](msg)).toBe(true);
    });

    it('a frame without a usable pause id mounts no card (#2933)', async () => {
      // Every button of such a card is disabled forever with no message:
      // the decision POST is keyed by the pause id, so the card can never
      // be decided. Skip the mount and leave the turn to its interrupted
      // path.
      const store = createStoreWithConversation();
      await startStream(store);
      for (const pauseId of [undefined, null, 42, '']) {
        store.commit('conversation/agentPauseFrame', { ...PAUSE_FRAME, pauseId });
        expect(lastMessage(store).agentPause).toBeUndefined();
      }
      // A well-formed frame still mounts.
      store.commit('conversation/agentPauseFrame', PAUSE_FRAME);
      expect(lastMessage(store).agentPause.pauseId).toBe('pause-1');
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

    it('an id-less frame mounts no card and marks the turn interrupted (#2944)', async () => {
      // Production mutation flipped red: an id-less frame can never be
      // decided (every decision endpoint is keyed by the pause id), so
      // mounting the card is a permanently-dead surface (#2933) — and
      // letting the stream settle it as a normal completion leaves a
      // truncated partial answer with no error row and no Retry (#2944).
      const store = createStoreWithConversation();
      const callbacks = await startStream(store);
      store.commit('conversation/appendChunk', 'partial ');
      callbacks.onAgentPause({ ...PAUSE_FRAME, pauseId: undefined });
      const msg = lastMessage(store);
      expect(msg.agentPause).toBeUndefined();
      // The interrupted marker, live: the message reads as errored (the
      // error row + Retry affordance render from it) and the partial
      // answer the user was reading stays.
      expect(msg.isError).toBe(true);
      expect(msg.isStreaming).toBe(false);
      expect(msg.content).toBe('partial ');
      expect(store.state.conversation.conversations[store.state.conversation.openId].isStreaming).toBe(false);
      // The stream's own terminal still lands after the pause: the turn
      // must stay interrupted through it, never flip back to a
      // completion.
      callbacks.onDone({ queryId: 'q-turn-1' });
      expect(lastMessage(store).isError).toBe(true);
    });

    it('an id-less frame drops a previously mounted card — an interrupted turn keeps no decidable surface', async () => {
      // The malformed-frame twin of the abort posture (markInterrupted +
      // abandonAgentPause): a second, id-less frame in the same turn ends
      // the turn interrupted; the card an earlier frame mounted must not
      // stay decidable beside the error row.
      const store = createStoreWithConversation();
      const callbacks = await startStream(store);
      callbacks.onAgentPause(PAUSE_FRAME);
      expect(lastMessage(store).agentPause).toBeDefined();
      callbacks.onAgentPause({ ...PAUSE_FRAME, pauseId: undefined });
      expect(lastMessage(store).agentPause).toBeUndefined();
      expect(lastMessage(store).isError).toBe(true);
    });

    it('an id-less frame aborts the live stream, the way the abort does', async () => {
      // The interruption releases the send guard (entry.isStreaming=false)
      // before the stream's own terminal lands: were the stream left
      // alive, its `done` could commit onto a turn the user starts in
      // that gap (the old queryId stamped on the new placeholder). The
      // undecidable frame kills the controller, exactly like abortStream.
      const store = createStoreWithConversation();
      const callbacks = await startStream(store);
      callbacks.onAgentPause({ ...PAUSE_FRAME, pauseId: undefined });
      const controller = mockSubmitQueryStream.mock.results.at(-1).value;
      expect(controller.abort).toHaveBeenCalledTimes(1);
    });

    it('a whitespace-only pause id is undecidable too', async () => {
      // " " strings through the decision endpoints as %20 and serves
      // nothing: the same dead surface a missing id would mount.
      const store = createStoreWithConversation();
      const callbacks = await startStream(store);
      callbacks.onAgentPause({ ...PAUSE_FRAME, pauseId: '   ' });
      const msg = lastMessage(store);
      expect(msg.agentPause).toBeUndefined();
      expect(msg.isError).toBe(true);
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

    // Both error shapes the non-refused branch takes: a status-less transport
    // error and a 5xx. The 5xx pins the refusal boundary's upper bound
    // (isRefusedRequest is 4xx-only) on this path.
    it.each([
      ['a transport error', () => new TypeError('Failed to fetch')],
      ['a 5xx', () => Object.assign(new Error('bad gateway'), { status: 502 })]
    ])('%s leaves the card and the partial content intact', async (_label, makeError) => {
      const store = createStoreWithConversation();
      await startPausedTurn(store);
      lastMessage(store).content = 'Let me check the calendar…';

      store.dispatch('conversation/decideAgentPause', {
        queryId: 'q-turn-1',
        pauseId: 'pause-1',
        decision: { call_index: 0, approve: true }
      });
      const callbacks = mockSubmitDecisionStream.mock.calls.at(-1)[3];
      callbacks.onError(makeError());

      const msg = lastMessage(store);
      expect(msg.agentPause).toBeDefined();
      expect(msg.content).toBe('Let me check the calendar…');
      // The card IS the retry: the failure never arms the question-level
      // Retry over it, and the window closes so the card stays decidable.
      expect(msg.isError).toBeFalsy();
      expect(store.state.conversation.agentPauseDeciding).toBe(false);
      // The transport wording still reaches the user through the offline
      // status line (a refusal would keep the deployment online).
      expect(store.state.status.online).toBe(false);
    });

    it('a second decision dispatch while one POST is in flight is refused by the store (#2923)', async () => {
      // The component's disabled binding is the UI contract; the store is
      // the API defense. A second POST would overwrite activeController
      // and orphan the first stream.
      const store = createStoreWithConversation();
      await startPausedTurn(store);
      store.dispatch('conversation/decideAgentPause', {
        queryId: 'q-turn-1',
        pauseId: 'pause-1',
        decision: { call_index: 0, approve: true }
      });
      expect(store.state.conversation.agentPauseDeciding).toBe(true);

      store.dispatch('conversation/decideAgentPause', {
        queryId: 'q-turn-1',
        pauseId: 'pause-1',
        decision: { call_index: 0, approve: false }
      });
      expect(mockSubmitDecisionStream).toHaveBeenCalledTimes(1);

      // The first POST's terminal clears the window.
      mockSubmitDecisionStream.mock.calls.at(-1)[3].onError(Object.assign(new Error('HTTP 409'), { status: 409 }));
      expect(store.state.conversation.agentPauseDeciding).toBe(false);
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

    it('abortStream during the deciding window clears the flag — the aborted POST settles silently', async () => {
      // Production bug flipped red: abortStream also kills the decision
      // POST inside the deciding window, and the service's catch swallows
      // the AbortError before any callback — the flag has no other
      // terminal. Full invariant: the abortStream comment in
      // store/modules/conversation.js.
      const store = createStoreWithConversation();
      await startPausedTurn(store);
      store.dispatch('conversation/decideAgentPause', {
        queryId: 'q-turn-1',
        pauseId: 'pause-1',
        decision: { call_index: 0, approve: true }
      });
      expect(store.state.conversation.agentPauseDeciding).toBe(true);

      store.dispatch('conversation/abortStream');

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

    it('a second device’s 409 already decided renders the refusal on its card (#2875)', async () => {
      // The winner was ANOTHER device or tab: nothing local was accepted,
      // so this card is still on screen and enabled. Before #2875 the bare
      // `return` left it clickable with no feedback and every re-tap failed
      // identically in silence. The refusal renders like every other 4xx,
      // and failStream still never runs (the winner's stream is not ours).
      const store = createStoreWithConversation();
      await startPausedTurn(store);
      lastMessage(store).content = 'Let me check the calendar…';

      store.dispatch('conversation/decideAgentPause', {
        queryId: 'q-turn-1',
        pauseId: 'pause-1',
        decision: { call_index: 0, approve: true }
      });
      mockSubmitDecisionStream.mock.calls.at(-1)[3].onError(
        Object.assign(new Error('this pause was already decided — single use'), {
          status: 409,
          code: 'PAUSE_ALREADY_DECIDED'
        })
      );

      const msg = lastMessage(store);
      expect(msg.agentPause).toBeDefined();
      expect(msg.agentPause.refusal).toBe('this pause was already decided — single use');
      expect(msg.content).toBe('Let me check the calendar…');
      expect(msg.isError).toBeFalsy();
      expect(msg.isStreaming).toBe(false);
      expect(store.state.conversation.agentPauseDeciding).toBe(false);
    });

    it('a 409 already decided without a server reason falls back to the catalogue wording', async () => {
      // The real service shape when the refusal body carries no message:
      // openSsePost throws `HTTP 409` (plus status and code). That status
      // placeholder must not reach the card as the reason.
      const store = createStoreWithConversation();
      await startPausedTurn(store);

      store.dispatch('conversation/decideAgentPause', {
        queryId: 'q-turn-1',
        pauseId: 'pause-1',
        decision: { call_index: 0, approve: true }
      });
      mockSubmitDecisionStream.mock.calls
        .at(-1)[3]
        .onError(Object.assign(new Error('HTTP 409'), { status: 409, code: 'PAUSE_ALREADY_DECIDED' }));

      const msg = lastMessage(store);
      expect(msg.agentPause.refusal).toBe('The decision could not be delivered. Please try again.');
      expect(msg.isError).toBeFalsy();
    });

    it('a plain 409 without a code is a refusal too, and its status-only message is replaced', async () => {
      const store = createStoreWithConversation();
      await startPausedTurn(store);

      store.dispatch('conversation/decideAgentPause', {
        queryId: 'q-turn-1',
        pauseId: 'pause-1',
        decision: { call_index: 0, approve: true }
      });
      mockSubmitDecisionStream.mock.calls.at(-1)[3].onError(Object.assign(new Error('HTTP 409'), { status: 409 }));

      const msg = lastMessage(store);
      expect(msg.agentPause.refusal).toBe('The decision could not be delivered. Please try again.');
      expect(msg.isError).toBeFalsy();
    });

    it('a bare PAUSE_ALREADY_DECIDED code with no 4xx status is still a refusal, never a stream failure', async () => {
      // The code check exists for exactly this shape: without it the error
      // falls to the shared handler, which marks the winner's stream errored.
      const store = createStoreWithConversation();
      await startPausedTurn(store);

      store.dispatch('conversation/decideAgentPause', {
        queryId: 'q-turn-1',
        pauseId: 'pause-1',
        decision: { call_index: 0, approve: true }
      });
      mockSubmitDecisionStream.mock.calls
        .at(-1)[3]
        .onError(Object.assign(new Error('already decided'), { code: 'PAUSE_ALREADY_DECIDED' }));

      const msg = lastMessage(store);
      expect(msg.agentPause.refusal).toBe('already decided');
      expect(msg.isError).toBeFalsy();
      expect(msg.isStreaming).toBe(false);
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
      // The newer turn owns the conversation-level streaming state, as a live
      // stream would set it.
      store.commit('conversation/setStreaming', { isStreaming: true, streamingQueryId: null });

      store.dispatch('conversation/decideAgentPause', {
        queryId: 'q-turn-1',
        pauseId: 'pause-1',
        decision: { call_index: 0, approve: true }
      });
      const callbacks = mockSubmitDecisionStream.mock.calls.at(-1)[3];
      callbacks.onAccepted();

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

      // The stream agrees with the reset: every resumed frame lands on the
      // pause-carrying message, never on the newer turn (#2922).
      callbacks.onChunk('the resumed answer');
      // A non-owning stream's activity frames never drive the open line.
      callbacks.onAgentActivity({ operation: 'tool', status: 'running' });
      expect(store.state.conversation.agentActivity.operation).toBeNull();
      callbacks.onMetadata({ confidence_score: 0.9, source_documents: [] });
      callbacks.onDone({ queryId: 'q-resumed' });
      expect(pauseMsg.content).toBe('the resumed answer');
      expect(pauseMsg.metadata.confidence_score).toBe(0.9);
      expect(pauseMsg.queryId).toBe('q-resumed');
      expect(pauseMsg.isStreaming).toBe(false);
      expect(newer.content).toBe('a newer turn in flight');
      expect(newer.metadata).toEqual({});
      expect(newer.queryId).toBeUndefined();
      expect(newer.isStreaming).toBe(true);
      // The newer turn owns the conversation-level streaming state and the
      // activity line: the resumed stream neither clears nor latches them.
      expect(entry.isStreaming).toBe(true);
      expect(store.state.conversation.agentActivity.collapsed).toBe(false);
    });

    // Decide in conversation A, then load B (its own pause card) before the
    // POST answers: the callback still targets the card it was dispatched for.
    async function decideThenSwapInB() {
      const store = createStoreWithConversation();
      await startPausedTurn(store);
      store.dispatch('conversation/decideAgentPause', {
        queryId: 'q-turn-1',
        pauseId: 'pause-1',
        decision: { call_index: 0, approve: true }
      });
      const callbacks = mockSubmitDecisionStream.mock.calls.at(-1)[3];
      store.commit('conversation/setMessages', [
        {
          sender: 'bot',
          content: 'B’s answer',
          timestamp: '2026-11-22T00:01:00.000Z',
          isStreaming: false,
          agentPause: { pauseId: 'pause-2', kind: 'input', items: [], options: [] }
        }
      ]);
      return { store, callbacks };
    }

    it('a refusal paints only the card it was dispatched for, never another conversation’s', async () => {
      // Re-resolving "the newest card in the open conversation" at callback
      // time would paint A's refusal on B's card and leave A's silent.
      const { store, callbacks } = await decideThenSwapInB();
      callbacks.onError(
        Object.assign(new Error('this pause was already decided — single use'), {
          status: 409,
          code: 'PAUSE_ALREADY_DECIDED'
        })
      );

      const msg = lastMessage(store);
      expect(msg.agentPause.pauseId).toBe('pause-2');
      expect(msg.agentPause.refusal).toBeUndefined();
    });

    it('a bound stream whose turn is gone writes nothing into the open turn', async () => {
      // The acceptance found no card for the dispatched pause (A was
      // replaced by B): the resumed frames must be dropped, not fall back
      // to B's newest bubble.
      const { store, callbacks } = await decideThenSwapInB();
      callbacks.onAccepted();
      callbacks.onChunk('x');
      callbacks.onMetadata({
        confidence_score: 0.1,
        source_documents: [{ document_id: 'd-1', document_name: 'Doc', url: 'd-1.pdf' }]
      });
      callbacks.onDone({ queryId: 'q-x' });

      const msg = lastMessage(store);
      expect(msg.content).toBe('B’s answer');
      expect(msg.metadata).toBeUndefined();
      expect(msg.queryId).toBeUndefined();
      expect(msg.isStreaming).toBe(false);
      // The dead stream's sources never join the open conversation, and
      // its chunk never latches the activity line (the acceptance reset it).
      const entry = store.state.conversation.conversations[store.state.conversation.openId];
      expect(entry.relatedDocuments).toEqual([]);
      expect(store.state.conversation.agentActivity.collapsed).toBe(false);
      expect(entry.isStreaming).toBe(false);
      expect(entry.streamingQueryId).not.toBe('q-x');
    });

    it('a send inside the decision window is refused by the store (#2923)', async () => {
      const store = createStoreWithConversation();
      await startPausedTurn(store);
      store.dispatch('conversation/decideAgentPause', {
        queryId: 'q-turn-1',
        pauseId: 'pause-1',
        decision: { call_index: 0, approve: true }
      });
      expect(store.state.conversation.agentPauseDeciding).toBe(true);
      const sends = mockSubmitQueryStream.mock.calls.length;
      await store.dispatch('conversation/sendStream', { text: 'another question' });
      expect(mockSubmitQueryStream).toHaveBeenCalledTimes(sends);
    });

    it('a detached target writes nothing into the conversation loaded over it', async () => {
      // Accepted, then the conversation is replaced: the resumed stream's
      // frames must stay off the newly loaded transcript and its sidebar.
      const store = createStoreWithConversation();
      await startPausedTurn(store);
      store.dispatch('conversation/decideAgentPause', {
        queryId: 'q-turn-1',
        pauseId: 'pause-1',
        decision: { call_index: 0, approve: true }
      });
      const callbacks = mockSubmitDecisionStream.mock.calls.at(-1)[3];
      callbacks.onAccepted();
      store.commit('conversation/setMessages', [
        {
          sender: 'bot',
          content: 'B’s answer',
          timestamp: '2026-11-22T00:01:00.000Z',
          isStreaming: false
        }
      ]);
      store.commit('conversation/setStreaming', { isStreaming: true, streamingQueryId: 'q-b' });
      callbacks.onMetadata({
        confidence_score: 0.1,
        source_documents: [{ document_id: 'd-1', document_name: 'Doc', url: 'd-1.pdf' }]
      });
      callbacks.onDone({ queryId: 'q-x' });
      const entry = store.state.conversation.conversations[store.state.conversation.openId];
      expect(entry.messages.at(-1).content).toBe('B’s answer');
      expect(entry.relatedDocuments).toEqual([]);
      expect(entry.isStreaming).toBe(true);
      expect(entry.streamingQueryId).toBe('q-b');
    });

    it('aborting the decision POST clears the in-flight window (the abort is its only terminal)', async () => {
      // The service swallows the AbortError: neither the acceptance nor the
      // refusal callback runs, so abortStream must clear the flag itself or
      // every later decision and send is refused forever (#2923).
      const store = createStoreWithConversation();
      await startPausedTurn(store);
      store.dispatch('conversation/decideAgentPause', {
        queryId: 'q-turn-1',
        pauseId: 'pause-1',
        decision: { call_index: 0, approve: true }
      });
      expect(store.state.conversation.agentPauseDeciding).toBe(true);
      const controller = mockSubmitDecisionStream.mock.results.at(-1).value;

      store.dispatch('conversation/abortStream');
      expect(controller.abort).toHaveBeenCalled();
      expect(store.state.conversation.agentPauseDeciding).toBe(false);
      // The cleared window admits the next send: the guard never wedges.
      const sends = mockSubmitQueryStream.mock.calls.length;
      await store.dispatch('conversation/sendStream', { text: 'next' });
      expect(mockSubmitQueryStream).toHaveBeenCalledTimes(sends + 1);
    });

    it('an acceptance resets only the card it was dispatched for', async () => {
      const { store, callbacks } = await decideThenSwapInB();
      callbacks.onAccepted();

      const msg = lastMessage(store);
      // B's card and content survive: the resumed run belongs to A.
      expect(msg.agentPause.pauseId).toBe('pause-2');
      expect(msg.content).toBe('B’s answer');
      expect(msg.isStreaming).toBe(false);
      const entry = store.state.conversation.conversations[store.state.conversation.openId];
      expect(entry.isStreaming).toBe(false);
    });

    it('an async answer with no pause id never falls back to the newest card', async () => {
      // The no-id reading (newest card) belongs to the SYNCHRONOUS abandon
      // path only. A callback that lost its id must no-op, never paint or
      // reset whatever card happens to be open.
      const store = createStoreWithConversation();
      await startPausedTurn(store);

      store.commit('conversation/agentPauseRefused', { message: 'late refusal' });
      store.commit('conversation/beginAgentResume', undefined);

      const msg = lastMessage(store);
      expect(msg.agentPause).toBeDefined();
      expect(msg.agentPause.refusal).toBeUndefined();
      expect(msg.isStreaming).toBe(false);
      const entry = store.state.conversation.conversations[store.state.conversation.openId];
      expect(entry.isStreaming).toBe(false);
    });

    // ── the in-stream refusal terminal is gone: the store owns single-use ──

    it('an AGENT_RESUME_REFUSED terminal ends the turn like any stream failure — the card does not come back', async () => {
      // The single-use fact lives in the agent's store: no server relays a
      // resume refusal as an in-stream frame anymore — the refusals the
      // endpoints write arrive as the decision POST's own non-200 answers,
      // which the decision error path already renders on the card. The
      // frame, whatever its code, ends the turn through the ordinary
      // error path; the dismissed card stays dismissed.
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
      expect(msg.agentPause).toBeUndefined();
      // The ordinary failure surface (failStream): the turn is errored,
      // the server's message fills the empty turn.
      expect(msg.isError).toBe(true);
      expect(msg.content).toBe('the pause path is not served by this deployment');
      expect(msg.isStreaming).toBe(false);
      const entry = store.state.conversation.conversations[store.state.conversation.openId];
      expect(entry.isStreaming).toBe(false);
      // A fromServer frame carries no status, so the ordinary path
      // reads the deployment as down. DELIBERATE: no backend writes an
      // in-stream refusal frame anymore (the store owns single-use; the
      // endpoints' refusals are the decision POST's own non-200
      // answers), so the frame's online-vs-offline treatment rides the
      // ordinary path's own semantics — pinned here so a reintroduced
      // frame shape surfaces the choice instead of flipping it
      // silently.
      expect(store.state.status.online).toBe(false);
    });

    it('an ordinary failure after the acceptance errors the turn — the card never resurfaces', async () => {
      // The most common real-world path (the connection dropped after
      // Approve): the shared error path owns the turn, and nothing of
      // the pause machinery resurfaces the dismissed card.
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

      const msg = lastMessage(store);
      expect(msg.agentPause).toBeUndefined();
      expect(msg.isError).toBe(true);
      expect(msg.isStreaming).toBe(false);
      const entry = store.state.conversation.conversations[store.state.conversation.openId];
      expect(entry.isStreaming).toBe(false);
      // A status-less transport failure is not a server answer: the
      // deployment reads as down (the pre-existing failStream semantics
      // — pinned here so a refactor cannot flip it silently).
      expect(store.state.status.online).toBe(false);
    });
  });

  describe('a pause survives a newer turn (#2743)', () => {
    it('a fresh send keeps the pending pause on the message that HOLDS it', async () => {
      // Production mutation flipped red: abandoning the pause on every send
      // deletes the only surface that can decide a still-valid server-side
      // pause. The newer turn does not own the older pause.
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

      expect(holder.agentPause.pauseId).toBe('pause-1');
      for (const m of messages.filter((m) => m !== holder)) expect(m.agentPause).toBeUndefined();
    });

    it('the send flow’s pre-turn abort keeps the pause; an explicit abort still abandons it', async () => {
      // Two stores: the first abort detaches activeController, so one store
      // cannot exercise both readings.
      const keeping = createStoreWithConversation();
      await startPausedTurn(keeping);
      keeping.dispatch('conversation/abortStream', { keepPause: true });
      expect(lastMessage(keeping).agentPause).toBeDefined();

      jest.clearAllMocks();
      const abandoning = createStoreWithConversation();
      await startPausedTurn(abandoning);
      abandoning.dispatch('conversation/abortStream');
      expect(lastMessage(abandoning).agentPause).toBeUndefined();
    });

    it('deciding a pause under a completed newer turn resumes into the holder, never the newer bubble', async () => {
      // The #2743 corruption end to end: the resumed chunks must land on the
      // pause-carrying message by identity, and the newer answer stays
      // byte-identical. Production mutation flipped red: a stream target of
      // `.at(-1)` overwrites the newer bubble.
      const store = createStoreWithConversation();
      await startPausedTurn(store);
      const entry = store.state.conversation.conversations[store.state.conversation.openId];
      const holder = entry.messages.find((m) => m.agentPause);

      // The newer turn, the way the send flow runs it: messages first, then sendStream.
      store.commit('conversation/appendUserMessage', { sender: 'user', content: 'plain', isSaved: false });
      store.commit('conversation/appendBotMessage', {
        sender: 'bot',
        content: '',
        isSaved: false,
        metadata: {},
        isStreaming: true,
        translationFailed: false
      });
      const newer = entry.messages.at(-1);
      await store.dispatch('conversation/sendStream', { text: 'plain' });
      const newerStream = mockSubmitQueryStream.mock.calls.at(-1)[1];
      newerStream.onChunk('the newer answer');
      newerStream.onDone({ queryId: 'q-newer' });
      expect(newer.content).toBe('the newer answer');
      expect(holder.agentPause).toBeDefined();

      // The decision afterwards: every resumed frame is bound to the holder.
      store.dispatch('conversation/decideAgentPause', {
        queryId: holder.queryId,
        pauseId: 'pause-1',
        decision: { call_index: 0, chosen_option: '10:00' }
      });
      const resumed = mockSubmitDecisionStream.mock.calls.at(-1)[3];
      resumed.onAccepted();
      resumed.onChunk('the resumed answer');
      resumed.onMetadata({ confidence_score: 0.9, source_documents: [] });
      resumed.onDone({ queryId: 'q-resumed' });

      expect(holder.content).toBe('the resumed answer');
      expect(holder.queryId).toBe('q-resumed');
      expect(newer.content).toBe('the newer answer');
      expect(newer.queryId).toBe('q-newer');
      expect(newer.metadata).toEqual({});
      // The conversation-level streaming state is the newest turn's: the
      // resumed stream neither latches nor clears it (a latch would stick
      // true forever, its terminal never owning the newest turn).
      expect(entry.isStreaming).toBe(false);
      expect(entry.streamingQueryId).toBe('q-newer');
    });
  });

  describe('the abandoned pause', () => {
    it('a resumed paused turn stays non-storable until its done succeeds', async () => {
      const store = createStoreWithConversation();
      await startPausedTurn(store);
      const messages = store.state.conversation.conversations[store.state.conversation.openId].messages;
      store.dispatch('conversation/decideAgentPause', {
        queryId: 'q-turn-1',
        pauseId: 'pause-1',
        decision: { call_index: 0, approve: true }
      });
      const callbacks = mockSubmitDecisionStream.mock.calls.at(-1)[3];
      callbacks.onAccepted();
      const holder = messages.find((m) => m.sender === 'bot');
      expect(holder.queryId).toBeUndefined();
      expect(holder.isStreaming).toBe(true);
      expect(isStorableTurn(messages[0])).toBe(false);
      expect(isStorableTurn(holder)).toBe(false);

      callbacks.onDone({ queryId: 'q-resumed' });
      expect(holder.queryId).toBe('q-resumed');
      expect(isStorableTurn(messages[0])).toBe(true);
      expect(isStorableTurn(holder)).toBe(true);
    });

    it('a resumed pause settling interrupted clears the question marker and keeps stale halves non-storable', async () => {
      const store = createStoreWithConversation();
      await startPausedTurn(store);
      const messages = store.state.conversation.conversations[store.state.conversation.openId].messages;
      const halves = [
        { isSaved: true, serverId: 'm-u' },
        { isSaved: true, serverId: 'm-b' }
      ];
      messages[0]._staleHalves = halves;
      messages[1]._staleHalves = halves;
      store.dispatch('conversation/decideAgentPause', {
        queryId: 'q-turn-1',
        pauseId: 'pause-1',
        decision: { call_index: 0, approve: true }
      });
      const callbacks = mockSubmitDecisionStream.mock.calls.at(-1)[3];
      callbacks.onAccepted();
      expect(messages[0]._pausedExchange).toBe(true);
      callbacks.onMetadata({ source_documents: [], answer_interrupted: true });
      callbacks.onDone({ queryId: 'q-resumed-int' });

      const holder = messages.find((m) => m.sender === 'bot');
      expect(holder.isError).toBe(true);
      expect(messages[0]._pausedExchange).toBeUndefined();
      expect(messages[0]._staleHalves).toEqual(halves);
      expect(holder._staleHalves).toEqual(halves);
      expect(isStorableTurn(messages[0])).toBe(false);
      expect(isStorableTurn(holder)).toBe(false);
    });

    it('an abandoned non-retry pause stays non-storable', async () => {
      const store = createStoreWithConversation();
      await startPausedTurn(store);
      store.commit('conversation/abandonAgentPause');
      const messages = store.state.conversation.conversations[store.state.conversation.openId].messages;
      expect(isStorableTurn(messages[0])).toBe(false);
      expect(isStorableTurn(messages[1])).toBe(false);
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
    it('a turn holding a live pause is not storable — the decision makes it so', async () => {
      // The pause's queryId arrives on the frame, so the old "no queryId yet"
      // skip no longer protects the save: without this guard a save stores the
      // truncated partial answer as if it were final, and the transient pause
      // surface is gone on reload.
      const { isStorableTurn } = require('@/store/modules/conversation.js');
      const store = createStoreWithConversation();
      await startPausedTurn(store);
      expect(isStorableTurn(lastMessage(store))).toBeFalsy();
      store.commit('conversation/beginAgentResume', 'pause-1');
      // The resumed stream has not completed yet (#3001): it stays
      // non-storable until its done supplies the acknowledged answer.
      expect(isStorableTurn(lastMessage(store))).toBeFalsy();
      store.commit('conversation/setLastBotProperty', ['queryId', 'q-resumed', lastMessage(store)]);
      store.commit('conversation/finishStream', { queryId: 'q-resumed', target: lastMessage(store) });
      expect(isStorableTurn(lastMessage(store))).toBeTruthy();
    });

    it('rehydrating an in-place retry mid-stream interrupts its placeholder, not only the tail', () => {
      const store = createStoreWithConversation();
      const openId = store.state.conversation.openId;
      const entry = store.state.conversation.conversations[openId];
      entry.messages = [
        { sender: 'user', content: 'retry question' },
        { sender: 'bot', content: '', isStreaming: true, timestamp: '2026-11-22T00:00:00.000Z' },
        { sender: 'user', content: 'later question' },
        { sender: 'bot', content: 'later answer', queryId: 'q-3', timestamp: '2026-11-22T00:00:02.000Z' }
      ];
      entry.isStreaming = true;
      persistConversation(store.state.conversation);

      const restored = createStoreWithConversation();
      rehydrateConversation(restored.state.conversation);
      const messages = restored.state.conversation.conversations[openId].messages;
      expect(messages[1].isStreaming).toBe(false);
      expect(messages[1].isError).toBe(true);
      expect(messages[0].isError).toBe(true);
      expect(messages[3].isStreaming).toBeFalsy();
      expect(messages[3].isError).toBeUndefined();
    });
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

    it('a paused turn persists and rehydrates without the paused-exchange marker', async () => {
      const store = createStoreWithConversation();
      await startPausedTurn(store);
      const openId = store.state.conversation.openId;
      expect(store.state.conversation.conversations[openId].messages[0]._pausedExchange).toBe(true);

      persistConversation(store.state.conversation);
      const payload = JSON.parse(sessionStorage.getItem(STORAGE_KEY));
      for (const msg of payload.conversations[openId].messages) {
        expect(msg._pausedExchange).toBeUndefined();
      }

      const restored = createStoreWithConversation();
      rehydrateConversation(restored.state.conversation);
      const messages = restored.state.conversation.conversations[openId].messages;
      for (const msg of messages) {
        expect(msg._pausedExchange).toBeUndefined();
        expect(isStorableTurn(msg)).toBe(true);
      }
    });
  });
});
