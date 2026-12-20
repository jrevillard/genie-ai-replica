// The open conversation, owned outside the component tree: navigating
// away from the chat view must not destroy it, and a generation in
// flight keeps writing while no chat view is mounted.
const OPEN_ID = 'open';

// The agent activity line's turn-scoped state. Lives at the STORE ROOT,
// never on a message: the msg object is what persistence serializes, and
// the activity line is transient UI — nothing about it survives the turn,
// a reload, or a transcript save.
function freshAgentActivity() {
  return { visible: false, operation: null, status: null, collapsed: false };
}

// The frame's wire status → the line's rendered state. An unmapped status
// degrades to running (the line shows the generic working label — it never
// blanks and never renders an unknown state).
const ACTIVITY_STATUSES = {
  started: 'running',
  completed: 'completed',
  failed: 'failed'
};

function emptyConversation() {
  return {
    messages: [],
    selectedContextItems: [],
    lastSavedState: { messages: [], contextItems: [] },
    conversationId: null,
    title: '',
    isStreaming: false,
    streamingQueryId: null,
    relatedDocuments: []
  };
}

// Marks the question that triggered the dead answer sitting at
// `fromExclusiveEnd` (exclusive): the nearest user message before it. The
// failed exchange leaves the transcript as a unit (the retry splices both),
// so no half of it can leak into a later request's context.
function markTriggeringQuestion(messages, fromExclusiveEnd) {
  for (let i = fromExclusiveEnd - 1; i >= 0; i--) {
    if (messages[i].sender === 'user') {
      messages[i].isError = true;
      break;
    }
  }
}

// Clears the paused-exchange marker from the question that triggered the
// paused answer at `answerIndex` (it precedes that answer).
function clearPausedQuestion(messages, answer) {
  const list = messages || [];
  for (let i = list.indexOf(answer) - 1; i >= 0; i--) {
    if (list[i] && list[i].sender === 'user') {
      delete list[i]._pausedExchange;
      break;
    }
  }
}

// The refusal boundary, shared by the stream handler and the pause-decision
// POST: a 4xx is a request the backend refused (the deployment is up and
// answered), anything else is a broken path. One home, so the two paths can
// never disagree about whether a turn was refused or failed.
function isRefusedRequest(error) {
  return Number.isInteger(error?.status) && error.status >= 400 && error.status < 500;
}

// The message HOLDING a pending pause: the last bot message carrying the
// pause card. NEVER "the last message" — the send flow pushes the user
// message and the new bot placeholder before the pause is abandoned, so the
// holder is then not last, and a last-only write lands on the wrong bubble.
// One identity rule, two readings: a SYNCHRONOUS caller (abandonAgentPause)
// takes the newest card, while an ASYNC answer (a decision POST callback)
// passes the pause id it was dispatched for. The POST is in flight while the
// open conversation can be replaced (a load swaps the messages in place), so
// the callback must never re-resolve "the newest card": the pause id is the
// card's identity and a card from another conversation never matches it.
function pauseHolder(messages, pauseId) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (!m || m.sender !== 'bot' || !m.agentPause) continue;
    if (pauseId && m.agentPause.pauseId !== pauseId) continue;
    return m;
  }
  return null;
}

// The message a turn's stream writes to. `undefined` = unbound (the
// question stream): the historical newest-message rule. Anything else is a
// bound stream (the resumed run a pause decision opens) writing to THAT
// turn's message by identity — and `null` means bound but unresolved (the
// turn is no longer on screen), which writes nothing at all: falling back
// to the newest would hand the frames to a turn that did not inherit them.
function turnMessage(st, target) {
  if (target === undefined) return st.conversations[st.openId].messages.at(-1);
  return target;
}

// Whether a stream's target is the turn the conversation is following: the
// newest message, or an unbound stream (whose writes go there anyway). Only
// that stream moves the conversation-level streaming state.
function ownsNewestTurn(entry, target) {
  return target === undefined || target === entry.messages.at(-1);
}

// The legacy string payload of a text write, or its { text, target }
// envelope.
function textPayload(payload) {
  return typeof payload === 'string' ? { text: payload } : payload;
}

// Whether a resolved stream target still belongs to the open conversation:
// an unbound stream (undefined) always does, a bound one only while its
// message is in the transcript (a conversation load can replace it).
function targetInOpenConversation(state, target) {
  return target === undefined || state.conversations[state.openId].messages.includes(target);
}

// ONE definition of the undecidable pause frame — no usable pause id, so
// no decision endpoint can ever serve it. Blank-after-trim counts: a
// whitespace id strings through the endpoints as %20 and serves nothing.
// The intake mutation (no card + interrupted marking) and the stream
// handler (the terminal's abort) read the same predicate, so the two can
// never disagree about which frame ended the turn.
function isUndecidablePauseFrame(frame) {
  return typeof frame?.pauseId !== 'string' || !frame.pauseId.trim();
}

// Closes the streaming turn and surfaces the retry affordance through
// isError. A bound stream passes its own target: an in-place retry is not
// the newest message, and marking the tail would leave the real placeholder
// streaming forever.
function markEntryInterrupted(entry, target) {
  entry.isStreaming = false;
  if (target === undefined) {
    // An unbound interruption can sit mid-transcript (an in-place retry
    // placeholder reloaded before its stream settled): every streaming
    // answer row is dead, not only the tail.
    for (let i = entry.messages.length - 1; i >= 0; i--) {
      const m = entry.messages[i];
      if (m && m.sender === 'bot' && m.isStreaming) {
        m.isStreaming = false;
        m.isError = true;
        markTriggeringQuestion(entry.messages, i);
      }
    }
    return;
  }
  const last = target;
  if (last && last.sender === 'bot' && last.isStreaming) {
    last.isStreaming = false;
    last.isError = true;
    markTriggeringQuestion(entry.messages, entry.messages.indexOf(last));
  }
}

// Best effort BY DESIGN: a failed deletion must not block the retry — the
// stale pair stays the honest fallback. Chained, not parallel: every delete
// updates the conversation's stats document, and two concurrent writers of
// it make ArangoDB abort one. Driven from the stream's done frame so the
// cleanup survives the chat view unmounting while the retry streams.
function deleteStaleSavedHalves(halves, conversationId) {
  if (!conversationId) return;
  const ids = (halves || []).filter((half) => half && half.isSaved && half.serverId).map((half) => half.serverId);
  ids.reduce(
    (chain, id) =>
      chain
        .then(() => chatHistoryService.deleteMessage(conversationId, id))
        .catch((error) => console.warn('[conversation] Stale saved turn not deleted:', error)),
    Promise.resolve()
  );
}

// The reload twin of the live-path marker read (#2830): a truncated answer
// PERSISTS as a complete turn whose metadata carries the backend's
// `answer_interrupted` honesty marker — the conversation-load route serves
// the metadata verbatim, the message-query route through clientFacingMetadata
// — so every reload surface derives the retry affordance from it instead of
// re-deriving per surface. Without this read the partial answer renders as a
// normal final bubble on every reload — the defect #2830 names, surviving
// the live-path fix entirely. Idempotent: an answer the live path already
// marked simply re-marks.
export function markPersistedInterruptions(messages) {
  const list = Array.isArray(messages) ? messages : [];
  for (let i = 0; i < list.length; i++) {
    const m = list[i];
    if (!m || m.sender !== 'bot' || !m.metadata || !m.metadata.answer_interrupted) continue;
    m.isError = true;
    m.errorKey = 'chatbot.streamingError';
    markTriggeringQuestion(list, i);
  }
}

// The fresh single-entry shape — one source of truth for the module state
// and the full reset (a field added here must not be missed by RESET).
const initialState = () => ({
  openId: OPEN_ID,
  conversations: { [OPEN_ID]: emptyConversation() },
  agentActivity: freshAgentActivity(),
  // A pause decision POST in flight (tap → server acceptance/refusal).
  // Transient UI at the module root like agentActivity: never serialized,
  // the card's buttons disable over it and the composer's send guard reads
  // it — one decision at a time, a concurrent send would interleave two
  // answers into one turn.
  agentPauseDeciding: false
});

const state = initialState;

const getters = {
  openConversation: (st) => st.conversations[st.openId],
  // The activity line's turn-scoped state sits at the module root, beside
  // the conversations map — never inside a conversation entry, which is
  // what persistence serializes.
  agentActivity: (st) => st.agentActivity,
  agentPauseDeciding: (st) => st.agentPauseDeciding,
  // The ONE definition of the pause decision window — the template's three
  // `:disabled` bindings and decidePause's own guard all read it, so the
  // binding and the handler cannot drift (the drift shipped once: buttons
  // clickable inside a window the handler closed). A getter factory — the
  // window is per-message (the turn's streaming flag, the terminal frame's
  // ids), while `agentPauseDeciding` is the module-level POST-in-flight
  // flag. The store action's argument validation stays: it is the API
  // defense, this is the UI contract.
  agentPauseDecidable: (st) => (msg) =>
    !st.agentPauseDeciding &&
    !msg.isStreaming &&
    Boolean(msg.queryId) &&
    Boolean(msg.agentPause && msg.agentPause.pauseId)
};

const mutations = {
  resetForNewConversation(st) {
    st.conversations[st.openId] = emptyConversation();
  },
  // Full reset to the freshly-initialized shape — resetForNewConversation
  // only clears the open conversation's messages and keeps every other
  // conversation in the map, which is not enough for Reset User Data.
  RESET(st) {
    Object.assign(st, initialState());
  },
  setTitle(st, title) {
    st.conversations[st.openId].title = title;
  },
  setConversationId(st, id) {
    st.conversations[st.openId].conversationId = id;
  },
  setSavedState(st) {
    const entry = st.conversations[st.openId];
    entry.lastSavedState = {
      // Message dirtiness is carried by the per-message isSaved flags;
      // only the context list needs a snapshot, and cloning the whole
      // transcript here would double every persistence write.
      messages: [],
      contextItems: JSON.parse(JSON.stringify(entry.selectedContextItems))
    };
  },
  appendUserMessage(st, message) {
    st.conversations[st.openId].messages.push(message);
  },
  appendBotMessage(st, message) {
    st.conversations[st.openId].messages.push(message);
  },
  insertMessages(st, [index, messages]) {
    st.conversations[st.openId].messages.splice(index, 0, ...(messages || []));
  },
  // The write-target mutations below take an optional `target` (the
  // message a bound stream owns, see turnMessage): a direct commit keeps
  // the historical payload shapes, so only the stream's own call sites
  // carry it.
  appendChunk(st, payload) {
    const { text, target } = textPayload(payload);
    const last = turnMessage(st, target);
    if (last && last.sender === 'bot') last.content += text;
  },
  setLastBotProperty(st, [prop, value, target]) {
    const last = turnMessage(st, target);
    if (last) last[prop] = value;
  },
  setLastBotMetadata(st, { metadata, sources, target }) {
    const entry = st.conversations[st.openId];
    const last = turnMessage(st, target);
    if (!last) return;
    last.metadata = metadata;
    last.confidenceScore = metadata.confidence_score ?? null;
    last.isGrounded = metadata.is_grounded;
    last.sources = sources;
    // The panel's DEFAULT state carries the verdict's honesty (#2366): a
    // grounded answer opens its basis; an ungrounded one keeps its rows
    // collapsed — the chip is the headline, the sources are diagnostics
    // one click away, never a basis claim beside the warning.
    last.sourcesOpen = Boolean(sources.length) && metadata.grounding_status !== 'ungrounded';
    // #2830 — a truncated agent answer still arrives as a COMPLETE turn on
    // the done frame; its metadata frame honestly carries the marker.
    // Derive the interrupted state through the ONE shared derivation, so
    // the live path, the rehydrate path and the server-history load cannot
    // drift — the partial answer renders the existing retry affordance
    // instead of reading as final.
    if (metadata && metadata.answer_interrupted) {
      markPersistedInterruptions(entry.messages);
    }
  },
  setTranslation(st, payload) {
    const { text, target } = textPayload(payload);
    const last = turnMessage(st, target);
    if (last && last.sender === 'bot') last.content = text;
  },
  finishStream(st, payload) {
    const { queryId, target, owns } = payload && typeof payload === 'object' ? payload : { queryId: payload };
    // A bound stream whose turn is gone carries target === null: turnMessage
    // writes nothing for it and it owns no newest turn, so no guard is needed.
    const entry = st.conversations[st.openId];
    // Only the stream owning the newest turn moves the conversation-level
    // streaming state: a resumed run finishing under a newer turn leaves
    // that state (and the activity line) to the newer turn.
    if (owns || ownsNewestTurn(entry, target)) {
      entry.isStreaming = false;
      entry.streamingQueryId = queryId || null;
      st.agentActivity = freshAgentActivity();
    }
    const last = turnMessage(st, target);
    if (last && last.sender === 'bot') last.isStreaming = false;
  },
  failStream(st, { message = '', errorKey = null, target, owns = false } = {}) {
    // target === null (bound but gone) is inert here too: no newest turn, no
    // message to write (see turnMessage).
    const entry = st.conversations[st.openId];
    const ownsEntry = owns || ownsNewestTurn(entry, target);
    if (ownsEntry) {
      entry.isStreaming = false;
      st.agentActivity = freshAgentActivity();
    }
    const last = turnMessage(st, target);
    if (last && last.sender === 'bot') {
      last.isStreaming = false;
      // A message holding a live pause card keeps its decision surface:
      // the card IS the retry, so a transport failure of the decision POST
      // never arms the question-level Retry (isError) over it (#2929).
      if (!last.agentPause) {
        last.isError = true;
        // A partial answer the user was reading is kept; the error text
        // only fills an empty turn — with a partial answer the reason is
        // carried by the errorKey and the offline status line instead.
        if (!last.content) last.content = message;
        // The i18n key the failure maps to, so the chat view can render
        // the notification in its own translation context; null when the
        // reason is prose the server wrote.
        last.errorKey = errorKey || null;
        markTriggeringQuestion(
          entry.messages,
          target === undefined ? entry.messages.length - 1 : entry.messages.indexOf(last)
        );
      }
    }
  },
  markInterrupted(st, target) {
    markEntryInterrupted(st.conversations[st.openId], target);
    st.agentActivity = freshAgentActivity();
  },
  addContextItem(st, item) {
    st.conversations[st.openId].selectedContextItems.push(item);
  },
  // At most one quickHelp chip: the new item replaces the previous one.
  replaceQuickHelpItem(st, item) {
    const entry = st.conversations[st.openId];
    entry.selectedContextItems = [...entry.selectedContextItems.filter((i) => i.source !== 'quickHelp'), item];
  },
  removeContextItem(st, index) {
    st.conversations[st.openId].selectedContextItems.splice(index, 1);
  },
  setRelatedDocuments(st, docs) {
    st.conversations[st.openId].relatedDocuments = docs || [];
  },
  patchSource(st, [docId, fields, target]) {
    // The repository metadata arrives after the sources were committed;
    // writing it through a mutation keeps the render triggers alive (the
    // raw closure objects bypass the reactive proxies).
    const entry = st.conversations[st.openId];
    const patch = (doc) => {
      if (doc.id === docId) Object.assign(doc, fields);
    };
    entry.relatedDocuments.forEach(patch);
    const last = turnMessage(st, target);
    if (last && Array.isArray(last.sources)) last.sources.forEach(patch);
  },
  setMessageProperty(st, [index, prop, value]) {
    const entry = st.conversations[st.openId];
    if (entry.messages[index]) entry.messages[index][prop] = value;
  },
  unshiftRelatedDocuments(st, docs) {
    st.conversations[st.openId].relatedDocuments.unshift(...(docs || []));
  },
  setMessages(st, messages) {
    st.conversations[st.openId].messages = messages || [];
  },
  spliceMessages(st, [index, count]) {
    st.conversations[st.openId].messages.splice(index, count);
  },
  setContextItems(st, items) {
    st.conversations[st.openId].selectedContextItems = items || [];
  },
  setStreaming(st, { isStreaming, streamingQueryId }) {
    const entry = st.conversations[st.openId];
    entry.isStreaming = isStreaming;
    entry.streamingQueryId = streamingQueryId;
  },
  // One agent_activity frame, client-side: opens/updates the
  // line until the turn's first chunk latches it shut. A frame arriving
  // after the latch is accepted (parsed upstream, no error) and dropped
  // here — the line never re-opens in the same turn.
  agentActivityFrame(st, frame) {
    const a = st.agentActivity;
    if (a.collapsed) return;
    a.visible = true;
    a.operation = typeof frame?.operation === 'string' ? frame.operation : null;
    a.status = ACTIVITY_STATUSES[frame?.status] || 'running';
  },
  // The collapse latch, fired by the turn's FIRST chunk. A client latch:
  // later frames of the same turn are parsed but never rendered.
  collapseAgentActivity(st) {
    st.agentActivity.collapsed = true;
    st.agentActivity.visible = false;
  },
  resetAgentActivity(st) {
    st.agentActivity = freshAgentActivity();
  },
  markNoQueryIdFailure(st, target) {
    if (!target) return;
    target.isError = true;
    target.errorKey = 'chatbot.streamingError';
    const list = st.conversations[st.openId]?.messages;
    if (list) markTriggeringQuestion(list, list.indexOf(target));
  },
  clearPausedExchange(st, payload) {
    const { target } = payload || {};
    if (!target) return;
    const list = st.conversations[st.openId]?.messages;
    if (!list) return;
    for (let i = list.indexOf(target) - 1; i >= 0; i--) {
      if (list[i] && list[i].sender === 'user') {
        delete list[i]._pausedExchange;
        break;
      }
    }
  },
  clearStaleHalves(st, payload) {
    const { target } = payload || {};
    if (!target) return;
    delete target._staleHalves;
    delete target._staleConversationId;
    const list = st.conversations[st.openId]?.messages;
    if (list) {
      for (let i = list.indexOf(target) - 1; i >= 0; i--) {
        if (list[i] && list[i].sender === 'user') {
          delete list[i]._staleHalves;
          break;
        }
      }
    }
  },
  // The agent_pause frame: the turn's decision surface, carried on the
  // STREAMING message. Transient by design (agentic-003, the reload
  // posture): the pause lives on the queries record, and the persisted
  // transcript never carries it — persistConversation strips it, so a
  // reload loses the card while the endpoint stays valid. The payload's
  // six fields are taken verbatim: the items stay the core's snake_case
  // rows (the client never re-derives), the envelope fields arrive
  // camelCase.
  agentPauseFrame(st, payload) {
    // Two shapes: the frame itself (a direct commit), or the stream's
    // { frame, target } envelope.
    const { frame, target, owns = false } = payload && payload.frame ? payload : { frame: payload, target: undefined };
    const last = turnMessage(st, target);
    if (!last || last.sender !== 'bot') return;
    // An id-less frame mounts no card and marks the turn interrupted
    // (#2944): every decision endpoint is keyed by the pause id, so such
    // a pause is undecidable from this client no matter what the UI
    // renders — the card would be a permanently-dead surface (#2933) —
    // while server-side the run stays paused until its lifetime expires.
    // The interrupted marker (the abort's own path) replaces the silent
    // partial answer with the error row and the Retry affordance; the
    // stream's later `done` frame clears nothing of it.
    if (isUndecidablePauseFrame(frame)) {
      delete last.agentPause;
      const entry = st.conversations[st.openId];
      // The marker lands on the turn this stream owns, never on a newer
      // one; only an owning stream moves the conversation-level state.
      if (owns || ownsNewestTurn(entry, target)) {
        markEntryInterrupted(entry, target);
      } else {
        last.isStreaming = false;
        last.isError = true;
        markTriggeringQuestion(entry.messages, entry.messages.indexOf(last));
      }
      return;
    }
    // The decision endpoint is keyed by BOTH ids, and the message's queryId
    // historically arrived on the terminal `done` alone. A newer send aborts
    // the paused turn's stream (abortStream, keepPause), so that terminal can
    // legally never land and the card would stay disabled forever. The frame
    // carries the turn's key, so stamp it here.
    if (frame.queryId) last.queryId = frame.queryId;
    last.agentPause = {
      pauseId: frame.pauseId,
      kind: frame?.kind || null,
      items: Array.isArray(frame?.items) ? frame.items : [],
      options: Array.isArray(frame?.options) ? frame.options : [],
      mintedAt: frame?.mintedAt ?? null,
      lifetimeS: frame?.lifetimeS ?? null
    };
    const list = st.conversations[st.openId]?.messages;
    if (list) {
      for (let i = list.indexOf(last) - 1; i >= 0; i--) {
        if (list[i] && list[i].sender === 'user') {
          list[i]._pausedExchange = true;
          break;
        }
      }
    }
  },
  // The decision was accepted: the resumed run's stream replaces the
  // turn's streaming state exactly as a new answer would — the same
  // message streams again from an empty content, the pause surface gone.
  // The reset targets the message HOLDING the pause (identity, not
  // position): a message newer than the card (a send that raced the
  // decision) keeps its placeholder — the resumed run replaces the PAUSED
  // turn, never the newest bubble.
  beginAgentResume(st, pauseId) {
    // No id, no target: the async readings below must never fall back to
    // "the newest card" (that fallback is the synchronous abandon rule).
    if (!pauseId) return;
    const entry = st.conversations[st.openId];
    const target = pauseHolder(entry.messages, pauseId);
    // The card is gone (the conversation was replaced, or a local acceptance
    // already consumed it): the POST's answer belongs to a turn this store no
    // longer shows, so nothing here is reset and the open turn stays untouched.
    if (!target) return;
    delete target.agentPause;
    delete target.queryId;
    target.isStreaming = true;
    target.isError = false;
    target.content = '';
    target.translationFailed = false;
    // The conversation-level streaming state belongs to the NEWEST turn
    // (ownsNewestTurn): a resumed turn running under a newer one neither
    // latches nor clears it. Latching here would stick it true forever —
    // the resumed stream's terminal does not own the newest turn, so nothing
    // would ever clear the flag it set.
    if (ownsNewestTurn(entry, target)) {
      entry.isStreaming = true;
      entry.streamingQueryId = null;
    }
  },
  // A decision refusal the endpoint wrote a reason for (409/410/404 on the
  // decision path): the reason renders ON the card — the card stays (the
  // retry IS the card), the question's Retry affordance is never armed.
  // Same identity rule as beginAgentResume: the pause id the user tapped,
  // never the newest card of whatever conversation is open now.
  agentPauseRefused(st, { pauseId, message }) {
    if (!pauseId) return;
    const entry = st.conversations[st.openId];
    const holder = pauseHolder(entry.messages, pauseId);
    if (holder) holder.agentPause.refusal = message;
  },
  setAgentPauseDeciding(st, value) {
    st.agentPauseDeciding = Boolean(value);
  },
  // A pending pause the user walked away from: an explicit abort abandons
  // the card (the endpoint stays valid server-side — the BFF's single-use
  // and lifetime checks own the pause's truth, a client flag never did).
  // A fresh send is NOT such a walk-away: it keeps the card (sendStream).
  abandonAgentPause(st) {
    const entry = st.conversations[st.openId];
    // The synchronous reading of the identity rule: the message HOLDING the
    // pause, not the last one (the async decision callbacks match by pause
    // id instead). The send flow pushes the user message and the new bot
    // placeholder before dispatching, so with a pending pause the holder is
    // never last — a last-only delete leaves the stale card decidable, and
    // deciding it writes the resumed answer into the newer turn's
    // placeholder.
    const holder = pauseHolder(entry.messages);
    if (holder) {
      const stale = holder._staleHalves;
      delete holder.agentPause;
      // A paused in-place retry abandoned by a new send must not become a
      // storable turn beside the stale pair still on the server.
      if (Array.isArray(stale) && stale.length) {
        clearPausedQuestion(entry.messages, holder);
        holder.isStreaming = false;
        holder.isError = true;
        holder.errorKey = 'chatbot.streamingError';
        holder._suppressErrorNotify = true;
        markTriggeringQuestion(entry.messages, entry.messages.indexOf(holder));
      } else {
        // An abandoned non-retry pause stays non-storable until replaced:
        // its question keeps the paused marker and the partial answer is
        // marked abandoned.
        holder._pausedAbandoned = true;
        holder.isStreaming = false;
      }
    }
  }
};

import chatbotService from '../../services/chatbotService';
import chatHistoryService from '../../services/chatHistoryService';
import documentFileService from '../../services/documentFileService';
import conceptService from '../../services/conceptService';
import { fetchOkfConcept, okfConceptTitle } from '../../utils/document-opener';
// !791's shared predicate — the fetch guard below reads it (one predicate,
// fetch guard and card badge alike; see utils/okfCitation.js).
import { isOkfConceptSource, isWebSource } from '../../utils/okfCitation';
import i18n from '../../i18n';

function t(key, fallback) {
  return i18n.global.te(key) ? i18n.global.t(key) : fallback;
}

// The failure wordings, used only when a locale lacks the key — in the
// app every locale carries every key (localeConsistency pins that), so
// this floor is reachable only in a broken deployment. The tests assert
// against en.js itself, so drift between this floor and the real
// wording turns the suite red.
const FALLBACK_WORDINGS = {
  'chatbot.unsupportedLanguage': 'This language is not available for this deployment.',
  'chatbot.processingError': 'Error processing your request.',
  'chatbot.streamTimeout': 'The assistant is not responding — the request timed out.',
  'chatbot.streamingError': 'Response was interrupted. Please try again.'
};

// The in-flight stream's AbortController lives here, outside reactive
// state: it is not serializable and must never enter `conversations` or
// storage. One open conversation, one slot.
let activeController = null;
// The message the active stream owns (undefined = the newest-message rule).
// abortStream needs it so an in-place retry is interrupted at its own
// placeholder, never at the tail of the transcript.
let activeStreamTarget;

// A turn a save can persist: a real question, or an answer the server
// acknowledged. Failed exchanges are never storable, metadata, context
// or prompt — every consumer of this predicate keeps only its own
// qualifier (isSaved, content).
export function isStorableTurn(message) {
  if (!message || message.isError) return false;
  // A turn holding a live pause is not an answer yet: it is a partial
  // answer waiting on a decision, and the pause surface itself is
  // transient (never persisted). Its queryId arrives with the pause now,
  // so without this guard a save would store the truncated text as if it
  // were final. The decision deletes the pause and the resumed answer
  // becomes storable on its own. A retry keeping the original saved pair
  // as the server-side fallback must not save its replacement beside it.
  if (Array.isArray(message._staleHalves) && message._staleHalves.length) return false;
  if (message.agentPause) return false;
  if (message._pausedExchange) return false;
  if (message.isStreaming || message._pausedAbandoned) return false;
  if (message.sender === 'user') return true;
  return message.sender === 'bot' && Boolean(message.queryId);
}

// Session-scoped title cache for CAP-3 card resolution: (repo_id, concept_id)
// → resolved title | null (null = fetched and unavailable — don't refetch).
// In-memory only: titles resolve per session, never persisted.
const okfTitleCache = new Map();

// The sidebar-card shape, from either naming convention (the stream's
// source_documents carry snake_case; the history payload's files carry
// camelCase plus the knowledge-base fields).
export function translateSources(sourceDocuments = []) {
  // The payload forwards VERBATIM now (the BFF maps nothing) — a non-object
  // row (a broken or older payload) is filtered, not fatal: reading a
  // property off it inside the map would kill the whole metadata handling.
  return (sourceDocuments || [])
    .filter((doc) => doc && typeof doc === 'object' && !Array.isArray(doc))
    .map((doc) => {
      const documentId = doc.document_id || doc.id;
      const documentName = doc.document_name || doc.documentName;
      const fileName = doc.file_name || doc.fileName;
      // CAP-3 (chat-source resolution): an OKF concept citation NEVER takes the
      // doc-repository URL family — no per-concept file exists on any creation
      // origin (content-only chunking), so that URL 404s by construction. Its
      // open/download flows go through okf-server with (repo_id, concept_id);
      // repo identity arrives via the retriever enrichment (CAP-1). Legacy
      // document rows take the exact pre-existing shape (byte-identical).
      const isOkfConcept = doc.source === 'okf-concept';
      // A marked non-okf row (today the projected web variant) is not a file:
      // the extension derivation would read the url's path ('GOV/POLICY' for
      // an extension-less one), so it takes WEB and carries its marker
      // through — the badge predicate reads it. Legacy rows keep the exact
      // pre-existing shape (source undefined, extension-derived type).
      return {
        id: documentId,
        title: documentName || fileName || `Source ${(documentId || '').slice(0, 4)}`,
        documentName,
        fileName,
        // Batch side wins for translateSources (the recorded !791/BCAP ruling):
        // the marker rides in the `source` field below (`'okf-concept'` for
        // concept rows), which the okfCitation predicate reads; the batch's MD
        // type covers the extension fallback a concept row must not render.
        type: isOkfConcept ? 'MD' : isWebSource(doc) ? 'WEB' : doc.url?.split('.').pop().toUpperCase() || 'LINK',
        size: 0,
        url: isOkfConcept ? '' : doc.url || (documentId ? `/api/files/${documentId}/download` : ''),
        score: doc.score,
        categoryLabel: doc.categoryLabel,
        serviceLabels: doc.labels || doc.serviceLabels || [],
        source: isOkfConcept ? 'okf-concept' : doc.source || undefined,
        // !791's contract (additive per the BCAP ruling): the concept slug
        // rides the citation row even though the batch's flow keys off the
        // `source` marker — main's suite pins it on the mapped citation.
        conceptId: doc.concept_id || null,
        repoId: isOkfConcept ? doc.repo_id || null : undefined,
        bundleVersion: isOkfConcept ? (doc.bundle_version ?? null) : undefined,
        graphName: isOkfConcept ? doc.graph_name || null : undefined
      };
    });
}

// Grafts CAP-3 identity from a RAW metadata.source_documents entry onto an
// already-translated (persisted) source row. Pre-W3 sessions stored the
// translated shape — including the dead /api/files fallback URL — without the
// okf tag, so a restored conversation could not tell a concept row from a
// document row. The raw entries (kept verbatim in message.metadata) DO carry
// the tag; re-hydration grafts tag + repo identity onto the persisted row and
// clears the dead URL. Legacy document rows keep their patched fields
// untouched (no wholesale re-translation).
function graftOkfIdentity(translatedDoc, rawDoc) {
  if (!rawDoc || rawDoc.source !== 'okf-concept') return translatedDoc;
  return {
    ...translatedDoc,
    type: 'MD',
    url: '',
    source: 'okf-concept',
    repoId: rawDoc.repo_id || null,
    bundleVersion: rawDoc.bundle_version ?? null,
    graphName: rawDoc.graph_name || null
  };
}

function graftOkfIdentityOntoRestored(entry) {
  const byId = new Map();
  for (const m of entry.messages || []) {
    for (const raw of (m && m.metadata && m.metadata.source_documents) || []) {
      const rawId = raw && (raw.document_id || raw.id);
      if (rawId && !byId.has(rawId)) byId.set(rawId, raw);
    }
  }
  if (byId.size === 0) return entry;
  entry.messages = (entry.messages || []).map((m) => {
    const raws = (m && m.metadata && m.metadata.source_documents) || [];
    if (!raws.length) return m;
    const rawById = new Map(raws.map((r) => [r && (r.document_id || r.id), r]));
    return { ...m, sources: (m.sources || []).map((s) => graftOkfIdentity(s, rawById.get(s.id))) };
  });
  entry.relatedDocuments = (entry.relatedDocuments || []).map((s) => graftOkfIdentity(s, byId.get(s.id)));
  return entry;
}

// The stream callbacks both entry points share — the question stream and
// the decision's resumed stream. One intake: the resumed answer arrives
// through the same frames (chunk, metadata, translation, the agent-path
// set, done, error) and lands on the turn exactly as a new answer would.
// `targetOf` resolves the message this stream owns (see turnMessage): a
// resumed run reads it at write time because the pause it answers is only
// bound to a message at the server's acceptance; a question stream passes
// nothing and keeps the newest-message rule.
function streamHandlers({ commit, state, dispatch }, targetOf, ownsConversation = false) {
  const ownsTarget = () => (typeof ownsConversation === 'function' ? ownsConversation() : ownsConversation);
  const ownsLiveTarget = () => ownsTarget() && targetInOpenConversation(state, targetOf());
  const ownsEntry = (entry) => ownsLiveTarget() || ownsNewestTurn(entry, targetOf());
  return {
    onChunk: (content) => {
      const target = targetOf();
      commit('appendChunk', { text: content, target });
      // The collapse latch fires on the FIRST chunk of the turn; once it
      // is latched the commit is a no-op, so the hot path skips it. Only
      // the stream owning the newest turn latches: a resumed answer
      // finishing under a newer turn must not hide its activity line.
      if (ownsEntry(state.conversations[state.openId]) && !state.agentActivity.collapsed) {
        commit('collapseAgentActivity');
      }
    },
    onMetadata: (metadata) => {
      commit('status/setOnline', null, { root: true });
      if (metadata.responseTime) {
        commit('status/setResponseTime', metadata.responseTime, { root: true });
      }
      const target = targetOf();
      // A bound stream whose turn is gone or detached writes nothing into
      // the open conversation: no source merge, no title resolution.
      if (!targetInOpenConversation(state, target)) return;
      // One array instance for the answer card and the sidebar: the
      // repository metadata patch later lands in both through the same
      // objects.
      const sources = translateSources(metadata.source_documents);
      commit('setLastBotMetadata', { metadata, sources, target });
      // The sidebar keeps its accumulated view; a source already cited
      // by an earlier turn is not added twice.
      const knownIds = new Set(state.conversations[state.openId].relatedDocuments.map((d) => d.id));
      commit(
        'unshiftRelatedDocuments',
        sources.filter((d) => !knownIds.has(d.id))
      );
      // The repository TYPE · size fields degrade to the extension type
      // when the metadata fetch fails — same as the component did. OKF
      // concept rows skip it: they resolve in okf-server, not doc-repo
      // (the fetch 404s BY DESIGN for concepts), and their title swap is
      // the CAP-3 resolver below.
      sources.forEach((doc) => {
        // An OKF concept is NOT a repository document (the concept's
        // markdown never becomes a doc-repo files doc) — the lookup can
        // only 404. A projected web row is not one either: its id IS its
        // url, so the lookup would request the url as a file path. The
        // guards read the SHARED predicates (okfCitation.js — one
        // predicate, fetch guard and card badge alike), covering both
        // the mapped shape and a raw citation slipping through.
        if (!doc.id || isOkfConceptSource(doc) || isWebSource(doc)) return;
        documentFileService
          .getFileMetadata(doc.id)
          .then((file) => {
            commit('patchSource', [
              doc.id,
              { _size: file?.file_size || 0, _type: (file?.file_type || doc.type || 'LINK').toUpperCase() },
              target
            ]);
          })
          .catch(() => {});
      });
      // CAP-3 title-first cards: swap the id-based title for the real
      // frontmatter title, asynchronously, never blocking the render.
      dispatch('resolveOkfSourceTitles').catch(() => {});
    },
    // A `translation` frame is the post-stream whole-answer delivery (the
    // streaming-unit mode never sends one): marking the mode here gives the
    // translation-scope caption its second carrier. Legacy turns carry no
    // grounding_status, so the marker is inert there.
    onTranslation: (text) => {
      const target = targetOf();
      commit('setLastBotProperty', ['translationMode', 'post-stream', target]);
      commit('setTranslation', { text, target });
    },
    // The agent_activity frames drive the line (the state machine above);
    // the verdict frame's translation_mode lands on the bot msg BEFORE the
    // metadata frame replaces msg.metadata — the caption signal cannot ride
    // metadata from this frame, so it takes its own property. The tri-state
    // itself is read from msg.metadata.grounding_status (set by the agent
    // metadata assembly); nothing here touches the five legacy callbacks.
    // An agent_pause frame lands the turn's decision surface on the
    // streaming message (the mutation above); the card is the only
    // consumer.
    onAgentActivity: (frame) => {
      // Same ownership rule as the latch: a non-owning stream's activity
      // frames never drive the open turn's line.
      if (ownsEntry(state.conversations[state.openId])) commit('agentActivityFrame', frame);
    },
    onAgentPause: (frame) => {
      commit('agentPauseFrame', { frame, target: targetOf(), owns: ownsLiveTarget() });
      // An undecidable frame interrupted the turn: kill the stream the way
      // the abort does, so its terminal (`done` follows the pause on the
      // wire) can never commit onto a turn the user starts in the gap the
      // interruption opened (#2944's review — the release of the send guard
      // before the stream's own terminal).
      if (isUndecidablePauseFrame(frame)) dispatch('abortStream');
    },
    onAgentVerdict: (verdict) => {
      if (verdict && typeof verdict.translation_mode === 'string') {
        commit('setLastBotProperty', ['translationMode', verdict.translation_mode, targetOf()]);
      }
    },
    onDone: (data) => {
      const target = targetOf();
      commit('finishStream', { queryId: data.queryId, target, owns: ownsLiveTarget() });
      if (data.queryId) commit('setLastBotProperty', ['queryId', data.queryId, target]);
      // The replacement succeeded: the stale saved halves leave the server
      // only now (#3000). A paused run waits — its resumed run's done
      // completes the same target later.
      const resolvedTarget = turnMessage(state, target);
      if (
        resolvedTarget &&
        resolvedTarget.sender === 'bot' &&
        !resolvedTarget.isError &&
        !resolvedTarget.agentPause &&
        !data.queryId
      ) {
        // A done without a server query id is not an acknowledged answer:
        // surface the failed state so Retry stays reachable.
        commit('markNoQueryIdFailure', resolvedTarget);
      }
      const resolvedTurnDone =
        Boolean(resolvedTarget && resolvedTarget.sender === 'bot' && !resolvedTarget.agentPause) &&
        Boolean(data.queryId);
      if (resolvedTurnDone) commit('clearPausedExchange', { target: resolvedTarget });
      const resolvedSuccess = resolvedTurnDone && !resolvedTarget.isError;
      if (resolvedSuccess && Array.isArray(resolvedTarget._staleHalves) && resolvedTarget._staleHalves.length) {
        const halves = resolvedTarget._staleHalves;
        const conversationId = resolvedTarget._staleConversationId ?? state.conversations[state.openId].conversationId;
        commit('clearStaleHalves', { target: resolvedTarget });
        deleteStaleSavedHalves(halves, conversationId);
      }
      // The answer is complete either way; only its language is affected,
      // and only the message carries that — the status stays healthy.
      commit('setLastBotProperty', ['translationFailed', Boolean(data.translationFailed), target]);
      // The agentic lane's V05 status rides the done frame (the metadata
      // frame is written before the translation settles) as the live
      // carrier `queryTranslationStatus`; the message carries it under the
      // lane-explicit name the persistence fold saves as
      // `answer_translation_status` — beside the legacy lane's query-side
      // `query_translation_status`, never sharing a doc with it.
      if (data.queryTranslationStatus) {
        commit('setLastBotProperty', ['answerTranslationStatus', data.queryTranslationStatus, target]);
      }
    },
    onError: (error) => {
      // A 4xx is a request the backend refused: the deployment is up and
      // answered, so it stays online and the reason it gave is what the
      // user is shown. Anything else — a 5xx, a dropped connection —
      // leaves the deployment down.
      const refused = isRefusedRequest(error);
      // Server error frames carry their own user-facing message — prose
      // without an i18n key, shown as it was written; a frame without a
      // message falls back to the generic failure. Transport-level
      // failures (timeout, premature close, network) render localized —
      // a raw fetch message is developer text.
      const unsupported = error.code === 'UNSUPPORTED_LANGUAGE';
      const timedOut = !error.fromServer && error.code === 'STREAM_IDLE_TIMEOUT';
      let errorKey = 'chatbot.streamingError';
      if (refused) {
        errorKey = unsupported ? 'chatbot.unsupportedLanguage' : 'chatbot.processingError';
      } else if (timedOut) {
        errorKey = 'chatbot.streamTimeout';
      } else if (error.fromServer && error.message) {
        errorKey = null;
      }
      const message = errorKey === null ? error.message : t(errorKey, FALLBACK_WORDINGS[errorKey]);
      if (refused) {
        // The backend answered the request, so the deployment is up:
        // restore the online view a previous failure may have taken
        // down, and drop its stale error line with it.
        commit('status/setOnline', null, { root: true });
      } else {
        commit('status/setOffline', message, { root: true });
      }
      commit('failStream', { message, errorKey, target: targetOf(), owns: ownsLiveTarget() });
    }
  };
}

const actions = {
  sendStream({ commit, state, dispatch }, payload) {
    const { queryData, target } =
      payload && typeof payload === 'object' && payload.queryData ? payload : { queryData: payload, target: undefined };
    // A decision POST owns the turn boundary (the component refuses too):
    // a send inside its window would overwrite activeController, and the
    // next abort would clear the decision's in-flight flag while its POST
    // is still alive (#2923).
    if (state.agentPauseDeciding) return;
    commit('setStreaming', { isStreaming: true, streamingQueryId: null });
    // A fresh turn owns a fresh line: the previous turn's activity state
    // never leaks into it.
    commit('resetAgentActivity');
    // A pause left pending by an earlier turn SURVIVES the newer one: the
    // card stays on the message holding it and stays decidable, and the
    // decision's resumed stream is bound to that message by identity (see
    // beginAgentResume / turnMessage) — so it can never write into the
    // newer turn's placeholder. Abandoning a still-valid server-side pause
    // just because another turn started would delete the only surface that
    // can decide it.
    const controller = chatbotService.submitQueryStream(
      queryData,
      streamHandlers({ commit, state, dispatch }, () => target, true)
    );
    activeController = controller;
    activeStreamTarget = target;
  },
  // The decision POST returns the resumed run's SSE: the same consumption
  // the question stream uses (the service's shared machinery), so the
  // resumed answer streams into the turn exactly as a new answer would.
  // The turn's reset rides the SERVER's acceptance (the onAccepted hook —
  // the POST returned 200), not the tap: a refusal (already decided,
  // expired, foreign turn, transient outage) leaves the card and the
  // partial content exactly as they are — the pause stays live server-side
  // and the user can retry (the mobile twin's contract). Only an accepted
  // decision consumed the single use, so only it may replace the turn.
  decideAgentPause({ commit, state, dispatch }, { queryId, pauseId, decision }) {
    if (!queryId || !pauseId || !decision) return;
    // One decision at a time, enforced by the STORE and not only by the
    // card's disabled binding (this is the documented API defense): a
    // second dispatch would start a second POST and overwrite
    // activeController, orphaning the first stream (#2923).
    if (state.agentPauseDeciding) return;
    // The in-flight window starts at the dispatch (synchronously, before
    // any response): the card's buttons disable over it and the composer's
    // send guard refuses inside it. Cleared on EVERY terminal of the POST.
    commit('setAgentPauseDeciding', true);
    activeStreamTarget = null;
    // The turn this decision's stream owns, by identity. It is resolved at
    // the SERVER's acceptance (the card can be replaced while the POST is
    // in flight) and read by every frame after: writing to `.at(-1)` would
    // land the resumed answer on a turn started after the tap (#2922).
    let turnTarget = null;
    let ownsDecision = false;
    const handlers = streamHandlers(
      { commit, state, dispatch },
      () => turnTarget,
      () => ownsDecision
    );
    const controller = chatbotService.submitDecisionStream(queryId, pauseId, decision, {
      ...handlers,
      onAccepted: () => {
        commit('setAgentPauseDeciding', false);
        // Resolve BEFORE the reset: beginAgentResume deletes the card this
        // lookup is keyed on.
        const entry = state.conversations[state.openId];
        turnTarget = pauseHolder(entry.messages, pauseId);
        // The resumed run owns the conversation state unless a newer turn
        // is still streaming beside it.
        ownsDecision = turnTarget !== null && !entry.messages.some((m) => m !== turnTarget && m && m.isStreaming);
        commit('beginAgentResume', pauseId);
        commit('resetAgentActivity');
        activeStreamTarget = turnTarget;
      },
      onError: (error) => {
        commit('setAgentPauseDeciding', false);
        // A decision refusal renders its reason ON the card and never arms
        // the question's Retry: the deployment answered, the card stays (the
        // retry IS the card), and the online view is restored.
        //
        // Two shapes reach here. A duplicate decision (the double-tap that
        // raced the disabled binding, a second client) answers 409 already
        // decided: the WINNER owns the turn, and the shared onError's
        // failStream would mark the winner's in-flight answer errored
        // mid-stream — so this path never calls it. The refusal still
        // renders (#2875): a second device's card is NOT the winner's turn,
        // it stays on screen and every re-tap fails identically in silence
        // without it. After a local acceptance beginAgentResume already
        // removed the card, so agentPauseRefused no-ops for the double-tap
        // loser. Every other 4xx is a refusal the endpoint wrote a reason
        // for (410 expired naming the lifetime, 404 a foreign or missing
        // turn) — 401 included: the service has already tried the silent
        // refresh and the login escalation, so what arrives here is still a
        // refusal that must not arm the question's Retry.
        const refused = error?.code === 'PAUSE_ALREADY_DECIDED' || isRefusedRequest(error);
        if (refused) {
          commit('status/setOnline', null, { root: true });
          // The service synthesizes exactly `HTTP <status>` when the refusal
          // body carries no message: a status code is not a reason a user can
          // act on, so the catalogue wording replaces it. Any other text is
          // the endpoint's own reason and renders verbatim.
          const statusOnly = Number.isInteger(error?.status) && error.message === `HTTP ${error.status}`;
          const reason =
            typeof error?.message === 'string' && error.message && !statusOnly
              ? error.message
              : t('chatbot.agentPause.decisionFailed', 'The decision could not be delivered. Please try again.');
          commit('agentPauseRefused', { pauseId, message: reason });
          return;
        }
        // 5xx / transport: the shared handler's vocabulary (the offline
        // status line, the localized stream failure).
        handlers.onError(error);
      }
    });
    activeController = controller;
  },
  abortStream({ commit }, { keepPause = false } = {}) {
    if (!activeController) return;
    const controller = activeController;
    const target = activeStreamTarget;
    activeController = null;
    activeStreamTarget = undefined;
    controller.abort();
    // The aborted fetch rejects with an AbortError the service swallows,
    // so nothing else closes the turn it was writing — mark it here, and
    // the retry affordance replaces the eternal spinner.
    commit('markInterrupted', target);
    // A pending pause the user abandoned by stopping the turn is not a
    // surface worth keeping on a dead stream. The send flow's pre-turn
    // abort passes keepPause: it replaces the previous stream to start a
    // NEWER turn, and the pending pause belongs to an older turn that stays
    // decidable across it (sendStream keeps the card for the same reason).
    if (!keepPause) commit('abandonAgentPause');
    // An abort initiated here is one the service cannot report: its catch
    // swallows the AbortError before any callback, so the decision stream's
    // onAccepted and onError both stay silent, and this is the only terminal
    // that clears the in-flight window the dispatch opened (#2923). Without
    // it a decision POST aborted mid-flight (switched chat, started a new
    // one, saved settings) sticks the flag — the composer's send guard
    // refuses every later send and the card's controls stay disabled until
    // a full page reload (#2810).
    commit('setAgentPauseDeciding', false);
    commit('setStreaming', { isStreaming: false, streamingQueryId: null });
  },

  // CAP-3 title-first cards: the mint names a concept by its id (underscores
  // for spaces); the real title lives in the concept's frontmatter. Resolve
  // asynchronously AFTER render — the card never blocks on the fetch — and
  // patch through patchSource (the same mutation the repository-metadata
  // patch rides). One in-flight fetch per (repo, concept) per session; a
  // failure keeps the id-based title (plain text, no error noise).
  async resolveOkfSourceTitles({ commit, state }) {
    const entry = state.conversations[state.openId];
    if (!entry) return;
    const okfRows = entry.relatedDocuments.filter((d) => d.source === 'okf-concept' && d.repoId && d.id);
    for (const doc of okfRows) {
      if (typeof doc.titleResolved !== 'undefined') continue;
      const cacheKey = `${doc.repoId}::${doc.id}`;
      let meta = okfTitleCache.get(cacheKey);
      let definitive = true; // a cache hit (a meta row or a pinned null) is terminal
      if (meta === undefined) {
        // Fetches serialize per card (the loop awaits); distinct cards still
        // resolve across turns without refetch through the cache. The FULL
        // meta is cached: W5 (CAP-4) rides the same fetch — the narrowed
        // originating documents become the card's original-source row.
        try {
          // The citation's version pins the read (#2113): the card learns
          // the drift the moment the repository moved past the citation.
          // No version carried = the shipped two-arg call.
          if (doc.bundleVersion) {
            meta = await fetchOkfConcept(doc.repoId, doc.id, { bundleVersion: doc.bundleVersion });
          } else {
            meta = await fetchOkfConcept(doc.repoId, doc.id);
          }
          okfTitleCache.set(cacheKey, meta);
        } catch (err) {
          meta = null; // this dispatch renders the honest fallback either way
          // Cache only a DEFINITIVE unavailability — the unavailable code
          // marks restricted/retracted/deleted. A transient failure (500,
          // network, token expiry) must not pin the card degraded for the
          // whole session: leave the cache empty so the next dispatch
          // retries (review fix 2026-11-07; openOkfSource makes the same
          // live/transient distinction for the same data).
          definitive = Boolean(err && err.code === 'OKF_CONCEPT_UNAVAILABLE');
          if (definitive) okfTitleCache.set(cacheKey, null);
        }
      }
      const title = meta ? okfConceptTitle(meta, doc.id) : null;
      const okfSources = meta && Array.isArray(meta.sources) ? meta.sources : [];
      if (title) {
        commit('patchSource', [doc.id, { title, titleResolved: true, okfSources }]);
      } else if (definitive) {
        commit('patchSource', [doc.id, { titleResolved: false, okfSources }]);
      } else {
        // Transient failure — no terminal marker, so a later dispatch retries
        // the resolution instead of pinning the card degraded for the session.
        commit('patchSource', [doc.id, { okfSources }]);
      }
    }
  },

  // #1817 (saved-conversation OKF restore): a loaded conversation arrives
  // with its per-message citations stripped (the live path writes sources at
  // stream time; the persisted rows carry them only inside raw
  // metadata.source_documents) and — for PRE-CAP-1 saves — with no repo
  // identity on the okf rows at all. One action restores all three citation
  // affordances (card open/download, reference-file links, repo browse):
  //   1. graft the raw identity onto the translated rows (the same graft the
  //      sessionStorage rehydrate runs — idempotent),
  //   2. resolve the missing repo identity LIVE through okf-server
  //      (concept_id → visible repo; the pre-CAP-1 legacy rows),
  //   3. fetch each concept's meta through the SHARED title cache (the live
  //      path's resolver populates it) and patch title + okfSources onto
  //      EVERY message's sources — not just the last (patchSource only
  //      reaches the last message; a restored transcript has many).
  // Best-effort by construction: every resolution failure degrades that row
  // to the honest "unavailable" card, never an error surface. Idempotent —
  // resolved rows carry titleResolved and are skipped on re-dispatch.
  async repairRestoredOkfIdentity({ commit, state }) {
    const entry = state.conversations[state.openId];
    if (!entry) return;
    graftOkfIdentityOntoRestored(entry);
    const okfRows = [];
    (entry.messages || []).forEach((m) => (m.sources || []).forEach((s) => okfRows.push(s)));
    (entry.relatedDocuments || []).forEach((s) => okfRows.push(s));
    if (!okfRows.some((s) => s && s.source === 'okf-concept')) return;

    // Phase 1 — legacy repo identity (pre-CAP-1 rows: concept_id present,
    // repoId absent). One resolver call per distinct concept.
    const resolveNeeded = new Map(); // conceptId -> rows to patch
    for (const row of okfRows) {
      if (row && row.source === 'okf-concept' && !row.repoId && row.conceptId) {
        if (!resolveNeeded.has(row.conceptId)) resolveNeeded.set(row.conceptId, []);
        resolveNeeded.get(row.conceptId).push(row);
      }
    }
    for (const [conceptId, rows] of resolveNeeded) {
      let resolved;
      try {
        resolved = await conceptService.resolveRepo(conceptId);
      } catch {
        // A transient resolver failure degrades to the unavailable card; the
        // next repair dispatch (the next load) retries it. `resolved` stays
        // undefined and the patch below is skipped.
      }
      if (resolved && resolved.repo_id) {
        for (const row of rows) {
          row.repoId = resolved.repo_id;
          row.bundleVersion = resolved.bundle_version ?? row.bundleVersion ?? null;
        }
      } else if (resolved === null) {
        // A DEFINITIVE null — the anti-enumeration answer: no visible repo
        // holds this concept. Settle the row with the terminal marker so
        // later dispatches never re-query it (a rejection stays retryable).
        for (const row of rows) {
          row.titleResolved = false;
          row.okfSources = [];
        }
      }
    }

    // Phase 2 — titles + reference-source rows (okfSources) for every
    // identity-complete row; the session cache dedupes across messages and
    // with the live path's resolver.
    for (const row of okfRows) {
      if (!row || row.source !== 'okf-concept' || !row.repoId || !row.id) continue;
      if (typeof row.titleResolved !== 'undefined') continue;
      const cacheKey = `${row.repoId}::${row.id}`;
      let meta = okfTitleCache.get(cacheKey);
      let definitive = true; // a cache hit (a meta row or a pinned null) is terminal
      if (meta === undefined) {
        try {
          // The restored row's citation version pins the read too (#2113)
          // — the same surface as the live resolver, mirrored.
          if (row.bundleVersion) {
            meta = await fetchOkfConcept(row.repoId, row.id, { bundleVersion: row.bundleVersion });
          } else {
            meta = await fetchOkfConcept(row.repoId, row.id);
          }
          okfTitleCache.set(cacheKey, meta);
        } catch (err) {
          meta = null;
          // Cache only a DEFINITIVE unavailability (restricted/retracted/
          // deleted); a transient failure stays uncached so a later dispatch
          // retries — the same live/transient distinction openOkfSource makes.
          definitive = Boolean(err && err.code === 'OKF_CONCEPT_UNAVAILABLE');
          if (definitive) okfTitleCache.set(cacheKey, null);
        }
      }
      const title = meta ? okfConceptTitle(meta, row.id) : null;
      const okfSources = meta && Array.isArray(meta.sources) ? meta.sources : [];
      if (title) {
        row.title = title;
        row.titleResolved = true;
        row.okfSources = okfSources;
      } else if (definitive) {
        row.titleResolved = false;
        row.okfSources = okfSources;
      }
    }

    // Phase 3 — write back through mutations: fresh array identities keep
    // the render triggers alive the same way patchSource does.
    (entry.messages || []).forEach((m, idx) => {
      if (Array.isArray(m.sources) && m.sources.some((s) => s && s.source === 'okf-concept')) {
        commit('setMessageProperty', [idx, 'sources', [...m.sources]]);
      }
    });
    if ((entry.relatedDocuments || []).some((s) => s && s.source === 'okf-concept')) {
      commit('setRelatedDocuments', [...entry.relatedDocuments]);
    }
  }
};

export default {
  namespaced: true,
  state,
  getters,
  mutations,
  actions
};

export const STORAGE_KEY = 'genie.conversation.v1';

// The message-scoped transient keys the persisted payload never carries.
// ONE list: the next message-scoped transient joins here — one entry, not
// a second inline strip.
const PERSISTENCE_STRIPPED_MESSAGE_KEYS = [
  'agentPause',
  '_pausedExchange',
  '_pausedAbandoned',
  '_suppressErrorNotify',
  '_staleConversationId',
  '_restoredError'
];

// The pause surface is transient by design (agentic-003, the reload
// posture): the pause lives on the queries record and a paused turn's
// card renders from the LIVE frame only — a stored conversation never
// carries it, so a reload loses the decision card while the endpoint
// stays valid. Persisting one is forbidden, never read back.
//
// ONE strip op for both directions: the persist path drops the surfaces
// from the stored state, the rehydrate path drops them from a payload
// that somehow carried one (a hand-edited or older payload must not
// resurrect the surface — the defense itself stays). The next
// message-scoped transient joins PERSISTENCE_STRIPPED_MESSAGE_KEYS and
// both directions strip it with no further edit.
function withoutPauseSurface(entry) {
  const messages = entry.messages;
  if (
    !Array.isArray(messages) ||
    !messages.some((m) => m && PERSISTENCE_STRIPPED_MESSAGE_KEYS.some((key) => m[key] !== undefined))
  ) {
    return entry;
  }
  return {
    ...entry,
    messages: messages.map((m) => {
      if (!m) return m;
      const rest = { ...m };
      for (const key of PERSISTENCE_STRIPPED_MESSAGE_KEYS) {
        delete rest[key];
      }
      return rest;
    })
  };
}

export function persistConversation(moduleState) {
  try {
    // The payload IS the rehydrate contract: the two keys the reader
    // consumes, nothing else — transient module state (the agent activity
    // line, and any future root-level transient) is excluded structurally,
    // not by a per-feature denylist.
    const persisted = {
      openId: moduleState.openId,
      conversations: Object.fromEntries(
        Object.entries(moduleState.conversations).map(([id, entry]) => [id, withoutPauseSurface(entry)])
      )
    };
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify(persisted));
  } catch (error) {
    // A full or blocked storage degrades to navigation-only survival —
    // the Vuex state still holds the conversation for this page life.
    console.warn('conversation: could not persist to sessionStorage', error?.name);
  }
}

export function rehydrateConversation(moduleState) {
  let payload;
  try {
    payload = JSON.parse(sessionStorage.getItem(STORAGE_KEY) || 'null');
  } catch {
    payload = null;
  }
  if (!payload || payload.openId !== moduleState.openId || !payload.conversations) return;
  const restored = {};
  for (const [id, entry] of Object.entries(payload.conversations)) {
    // A stored entry is only trusted when every field the chat view
    // reads is present and well-typed — a partial object would crash
    // the first render, so drift discards the whole stored state.
    if (!entry || !Array.isArray(entry.messages)) {
      moduleState.conversations[moduleState.openId] = emptyConversation();
      return;
    }
    const clean = emptyConversation();
    // The pause surface never rides storage (the reload posture): a
    // payload that somehow carried one — a hand-edited or older payload —
    // rehydrates without it. The persist path's ONE strip op (above): both
    // directions strip the same list, never a second inline delete.
    clean.messages = withoutPauseSurface({
      messages: entry.messages.filter((m) => m && typeof m === 'object')
    }).messages;
    clean.relatedDocuments = Array.isArray(entry.relatedDocuments) ? entry.relatedDocuments : [];
    // CAP-3: persisted pre-W3 concept rows carry the dead doc-repo URL and no
    // okf tag; the raw metadata entries still tag them — graft the identity
    // back before the rows render (graceful degradation for pre-CAP-1 rows
    // without repo identity: honest "unavailable", never a dead link).
    graftOkfIdentityOntoRestored(clean);
    clean.selectedContextItems = Array.isArray(entry.selectedContextItems) ? entry.selectedContextItems : [];
    clean.lastSavedState =
      entry.lastSavedState && typeof entry.lastSavedState === 'object'
        ? {
            messages: Array.isArray(entry.lastSavedState.messages) ? entry.lastSavedState.messages : [],
            contextItems: Array.isArray(entry.lastSavedState.contextItems) ? entry.lastSavedState.contextItems : []
          }
        : { messages: [], contextItems: [] };
    clean.conversationId = entry.conversationId || null;
    clean.title = typeof entry.title === 'string' ? entry.title : '';
    clean.isStreaming = Boolean(entry.isStreaming);
    if (clean.isStreaming) {
      // The fetch died with the page: the turn renders through the
      // existing retry affordance.
      markEntryInterrupted(clean);
    }
    // #2830 — any persisted truncated answer carries the marker on its
    // metadata: derive the interrupted state from it.
    markPersistedInterruptions(clean.messages);
    restored[id] = clean;
  }
  moduleState.conversations = restored;
}

const PERSIST_DEBOUNCE_MS = 300;
const PERSIST_MAX_WAIT_MS = 2000;

export function subscribeConversation(store) {
  let timer = null;
  let firstChangeAt = 0;
  // The debounce's minimum lag is one full window: a reload that lands
  // inside it would otherwise drop the newest turns entirely. The page
  // lifecycle event fires before the document goes away, so the write
  // through here is what a reload reads back.
  const onPageHide = () => {
    // A null timer means the last debounced write already captured the
    // exact current state — skip the redundant synchronous write on the
    // unload path. Invariant: every write to the conversation state goes
    // through a conversation/-prefixed mutation (the only direct writer,
    // rehydrateConversation, runs before this subscription exists).
    if (!timer) return;
    clearTimeout(timer);
    timer = null;
    persistConversation(store.state.conversation);
  };
  // The listener lives on the WINDOW: pagehide is dispatched AT the
  // Window and never propagates to the document, so a document-registered
  // write-through never runs (#1907).
  window.addEventListener('pagehide', onPageHide);
  const unsubscribeStore = store.subscribe((mutation) => {
    if (!mutation.type.startsWith('conversation/')) return;
    // A full reset must replace the stored payload synchronously: the state
    // it leaves is exactly the fresh shape (identical to an absent payload
    // for rehydration), and persisting it here closes the debounce window a
    // killed tab could otherwise fall inside with the wiped conversation.
    if (mutation.type === 'conversation/RESET') {
      if (timer) clearTimeout(timer);
      timer = null;
      persistConversation(store.state.conversation);
      return;
    }
    const now = Date.now();
    if (!timer) firstChangeAt = now;
    if (timer) clearTimeout(timer);
    // A trailing debounce alone never fires during a continuous
    // generation — every chunk re-arms it. A wall on the first change
    // caps the wait, so a reload mid-stream still finds the partial
    // answer.
    const delay = Math.min(PERSIST_DEBOUNCE_MS, Math.max(0, PERSIST_MAX_WAIT_MS - (now - firstChangeAt)));
    timer = setTimeout(() => {
      timer = null;
      persistConversation(store.state.conversation);
    }, delay);
  });
  return () => {
    unsubscribeStore();
    window.removeEventListener('pagehide', onPageHide);
    if (timer) clearTimeout(timer);
    timer = null;
  };
}
