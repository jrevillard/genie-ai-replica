'use strict';

/**
 * ChatBotComponent tests — AC1 through AC5.
 *
 * Covers: empty render, user message submission, input clearing,
 * loading state, and error state.
 */
const { mount, flushPromises } = require('@vue/test-utils');
const { createStore } = require('vuex');
const { reactive } = require('vue');
const { createAuthenticatedState } = require('../fixtures/store-state');
// The real en locale — the wording the notification must end up showing.
const enChatbot = require('../../i18n/locales/en.js').default.chatbot;
const { realI18nMock } = require('../helpers/realI18n');
const { installFrameStub, runFrames, restoreFrameStub } = require('../helpers/rafFrameStub');
// The REAL primitive definition — the stub the file mounts under is created
// FOR this definition, so findAllComponents(DsButton) locates the stub
// instances and their props without un-stubbing anything.
const DsButton = require('../../components/ds/Button.vue').default;

// ---------------------------------------------------------------------------
// Service mocks (closure-based refs for per-test control)
// ---------------------------------------------------------------------------

let capturedCallbacks = {};
let capturedQueryData = null;

const mockSubmitQueryStream = jest.fn((_queryData, callbacks) => {
  capturedQueryData = _queryData;
  capturedCallbacks = callbacks;
  return { abort: jest.fn(), signal: {} };
});
const mockSubmitDecisionStream = jest.fn(() => ({ abort: jest.fn(), signal: {} }));

jest.mock('../../services/chatbotService', () => ({
  submitQueryStream: mockSubmitQueryStream,
  submitDecisionStream: mockSubmitDecisionStream,
  submitFeedback: jest.fn().mockResolvedValue({}),
  submitQuery: jest.fn().mockResolvedValue({}),
  updateQueryResponseTime: jest.fn().mockResolvedValue({}),
  markQueryAsAnswered: jest.fn().mockResolvedValue({})
}));

jest.mock('../../services/chatHistoryService', () => ({
  getConversation: jest.fn().mockResolvedValue({ messages: [] }),
  createConversation: jest.fn().mockResolvedValue({ _key: 'new-conv' }),
  addMessage: jest.fn().mockResolvedValue({}),
  deleteMessage: jest.fn().mockResolvedValue({}),
  updateConversation: jest.fn().mockResolvedValue({}),
  deleteConversation: jest.fn().mockResolvedValue({})
}));

jest.mock('../../services/serviceTreeService', () => ({
  getAllCategories: jest.fn().mockResolvedValue([])
}));

// The tree the component loads (the API mock) — the LIVE hierarchy the
// scope is resolved against. Assigning vm.serviceCategories directly is not
// enough: the mount-time load overwrites it.
// A tree carrying the categories and the labels the plumbing tests click. A
// scoped button is checked against the live tree — its category must exist,
// its declared labels must be part of the hierarchy's vocabulary, and the
// scope can only be NAMED through the tree: the click sends nothing without
// it.
function treeCarrying(spec) {
  return Object.entries(spec).map(([catKey, labels]) => ({
    catKey,
    name: `Cat ${catKey}`,
    nameEN: `Area ${catKey}`, // not 'Category N': that spelling is the legacy fallback the send guard blocks
    children: labels.map((label) => ({ name: label, nameEN: label }))
  }));
}

function mockLiveTree(categories) {
  const serviceTreeService = require('../../services/serviceTreeService');
  serviceTreeService.getAllCategories.mockResolvedValue(categories);
}

const mockNotificationError = jest.fn();
const mockNotificationSuccess = jest.fn();
const mockNotificationInfo = jest.fn();
const mockNotificationWarning = jest.fn();

jest.mock('../../services/notificationService', () => ({
  error: mockNotificationError,
  success: mockNotificationSuccess,
  info: mockNotificationInfo,
  warning: mockNotificationWarning
}));

// CAP-3: the okf open flow is mocked (the real one fetches through
// conceptService); the pure helpers stay real. W9 (review r0): fetchOkfConcept
// joins the mocked set — the composition tests register the REAL okf module,
// whose per-hop fetch must hit a seam mock, not apiClient.
const mockTreePage = jest.fn();
const mockResolveRepo = jest.fn();
const mockHopFetch = jest.fn();
jest.mock('../../utils/document-opener', () => ({
  ...jest.requireActual('../../utils/document-opener'),
  openOkfConcept: jest.fn(),
  openOkfSource: jest.fn(),
  openRepositoryDocument: jest.fn(),
  resolveOkfRepoId: jest.fn(),
  fetchOkfConcept: (...a) => mockHopFetch(...a)
}));

// W9 (review r0): the okf store's index walk rides the same seam — the real
// conceptService stays (CAP-3 helpers share it), only getConceptTree mocks.
jest.mock('../../services/conceptService', () => ({
  __esModule: true,
  default: {
    ...jest.requireActual('../../services/conceptService').default,
    getConceptTree: (...a) => mockTreePage(...a),
    resolveRepo: (...a) => mockResolveRepo(...a)
  }
}));

// Event bus mock
const mockEventBusOn = jest.fn();
const mockEventBusOff = jest.fn();
const mockEventBusEmit = jest.fn();

jest.mock('@/eventBus', () => ({
  eventBus: {
    $on: mockEventBusOn,
    $off: mockEventBusOff,
    $emit: mockEventBusEmit
  }
}));

// Mock the runtime config loader (loadQuickHelpButtons imports it dynamically).
// Must mock config-loader, the module that actually exports loadConfig —
// mocking main.js would fake an export the production module no longer has.
jest.mock('../../config-loader', () => ({
  __esModule: true,
  default: jest.fn().mockResolvedValue({
    features: { chat: { quickHelp: { buttons: [] } } }
  }),
  config: { app: { icon: { type: 'file', value: '/config/logo-genie-ai.jpeg' } } },
  defaults: { app: { icon: { type: 'file', value: '/config/logo-genie-ai.jpeg' } } }
}));

// Mock heavy libraries
// Re-use the real `Renderer` class from marked so the SFC's tight-list
// renderer override (`Object.assign(new Renderer(), { listitem(token) {...} })`)
// can load. Mocking the whole module without exposing `Renderer` makes the
// import resolve to undefined and crashes the suite at module-evaluation time.
// marked: leave the real library in place so the SFC's tight-list
// renderer override (registered through `marked.use({ renderer: ... })`)
// runs against the real parser. Earlier the file mocked `marked.parse`
// to identity, which kept the rest of the suite happy but broke the
// Markdown rendering tests that inspect the rendered HTML.
jest.mock('dompurify', () => ({ sanitize: jest.fn((c) => c) }));
jest.mock('jspdf', () => {
  return jest.fn().mockImplementation(() => ({
    text: jest.fn(),
    save: jest.fn(),
    setFontSize: jest.fn(),
    splitTextToSize: jest.fn((t) => [t]),
    internal: { pageSize: { getWidth: () => 210 } },
    addPage: jest.fn(),
    setFont: jest.fn(),
    getStringUnitWidth: jest.fn(() => 10),
    getFontSize: jest.fn(() => 12),
    line: jest.fn(),
    rect: jest.fn(),
    setFillColor: jest.fn(),
    setDrawColor: jest.fn()
  }));
});
jest.mock('@lucide/vue', () => ({
  AlertTriangle: { template: '<svg />' },
  Brain: { template: '<svg />' },
  Loader2: { template: '<svg />' },
  Plus: { template: '<svg />' },
  Save: { template: '<svg />' },
  FileText: { template: '<svg />' },
  Library: { template: '<svg />' },
  Info: { template: '<svg />' }
}));

// ---------------------------------------------------------------------------
// Component import (after mocks)
// ---------------------------------------------------------------------------
const ChatBotComponent = require('../../components/ChatBotComponent.vue').default;
const { SIDEBAR_DEFAULTS } = require('../../composables/sidebarLayout.js');
const statusModule = require('../../store/modules/status.js').default;
const conversationModule = require('../../store/modules/conversation.js').default;
const okfModule = require('../../store/modules/okf.js').default;
const { rehydrateConversation, STORAGE_KEY } = require('../../store/modules/conversation.js');

// ---------------------------------------------------------------------------
// Store factory
// ---------------------------------------------------------------------------

function createChatBotStore(stateOverrides = {}) {
  const state = createAuthenticatedState(stateOverrides);
  return createStore({
    state: () => state,
    // The real store registers auth non-namespaced, so its getters sit
    // at the root — the save paths read currentUser through them.
    getters: {
      currentUser: (s) => s.user
    },
    modules: {
      // The component commits reachability to the shared status module;
      // the real mutations are used so the tests assert state outcomes.
      status: {
        ...statusModule,
        state: () => ({ ...statusModule.state })
      },
      // The component renders from the store-owned conversation.
      conversation: {
        ...conversationModule,
        state: () => conversationModule.state()
      },
      chatHistory: {
        namespaced: true,
        state: () => state.chatHistory,
        getters: {
          getAllFolders: (s) => s.folders,
          getChatById: (s) => (chatId) => (s.chats || []).find((c) => c.id === chatId) || null
        },
        actions: {
          createChat: jest.fn().mockResolvedValue({}),
          updateChat: jest.fn().mockResolvedValue({})
        }
      },
      // The REAL okf module (review r0): the W9 browse composition — the
      // rendered affordance → dispatch → the browser slice → the dialog's
      // visible prop — is exercised against the real actions, with the two
      // browser services mocked at the seam (mockTreePage/mockHopFetch).
      okf: {
        ...okfModule,
        state: () => JSON.parse(JSON.stringify(okfModule.state()))
      }
    }
  });
}

// ---------------------------------------------------------------------------
// Mount helper
// ---------------------------------------------------------------------------

// A wrapper whose mount-time tree load has SETTLED on [tree] — the
// component's own promise then agrees with the assignment.
async function createChatBotWrapperAsync(tree, storeOverrides = {}) {
  const wrapper = createChatBotWrapper(storeOverrides);
  await flushPromises();
  wrapper.vm.serviceCategories = tree;
  wrapper.vm.serviceCategoriesStatus = 'loaded';
  return wrapper;
}

// One stubs block for every mount factory in this file.
function chatbotStubs() {
  return {
    ChatResponseFeedbackDialog: true,
    ModalDialog: true,
    RightSideBarComponent: true,
    ConfirmDialog: true,
    DsPill: true,
    DsButton: {
      template: '<button :disabled="disabled" @click="$emit(\'click\')"><slot /></button>',
      props: ['disabled', 'variant', 'small', 'tag']
    },
    DsCard: true,
    DsInput: {
      template:
        '<input :value="modelValue" @input="$emit(\'update:modelValue\', $event.target.value)" @keydown.enter="$emit(\'enter\')" />',
      props: ['modelValue', 'placeholder', 'disabled', 'type'],
      emits: ['update:modelValue', 'enter']
    },
    DsSelect: true,
    Brain: true,
    Loader2: true,
    Plus: true,
    Save: true,
    FileText: true
  };
}

function createChatBotWrapper(
  storeOverrides = {},
  { rehydrate = false, renderStubDefaultSlot = false, t = null, extraStubs = {} } = {}
) {
  const store = createChatBotStore(storeOverrides);
  if (rehydrate) rehydrateConversation(store.state.conversation);
  return mount(ChatBotComponent, {
    global: {
      plugins: [store],
      // The stubs render no slot content by default, so what a card holds
      // is invisible to the tests. A test that reads what a card SHOWS
      // asks for the slot.
      renderStubDefaultSlot,
      mocks: {
        // [t] overrides the identity $t with a catalogue-aware lookup —
        // the label-resolution tests need keys that RESOLVE.
        $t: t || ((key) => key),
        // Reactive, so a test can switch the locale the way the app does and
        // the component's locale watchers run.
        $i18n: reactive({ locale: 'en' })
      },
      // [extraStubs] replaces one of the shared stubs — the place for a
      // probe that reads what the component handed a child.
      stubs: { ...chatbotStubs(), ...extraStubs }
    }
  });
}

// Mount with a configuration whose Quick Help buttons are [buttons]. The
// config-loader mock is module-level, and clearAllMocks() does not reset an
// implementation — resetQuickHelpButtons() restores the empty-button default
// afterwards (from the describes' afterEach), so the rest of the suite is
// unaffected. [options] is passed through to createChatBotWrapper.
async function mountWithButtons(buttons, options = {}) {
  const configLoader = require('../../config-loader');
  configLoader.default.mockResolvedValue({
    features: { chat: { quickHelp: { buttons } } }
  });
  const wrapper = createChatBotWrapper({}, options);
  await flushPromises();
  return wrapper;
}

function resetQuickHelpButtons() {
  const configLoader = require('../../config-loader');
  configLoader.default.mockResolvedValue({
    features: { chat: { quickHelp: { buttons: [] } } }
  });
}

// The rAF stub the #2379 resize tests use comes from the shared helper
// (src/__tests__/helpers/rafFrameStub.js) — the same owner the
// gatedStore.js extraction gave the fake store.

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

// A restored interrupted turn loaded through the real restore path: the
// shared preamble the restored-retry tests drive.
async function mountRestoredInterruptedTurn({ userContent, metadata }) {
  const chatHistoryService = require('../../services/chatHistoryService');
  chatHistoryService.getConversation.mockResolvedValueOnce({
    _key: 'conv-1',
    messages: [
      { _key: 'm-u', sender: 'user', content: userContent },
      {
        _key: 'm-b',
        sender: 'assistant',
        content: 'partial ans',
        queryId: 'q-9',
        metadata: { answer_interrupted: true, ...metadata }
      }
    ]
  });
  const wrapper = createChatBotWrapper();
  const vm = wrapper.vm;
  await flushPromises();
  await vm.loadExistingConversation('conv-1');
  await flushPromises();
  mockSubmitQueryStream.mockClear();
  const failedIndex = vm.openMessages.findIndex((m) => m.sender === 'bot' && m.isError);
  return { wrapper, vm, failedIndex };
}

describe('ChatBotComponent', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    // The hierarchy mock's IMPLEMENTATION survives clearAllMocks: a test
    // that never installs a tree inherited the PREVIOUS test's hierarchy
    // (an order-dependent suite). Every test starts from an empty
    // hierarchy unless it installs its own.
    const serviceTreeService = require('../../services/serviceTreeService');
    serviceTreeService.getAllCategories.mockReset();
    serviceTreeService.getAllCategories.mockResolvedValue([]);
    capturedCallbacks = {};
    capturedQueryData = null;
  });

  // -----------------------------------------------------------------------
  // AC1 — Renders chat window with empty message list
  // -----------------------------------------------------------------------
  describe('AC1 — renders with empty message list', () => {
    it('renders the chat container without errors', () => {
      const wrapper = createChatBotWrapper();
      expect(wrapper.find('[data-test-id="chatbot-container"]').exists()).toBe(true);
    });

    it('the welcome overlay does not cover a conversation in progress', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;

      // Fresh mount: no question asked yet — the welcome overlay is the view.
      expect(wrapper.find('.quick-help-overlay').exists()).toBe(true);

      // A question in the store (the conversation survived a navigation):
      // the overlay must get out of the way.
      vm.$store.commit('conversation/appendUserMessage', {
        sender: 'user',
        content: 'asked something',
        isSaved: false
      });
      await wrapper.vm.$nextTick();

      expect(wrapper.find('.quick-help-overlay').exists()).toBe(false); // the overlay must not cover the conversation
      expect(wrapper.find('.chat-input').exists()).toBe(true); // the conversation composer is the view
    });

    it('opens on the welcome message in the conversation transcript', () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;
      const botMsgs = vm.openMessages.filter((m) => m.sender === 'bot');
      expect(botMsgs.length).toBeGreaterThanOrEqual(1);
    });

    it('renders a message input area', async () => {
      // The default config-loader mock returns an empty buttons list,
      // so `composerEntry` is null and the welcome composer is gated
      // out — the v-else chat composer then renders instead. Install
      // a non-empty just-chat entry so the welcome composer is the
      // input that lives in the DOM here, mirroring production.
      const configLoader = require('../../config-loader');
      configLoader.default.mockResolvedValue({
        features: {
          chat: {
            quickHelp: {
              buttons: [
                {
                  id: 'just-chat',
                  title: { en: 'Just Chat' },
                  icon: { type: 'file', value: '/config/quickhelp/just-chat.svg' },
                  category: null,
                  placement: 'composer'
                },
                {
                  id: 'one',
                  title: { en: 'One' },
                  icon: { type: 'file', value: '/config/quickhelp/one.svg' },
                  category: 'cat-1'
                }
              ]
            }
          }
        }
      });
      const wrapper = createChatBotWrapper();
      await flushPromises();
      // The composer slots between the welcome panel and the chat input
      // area via v-if/v-else — only one is in the DOM at a time. The
      // welcome screen is the default rendered state, so the welcome
      // composer is the input that lives in the DOM here.
      expect(
        wrapper.find('input').exists() || wrapper.find('.ds-input').exists() || wrapper.find('.chat-composer').exists()
      ).toBe(true);
      // Restore the empty default for the rest of the suite.
      configLoader.default.mockResolvedValue({
        features: { chat: { quickHelp: { buttons: [] } } }
      });
    });
  });

  // -----------------------------------------------------------------------
  // AC2 — User message displayed after submission
  // -----------------------------------------------------------------------
  describe('AC2 — user message displayed after submission', () => {
    it('displays the user message in chatMessages after sendMessage', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;

      vm.newMessage = 'Hello, can you help me?';
      await wrapper.vm.$nextTick();

      await vm.sendMessage();
      await wrapper.vm.$nextTick();

      const userMsg = vm.openMessages.find((m) => m.sender === 'user' && m.content === 'Hello, can you help me?');
      expect(userMsg).toBeDefined();
    });

    it('also adds a bot placeholder message for streaming', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;

      vm.newMessage = 'Test query';
      await vm.sendMessage();
      await wrapper.vm.$nextTick();

      const botMsg = vm.openMessages.filter((m) => m.sender === 'bot');
      // Welcome msg + streaming placeholder
      expect(botMsg.length).toBeGreaterThanOrEqual(2);
    });
  });

  // -----------------------------------------------------------------------
  // AC3 — Input cleared after submission
  // -----------------------------------------------------------------------
  describe('AC3 — input cleared after submission', () => {
    it('clears newMessage after sendMessage', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;

      vm.newMessage = 'Clear me after send';
      await wrapper.vm.$nextTick();

      await vm.sendMessage();
      await wrapper.vm.$nextTick();

      expect(vm.newMessage).toBe('');
    });
  });

  // -----------------------------------------------------------------------
  // AC4 — Loading state shown while awaiting response
  // -----------------------------------------------------------------------
  describe('AC4 — loading state during response', () => {
    it('sets isStreaming to true while stream is pending', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;

      vm.newMessage = 'Loading test';
      await vm.sendMessage();
      await wrapper.vm.$nextTick();

      // submitQueryStream was called but onDone was NOT called yet
      expect(mockSubmitQueryStream).toHaveBeenCalled();
      expect(vm.isStreaming).toBe(true);
    });

    it('resets isStreaming and stamps the query id when the stream completes', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;

      vm.newMessage = 'Done test';
      await vm.sendMessage();
      await wrapper.vm.$nextTick();

      // Simulate stream completion
      capturedCallbacks.onDone({ queryId: 'q-1' });
      await wrapper.vm.$nextTick();

      expect(vm.isStreaming).toBe(false);
      expect(vm.openConversation.streamingQueryId).toBe('q-1');
    });
  });

  // -----------------------------------------------------------------------
  // Translation failure — the answer arrived, only its language did not
  // -----------------------------------------------------------------------
  describe('translation failure reported on done', () => {
    it('flags the message and leaves the system healthy', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;

      vm.newMessage = 'Hola';
      await vm.sendMessage();
      await wrapper.vm.$nextTick();

      capturedCallbacks.onDone({ queryId: 'q-1', translationFailed: true });
      await wrapper.vm.$nextTick();

      const bot = vm.openMessages[vm.openMessages.length - 1];
      expect(bot.translationFailed).toBe(true);
      // The chat pipeline worked; only the translator did not. Reporting the
      // system as down here would be a false status and a false alarm.
      expect(vm.systemStatus.online).not.toBe(false);
    });

    it('leaves the flag unset when translation succeeded', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;

      vm.newMessage = 'Hola';
      await vm.sendMessage();
      await wrapper.vm.$nextTick();

      capturedCallbacks.onDone({ queryId: 'q-1', translationFailed: false });
      await wrapper.vm.$nextTick();

      expect(vm.openMessages[vm.openMessages.length - 1].translationFailed).toBe(false);
    });

    it('shows the notice on the message that failed to translate', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;

      vm.newMessage = 'Hola';
      await vm.sendMessage();
      await wrapper.vm.$nextTick();
      capturedCallbacks.onChunk?.('Hello');
      capturedCallbacks.onDone({ queryId: 'q-1', translationFailed: true });
      await wrapper.vm.$nextTick();

      expect(wrapper.find('[data-testid="translation-failed"]').exists()).toBe(true);
    });
  });

  // -----------------------------------------------------------------------
  // AC5 — Error state when API call fails
  // -----------------------------------------------------------------------
  describe('AC5 — error state on API failure', () => {
    it('shows error content when onError callback fires', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;

      vm.newMessage = 'Trigger error';
      await vm.sendMessage();
      await wrapper.vm.$nextTick();

      capturedCallbacks.onError(new Error('Stream failed'));
      await wrapper.vm.$nextTick();

      expect(vm.isStreaming).toBe(false);
      expect(vm.systemStatus.online).toBe(false);
      // A transport error carries no user-facing text of its own — the
      // turn shows the localized interruption message (the i18n stub
      // resolves the caller-supplied fallback).
      expect(vm.systemStatus.errorMessage).toBe(enChatbot.streamingError);
      // Bot message should have error content
      const streamingMsg = vm.openMessages[vm.openMessages.length - 1];
      expect(streamingMsg.content).toMatch(/interrupted|error|failed/i);
    });

    it('calls notificationService.error with message on stream error', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;

      vm.newMessage = 'Error notification test';
      await vm.sendMessage();
      await wrapper.vm.$nextTick();

      capturedCallbacks.onError(new Error('Stream error'));
      await wrapper.vm.$nextTick();

      expect(mockNotificationError).toHaveBeenCalledWith(expect.stringContaining('streamingError'));
    });

    it('keeps the deployment online and names the reason when the request is refused', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;

      // A previous turn genuinely took the deployment down, so the state
      // this test asserts on is a restored one, not the pristine default.
      vm.newMessage = 'First, an outage';
      await vm.sendMessage();
      await wrapper.vm.$nextTick();
      capturedCallbacks.onError(new Error('Backend crashed'));
      await wrapper.vm.$nextTick();
      expect(vm.systemStatus.online).toBe(false);

      vm.newMessage = 'Trigger refusal';
      await vm.sendMessage();
      await wrapper.vm.$nextTick();

      // A 4xx is a request the backend refused, not a deployment that is
      // down: the backend answered. Saying otherwise sends the user off to
      // check an infrastructure that is fine.
      const refusal = new Error('Unsupported target language');
      refusal.status = 400;
      refusal.code = 'UNSUPPORTED_LANGUAGE';
      capturedCallbacks.onError(refusal);
      await wrapper.vm.$nextTick();

      expect(vm.systemStatus.online).toBe(true);
      // The status panel reports the deployment, not the request: it shows
      // no error line while the deployment is up, and the reason is carried
      // by the answer bubble and the notification.
      expect(vm.systemStatus.errorMessage).toBe('');
      expect(mockNotificationError).toHaveBeenCalledWith(expect.stringContaining('unsupportedLanguage'));
      const streamingMsg = vm.openMessages[vm.openMessages.length - 1];
      // The transcript keeps the reason (the errored bubble renders the
      // fixed failure text and retry; the toast and the status line are
      // what the user reads), as the en locale writes it.
      expect(streamingMsg.content).toBe(enChatbot.unsupportedLanguage);
    });
  });

  // -----------------------------------------------------------------------
  // Restored failures — the reload path
  // -----------------------------------------------------------------------
  describe('restored failures', () => {
    const restoredPayload = {
      openId: 'open',
      conversations: {
        open: {
          messages: [
            { sender: 'user', content: 'the failed question' },
            {
              sender: 'bot',
              content: 'the failed answer',
              isError: true,
              errorKey: 'chatbot.unsupportedLanguage',
              timestamp: '2026-01-01T00:00:01.000Z'
            }
          ],
          selectedContextItems: [],
          lastSavedState: { messages: [], contextItems: [] },
          conversationId: null,
          title: '',
          isStreaming: false,
          streamingQueryId: null,
          relatedDocuments: []
        }
      }
    };

    afterEach(() => {
      sessionStorage.clear();
    });

    it('a failure restored from storage does not toast again', async () => {
      sessionStorage.setItem(STORAGE_KEY, JSON.stringify(restoredPayload));
      const wrapper = createChatBotWrapper({}, { rehydrate: true });
      await wrapper.vm.$nextTick();

      // The dying session already surfaced this failure. An unrelated
      // mutation must not re-notify — not even the stale reason the
      // restored turn still carries.
      wrapper.vm.$store.commit('conversation/addContextItem', { source: 'quickHelp', label: 'x' });
      await wrapper.vm.$nextTick();

      expect(mockNotificationError).not.toHaveBeenCalled();
    });

    it('a fresh failure after a restored one still toasts', async () => {
      sessionStorage.setItem(STORAGE_KEY, JSON.stringify(restoredPayload));
      const wrapper = createChatBotWrapper({}, { rehydrate: true });
      await wrapper.vm.$nextTick();

      // The seed guards the restored turn, not the view: a new failure
      // after the reload is announced as any other.
      wrapper.vm.newMessage = 'A new question';
      await wrapper.vm.sendMessage();
      await wrapper.vm.$nextTick();
      capturedCallbacks.onError(new Error('Stream failed'));
      await wrapper.vm.$nextTick();

      expect(mockNotificationError).toHaveBeenCalledTimes(1);
      expect(mockNotificationError).toHaveBeenCalledWith(expect.stringContaining('streamingError'));
    });
  });

  // -----------------------------------------------------------------------
  // Event bus subscriptions
  // -----------------------------------------------------------------------
  describe('event bus subscriptions', () => {
    it('subscribes to all required eventBus events in created/mounted', () => {
      createChatBotWrapper();
      const events = mockEventBusOn.mock.calls.map((call) => call[0]);
      expect(events).toContain('chat-deleted');
      expect(events).toContain('load-conversation');
      expect(events).toContain('treeNodeSelected');
    });

    it('unsubscribes from specific eventBus events in beforeUnmount', () => {
      const wrapper = createChatBotWrapper();
      wrapper.unmount();
      const unsubscribedEvents = mockEventBusOff.mock.calls.map((call) => call[0]);
      expect(unsubscribedEvents).toContain('chat-deleted');
      expect(unsubscribedEvents).toContain('load-conversation');
      expect(unsubscribedEvents).toContain('treeNodeSelected');
    });
  });

  // -----------------------------------------------------------------------
  // Subtask 3a: SSE streaming behavior
  // -----------------------------------------------------------------------
  describe('Conversation V1 — reload restores metadata', () => {
    it('restores per-message metadata (confidence, groundedness, feedback) from the conversation payload', async () => {
      const chatHistoryService = require('../../services/chatHistoryService');
      chatHistoryService.getConversation.mockResolvedValueOnce({
        messages: [
          { sender: 'user', content: 'q', timestamp: '2026-10-23T10:00:00Z' },
          {
            sender: 'assistant',
            content: 'answer',
            timestamp: '2026-10-23T10:00:05Z',
            queryId: 'q-1',
            metadata: { confidence_score: 0.87, is_grounded: true, userFeedback: 'up' }
          }
        ]
      });
      const wrapper = createChatBotWrapper();
      await flushPromises();
      await wrapper.vm.loadExistingConversation('conv-1');
      await flushPromises();
      const msg = wrapper.vm.openMessages.find((m) => m.sender === 'bot' && m.content === 'answer');
      expect(msg.confidenceScore).toBe(0.87);
      expect(msg.isGrounded).toBe(true);
      expect(msg.userFeedback).toBe('up');
    });

    it('a restored message carries its stored key, so a retry can reach the server copy', async () => {
      const chatHistoryService = require('../../services/chatHistoryService');
      chatHistoryService.getConversation.mockResolvedValueOnce({
        messages: [{ _key: 'm-9', sender: 'user', content: 'restored q' }]
      });
      const wrapper = createChatBotWrapper();
      await flushPromises();
      await wrapper.vm.loadExistingConversation('conv-1');
      await flushPromises();

      const restored = wrapper.vm.openMessages.find((m) => m.content === 'restored q');
      expect(restored.isSaved).toBe(true);
      expect(restored.serverId).toBe('m-9');
    });

    it('derives the interrupted state from the persisted answer_interrupted marker (#2830)', async () => {
      // A truncated answer persists as a COMPLETE turn whose metadata
      // carries the backend's honesty marker. The server-history reload
      // (sidebar selection, deep links) must derive the retry affordance
      // from it — the same contract the live path and the sessionStorage
      // rehydrate already follow — or the partial answer renders as a
      // normal final bubble.
      const chatHistoryService = require('../../services/chatHistoryService');
      chatHistoryService.getConversation.mockResolvedValueOnce({
        messages: [
          { sender: 'user', content: 'the truncated question' },
          { sender: 'assistant', content: 'partial ans', queryId: 'q-9', metadata: { answer_interrupted: true } },
          { sender: 'user', content: 'a later question' },
          { sender: 'assistant', content: 'a later answer', queryId: 'q-10', metadata: {} }
        ]
      });
      const wrapper = createChatBotWrapper();
      await flushPromises();
      await wrapper.vm.loadExistingConversation('conv-1');
      await flushPromises();
      const byContent = (content) => wrapper.vm.openMessages.find((m) => m.content === content);
      const truncated = byContent('partial ans');
      expect(truncated.isError).toBe(true);
      expect(truncated.errorKey).toBe('chatbot.streamingError');
      // the truncated answer's own question is marked — the retry splices both
      expect(byContent('the truncated question').isError).toBe(true);
      // an answer WITHOUT the marker stays untouched
      expect(byContent('a later answer').isError).toBeFalsy();
      expect(byContent('a later question').isError).toBeFalsy();
    });

    it('restores the answer-translation outcome: the live warning survives the reload', async () => {
      const chatHistoryService = require('../../services/chatHistoryService');
      chatHistoryService.getConversation.mockResolvedValueOnce({
        messages: [
          { sender: 'user', content: 'q' },
          {
            sender: 'assistant',
            content: 'failed answer',
            queryId: 'q-2',
            metadata: { translation_status: 'failed' }
          },
          {
            sender: 'assistant',
            content: 'translated answer',
            queryId: 'q-3',
            metadata: { translation_status: 'ok' }
          },
          {
            sender: 'assistant',
            content: 'english answer',
            queryId: 'q-4',
            metadata: { is_grounded: true }
          }
        ]
      });
      const wrapper = createChatBotWrapper();
      await flushPromises();
      await wrapper.vm.loadExistingConversation('conv-1');
      await flushPromises();
      const byContent = (content) => wrapper.vm.openMessages.find((m) => m.content === content);
      // Only an attempted-and-failed translation is a warning — the key is
      // presence-keyed ('ok' and absent are not failures).
      expect(byContent('failed answer').translationFailed).toBe(true);
      expect(byContent('translated answer').translationFailed).toBe(false);
      expect(byContent('english answer').translationFailed).toBe(false);
      wrapper.unmount();
    });
  });

  // #1817 — the restore rebuilds the citations the live path had: per-message
  // sources from the persisted raw metadata, and the sidebar's identity-less
  // okf row (the backend conversationFiles mapping carries none) grafted back
  // to a working card — open/download, reference sources and repo browse all
  // read the same repaired rows.
  describe('#1817 — the restore rebuilds citations from the persisted raw metadata', () => {
    beforeEach(() => {
      mockResolveRepo.mockClear();
      mockHopFetch.mockClear();
    });

    it('rebuilds per-message sources and heals the sidebar okf row in one load', async () => {
      const chatHistoryService = require('../../services/chatHistoryService');
      chatHistoryService.getConversation.mockResolvedValueOnce({
        // The backend's conversationFiles snapshot: an identity-less okf row
        // (the mapping carries no okf tag and fabricates no URL) — exactly
        // what a saved OKF-citing conversation returns today.
        files: [{ id: 'conc_1', documentName: 'conc 1', url: null, score: 0.9 }],
        messages: [
          { sender: 'user', content: 'q' },
          {
            sender: 'assistant',
            content: 'a',
            queryId: 'q-5',
            metadata: {
              source_documents: [
                {
                  document_id: 'conc_1',
                  document_name: 'conc 1',
                  url: '',
                  source: 'okf-concept',
                  repo_id: 'repo-1',
                  graph_name: 'OKF_x_v1',
                  score: 0.9
                }
              ]
            }
          }
        ]
      });
      // The identity already rides the raw rows — the resolver is not needed.
      mockHopFetch.mockResolvedValue({ frontmatter: { title: 'Concept One' }, sources: [] });

      const wrapper = createChatBotWrapper();
      await flushPromises();
      await wrapper.vm.loadExistingConversation('conv-1');
      await flushPromises();

      // The message carries the rebuilt citation row, fully identified.
      const msg = wrapper.vm.openMessages.find((m) => m.sender === 'bot' && m.content === 'a');
      expect(msg.sources.length).toBe(1);
      expect(msg.sources[0].source).toBe('okf-concept');
      expect(msg.sources[0].repoId).toBe('repo-1');
      expect(msg.sources[0].titleResolved).toBe(true);
      expect(msg.sources[0].title).toBe('Concept One');
      // The sidebar's identity-less snapshot row was grafted to the same card.
      const sidebarRow = wrapper.vm.relatedDocuments.find((d) => d.id === 'conc_1');
      expect(sidebarRow.source).toBe('okf-concept');
      expect(sidebarRow.repoId).toBe('repo-1');
      expect(sidebarRow.url).toBe('');
      expect(mockResolveRepo).not.toHaveBeenCalled();
    });

    it('a message without persisted metadata carries no sources (the pre-metadata shape stays clean)', async () => {
      const chatHistoryService = require('../../services/chatHistoryService');
      chatHistoryService.getConversation.mockResolvedValueOnce({
        messages: [
          { sender: 'user', content: 'q' },
          { sender: 'assistant', content: 'a', queryId: 'q-6', metadata: null }
        ]
      });

      const wrapper = createChatBotWrapper();
      await flushPromises();
      await wrapper.vm.loadExistingConversation('conv-1');
      await flushPromises();

      const msg = wrapper.vm.openMessages.find((m) => m.sender === 'bot' && m.content === 'a');
      expect(Array.isArray(msg.sources)).toBe(true);
      expect(msg.sources.length).toBe(0);
      expect(mockResolveRepo).not.toHaveBeenCalled();
    });

    // The restore is the rollback contract's render half: an agentic-era
    // conversation loads through the same legacy path, the snapshot rows the
    // backend now carries identify the okf citations directly (no dead
    // download URL, no live re-resolution), and the agentic metadata extras
    // ride verbatim while the render reads only the legacy fields.
    it('an agentic-era conversation restores on the legacy path: snapshot identity, extras unread', async () => {
      const chatHistoryService = require('../../services/chatHistoryService');
      chatHistoryService.getConversation.mockResolvedValueOnce({
        files: [
          {
            id: 'conc_1',
            documentName: 'conc 1',
            url: null,
            score: 0.9,
            source: 'okf-concept',
            concept_id: 'conc_1',
            repo_id: 'repo-1',
            bundle_version: 3
          }
        ],
        messages: [
          { sender: 'user', content: 'q' },
          {
            sender: 'assistant',
            content: 'a',
            queryId: 'q-7',
            metadata: {
              grounding_status: 'grounded',
              agent_run: { run_id: 'run-9' },
              confidence_score: 0.92,
              is_grounded: true,
              abstained: false,
              source_documents: [
                {
                  document_id: 'conc_1',
                  document_name: 'conc 1',
                  url: '',
                  source: 'okf-concept',
                  concept_id: 'conc_1',
                  repo_id: 'repo-1',
                  bundle_version: 3,
                  score: 0.9
                }
              ]
            }
          }
        ]
      });

      const wrapper = createChatBotWrapper();
      await flushPromises();
      await wrapper.vm.loadExistingConversation('conv-1');
      await flushPromises();

      // The per-message citation rebuilt through the existing path,
      // identified and URL-free.
      const msg = wrapper.vm.openMessages.find((m) => m.sender === 'bot' && m.content === 'a');
      expect(msg.sources.length).toBe(1);
      expect(msg.sources[0].source).toBe('okf-concept');
      expect(msg.sources[0].repoId).toBe('repo-1');
      expect(msg.sources[0].url).toBe('');
      // The render fields are the legacy ones; the agentic extras sit on the
      // carried metadata, unread by the restore mapping.
      expect(msg.isGrounded).toBe(true);
      expect(msg.confidenceScore).toBe(0.92);
      expect(msg.metadata.agent_run).toEqual({ run_id: 'run-9' });
      expect(msg.metadata.grounding_status).toBe('grounded');

      // The sidebar resolved from the snapshot identity directly: no dead
      // doc-repo URL, and no live repo re-resolution needed.
      const sidebarRow = wrapper.vm.relatedDocuments.find((d) => d.id === 'conc_1');
      expect(sidebarRow.source).toBe('okf-concept');
      expect(sidebarRow.repoId).toBe('repo-1');
      expect(sidebarRow.url).toBe('');
      expect(mockResolveRepo).not.toHaveBeenCalled();
    });
  });

  describe('Subtask 3a — SSE streaming', () => {
    it('aborts previous stream when new message is sent', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;

      // First stream
      vm.newMessage = 'First message';
      await vm.sendMessage();
      const firstController = mockSubmitQueryStream.mock.results[0].value;
      await wrapper.vm.$nextTick();

      // Second stream (should abort first)
      vm.newMessage = 'Second message';
      await vm.sendMessage();
      await wrapper.vm.$nextTick();

      expect(firstController.abort).toHaveBeenCalled();
    });
  });

  // -----------------------------------------------------------------------
  // Grounding flag: grounded vs AI-generated responses
  // -----------------------------------------------------------------------
  describe('Grounding flag — grounded vs AI-generated', () => {
    it('shows the AI-generated flag when metadata reports is_grounded=false', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;

      vm.newMessage = 'Apiary intro';
      await vm.sendMessage();
      await wrapper.vm.$nextTick();

      capturedCallbacks.onMetadata({
        is_grounded: false,
        confidence_score: 0,
        source_documents: []
      });
      await wrapper.vm.$nextTick();

      const lastBot = vm.openMessages[vm.openMessages.length - 1];
      expect(lastBot.isGrounded).toBe(false);
      // Ungrounded responses show the warning flag, not the confidence bar.
      expect(wrapper.find('.answer-warning').exists()).toBe(true);
      expect(wrapper.find('.confidence-score').exists()).toBe(false);
    });

    it('shows the confidence bar when metadata reports is_grounded=true', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;

      vm.newMessage = 'Beekeeping question';
      await vm.sendMessage();
      await wrapper.vm.$nextTick();

      capturedCallbacks.onMetadata({
        is_grounded: true,
        confidence_score: 0.92,
        source_documents: [{ document_id: 'f1', document_name: 'bee.pdf', score: 0.92 }]
      });
      await wrapper.vm.$nextTick();

      // The stream completes so the turn carries its queryId — the score
      // renders inside the actions row, which the queryId gates.
      capturedCallbacks.onDone({ queryId: 'q-conf-1' });
      await wrapper.vm.$nextTick();

      const lastBot = vm.openMessages[vm.openMessages.length - 1];
      expect(lastBot.isGrounded).toBe(true);
      expect(lastBot.confidenceScore).toBe(0.92);
      expect(wrapper.find('.answer-actions .confidence-score').exists()).toBe(true);
      expect(wrapper.find('.answer-warning').exists()).toBe(false);
    });
  });

  // -----------------------------------------------------------------------
  // Subtask 3b: sendMessage() error recovery
  // -----------------------------------------------------------------------
  describe('Subtask 3b — sendMessage error recovery', () => {
    it('handles network failure and sets system status offline', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;

      vm.newMessage = 'Network error test';
      await vm.sendMessage();
      await wrapper.vm.$nextTick();
      // The turn was answering before it died: a response time was known.
      capturedCallbacks.onMetadata({ responseTime: 250 });
      capturedCallbacks.onError(new Error('Network request failed'));
      await wrapper.vm.$nextTick();

      expect(vm.isStreaming).toBe(false);
      expect(vm.systemStatus.online).toBe(false);
      expect(vm.systemStatus.errorMessage).toBe(enChatbot.streamingError);
      // The timing described the answer that never came; the pill must
      // not keep reporting it.
      expect(vm.systemStatus.lastResponseTime).toBeNull();
    });

    it('displays error message in bot message on stream failure', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;

      vm.newMessage = 'Error message test';
      await vm.sendMessage();
      await wrapper.vm.$nextTick();

      // Server error frames carry their own message — shown verbatim.
      const serverError = new Error('Stream connection lost');
      serverError.fromServer = true;
      capturedCallbacks.onError(serverError);
      await wrapper.vm.$nextTick();

      const lastBotMessage = vm.openMessages[vm.openMessages.length - 1];
      expect(lastBotMessage.sender).toBe('bot');
      expect(lastBotMessage.content).toBe('Stream connection lost');
      // The prose is the message's content — an errored turn renders the
      // fixed failure text and retry, so the status line and the toast
      // carry it; the toast stays the generic failure (no i18n key).
      expect(mockNotificationError).toHaveBeenCalledWith(expect.stringContaining('streamingError'));
    });

    it('resets isStreaming on stream error', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;

      vm.newMessage = 'Reset streaming state test';
      await vm.sendMessage();
      await wrapper.vm.$nextTick();

      expect(vm.isStreaming).toBe(true);

      capturedCallbacks.onError(new Error('Stream error'));
      await wrapper.vm.$nextTick();

      expect(vm.isStreaming).toBe(false);
    });

    it('shows notification on streaming error', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;

      vm.newMessage = 'Notification test';
      await vm.sendMessage();
      await wrapper.vm.$nextTick();

      capturedCallbacks.onError(new Error('Stream failed'));
      await wrapper.vm.$nextTick();

      expect(mockNotificationError).toHaveBeenCalledWith(expect.stringContaining('streamingError'));
    });

    it('allows retry after error by sending new message', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;

      // First attempt fails
      vm.newMessage = 'Failed message';
      await vm.sendMessage();
      await wrapper.vm.$nextTick();

      capturedCallbacks.onError(new Error('First attempt failed'));
      await wrapper.vm.$nextTick();

      expect(vm.isStreaming).toBe(false);
      expect(mockSubmitQueryStream).toHaveBeenCalledTimes(1);

      // Retry should work
      vm.newMessage = 'Retry message';
      await vm.sendMessage();
      await wrapper.vm.$nextTick();

      expect(vm.isStreaming).toBe(true);
      expect(mockSubmitQueryStream).toHaveBeenCalledTimes(2);
    });
  });

  // -----------------------------------------------------------------------
  // Subtask 3c: Markdown rendering
  // -----------------------------------------------------------------------
  describe('Subtask 3c — Markdown rendering', () => {
    it('renders plain text without markdown syntax', () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;

      const plainText = 'This is plain text with no special formatting.';
      const result = vm.renderMarkdown(plainText);

      expect(result).toContain('This is plain text');
      expect(result).toContain('no special formatting');
    });

    it('renders markdown code blocks correctly', () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;

      const codeBlock = '```javascript\nconst x = 42;\nconsole.log(x);\n```';
      const result = vm.renderMarkdown(codeBlock);

      expect(result).toContain('const x = 42');
      expect(result).toContain('console.log');
    });

    it('renders markdown links correctly', () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;

      const linkText = '[Click here](https://example.com)';
      const result = vm.renderMarkdown(linkText);

      expect(result).toContain('Click here');
      expect(result).toContain('https://example.com');
    });

    it('renders markdown bold text correctly', () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;

      const boldText = 'This is **bold** and this is *italic*.';
      const result = vm.renderMarkdown(boldText);

      expect(result).toContain('bold');
      expect(result).toContain('italic');
    });

    it('renders markdown headers correctly', () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;

      const headers = '# Header 1\n## Header 2\n### Header 3';
      const result = vm.renderMarkdown(headers);

      expect(result).toContain('Header 1');
      expect(result).toContain('Header 2');
      expect(result).toContain('Header 3');
    });

    it('handles malformed markdown gracefully', () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;

      const malformed = 'This has **broken markdown syntax and [missing';
      const result = vm.renderMarkdown(malformed);

      // Should not throw error and return some content
      expect(result).toBeDefined();
      expect(typeof result).toBe('string');
    });

    it('sanitizes HTML output to prevent XSS', () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;

      const xssAttempt = '<script>alert("xss")</script> Hello';
      vm.renderMarkdown(xssAttempt);

      // DOMPurify.sanitize must be called on the marked output
      const DOMPurify = require('dompurify');
      expect(DOMPurify.sanitize).toHaveBeenCalled();
    });

    it('renders markdown lists correctly', () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;

      const list = '- Item 1\n- Item 2\n- Item 3';
      const result = vm.renderMarkdown(list);

      expect(result).toContain('Item 1');
      expect(result).toContain('Item 2');
      expect(result).toContain('Item 3');
    });

    it('renders nested lists with tight listitems (no <p> wrap around label)', () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;

      // GFM marked emits <li><p>...</p><ul>...</ul></li> by default when a list
      // item contains a label + nested list with a blank line between them.
      // The chat-tuned model emits this pattern; without an override the
      // render shows a visible vertical gap between the label and its
      // sub-list. The renderer override in renderMarkdown() flattens that
      // to <li><label><ul>...</ul></li>, matching the source's tight layout.
      const markdown = [
        '- **Soil Preparation:**',
        '',
        '  - **Soil Type:** Sandy loam.',
        '  - **Fertilization:** Apply 30-40 kg/ha N.',
        '',
        '- **Seed Selection:**',
        '',
        '  - Varieties A, B.'
      ].join('\n');
      const result = vm.renderMarkdown(markdown);

      // Outer <p> wrap around the label is removed.
      expect(result).not.toContain('<li><p>');
      expect(result).not.toContain('<p><strong>');
      // Label and its nested sub-list live in the same <li>.
      expect(result).toMatch(/<li><strong>Soil Preparation:<\/strong><ul>/);
      // Nested items still render correctly under the parent label.
      expect(result).toContain('<strong>Soil Type:</strong> Sandy loam.');
      expect(result).toContain('<strong>Fertilization:</strong> Apply 30-40 kg/ha N.');
      // Subsequent parent label still wraps a nested <ul>.
      expect(result).toMatch(/<li><strong>Seed Selection:<\/strong><ul>/);
      expect(result).toContain('Varieties A, B.');
    });

    it('renders listitem block tokens (headings, paragraphs) without crashing', () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;

      // LLM output occasionally places a heading inside a listitem (lazy
      // continuation). Earlier the renderer override routed every
      // non-list child through `parseInline`, which throws
      // "Token with 'heading' type was not found." on block tokens. The
      // override now routes block tokens through `parse` instead.
      const markdown = [
        '- Parent label',
        '',
        '  ### Heading inside listitem',
        '',
        '  - Sub item A',
        '  - Sub item B',
        '',
        '- Another parent'
      ].join('\n');
      expect(() => vm.renderMarkdown(markdown)).not.toThrow();
      const result = vm.renderMarkdown(markdown);
      expect(result).not.toContain('<li><p>');
      expect(result).toMatch(/<h\d[^>]*>Heading inside listitem<\/h\d>/);
      expect(result).toContain('Sub item A');
      expect(result).toContain('Sub item B');
    });
  });

  // -----------------------------------------------------------------------
  // Subtask 3d: Quick help functionality
  // -----------------------------------------------------------------------
  describe('Subtask 3d — Quick help functionality', () => {
    it('selects quick help option and adds to context', () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;

      const quickHelpOption = {
        service: 'Customer Service',
        visibleText: 'I need customer service help',
        hiddenPrompt: 'You are a customer service assistant',
        category: 'general',
        id: 'test-quick-help-1'
      };

      vm.selectQuickHelpOption(quickHelpOption);
      expect(vm.selectedContextItems.length).toBeGreaterThan(0);

      const addedItem = vm.selectedContextItems.find((item) => item.service === 'Customer Service');
      expect(addedItem).toBeDefined();
      expect(addedItem.serviceKey).toBe('test-quick-help-1');
    });

    it('sets hiddenPromptForNextMessage for dual-prompt mechanism', async () => {
      mockLiveTree(treeCarrying({ 'test-category': [] }));
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;
      vm.serviceCategories = treeCarrying({ 'test-category': [] });

      const quickHelpOption = {
        service: 'Test Service',
        visibleText: 'I need test help',
        hiddenPrompt: 'You are a test assistant',
        category: 'test-category'
      };

      // Prevent sendMessage from running — it clears hiddenPromptForNextMessage
      const sendMessageSpy = jest.spyOn(vm, 'sendMessage').mockImplementation(() => {});

      vm.selectQuickHelpOption(quickHelpOption);

      expect(vm.hiddenPromptForNextMessage).toBe('You are a test assistant');
      expect(vm.newMessage).toBe('I need test help');
      sendMessageSpy.mockRestore();
    });

    it('sets visible message from quick help option', () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;

      const quickHelpOption = {
        service: 'Visible Test',
        visibleText: 'Visible test message',
        hiddenPrompt: 'Hidden test prompt',
        category: 'general'
      };

      // Mock sendMessage to prevent immediate execution
      vm.sendMessage = jest.fn();

      vm.selectQuickHelpOption(quickHelpOption);

      expect(vm.newMessage).toBe('Visible test message');
      expect(vm.hiddenPromptForNextMessage).toBe('Hidden test prompt');
    });

    it('hides quick help overlay after selection', () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;

      expect(vm.showQuickHelp).toBe(true);

      const quickHelpOption = {
        service: 'Hide Test',
        textKey: 'quickhelp.hideTest',
        visibleTextKey: 'quickhelp.hideTestVisible',
        hiddenPromptKey: 'quickhelp.hideTestHidden',
        category: 'general'
      };

      vm.selectQuickHelpOption(quickHelpOption);

      expect(vm.showQuickHelp).toBe(false);
    });

    it('handles "Just Chat" option — keeps conversation mode, clears labels', () => {
      mockLiveTree(treeCarrying({ 'test-category-123': ['TestLabel'] }));
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;
      vm.serviceCategories = treeCarrying({ 'test-category-123': ['TestLabel'] });

      // Setup: select a categorized option first, then switch to Just Chat
      const categorizedOption = {
        service: 'Categorized Service',
        textKey: 'quickhelp.categorized',
        category: 'test-category-123',
        id: 'cat-test',
        serviceLabels: ['TestLabel'],
        serviceKey: 'test-service',
        source: 'quickHelp'
      };
      vm.selectQuickHelpOption(categorizedOption);
      expect(vm.selectedContextItems.length).toBe(1);

      // Switch to Just Chat — replaces Quick Help item, keeps conversation mode
      const justChatOption = {
        service: 'Just Chat',
        category: null,
        id: 'just-chat',
        serviceLabels: null // the shipped just-chat button declares no labels
      };

      vm.selectQuickHelpOption(justChatOption);

      // Still has 1 context item (Just Chat), but with empty labels
      expect(vm.selectedContextItems.length).toBe(1);
      expect(vm.currentCategoryId).toBeNull();
      const justChatItem = vm.selectedContextItems[0];
      expect(justChatItem.serviceLabels).toEqual([]);
      expect(justChatItem.category).toBeNull();
    });

    it('Just Chat sends no label filter in the API request', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;

      const justChatOption = {
        service: 'Just Chat',
        category: null,
        id: 'just-chat',
        serviceLabels: null // the shipped just-chat button declares no labels
      };

      vm.selectQuickHelpOption(justChatOption);
      // Just Chat should NOT auto-submit a message
      expect(mockSubmitQueryStream).not.toHaveBeenCalled();

      vm.newMessage = 'test query';
      await vm.sendMessage();

      const payload = mockSubmitQueryStream.mock.calls[mockSubmitQueryStream.mock.calls.length - 1][0];
      const labels = payload.context?.serviceLabels || [];
      expect(labels).not.toContain('just-chat');
      // With the flatMap fix, an explicitly empty serviceLabels array
      // should produce an empty filter, not fall back to serviceKey.
      expect(labels.length).toBe(0);
      expect(payload.context.categoryLabel).toBeNull();
    });

    it('Just Chat enters free chat mode without auto-submitting', () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;

      const sendMessageSpy = jest.spyOn(vm, 'sendMessage');
      const justChatOption = {
        service: 'Just Chat',
        category: null,
        id: 'just-chat',
        serviceLabels: null // the shipped just-chat button declares no labels
      };

      vm.selectQuickHelpOption(justChatOption);

      // Should set up context with empty labels
      expect(vm.selectedContextItems.length).toBe(1);
      expect(vm.selectedContextItems[0].serviceLabels).toEqual([]);
      expect(vm.selectedContextItems[0].category).toBeNull();
      expect(vm.currentCategoryId).toBeNull();
      // Should hide the quick help overlay
      expect(vm.showQuickHelp).toBe(false);
      // Should NOT auto-submit a message
      expect(sendMessageSpy).not.toHaveBeenCalled();
      expect(vm.newMessage).toBe('');
      expect(vm.hiddenPromptForNextMessage).toBeNull();

      sendMessageSpy.mockRestore();
    });

    it('sets currentCategoryId for categorized options', () => {
      mockLiveTree(treeCarrying({ 'test-category-123': ['TestLabel'] }));
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;
      vm.serviceCategories = treeCarrying({ 'test-category-123': ['TestLabel'] });

      const categorizedOption = {
        service: 'Categorized Service',
        textKey: 'quickhelp.categorized',
        category: 'test-category-123',
        id: 'cat-test'
      };

      vm.selectQuickHelpOption(categorizedOption);

      expect(vm.currentCategoryId).toBe('test-category-123');
    });

    it('clears hiddenPromptForNextMessage after sendMessage', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;

      vm.hiddenPromptForNextMessage = 'test-hidden-prompt';
      vm.newMessage = 'Test message';

      await vm.sendMessage();
      await wrapper.vm.$nextTick();

      expect(vm.hiddenPromptForNextMessage).toBeNull();
    });

    it('does not add duplicate context items', () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;

      const quickHelpOption = {
        service: 'Duplicate Test',
        textKey: 'quickhelp.duplicate',
        category: 'general',
        id: 'duplicate-test'
      };

      vm.selectQuickHelpOption(quickHelpOption);
      const firstLength = vm.selectedContextItems.length;

      vm.selectQuickHelpOption(quickHelpOption);
      const secondLength = vm.selectedContextItems.length;

      expect(firstLength).toBe(secondLength);
    });

    it('handles missing or invalid quick help option gracefully', () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;

      const beforeLength = vm.selectedContextItems.length;

      vm.selectQuickHelpOption(null);
      expect(vm.selectedContextItems.length).toBe(beforeLength);

      vm.selectQuickHelpOption({});
      expect(vm.selectedContextItems.length).toBe(beforeLength);
    });

    // -----------------------------------------------------------------------
    // serviceLabels feature (explicit English KB labels for retriever filter)
    // -----------------------------------------------------------------------

    it('loadQuickHelpButtons filters hidden buttons', async () => {
      const loadConfig = require('../../config-loader').default;
      loadConfig.mockResolvedValue({
        features: {
          chat: {
            quickHelp: {
              buttons: [
                { id: 'a', title: 'A', hidden: true, category: '1' },
                { id: 'b', title: 'B', category: '2' }
              ]
            }
          }
        }
      });

      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;

      await vm.loadQuickHelpButtons();
      await wrapper.vm.$nextTick();

      expect(vm.quickHelpButtons.length).toBe(1);
      expect(vm.quickHelpButtons[0].id).toBe('b');
    });

    it('a "hidden" flag that is not a boolean still filters by its truthiness (#1208)', async () => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      const wrapper = await mountWithButtons([
        { id: 'quoted', title: 'Quoted', hidden: 'false', category: '1' },
        { id: 'flagged', title: 'Flagged', hidden: true, category: '2' },
        { id: 'plain', title: 'Plain', category: '3' }
      ]);
      const vm = wrapper.vm;

      // The truthiness decides, on both platforms: a quoted "false" is a
      // non-empty string, so the card is HIDDEN — the mobile reads the
      // flag the same way, and the web does not change what it does.
      expect(vm.quickHelpButtons.map((b) => b.id)).toEqual(['plain']);

      // The TYPO is not reported here: the report lives in the loader's
      // shape report (validateQuickHelpButtons — one warning per
      // malformed flag per session, named by the id), so the apply stays
      // a pure filter and re-running it on every locale switch cannot
      // multiply the warning (#1361).
      expect(warn.mock.calls.filter((call) => String(call[0]).includes('must be a boolean')).length).toBe(0);

      warn.mockRestore();
    });

    it('loadQuickHelpButtons reads serviceLabels and keeps the button id as the service key', async () => {
      const loadConfig = require('../../config-loader').default;
      loadConfig.mockResolvedValue({
        features: {
          chat: {
            quickHelp: {
              buttons: [
                {
                  id: 'grow',
                  title: 'Grow',
                  category: '1',
                  serviceLabels: ['Tomato', 'Onion']
                }
              ]
            }
          }
        }
      });

      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;

      await vm.loadQuickHelpButtons();
      await wrapper.vm.$nextTick();

      const btn = vm.quickHelpButtons[0];
      expect(btn.serviceLabels).toEqual(['Tomato', 'Onion']);
      expect(btn.serviceKey).toBe('grow');
      expect(btn.service).toBe('Grow'); // display = localized title, NOT the English label
    });

    it('loadQuickHelpButtons keys the button on its id, not on the labels it declares', async () => {
      // The label is DEPLOYMENT DATA: it changes when the hierarchy is
      // reconfigured. The key of a saved conversation must survive that.
      const loadConfig = require('../../config-loader').default;
      loadConfig.mockResolvedValue({
        features: {
          chat: {
            quickHelp: {
              buttons: [{ id: 'grow', title: 'Grow', category: '1', serviceLabels: ['Tomato'] }]
            }
          }
        }
      });

      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;

      await vm.loadQuickHelpButtons();
      await wrapper.vm.$nextTick();

      expect(vm.quickHelpButtons[0].serviceKey).toBe('grow');
    });

    it('loadQuickHelpButtons falls back to id when no serviceLabels', async () => {
      const loadConfig = require('../../config-loader').default;
      loadConfig.mockResolvedValue({
        features: {
          chat: {
            quickHelp: {
              buttons: [{ id: 'legacy', title: 'Legacy', category: '1' }]
            }
          }
        }
      });

      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;

      await vm.loadQuickHelpButtons();
      await wrapper.vm.$nextTick();

      const btn = vm.quickHelpButtons[0];
      expect(btn.serviceLabels).toBeNull();
      expect(btn.serviceKey).toBe('legacy');
    });

    it('does not read the runtime configuration again when the locale changes', async () => {
      // The runtime configuration is the same for every locale — only the
      // display text of a button is resolved per locale. Reading the
      // configuration again on every language switch is a wasted request.
      const loadConfig = require('../../config-loader').default;
      loadConfig.mockResolvedValue({
        features: {
          chat: {
            quickHelp: {
              buttons: [{ id: 'grow', title: { en: 'Grow', fr: 'Cultiver' }, category: '1' }]
            }
          }
        }
      });

      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;

      await vm.loadQuickHelpButtons();
      await wrapper.vm.$nextTick();

      expect(vm.quickHelpButtons[0].service).toBe('Grow');
      const readsBeforeLocaleChange = loadConfig.mock.calls.length;

      vm.$i18n.locale = 'fr';
      await wrapper.vm.$nextTick();
      // The locale change may start a read of its own; let it settle before
      // counting the reads.
      await vm.quickHelpLoadPromise;
      await wrapper.vm.$nextTick();

      expect(loadConfig.mock.calls.length).toBe(readsBeforeLocaleChange);
      expect(vm.quickHelpButtons[0].service).toBe('Cultiver');
    });

    it('selectQuickHelpOption carries serviceLabels and replaces previous Quick Help', () => {
      mockLiveTree(treeCarrying({ 1: ['Tomato'], 2: ['Onion'] }));
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;
      vm.serviceCategories = treeCarrying({ 1: ['Tomato'], 2: ['Onion'] });

      const optA = {
        service: 'Tomato',
        serviceLabels: ['Tomato'],
        serviceKey: 'Tomato',
        id: 'a',
        category: '1'
      };
      const optB = {
        service: 'Onion',
        serviceLabels: ['Onion'],
        serviceKey: 'Onion',
        id: 'b',
        category: '2'
      };

      vm.selectQuickHelpOption(optA);
      expect(vm.selectedContextItems.length).toBe(1);
      expect(vm.selectedContextItems[0].serviceLabels).toEqual(['Tomato']);

      vm.selectQuickHelpOption(optB);
      expect(vm.selectedContextItems.length).toBe(1); // replaced, not accumulated
      expect(vm.selectedContextItems[0].serviceLabels).toEqual(['Onion']);
    });

    it('selectQuickHelpOption REPLACES the sidebar selection (mode switch)', () => {
      mockLiveTree(treeCarrying({ 1: ['Tomato'], 9: ['Crops'] }));
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;
      vm.serviceCategories = treeCarrying({ 1: ['Tomato'], 9: ['Crops'] });

      // A sidebar item is selected, then a card is pressed. The two are
      // alternative ways of scoping the same query (the mobile rules this
      // already): keeping both sent the card's category and the sidebar's
      // service label together, and the wire's service-wins rule then
      // dropped the category the card promised.
      vm.selectedContextItems.push({
        service: 'Crops',
        serviceKey: 'Crops',
        source: 'sidebar',
        category: '9',
        selected: true
      });

      vm.selectQuickHelpOption({
        service: 'Tomato',
        serviceLabels: ['Tomato'],
        serviceKey: 'Tomato',
        id: 'qh',
        category: '1'
      });

      expect(vm.selectedContextItems.length).toBe(1);
      expect(vm.selectedContextItems.some((i) => i.source === 'sidebar')).toBe(false);
      expect(vm.selectedContextItems.some((i) => i.source === 'quickHelp')).toBe(true);
    });

    it('restores a Quick Help tag with the labels its button declared', async () => {
      const loadConfig = require('../../config-loader').default;
      loadConfig.mockResolvedValue({
        features: {
          chat: {
            quickHelp: {
              buttons: [{ id: 'grow', title: 'Grow', category: '1', serviceLabels: ['Tomato', 'Onion'] }]
            }
          }
        }
      });

      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;
      await vm.loadQuickHelpButtons();

      // A saved conversation keeps the tag of the item, not the item itself.
      const chatHistoryService = require('../../services/chatHistoryService');
      chatHistoryService.getConversation.mockResolvedValueOnce({
        _key: 'c1',
        title: 'Saved chat',
        messages: [],
        tags: ['grow']
      });

      await vm.loadExistingConversation('c1');

      expect(vm.selectedContextItems.length).toBe(1);
      expect(vm.selectedContextItems[0].source).toBe('quickHelp');
      expect(vm.selectedContextItems[0].serviceLabels).toEqual(['Tomato', 'Onion']);
    });

    it('does not restore a Quick Help button from a tag that is one of its labels', async () => {
      // A sidebar selection and a Quick Help button can carry the SAME label.
      // Restoring the button for a sidebar tag would silently change the
      // scope of the saved query.
      const loadConfig = require('../../config-loader').default;
      loadConfig.mockResolvedValue({
        features: {
          chat: {
            quickHelp: {
              buttons: [{ id: 'grow', title: 'Grow', category: '1', serviceLabels: ['Tomato'] }]
            }
          }
        }
      });

      // Explicitly no tree: the restore now waits for the initial load, so a
      // previous test's mock must not leak the vocabulary in.
      mockLiveTree([]);
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;
      await vm.loadQuickHelpButtons();

      const chatHistoryService = require('../../services/chatHistoryService');
      chatHistoryService.getConversation.mockResolvedValueOnce({
        _key: 'c1',
        title: 'Saved chat',
        messages: [],
        tags: ['Tomato']
      });

      await vm.loadExistingConversation('c1');

      expect(vm.selectedContextItems.length).toBe(1);
      expect(vm.selectedContextItems[0].source).not.toBe('quickHelp');
      // The wire carries the EN label the live tree confirms. With no tree
      // loaded, 'Tomato' is a tag and nothing more — it is not turned into
      // a filter label the hierarchy cannot vouch for.
      expect(vm.selectedContextItems[0].serviceKey).toBeNull();
    });

    describe('the restore reads the tag the card saved (#1238)', () => {
      const treeWithTomato = [
        { catKey: '2', name: 'Cultivos', nameEN: 'Crops', children: [{ name: 'Tomate', nameEN: 'Tomato' }] }
      ];

      it('a legacy conversation that stored the RAW number still names its string-id card', async () => {
        // The pre-contract web wrote the id's raw JSON value as the tag.
        // The loader's gate now guarantees a string id, and the restore
        // reads the tag as the string it was saved as — so the old
        // spelling still finds its card.
        const loadConfig = require('../../config-loader').default;
        loadConfig.mockResolvedValue({
          features: {
            chat: {
              quickHelp: {
                buttons: [{ id: '5', title: 'Five', category: '1', serviceLabels: ['Tomato'] }]
              }
            }
          }
        });

        mockLiveTree(treeWithTomato);
        const wrapper = createChatBotWrapper();
        const vm = wrapper.vm;
        await vm.loadQuickHelpButtons();

        const chatHistoryService = require('../../services/chatHistoryService');
        chatHistoryService.getConversation.mockResolvedValueOnce({
          _key: 'c1',
          title: 'Saved chat',
          messages: [],
          tags: [5]
        });
        await vm.loadExistingConversation('c1');

        expect(vm.selectedContextItems[0].source).toBe('quickHelp');
        expect(vm.selectedContextItems[0].service).toBe('Five');
        expect(vm.selectedContextItems[0].serviceLabels).toEqual(['Tomato']);
      });

      it('a tag that is not a string or a number names nothing', async () => {
        // Coerced, an array could spell any card's id — String([5]) is
        // '5' — and restoring it would put a scope the conversation was
        // never asked in. A junk tag is an unnamed scope that refuses
        // the send visibly.
        mockLiveTree(treeWithTomato);
        const wrapper = await mountWithButtons([{ id: '5', title: 'Five', category: '1', serviceLabels: ['Tomato'] }]);
        const vm = wrapper.vm;

        const chatHistoryService = require('../../services/chatHistoryService');
        chatHistoryService.getConversation.mockResolvedValueOnce({
          _key: 'c1',
          title: 'Saved chat',
          messages: [],
          tags: [[5]]
        });
        await vm.loadExistingConversation('c1');

        expect(vm.selectedContextItems).toHaveLength(1);
        expect(vm.selectedContextItems[0].source).not.toBe('quickHelp');
        expect(vm.selectedContextItems[0].unresolved).toBe(true);
        expect(vm.checkContextConfig({ categoryLabel: null, serviceLabels: [] })).toBe(false);
      });

      it('a sidebar tag that spells a button id restores the BUTTON, not a sidebar scope', async () => {
        // The button lookup runs first: an opaque id names a card and
        // nothing else, so a hierarchy label that happens to spell the
        // id does not steal the restore.
        const tree = [{ catKey: '2', name: 'Cinq', nameEN: '5', children: [] }];
        mockLiveTree(tree);
        const wrapper = await mountWithButtons([{ id: '5', title: 'Five', category: '1', serviceLabels: ['Tomato'] }]);
        const vm = wrapper.vm;

        const chatHistoryService = require('../../services/chatHistoryService');
        chatHistoryService.getConversation.mockResolvedValueOnce({
          _key: 'c1',
          title: 'Saved chat',
          messages: [],
          tags: ['5']
        });
        await vm.loadExistingConversation('c1');

        expect(vm.selectedContextItems[0].source).toBe('quickHelp');
        expect(vm.selectedContextItems[0].service).toBe('Five');
      });
    });

    it('restores a sidebar scope as its EN label when the tree confirms it', async () => {
      // A saved conversation carries the EN label of the scope (a
      // locale-independent identity). The tree confirms it → the wire
      // filters on it; the chip shows the localized name.
      const tree = [
        {
          catKey: '2',
          name: 'Cultivos',
          nameEN: 'Crops',
          children: [{ name: 'Tomate', nameEN: 'Tomato' }]
        }
      ];
      mockLiveTree(tree);
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;
      const chatHistoryService = require('../../services/chatHistoryService');
      chatHistoryService.getConversation.mockResolvedValueOnce({
        _key: 'c1',
        title: 'Saved chat',
        messages: [],
        tags: ['Tomato']
      });

      await vm.loadExistingConversation('c1');

      expect(vm.selectedContextItems[0].serviceKey).toBe('Tomato');
      expect(vm.selectedContextItems[0].service).toBe('Tomate');
    });

    it('waits for the tree before resolving a restored sidebar scope', async () => {
      // The tree is fetched asynchronously. A conversation restored before
      // the fetch resolved would look its tags up in an empty vocabulary and
      // drop the scope — the same race the Quick Help config wait fixes, one
      // data source over.
      let resolveTree;
      const treePromise = new Promise((resolve) => {
        resolveTree = resolve;
      });
      const serviceTreeService = require('../../services/serviceTreeService');
      serviceTreeService.getAllCategories.mockReturnValue(treePromise);
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;
      const chatHistoryService = require('../../services/chatHistoryService');
      chatHistoryService.getConversation.mockResolvedValueOnce({
        _key: 'c1',
        title: 'Saved chat',
        messages: [],
        tags: ['Tomato']
      });

      let restored;
      const restoring = vm.loadExistingConversation('c1').then(() => {
        restored = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
      // The restore is parked on the tree: resolving the scope without it
      // would send an unfiltered query for a scope the tree does carry.
      expect(restored).toBeUndefined();

      resolveTree([
        {
          catKey: '2',
          name: 'Cultivos',
          nameEN: 'Crops',
          children: [{ name: 'Tomate', nameEN: 'Tomato' }]
        }
      ]);
      await restoring;

      expect(vm.selectedContextItems[0].serviceKey).toBe('Tomato');
      expect(vm.selectedContextItems[0].service).toBe('Tomate');
    });

    it('a restored transcript renders only once its scope is restored (#2990)', async () => {
      // The Retry affordance rides the restored answer; committing the
      // transcript before the scope wait opens a window where Retry sends
      // an unscoped query. The transcript and its scope commit together.
      let resolveTree;
      const treePromise = new Promise((resolve) => {
        resolveTree = resolve;
      });
      const serviceTreeService = require('../../services/serviceTreeService');
      serviceTreeService.getAllCategories.mockReturnValue(treePromise);
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;
      const chatHistoryService = require('../../services/chatHistoryService');
      chatHistoryService.getConversation.mockResolvedValueOnce({
        _key: 'c1',
        title: 'Saved chat',
        messages: [
          { _key: 'm-u', sender: 'user', content: 'restored q' },
          {
            _key: 'm-b',
            sender: 'assistant',
            content: 'partial',
            queryId: 'q-1',
            metadata: { answer_interrupted: true }
          }
        ],
        tags: ['Tomato']
      });

      mockSubmitQueryStream.mockClear();
      const restoring = vm.loadExistingConversation('c1');
      await flushPromises();
      expect(vm.openMessages).toHaveLength(0);
      // The composer refuses a send during the restore wait instead of
      // sending it unscoped into the transcript the restore will replace.
      await vm.sendMessageFromText('too early');
      expect(mockSubmitQueryStream).not.toHaveBeenCalled();

      resolveTree([
        { catKey: '2', name: 'Cultivos', nameEN: 'Crops', children: [{ name: 'Tomate', nameEN: 'Tomato' }] }
      ]);
      await restoring;

      expect(vm.openMessages).toHaveLength(2);
      expect(vm.selectedContextItems[0].serviceKey).toBe('Tomato');
    });

    it('restores a Quick Help button when the config has not loaded yet', async () => {
      // The configuration is fetched asynchronously. A conversation restored
      // before the fetch resolved would find no button for its tag, fall
      // back to the sidebar branch, and send the button id as a label.
      const loadConfig = require('../../config-loader').default;
      let configRequested;
      const configRequestedPromise = new Promise((resolve) => {
        configRequested = resolve;
      });
      let resolveConfig;
      loadConfig.mockImplementation(() => {
        configRequested();
        return new Promise((resolve) => {
          resolveConfig = resolve;
        });
      });

      try {
        const wrapper = createChatBotWrapper();
        const vm = wrapper.vm;

        const chatHistoryService = require('../../services/chatHistoryService');
        chatHistoryService.getConversation.mockResolvedValueOnce({
          _key: 'c1',
          title: 'Saved chat',
          messages: [],
          tags: ['grow']
        });

        const restoring = vm.loadExistingConversation('c1');
        await configRequestedPromise;
        resolveConfig({
          features: {
            chat: {
              quickHelp: {
                buttons: [{ id: 'grow', title: 'Grow', category: '1', serviceLabels: ['Tomato'] }]
              }
            }
          }
        });
        await restoring;

        expect(vm.selectedContextItems.length).toBe(1);
        expect(vm.selectedContextItems[0].source).toBe('quickHelp');
        expect(vm.selectedContextItems[0].serviceLabels).toEqual(['Tomato']);
      } finally {
        loadConfig.mockResolvedValue({ features: { chat: { quickHelp: { buttons: [] } } } });
      }
    });

    it('a STALE hidden prompt never replaces an unrelated question', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;

      // A button's send was refused (its scope could not be named): the
      // hidden prompt stayed armed. The user then asks an unrelated
      // question — the OLD prompt must not answer for it. The prompt is
      // bound to the text it was armed with: same text retry keeps it,
      // a different question gets exactly what the user typed.
      vm.hiddenPromptForNextMessage = 'OLD BUTTON PROMPT';
      vm.hiddenPromptForText = 'old button question';
      vm.newMessage = 'a completely different question';
      await vm.sendMessage();

      const payload = mockSubmitQueryStream.mock.calls.at(-1)[0];
      expect(payload.text).toBe('a completely different question');
    });

    it('a hidden prompt binds through the TRIM the send applies', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;

      // The send trims the composer (content = newMessage.trim()); the
      // arm used the raw visible text. A button whose visibleText
      // carries padding never bound, and the VISIBLE text went to the
      // LLM instead of the hidden prompt — silently.
      vm.hiddenPromptForNextMessage = 'PADDED BUTTON PROMPT';
      vm.hiddenPromptForText = '  padded button question  ';
      vm.newMessage = '  padded button question  ';
      await vm.sendMessage();

      const payload = mockSubmitQueryStream.mock.calls.at(-1)[0];
      expect(payload.text).toBe('PADDED BUTTON PROMPT');
    });

    it('a refused button send keeps its hidden prompt for the SAME text', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;

      vm.hiddenPromptForNextMessage = 'OLD BUTTON PROMPT';
      vm.hiddenPromptForText = 'old button question';
      vm.newMessage = 'old button question';
      await vm.sendMessage();

      const payload = mockSubmitQueryStream.mock.calls.at(-1)[0];
      expect(payload.text).toBe('OLD BUTTON PROMPT');
    });

    it('sends no category key — the client contract carries labels only', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;

      // The label names the category; the key is the hierarchy's own
      // identity and is not part of the contract a client speaks. The backend
      // resolves the label against the live hierarchy and knows the identity
      // from there.
      vm.serviceCategories = [{ catKey: '2', name: 'Cultivos', nameEN: 'Crops' }];
      vm.currentCategoryId = '2';
      vm.$store.commit('conversation/setContextItems', [
        { id: 'grow', source: 'quickHelp', serviceLabels: ['Tomato'], category: '2', selected: true }
      ]);
      vm.newMessage = 'How do I grow tomatoes?';

      await vm.sendMessage();

      const payload = mockSubmitQueryStream.mock.calls[0][0];
      expect(payload.context.categoryLabel).toBe('Crops');
      expect(payload.context).not.toHaveProperty('categoryKey');
    });

    it('sends no category key for the general placeholder', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;

      // 'general' is the placeholder a Quick Help button falls back to. It
      // names no category of the hierarchy, so it is no category at all.
      vm.currentCategoryId = 'general';
      vm.$store.commit('conversation/setContextItems', [
        { id: 'grow', source: 'quickHelp', serviceLabels: ['Tomato'], category: 'general', selected: true }
      ]);
      vm.newMessage = 'How do I grow tomatoes?';

      await vm.sendMessage();

      const payload = mockSubmitQueryStream.mock.calls[0][0];
      expect(payload.context.categoryLabel).toBeNull();
      expect(payload.context).not.toHaveProperty('categoryKey');
    });

    it('sends the ENGLISH label of the category — the localized name is display-only', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;

      // English is the SSOT of the filter wire: chunk_labels carry the EN
      // translation. The localized name the tree displays never filters —
      // sending it would scope the query against labels no chunk carries.
      vm.serviceCategories = [{ catKey: '2', name: 'Cultivos', nameEN: 'Crops' }];
      vm.currentCategoryId = '2';
      vm.$store.commit('conversation/setContextItems', [
        { service: 'Tomate', serviceKey: 'Tomato', category: '2', selected: true }
      ]);
      vm.newMessage = '¿Cómo cultivo tomates?';

      await vm.sendMessage();

      const payload = mockSubmitQueryStream.mock.calls[0][0];
      expect(payload.context.categoryLabel).toBe('Crops');
      expect(payload.context.serviceLabels).toEqual(['Tomato']);
    });

    it("a retry re-asks with the FAILED turn's scope, not the composer's current one (#2982)", async () => {
      const wrapper = await createChatBotWrapperAsync([
        { catKey: '1', name: 'Alpha local', nameEN: 'Alpha' },
        { catKey: '2', name: 'Beta local', nameEN: 'Beta' }
      ]);
      const vm = wrapper.vm;

      // The failed turn was asked in scope 1.
      vm.currentCategoryId = '1';
      vm.$store.commit('conversation/setContextItems', [{ service: 'S1', serviceKey: 'Label1', category: '1' }]);
      vm.newMessage = 'the question';
      await vm.sendMessage();
      capturedCallbacks.onError(new Error('boom'));
      await vm.$nextTick();

      // The composer moved on since: scope 2 is selected now.
      vm.currentCategoryId = '2';
      vm.$store.commit('conversation/setContextItems', [{ service: 'S2', serviceKey: 'Label2', category: '2' }]);

      expect(vm.currentCategoryId).toBe('2');
      expect(vm.getCategoryEnLabel('2')).toBe('Beta');
      const failedIndex = vm.openMessages.findIndex((m) => m.sender === 'bot' && m.isError);
      expect(failedIndex).toBeGreaterThan(0);
      await vm.retryAnswer(failedIndex);

      const payload = mockSubmitQueryStream.mock.calls.at(-1)[0];
      expect(payload.context.categoryLabel).toBe('Alpha');
      expect(payload.context.serviceLabels).toEqual(['Label1']);

      // The retry borrows the scope, it does not steal it: the composer's
      // own selection is back afterwards.
      expect(vm.currentCategoryId).toBe('2');
      expect(vm.selectedContextItems.map((i) => i.serviceKey)).toEqual(['Label2']);
    });

    it("a retry of a turn with no stamped scope keeps the composer's scope", async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;
      vm.serviceCategories = [{ catKey: '2', name: 'Beta local', nameEN: 'Beta' }];

      // A restored transcript (no stamp on its messages).
      vm.$store.commit('conversation/setMessages', [
        { sender: 'user', content: 'restored question' },
        { sender: 'bot', content: '', _query: 'restored question', isError: true }
      ]);
      vm.currentCategoryId = '2';
      vm.$store.commit('conversation/setContextItems', [{ service: 'S2', serviceKey: 'Label2', category: '2' }]);

      await vm.retryAnswer(1);

      const payload = mockSubmitQueryStream.mock.calls.at(-1)[0];
      expect(payload.context.categoryLabel).toBe('Beta');
      expect(payload.context.serviceLabels).toEqual(['Label2']);
    });

    it('a retry of a restored interrupted turn re-asks the preceding user message content (#2990)', async () => {
      const { wrapper, vm, failedIndex } = await mountRestoredInterruptedTurn({
        userContent: 'the restored question',
        metadata: {}
      });
      expect(failedIndex).toBeGreaterThan(0);
      await vm.retryAnswer(failedIndex);

      // The restored turn has no _query; the retry falls back to the
      // preceding user message's content instead of sending undefined.
      expect(mockSubmitQueryStream).toHaveBeenCalledTimes(1);
      expect(capturedQueryData.userQuestion).toBe('the restored question');
      expect(vm.openMessages.map((m) => m.sender)).toEqual(['user', 'bot']);
      wrapper.unmount();
    });

    it('a retry of a restored hidden-prompt turn re-asks the persisted wire query (#2990)', async () => {
      const { wrapper, vm, failedIndex } = await mountRestoredInterruptedTurn({
        userContent: 'Ask about births',
        metadata: { wire_query: 'the hidden births prompt' }
      });
      await vm.retryAnswer(failedIndex);

      // The restored answer's metadata carries the wire query; the wire
      // gets the hidden prompt while userQuestion and the bubble show the
      // visible text.
      expect(mockSubmitQueryStream).toHaveBeenCalledTimes(1);
      expect(capturedQueryData.text).toBe('the hidden births prompt');
      expect(capturedQueryData.userQuestion).toBe('Ask about births');
      expect(vm.openMessages.find((m) => m.sender === 'user').content).toBe('Ask about births');
      // The replacement answer keeps the wire query for a later save/restore.
      const retriedBot = vm.openMessages.filter((m) => m.sender === 'bot').at(-1);
      expect(vm.storableMetadata(retriedBot).wire_query).toBe('the hidden births prompt');
      wrapper.unmount();
    });

    it('a hidden-prompt send persists its wire query in the saved answer metadata (#2990)', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;
      vm.hiddenPromptForNextMessage = 'the hidden prompt';
      vm.hiddenPromptForText = 'visible question';

      await vm.sendMessageFromText('visible question');

      const bot = vm.openMessages.filter((m) => m.sender === 'bot').at(-1);
      expect(vm.storableMetadata(bot).wire_query).toBe('the hidden prompt');
      // An ordinary send carries no _query and saves no duplicate.
      const ordinary = { metadata: {}, _query: null };
      expect(vm.storableMetadata(ordinary).wire_query).toBeUndefined();
      wrapper.unmount();
    });

    it('a retry deletes the saved halves of the failed turn from the server once the replacement completes (#2983)', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;
      const chatHistoryService = require('../../services/chatHistoryService');
      chatHistoryService.deleteMessage.mockClear().mockResolvedValue({ deleted: true });

      vm.$store.commit('conversation/setConversationId', 'conv-1');
      vm.$store.commit('conversation/setMessages', [
        { sender: 'user', content: 'saved question', isSaved: true, serverId: 'm-u' },
        { sender: 'bot', content: '', _query: 'saved question', isError: true, isSaved: true, serverId: 'm-b' }
      ]);
      const scrollSpy = jest.spyOn(vm, 'scrollToBottom');

      await vm.retryAnswer(1);
      await vm.$nextTick();
      // A tail replacement still autoscrolls to its streaming answer.
      expect(scrollSpy).toHaveBeenCalled();
      // The replacement stream has not settled yet: the saved halves stay
      // the fallback until it succeeds.
      expect(chatHistoryService.deleteMessage).not.toHaveBeenCalled();
      capturedCallbacks.onDone({ queryId: 'q-2' });
      await flushPromises();
      await flushPromises();

      // Both saved halves are stale after the retry: a reload would
      // otherwise bring the dead pair back beside the new answer.
      expect(chatHistoryService.deleteMessage).toHaveBeenCalledWith('conv-1', 'm-u');
      expect(chatHistoryService.deleteMessage).toHaveBeenCalledWith('conv-1', 'm-b');
    });

    it('deletes the saved halves even when the view unmounts before the replacement completes (#3000)', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;
      const chatHistoryService = require('../../services/chatHistoryService');
      chatHistoryService.deleteMessage.mockClear().mockResolvedValue({ deleted: true });
      vm.$store.commit('conversation/setConversationId', 'conv-1');
      vm.$store.commit('conversation/setMessages', [
        { sender: 'user', content: 'saved question', isSaved: true, serverId: 'm-u' },
        { sender: 'bot', content: '', _query: 'saved question', isError: true, isSaved: true, serverId: 'm-b' }
      ]);

      await vm.retryAnswer(1);
      wrapper.unmount();
      capturedCallbacks.onDone({ queryId: 'q-2' });
      await flushPromises();
      await flushPromises();

      expect(chatHistoryService.deleteMessage).toHaveBeenCalledWith('conv-1', 'm-u');
      expect(chatHistoryService.deleteMessage).toHaveBeenCalledWith('conv-1', 'm-b');
    });

    it('an onDone without queryId keeps the saved halves on the server', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;
      const chatHistoryService = require('../../services/chatHistoryService');
      chatHistoryService.deleteMessage.mockClear().mockResolvedValue({ deleted: true });
      vm.$store.commit('conversation/setConversationId', 'conv-1');
      vm.$store.commit('conversation/setMessages', [
        { sender: 'user', content: 'saved question', isSaved: true, serverId: 'm-u' },
        { sender: 'bot', content: '', _query: 'saved question', isError: true, isSaved: true, serverId: 'm-b' }
      ]);

      await vm.retryAnswer(1);
      capturedCallbacks.onDone({});
      await flushPromises();
      await flushPromises();

      expect(chatHistoryService.deleteMessage).not.toHaveBeenCalled();
      const { isStorableTurn } = require('../../store/modules/conversation.js');
      expect(vm.openMessages[0]._staleHalves).toHaveLength(2);
      expect(vm.openMessages[1]._staleHalves).toHaveLength(2);
      expect(vm.openMessages[1].isError).toBe(true);
      expect(vm.openMessages[1].errorKey).toBe('chatbot.streamingError');
      expect(vm.openMessages[0].isError).toBe(true);
      expect(isStorableTurn(vm.openMessages[0])).toBe(false);
      expect(isStorableTurn(vm.openMessages[1])).toBe(false);
    });

    it('a retry in a conversation-with-labels chat keeps the re-asked question in context', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;
      vm.$store.commit('conversation/setConversationId', 'conv-1');
      vm.$store.commit('conversation/setContextItems', [
        { id: 'grow', source: 'quickHelp', serviceLabels: ['Tomato'], selected: true }
      ]);
      vm.$store.commit('conversation/setMessages', [
        { sender: 'user', content: 'prior question', isSaved: true, serverId: 'm-u0' },
        { sender: 'bot', content: 'prior answer', queryId: 'q-0', isSaved: true, serverId: 'm-b0' },
        { sender: 'user', content: 'failed question', isSaved: true, serverId: 'm-u' },
        { sender: 'bot', content: '', _query: 'failed question', isError: true, isSaved: true, serverId: 'm-b' }
      ]);

      await vm.retryAnswer(3);

      const payload = mockSubmitQueryStream.mock.calls.at(-1)[0];
      expect(payload.contextOption).toBe('conversation-with-context-labels');
      expect(payload.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
      expect(payload.messages.at(-1).content).toBe('failed question');
    });

    it('a turn paused for a decision is not storable until the decision resumes it', async () => {
      const store = require('../../store/modules/conversation.js');
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;
      vm.$store.commit('conversation/setMessages', [
        { sender: 'user', content: 'paused question' },
        { sender: 'bot', content: '', isStreaming: true, queryId: 'q-p' }
      ]);
      vm.$store.commit('conversation/agentPauseFrame', {
        pauseId: 'p-1',
        kind: 'approval',
        items: [],
        options: []
      });
      await vm.$nextTick();

      expect(store.isStorableTurn(vm.openMessages[0])).toBe(false);
      expect(store.isStorableTurn(vm.openMessages[1])).toBe(false);

      vm.$store.commit('conversation/beginAgentResume', 'p-1');
      expect(store.isStorableTurn(vm.openMessages[0])).toBe(false);
      expect(store.isStorableTurn(vm.openMessages[1])).toBe(false);
    });

    it('retrying the first turn keeps the sidebar preview and title on its question', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;
      vm.$store.commit('conversation/setConversationId', 'conv-1');
      vm.$store.commit('conversation/setMessages', [
        { sender: 'user', content: 'retry first question', isSaved: true, serverId: 'm-u' },
        { sender: 'bot', content: '', _query: 'retry first question', isError: true, isSaved: true, serverId: 'm-b' }
      ]);

      await vm.retryAnswer(1);

      expect(vm.chatPreview).toBe('retry first question');
      expect(vm.generateChatTitle()).toBe('retry first question');
    });

    it('a paused turn creates no conversation and saves nothing', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;
      const chatHistoryService = require('../../services/chatHistoryService');
      chatHistoryService.createConversation.mockClear();
      mockNotificationInfo.mockClear();
      vm.$store.commit('conversation/setMessages', [
        { sender: 'user', content: 'paused question' },
        { sender: 'bot', content: '', isStreaming: true, queryId: 'q-p' }
      ]);
      vm.$store.commit('conversation/agentPauseFrame', {
        pauseId: 'p-1',
        kind: 'approval',
        items: [],
        options: []
      });
      await vm.$nextTick();

      await vm.handleSaveChat();

      expect(chatHistoryService.createConversation).not.toHaveBeenCalled();
      expect(mockNotificationInfo).toHaveBeenCalledWith(vm.translate('chatbot.nothingToSave'));
    });

    it('loading a restored interrupted conversation does not toast its failure again', async () => {
      const chatHistoryService = require('../../services/chatHistoryService');
      chatHistoryService.getConversation.mockResolvedValueOnce({
        _key: 'conv-1',
        messages: [
          { _key: 'm-u', sender: 'user', content: 'saved question' },
          {
            _key: 'm-b',
            sender: 'assistant',
            content: 'partial ans',
            queryId: 'q-9',
            metadata: { answer_interrupted: true }
          }
        ]
      });
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;
      await flushPromises();
      const notificationService = require('../../services/notificationService');
      notificationService.error.mockClear();
      const originalTranslate = vm.translate;
      vm.translate = (key, ...args) =>
        key === 'chatbot.streamingError' ? 'OUR_RESTORED_ERROR' : originalTranslate.call(vm, key, ...args);

      await vm.loadExistingConversation('conv-1');
      await flushPromises();

      expect(notificationService.error).not.toHaveBeenCalledWith('OUR_RESTORED_ERROR');
    });

    it('a malformed stale-halves marker does not crash a retry', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;
      vm.$store.commit('conversation/setConversationId', 'conv-1');
      vm.$store.commit('conversation/setMessages', [
        { sender: 'user', content: 'saved question', isSaved: true, serverId: 'm-u', _staleHalves: {} },
        { sender: 'bot', content: '', _query: 'saved question', isError: true, isSaved: true, serverId: 'm-b' }
      ]);

      await expect(vm.retryAnswer(1)).resolves.toBeUndefined();
      expect(mockSubmitQueryStream).toHaveBeenCalledTimes(1);
    });

    it('an undecidable pause followed by done keeps the saved halves on the server', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;
      const chatHistoryService = require('../../services/chatHistoryService');
      chatHistoryService.deleteMessage.mockClear().mockResolvedValue({ deleted: true });
      vm.$store.commit('conversation/setConversationId', 'conv-1');
      vm.$store.commit('conversation/setMessages', [
        { sender: 'user', content: 'saved question', isSaved: true, serverId: 'm-u' },
        { sender: 'bot', content: '', _query: 'saved question', isError: true, isSaved: true, serverId: 'm-b' }
      ]);

      await vm.retryAnswer(1);
      capturedCallbacks.onAgentPause({});
      capturedCallbacks.onDone({ queryId: 'q-x' });
      await flushPromises();
      await flushPromises();

      expect(chatHistoryService.deleteMessage).not.toHaveBeenCalled();
    });

    it('a retry whose replacement stream fails keeps the saved halves on the server (#3000)', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;
      const chatHistoryService = require('../../services/chatHistoryService');
      chatHistoryService.deleteMessage.mockClear().mockResolvedValue({ deleted: true });

      vm.$store.commit('conversation/setConversationId', 'conv-1');
      vm.$store.commit('conversation/setMessages', [
        { sender: 'user', content: 'saved question', isSaved: true, serverId: 'm-u' },
        { sender: 'bot', content: '', _query: 'saved question', isError: true, isSaved: true, serverId: 'm-b' }
      ]);

      await vm.retryAnswer(1);
      capturedCallbacks.onError(new Error('boom'));
      await flushPromises();

      // The old saved pair is the honest fallback: nothing was deleted.
      expect(chatHistoryService.deleteMessage).not.toHaveBeenCalled();
    });

    it('a later retry of the failed replacement still deletes the original saved halves (#3000)', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;
      const chatHistoryService = require('../../services/chatHistoryService');
      chatHistoryService.deleteMessage.mockClear().mockResolvedValue({ deleted: true });

      vm.$store.commit('conversation/setConversationId', 'conv-1');
      vm.$store.commit('conversation/setMessages', [
        { sender: 'user', content: 'saved question', isSaved: true, serverId: 'm-u' },
        { sender: 'bot', content: '', _query: 'saved question', isError: true, isSaved: true, serverId: 'm-b' }
      ]);

      await vm.retryAnswer(1);
      capturedCallbacks.onError(new Error('boom'));
      await flushPromises();
      expect(chatHistoryService.deleteMessage).not.toHaveBeenCalled();

      const failedIndex = vm.openMessages.findIndex((m) => m.sender === 'bot' && m.isError);
      await vm.retryAnswer(failedIndex);
      capturedCallbacks.onDone({ queryId: 'q-3' });
      await flushPromises();
      await flushPromises();

      expect(chatHistoryService.deleteMessage).toHaveBeenCalledWith('conv-1', 'm-u');
      expect(chatHistoryService.deleteMessage).toHaveBeenCalledWith('conv-1', 'm-b');
    });

    it('the saved halves are deleted one after the other, never concurrently', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;
      const chatHistoryService = require('../../services/chatHistoryService');
      let resolveFirst;
      chatHistoryService.deleteMessage
        .mockClear()
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolveFirst = () => resolve({ deleted: true });
            })
        )
        .mockResolvedValue({ deleted: true });

      vm.$store.commit('conversation/setConversationId', 'conv-1');
      vm.$store.commit('conversation/setMessages', [
        { sender: 'user', content: 'saved question', isSaved: true, serverId: 'm-u' },
        { sender: 'bot', content: '', _query: 'saved question', isError: true, isSaved: true, serverId: 'm-b' }
      ]);

      await vm.retryAnswer(1);
      capturedCallbacks.onDone({ queryId: 'q-2' });
      await flushPromises();
      await flushPromises();

      // The second delete waits for the first: two concurrent writers of the
      // conversation stats document make ArangoDB abort one.
      expect(chatHistoryService.deleteMessage).toHaveBeenCalledTimes(1);
      // A conversation switch while the chain runs must not retarget the
      // remaining delete: the halves belong to the conversation they were
      // saved in.
      vm.$store.commit('conversation/setConversationId', 'conv-2');
      resolveFirst();
      await flushPromises();
      expect(chatHistoryService.deleteMessage).toHaveBeenCalledTimes(2);
      expect(chatHistoryService.deleteMessage).toHaveBeenLastCalledWith('conv-1', 'm-b');
    });

    it('a retry inserts the replacement at the failed turn position (#3001)', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;
      const failedBot = {
        sender: 'bot',
        content: '',
        _query: 'failed question',
        isError: true
      };
      vm.$store.commit('conversation/setMessages', [
        { sender: 'user', content: 'first question' },
        { sender: 'bot', content: 'first answer', queryId: 'q-1' },
        { sender: 'user', content: 'failed question' },
        failedBot,
        { sender: 'user', content: 'later question' },
        { sender: 'bot', content: 'later answer', queryId: 'q-3' }
      ]);
      const scrollSpy = jest.spyOn(vm, 'scrollToBottom');

      await vm.retryAnswer(3);
      await vm.$nextTick();

      expect(vm.openMessages.map((m) => m.sender)).toEqual(['user', 'bot', 'user', 'bot', 'user', 'bot']);
      expect(vm.openMessages[2].content).toBe('failed question');
      expect(vm.openMessages[3]).not.toBe(failedBot);
      expect(vm.openMessages[4].content).toBe('later question');
      expect(vm.openMessages[5].content).toBe('later answer');
      // An in-place mid-transcript retry never jumps to the tail.
      expect(scrollSpy).not.toHaveBeenCalled();

      // The stream writes to the inserted placeholder, not to the later
      // turn that stays at the tail.
      capturedCallbacks.onChunk('new answer');
      await vm.$nextTick();
      expect(scrollSpy).not.toHaveBeenCalled();
      expect(vm.openMessages[3].content).toBe('new answer');
      expect(vm.openMessages[5].content).toBe('later answer');
      capturedCallbacks.onDone({ queryId: 'q-2' });
      await vm.$nextTick();
      expect(vm.openMessages[3].isStreaming).toBe(false);
      expect(vm.openMessages[3].queryId).toBe('q-2');
      expect(vm.$store.state.conversation.conversations.open.isStreaming).toBe(false);
    });

    it('a restored interrupted turn scans back for the user question past assistant rows (#3001)', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;
      vm.$store.commit('conversation/setMessages', [
        { sender: 'user', content: 'restored question' },
        { sender: 'bot', content: 'assistant row', queryId: 'q-old' },
        { sender: 'bot', content: '', isError: true, errorKey: 'chatbot.streamingError' }
      ]);

      await vm.retryAnswer(2);

      expect(mockSubmitQueryStream).toHaveBeenCalledTimes(1);
      expect(capturedQueryData.userQuestion).toBe('restored question');
      expect(vm.openMessages.map((m) => m.sender)).toEqual(['user', 'bot']);
      expect(vm.openMessages[0].content).toBe('restored question');
      expect(vm.openMessages[1].isError).toBeFalsy();
    });

    it('aborting an in-place retry interrupts its own placeholder, not the later turn', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;
      vm.$store.commit('conversation/setMessages', [
        { sender: 'user', content: 'failed question' },
        { sender: 'bot', content: '', _query: 'failed question', isError: true },
        { sender: 'user', content: 'later question' },
        { sender: 'bot', content: 'later answer', queryId: 'q-3' }
      ]);

      await vm.retryAnswer(1);
      const replacement = vm.openMessages[1];
      const later = vm.openMessages[3];
      vm.$store.dispatch('conversation/abortStream');
      await vm.$nextTick();

      expect(replacement.isError).toBe(true);
      expect(replacement.isStreaming).toBe(false);
      expect(later.isError).toBeFalsy();
      expect(mockNotificationError).toHaveBeenCalledWith(expect.stringContaining('streamingError'));
    });

    it('an undecidable pause on an in-place retry marks the inserted placeholder', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;
      vm.$store.commit('conversation/setMessages', [
        { sender: 'user', content: 'failed question' },
        { sender: 'bot', content: '', _query: 'failed question', isError: true },
        { sender: 'user', content: 'later question' },
        { sender: 'bot', content: 'later answer', queryId: 'q-3' }
      ]);

      await vm.retryAnswer(1);
      capturedCallbacks.onAgentPause({});
      await vm.$nextTick();

      expect(vm.openMessages[1].isError).toBe(true);
      expect(vm.openMessages[3].isError).toBeFalsy();
    });

    it('a paused in-place retry completes, deletes its stale halves and clears streaming state', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;
      const chatHistoryService = require('../../services/chatHistoryService');
      chatHistoryService.deleteMessage.mockClear().mockResolvedValue({ deleted: true });
      vm.$store.commit('conversation/setConversationId', 'conv-1');
      vm.$store.commit('conversation/setMessages', [
        { sender: 'user', content: 'failed question', isSaved: true, serverId: 'm-u' },
        {
          sender: 'bot',
          content: '',
          _query: 'failed question',
          isError: true,
          isSaved: true,
          serverId: 'm-b'
        },
        { sender: 'user', content: 'later question' },
        { sender: 'bot', content: 'later answer', queryId: 'q-3' }
      ]);

      await vm.retryAnswer(1);
      capturedCallbacks.onAgentPause({ pauseId: 'p-1', kind: 'approval', items: [], options: [] });
      capturedCallbacks.onDone({ queryId: 'q-p' });
      await vm.$nextTick();
      await flushPromises();
      expect(chatHistoryService.deleteMessage).not.toHaveBeenCalled();
      const { isStorableTurn } = require('../../store/modules/conversation.js');
      expect(isStorableTurn(vm.openMessages[0])).toBe(false);
      expect(isStorableTurn(vm.openMessages[1])).toBe(false);
      expect(vm.openMessages.slice(2).filter(isStorableTurn)).toHaveLength(2);

      vm.$store.dispatch('conversation/decideAgentPause', {
        queryId: 'q-p',
        pauseId: 'p-1',
        decision: { call_index: 0, approve: true }
      });
      const decisionCallbacks = mockSubmitDecisionStream.mock.calls.at(-1)[3];
      decisionCallbacks.onAccepted();
      await vm.$nextTick();
      decisionCallbacks.onChunk('resumed answer');
      decisionCallbacks.onDone({ queryId: 'q-p-2' });
      await vm.$nextTick();
      await flushPromises();
      await flushPromises();

      const resumed = vm.openMessages[1];
      expect(resumed.isError).toBeFalsy();
      expect(resumed.content).toBe('resumed answer');
      expect(vm.$store.state.conversation.conversations.open.isStreaming).toBe(false);
      expect(isStorableTurn(vm.openMessages[0])).toBe(true);
      expect(isStorableTurn(vm.openMessages[1])).toBe(true);
      expect(vm.openMessages[0]._staleHalves).toBeUndefined();
      expect(vm.openMessages[1]._staleHalves).toBeUndefined();
      expect(chatHistoryService.deleteMessage).toHaveBeenCalledWith('conv-1', 'm-u');
      expect(chatHistoryService.deleteMessage).toHaveBeenCalledWith('conv-1', 'm-b');
    });

    it('abandoning a paused in-place retry keeps the saved halves on the server', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;
      const chatHistoryService = require('../../services/chatHistoryService');
      chatHistoryService.deleteMessage.mockClear().mockResolvedValue({ deleted: true });
      vm.$store.commit('conversation/setConversationId', 'conv-1');
      vm.$store.commit('conversation/setMessages', [
        { sender: 'user', content: 'saved question', isSaved: true, serverId: 'm-u' },
        {
          sender: 'bot',
          content: '',
          _query: 'saved question',
          isError: true,
          isSaved: true,
          serverId: 'm-b'
        }
      ]);

      await vm.retryAnswer(1);
      capturedCallbacks.onAgentPause({ pauseId: 'p-1', kind: 'approval', items: [], options: [] });
      capturedCallbacks.onDone({ queryId: 'q-p' });
      await vm.$nextTick();
      await flushPromises();
      expect(chatHistoryService.deleteMessage).not.toHaveBeenCalled();

      mockNotificationError.mockClear();
      vm.$store.dispatch('conversation/abortStream');
      await vm.$nextTick();
      await flushPromises();
      await flushPromises();

      expect(chatHistoryService.deleteMessage).not.toHaveBeenCalled();
      expect(mockNotificationError).not.toHaveBeenCalledWith(expect.stringContaining('streamingError'));
      // The abandoned paused replacement is not storable beside the stale
      // pair still on the server.
      expect(vm.openMessages[0].isError).toBe(true);
      expect(vm.openMessages[1].isError).toBe(true);
    });

    it('an unexpected send error restores the failed pair', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;
      vm.$store.commit('conversation/setConversationId', 'conv-1');
      vm.$store.commit('conversation/setMessages', [
        { sender: 'user', content: 'saved question', isSaved: true, serverId: 'm-u' },
        { sender: 'bot', content: '', _query: 'saved question', isError: true, isSaved: true, serverId: 'm-b' }
      ]);
      jest.spyOn(vm, 'sendMessageFromText').mockRejectedValueOnce(new Error('boom'));

      await expect(vm.retryAnswer(1)).rejects.toThrow('boom');

      expect(vm.openMessages).toHaveLength(2);
      expect(vm.openMessages[0].content).toBe('saved question');
    });

    it('a send that throws AFTER appending keeps the new pair instead of duplicating', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;
      vm.$store.commit('conversation/setConversationId', 'conv-1');
      vm.$store.commit('conversation/setMessages', [
        { sender: 'user', content: 'saved question', isSaved: true, serverId: 'm-u' },
        { sender: 'bot', content: '', _query: 'saved question', isError: true, isSaved: true, serverId: 'm-b' }
      ]);
      jest.spyOn(vm, 'sendMessageFromText').mockImplementationOnce(async () => {
        vm.$store.commit('conversation/appendUserMessage', { sender: 'user', content: 'new q' });
        throw new Error('late boom');
      });

      await expect(vm.retryAnswer(1)).rejects.toThrow('late boom');

      // Restoring the removed turn here would put the old pair above the
      // new question, which the send already committed.
      expect(vm.openMessages.map((m) => m.content)).toEqual(['new q']);
    });

    it('a retry whose borrowed scope can no longer be sent keeps the failed pair', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;
      const chatHistoryService = require('../../services/chatHistoryService');
      chatHistoryService.deleteMessage.mockClear();
      vm.serviceCategories = [];

      const user = {
        sender: 'user',
        content: 'saved q',
        isSaved: true,
        serverId: 'm-u',
        // The scope the question rode is gone from the hierarchy.
        _scope: { categoryId: 'gone', contextItems: [{ service: 'X', source: 'sidebar', category: 'gone' }] }
      };
      const bot = { sender: 'bot', content: '', _query: 'saved q', isError: true, isSaved: true, serverId: 'm-b' };
      vm.$store.commit('conversation/setMessages', [user, bot]);

      await vm.retryAnswer(1);

      // Nothing left the transcript and nothing saved was deleted: a
      // refused send must not take the failed question with it.
      expect(vm.openMessages).toHaveLength(2);
      expect(vm.openMessages[0].content).toBe('saved q');
      expect(chatHistoryService.deleteMessage).not.toHaveBeenCalled();
    });

    it('a retry of unsaved halves deletes nothing from the server (#2983)', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;
      const chatHistoryService = require('../../services/chatHistoryService');
      chatHistoryService.deleteMessage.mockClear();

      vm.$store.commit('conversation/setConversationId', 'conv-1');
      vm.$store.commit('conversation/setMessages', [
        { sender: 'user', content: 'live question', isSaved: false },
        { sender: 'bot', content: '', _query: 'live question', isError: true, isSaved: false }
      ]);

      await vm.retryAnswer(1);

      expect(chatHistoryService.deleteMessage).not.toHaveBeenCalled();
      expect(mockSubmitQueryStream).toHaveBeenCalled();
    });

    it('a failed server deletion never blocks the re-ask (#2983)', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;
      const chatHistoryService = require('../../services/chatHistoryService');
      chatHistoryService.deleteMessage.mockClear().mockRejectedValue(new Error('offline'));

      vm.$store.commit('conversation/setConversationId', 'conv-1');
      vm.$store.commit('conversation/setMessages', [
        { sender: 'user', content: 'saved question', isSaved: true, serverId: 'm-u' },
        { sender: 'bot', content: '', _query: 'saved question', isError: true, isSaved: true, serverId: 'm-b' }
      ]);
      mockSubmitQueryStream.mockClear();

      await vm.retryAnswer(1);
      // The stale pair is the honest fallback: the question still goes out.
      expect(mockSubmitQueryStream).toHaveBeenCalledTimes(1);
      capturedCallbacks.onDone({ queryId: 'q-2' });
      await flushPromises();
      await flushPromises();

      expect(chatHistoryService.deleteMessage).toHaveBeenCalled();
    });

    it('marks a Quick Help button broken when a declared label left the hierarchy', () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;

      const button = {
        id: 'civil',
        service: 'État civil',
        serviceLabels: ['Registration', 'Births'],
        category: '2',
        icon: 'x'
      };
      vm.serviceCategories = [
        {
          catKey: '2',
          name: 'État civil',
          nameEN: 'Civil Registry',
          children: [{ name: 'Naissances', nameEN: 'Births' }]
        }
      ];
      vm.serviceCategoriesStatus = 'loaded';

      const state = vm.quickHelpScopeState(button);
      // 'Registration' was renamed ('Birth Registration' now) — the button can
      // no longer keep its promised scope, so it is a broken button.
      expect(state.broken).toBe(true);
      expect(state.missingLabels).toEqual(['Registration']);
    });

    it('marks a Quick Help button broken when its category left the hierarchy', () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;

      const button = { id: 'tax', service: 'Taxes', serviceLabels: ['Tax Filing'], category: '404', icon: 'x' };
      vm.serviceCategories = [{ catKey: '2', name: 'Crops', nameEN: 'Crops', children: [] }];
      vm.serviceCategoriesStatus = 'loaded';

      const state = vm.quickHelpScopeState(button);
      expect(state.broken).toBe(true);
      expect(state.categoryMissing).toBe(true);
    });

    it('does not mark a valid button broken', () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;

      const button = { id: 'civil', service: 'État civil', serviceLabels: ['Births'], category: '2', icon: 'x' };
      vm.serviceCategories = [
        {
          catKey: '2',
          name: 'État civil',
          nameEN: 'Civil Registry',
          children: [{ name: 'Naissances', nameEN: 'Births' }]
        }
      ];

      const state = vm.quickHelpScopeState(button);
      expect(state.broken).toBe(false);
    });

    it('does not mark any button broken while the hierarchy has not loaded', () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;

      // A tree that has not loaded yet says nothing about any button's
      // scope, so it reports nothing. (A tree that FAILED to load is a
      // different thing: every scope is unverifiable, and every button
      // says so.)
      const button = {
        id: 'civil',
        service: 'État civil',
        serviceLabels: ['Registration'],
        category: '404',
        icon: 'x'
      };
      vm.serviceCategories = [];

      expect(vm.quickHelpScopeState(button).broken).toBe(false);
    });

    it('a broken Quick Help button sends no query', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;

      // The error state on the button is the visible failure. The click must
      // not send a query with a silently reduced scope — not even the
      // auto-send path a hidden prompt would trigger.
      const broken = {
        id: 'civil',
        service: 'État civil',
        serviceLabels: ['Registration'],
        category: '2',
        icon: 'x',
        hiddenPrompt: 'hidden prompt',
        visibleText: 'visible text'
      };
      vm.serviceCategories = [{ catKey: '2', name: 'État civil', nameEN: 'Civil Registry', children: [] }];
      vm.serviceCategoriesStatus = 'loaded';

      await vm.selectQuickHelpOption(broken);

      expect(mockSubmitQueryStream).not.toHaveBeenCalled();
      expect(vm.selectedContextItems).toHaveLength(0);
    });

    it('a scoped button sends nothing when the tree is not there to name its category', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;

      // The config carries the category KEY; the wire needs its ENGLISH
      // label, and only the live tree can say it. A tree that did not load
      // cannot name the scope — and a query without it would answer from the
      // whole corpus, from a button the user believes is scoped.
      const button = {
        id: 'civil',
        service: 'État civil',
        serviceLabels: [],
        category: '2',
        icon: 'x',
        hiddenPrompt: 'hidden prompt',
        visibleText: 'visible text'
      };
      vm.serviceCategories = [];

      await vm.selectQuickHelpOption(button);

      expect(mockSubmitQueryStream).not.toHaveBeenCalled();
      expect(vm.selectedContextItems).toHaveLength(0);
      expect(vm.currentCategoryId).toBeNull();
    });

    it('a category the hierarchy carries without an EN translation breaks the scope', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;

      // The wire speaks EN: a category the hierarchy carries only in the
      // localized spelling has no filterable label at all. The button
      // promises a scope it cannot keep — a broken button, not a healthy
      // one that silently sends nothing.
      const button = { id: 'civil', service: 'État civil', serviceLabels: [], category: '2', icon: 'x' };
      vm.serviceCategories = [{ catKey: '2', name: 'État civil', nameEN: null, children: [] }];
      vm.serviceCategoriesStatus = 'loaded';

      const state = vm.quickHelpScopeState(button);
      expect(state.broken).toBe(true);
      expect(state.categoryMissing).toBe(true);
    });

    it('a scoped button whose category has no EN translation sends no query', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;
      const tree = [{ catKey: '2', name: 'État civil', nameEN: null, children: [] }];
      mockLiveTree(tree);
      vm.serviceCategories = tree;
      vm.serviceCategoriesStatus = 'loaded';

      const button = {
        id: 'civil',
        service: 'État civil',
        serviceLabels: [],
        category: '2',
        icon: 'x',
        hiddenPrompt: 'hidden prompt',
        visibleText: 'visible text'
      };
      await vm.selectQuickHelpOption(button);

      expect(mockSubmitQueryStream).not.toHaveBeenCalled();
      expect(vm.selectedContextItems).toHaveLength(0);
    });

    it('the caption names the label that left the hierarchy', async () => {
      const en = require('../../i18n/locales/en').default;
      const wrapper = createChatBotWrapperWithI18n({ en });
      const vm = wrapper.vm;
      const tree = [
        {
          catKey: '2',
          name: 'État civil',
          nameEN: 'Civil Registry',
          children: [{ name: 'Naissances', nameEN: 'Births' }]
        }
      ];
      mockLiveTree(tree);
      vm.serviceCategories = tree;
      vm.serviceCategoriesStatus = 'loaded';

      const button = {
        id: 'civil',
        service: 'État civil',
        serviceLabels: ['Registration'],
        category: '2',
        icon: 'x'
      };
      const caption = vm.quickHelpErrorCaption(button);

      // The caption NAMES the label that is gone. The i18n layer consumes
      // the {labels} placeholder itself, so the value has to be passed to
      // it as a parameter: a caption that replaces it by hand finds
      // nothing left to replace, and says the label is "".
      expect(caption).toContain('Registration');
    });

    it('a restored sidebar scope the hierarchy can no longer name refuses the send, and says so', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;
      const tree = [{ catKey: '2', name: 'Crops', nameEN: 'Crops', children: [] }];
      mockLiveTree(tree);
      vm.serviceCategories = tree;
      vm.serviceCategoriesStatus = 'loaded';

      // A conversation saved with a sidebar scope whose EN label was
      // renamed away: the tag is not in the hierarchy, so the scope
      // cannot be named and the query would leave with NO filter. The
      // refusal must be VISIBLE — the mismatch warnings reach admins
      // alone, and the person whose question was refused sees nothing.
      vm.$store.commit('conversation/setContextItems', [
        {
          service: 'Renamed Label',
          serviceKey: null,
          serviceLabels: [],
          source: 'sidebar',
          id: 'Renamed Label',
          selected: true
        }
      ]);

      expect(vm.checkContextConfig({ categoryLabel: null, serviceLabels: [] })).toBe(false);
      expect(mockNotificationError).toHaveBeenCalledWith('chatbot.scopeNotNameable');
    });

    it('a card that declares no scope stays usable when the hierarchy failed', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;
      vm.serviceCategoriesStatus = 'failed';

      // A card with no category and no label promises nothing the
      // hierarchy could deny — it is the "just chat" entry, and the
      // welcome composer stays reachable when the hierarchy is down.
      const justChat = { id: 'just-chat', service: 'Just Chat', serviceLabels: null, category: null, icon: 'x' };
      const scoped = { id: 'tax', service: 'Taxes', serviceLabels: null, category: '5', icon: 'x' };

      expect(vm.quickHelpScopeState(justChat).broken).toBe(false);
      expect(vm.quickHelpScopeState(scoped).broken).toBe(true);
    });

    it('a sidebar service with no English name refuses the send, and says so', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;
      const tree = [
        {
          catKey: '2',
          name: 'Impuestos',
          nameEN: 'Taxes',
          children: [{ name: 'Declaración de impuestos', nameEN: null }]
        }
      ];
      mockLiveTree(tree);
      vm.serviceCategories = tree;
      vm.serviceCategoriesStatus = 'loaded';

      // The user picked the SERVICE; without its English name the wire
      // would carry the CATEGORY alone — the query silently widening to
      // the whole category while the chip still names the service.
      vm.$store.commit('conversation/addContextItem', {
        service: 'Declaración de impuestos',
        serviceKey: null,
        category: '2',
        selected: true
      });
      vm.currentCategoryId = '2';

      expect(vm.checkContextConfig({ categoryLabel: 'Taxes', serviceLabels: [] })).toBe(false);
      expect(mockNotificationError).toHaveBeenCalledWith('chatbot.scopeNotNameable');
    });

    it('a restored Quick Help scope with a gone LABEL refuses the send, and names it', async () => {
      // The mocked $t returns the key unexpanded; the REAL locale is
      // needed to prove the notification NAMES the gone label.
      const en = require('../../i18n/locales/en').default;
      const wrapper = createChatBotWrapperWithI18n({ en });
      const vm = wrapper.vm;
      const tree = [
        {
          catKey: '2',
          name: 'État civil',
          nameEN: 'Civil Registry',
          children: [{ name: 'Naissances', nameEN: 'Births' }]
        }
      ];
      mockLiveTree(tree);
      vm.serviceCategories = tree;
      vm.serviceCategoriesStatus = 'loaded';

      // The grid refuses this button (a declared label left the
      // hierarchy); the restored scope must refuse it the same way — the
      // old guard checked the category only and sent the dead label.
      vm.$store.commit('conversation/setContextItems', [
        {
          service: 'Civil registry',
          serviceLabels: ['Births', 'Renamed Away'],
          serviceKey: 'identity-civil',
          source: 'quickHelp',
          id: 'identity-civil',
          category: '2',
          selected: true
        }
      ]);
      vm.currentCategoryId = '2';

      expect(
        vm.checkContextConfig({ categoryLabel: 'Civil Registry', serviceLabels: ['Births', 'Renamed Away'] })
      ).toBe(false);
      expect(mockNotificationError).toHaveBeenCalled();
      const message = mockNotificationError.mock.calls.at(-1)[0];
      expect(String(message)).toContain('Renamed Away');
    });

    it('a superseded restore does not commit its scope over the newer one', async () => {
      // The Quick Help config resolves SLOWLY: A's scope wait
      // (Promise.all) stays pending long enough for B — the newer load —
      // to land first. A's wait resolving afterwards must not commit A's
      // scope over B's.
      const configLoader = require('../../config-loader');
      let releaseConfig;
      configLoader.default.mockImplementation(
        () =>
          new Promise((resolve) => {
            releaseConfig = resolve;
          })
      );
      // mockImplementation is not reset between tests, and a LATER test
      // that loads the config through the restore path would inherit a
      // promise nothing ever resolves — it hangs to the timeout. The
      // default comes back the moment this test is done.
      const withConfigRestore = async (fn) => {
        try {
          return await fn();
        } finally {
          configLoader.default.mockResolvedValue({ features: { chat: { quickHelp: { buttons: [] } } } });
        }
      };
      const tree = [{ catKey: '2', name: 'Cultivos', nameEN: 'Crops', children: [] }];
      mockLiveTree(tree);
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;

      const chatHistoryService = require('../../services/chatHistoryService');
      chatHistoryService.getConversation.mockImplementation(async (id) =>
        id === 'a1'
          ? { _key: 'a1', title: 'A', messages: [], tags: ['Renamed-Away'], categories: [] }
          : { _key: 'b1', title: 'B', messages: [], tags: [], categories: [] }
      );

      await withConfigRestore(async () => {
        const loadA = vm.loadExistingConversation('a1');
        await flushPromises(); // A's getConversation resolved; its scope wait is held
        const loadB = vm.loadExistingConversation('b1');
        await flushPromises(); // B is fully loaded — it owns the view
        expect(vm.currentChatId).toBe('b1');

        releaseConfig({ features: { chat: { quickHelp: { buttons: [] } } } });
        await Promise.all([loadA, loadB]);
        await flushPromises();

        // B still owns the view: A's scope never landed over it.
      });
      expect(vm.currentChatId).toBe('b1');
      expect(vm.selectedContextItems).toHaveLength(0);
    });

    it('a conversation saves no localized display name as a tag', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;

      // A tag is the item's IDENTITY (a button id, an EN label). The
      // localized display name is not: persisting it made the conversation
      // unresolvable on the next open — and locale-dependent.
      vm.$store.commit('conversation/setContextItems', [
        { service: 'Cultivos', serviceKey: null, categoryOnly: true, category: '2', selected: true }
      ]);
      expect(vm.getContextTags()).toEqual([]);

      vm.$store.commit('conversation/setContextItems', [
        { service: 'Nacimientos', serviceKey: 'Births', source: 'sidebar', category: '2', selected: true }
      ]);
      expect(vm.getContextTags()).toEqual(['Births']);
    });

    it('clearing the last chip does not re-install a BROKEN Quick Help scope', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;
      const tree = [
        {
          catKey: '2',
          name: 'État civil',
          nameEN: 'Civil Registry',
          children: [{ name: 'Naissances', nameEN: 'Births' }]
        }
      ];
      mockLiveTree(tree);
      vm.serviceCategories = tree;
      vm.serviceCategoriesStatus = 'loaded';

      // The button of this category declares a label that left the
      // hierarchy: it is broken. Re-installing it would block every
      // subsequent send — and removing the chip again would re-add the
      // same broken button, so the user could not recover.
      vm.quickHelpButtons = [
        {
          id: 'civil',
          service: 'Civil registry',
          serviceLabels: ['Renamed Away'],
          serviceKey: 'civil',
          category: '2',
          icon: 'x'
        }
      ];
      vm.currentCategoryId = '2';
      vm.$store.commit('conversation/setContextItems', [
        { service: 'Cultivos', serviceKey: null, source: 'sidebar', category: '2', selected: true }
      ]);

      vm.removeContextItem(0);

      expect(vm.selectedContextItems).toHaveLength(0);
      expect(vm.currentCategoryId).toBeNull();
      // And the send is not blocked by a scope nobody can name.
      expect(vm.checkContextConfig({ categoryLabel: null, serviceLabels: [] })).toBe(true);
    });

    it('a locale switch shows the localized name of a sidebar chip, not the EN label', async () => {
      const tree = [
        {
          catKey: '2',
          name: 'Impuestos',
          nameEN: 'Taxes',
          children: [{ name: 'Declaración de impuestos', nameEN: 'Tax Filing' }]
        }
      ];
      mockLiveTree(tree);
      const wrapper = await createChatBotWrapperAsync(tree);
      const vm = wrapper.vm;

      // The chip's identity is the EN label; its DISPLAY is the tree's
      // localized name for it. safeTranslate returned the EN string
      // unchanged in a non-English UI.
      vm.$store.commit('conversation/setContextItems', [
        { service: 'Tax Filing', serviceKey: 'Tax Filing', source: 'sidebar', category: '2', selected: true }
      ]);

      // The locale switch is what re-resolves the chips: the watcher must
      // rewrite the display through the tree, not through safeTranslate
      // (which returns the EN string unchanged in a non-English UI).
      wrapper.vm.$i18n.locale = 'fr';
      await vm.$nextTick();
      await flushPromises();

      expect(vm.selectedContextItems[0].service).toBe('Declaración de impuestos');
    });

    it('a locale switch re-resolves a QUICK HELP chip title, not just the buttons', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;

      // The button's title is localized config text. The chip installed
      // from it kept the OLD locale's title: applyQuickHelpButtons
      // re-resolved the BUTTONS, but the store's chip items were never
      // touched — a French UI kept showing the English title.
      vm.cachedConfig = {
        features: {
          chat: {
            quickHelp: {
              buttons: [{ id: 'births', title: { en: 'Births', fr: 'Naissances' }, category: '2' }]
            }
          }
        }
      };
      vm.applyQuickHelpButtons();
      vm.$store.commit('conversation/setContextItems', [
        { service: 'Births', serviceKey: 'births', source: 'quickHelp', id: 'births', category: '2', selected: true }
      ]);

      wrapper.vm.$i18n.locale = 'fr';
      await vm.$nextTick();
      await flushPromises();

      expect(vm.selectedContextItems[0].service).toBe('Naissances');
      // Identity and labels are untouched: only the display moved.
      expect(vm.selectedContextItems[0].id).toBe('births');
      expect(vm.selectedContextItems[0].serviceKey).toBe('births');
    });

    it('pressing a card is a MODE SWITCH: the sidebar selection is replaced, not unioned', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;
      const tree = [
        {
          catKey: '1',
          name: 'Agriculture',
          nameEN: 'Agriculture',
          children: [{ name: 'Cultivos', nameEN: 'Crops' }]
        },
        {
          catKey: '2',
          name: 'État civil',
          nameEN: 'Civil Registry',
          children: [{ name: 'Naissances', nameEN: 'Births' }]
        }
      ];
      mockLiveTree(tree);
      vm.serviceCategories = tree;
      vm.serviceCategoriesStatus = 'loaded';

      // A sidebar service is selected, then a card of ANOTHER category is
      // pressed. Keeping both sent the card's category and the sidebar's
      // service label together — the wire's service-wins rule then
      // dropped the category the card promised, and the two platforms
      // disagreed (the mobile replaces). One scope at a time.
      vm.$store.commit('conversation/setContextItems', [
        { service: 'Naissances', serviceKey: 'Births', source: 'sidebar', category: '2', selected: true }
      ]);
      vm.quickHelpButtons = [
        { id: 'crops', service: 'Crops card', serviceLabels: [], serviceKey: 'crops', category: '1', icon: 'x' }
      ];

      vm.selectQuickHelpOption(vm.quickHelpButtons[0]);

      expect(vm.selectedContextItems).toHaveLength(1);
      expect(vm.selectedContextItems[0].id).toBe('crops');
      // And the follow-up carries the CARD's scope alone.
      expect(vm.currentCategoryId).toBe('1');
    });

    it('a locale switch REFETCHES the tree — the assurer alone would serve the old locale', async () => {
      const tree = [
        { catKey: '2', name: 'Impuestos', nameEN: 'Taxes', children: [{ name: 'Declaración', nameEN: 'Tax Filing' }] }
      ];
      mockLiveTree(tree);
      const wrapper = await createChatBotWrapperAsync(tree);
      const vm = wrapper.vm;
      expect(vm.serviceCategoriesStatus).toBe('loaded');

      const serviceTreeService = require('../../services/serviceTreeService');
      serviceTreeService.getAllCategories.mockClear();
      wrapper.vm.$i18n.locale = 'fr';
      await vm.$nextTick();
      await flushPromises();

      // The names are per-locale tree data: a locale switch without a
      // refetch keeps the OLD locale's names for the whole session (the
      // assurer no-ops once a load succeeded).
      expect(serviceTreeService.getAllCategories).toHaveBeenCalledTimes(1);
    });

    it("a STALE tree response cannot install over a newer locale's tree", async () => {
      const serviceTreeService = require('../../services/serviceTreeService');
      let releaseFirst;
      const heldFirst = new Promise((resolve) => {
        releaseFirst = resolve;
      });
      mockLiveTree([{ catKey: '2', name: 'EN name', nameEN: 'Taxes', children: [] }]);
      const wrapper = await createChatBotWrapperAsync([
        { catKey: '2', name: 'EN name', nameEN: 'Taxes', children: [] }
      ]);
      const vm = wrapper.vm;

      // A Quick Help chip is live before the switches: its title is
      // per-locale config text, and the stale load's own remap must not
      // re-title it in a locale the installed tree does not speak.
      vm.cachedConfig = {
        features: {
          chat: {
            quickHelp: {
              buttons: [{ id: 'b', title: { en: 'EN', fr: 'FR', es: 'ES' }, category: '2' }]
            }
          }
        }
      };
      vm.applyQuickHelpButtons();
      vm.$store.commit('conversation/setContextItems', [
        { service: 'EN', serviceKey: 'b', source: 'quickHelp', id: 'b', category: '2', selected: true }
      ]);

      // Two locale switches in a row: the FIRST fetch is slow, the
      // second fast. The slower OLD request landing last must not
      // install its tree over the newer locale's.
      serviceTreeService.getAllCategories.mockImplementationOnce(() => heldFirst);
      wrapper.vm.$i18n.locale = 'fr';
      await vm.$nextTick();
      serviceTreeService.getAllCategories.mockImplementationOnce(() =>
        Promise.resolve([{ catKey: '2', name: 'ES name', nameEN: 'Taxes', children: [] }])
      );
      wrapper.vm.$i18n.locale = 'es';
      await vm.$nextTick();
      await flushPromises();
      expect(vm.serviceCategories[0].name).toBe('ES name');

      releaseFirst([{ catKey: '2', name: 'FR name (stale)', nameEN: 'Taxes', children: [] }]);
      await flushPromises();
      await flushPromises();

      expect(vm.serviceCategories[0].name).toBe('ES name');
      // The stale load's .then fired its remap on release: the chip
      // carries the CURRENT locale's title, not the stale French one.
      expect(vm.selectedContextItems[0].service).toBe('ES');
    });

    it('chips re-map AFTER the per-locale tree lands, not against the old one', async () => {
      const serviceTreeService = require('../../services/serviceTreeService');
      let releaseFetch;
      const heldFetch = new Promise((resolve) => {
        releaseFetch = resolve;
      });
      // The EN tree is loaded; the FR fetch is held back.
      mockLiveTree([{ catKey: '2', name: 'Taxes', nameEN: 'Taxes', children: [] }]);
      const wrapper = await createChatBotWrapperAsync([{ catKey: '2', name: 'Taxes', nameEN: 'Taxes', children: [] }]);
      const vm = wrapper.vm;

      vm.$store.commit('conversation/setContextItems', [
        { service: 'Taxes', serviceKey: null, categoryOnly: true, category: '2', selected: true }
      ]);

      serviceTreeService.getAllCategories.mockImplementation(() => heldFetch);
      wrapper.vm.$i18n.locale = 'fr';
      await vm.$nextTick();
      await flushPromises();

      // The FR fetch has not landed: the chip still carries the EN name —
      // re-mapping NOW would read the old tree's indexes.
      expect(vm.selectedContextItems[0].service).toBe('Taxes');

      releaseFetch([{ catKey: '2', name: 'Impôts', nameEN: 'Taxes', children: [] }]);
      await flushPromises();
      await flushPromises();

      // The fetch landed: the chip shows the tree's FR name.
      expect(vm.selectedContextItems[0].service).toBe('Impôts');
    });

    it('a locale switch re-resolves a CATEGORY-ONLY chip, not the stale name', async () => {
      const tree = [
        { catKey: '2', name: 'Impuestos', nameEN: 'Taxes', children: [] },
        { catKey: '2', name: 'Impuestos (fr)', nameEN: 'Taxes', children: [] }
      ];
      mockLiveTree(tree);
      const wrapper = await createChatBotWrapperAsync(tree);
      const vm = wrapper.vm;

      // A categoryOnly chip has no serviceKey: the watcher's EN-label
      // branch has nothing to resolve and fell back to the OLD locale's
      // name. The category's display name is what the chip is.
      vm.$store.commit('conversation/setContextItems', [
        { service: 'Impuestos', serviceKey: null, categoryOnly: true, category: '2', selected: true }
      ]);

      vm.loadServiceCategories = jest.fn().mockResolvedValue(); // the reload would overwrite the fr tree mock below
      const frTree = [{ catKey: '2', name: 'Impuestos (fr)', nameEN: 'Taxes', children: [] }];
      vm.serviceCategories = frTree;
      wrapper.vm.$i18n.locale = 'fr';
      await vm.$nextTick();
      await flushPromises();

      expect(vm.selectedContextItems[0].service).toBe('Impuestos (fr)');
    });

    it('a FAILED hierarchy load is retried, not cached for the session', async () => {
      const serviceTreeService = require('../../services/serviceTreeService');
      serviceTreeService.getAllCategories
        .mockRejectedValueOnce(new Error('down'))
        .mockResolvedValueOnce([{ catKey: '2', name: 'Crops', nameEN: 'Crops', children: [] }]);
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;
      await flushPromises();
      expect(vm.serviceCategoriesStatus).toBe('failed');

      await vm.ensureServiceCategoriesLoaded();
      await flushPromises();

      expect(vm.serviceCategoriesStatus).toBe('loaded');
      expect(serviceTreeService.getAllCategories).toHaveBeenCalledTimes(2);
    });

    it('a category-less card is not refused at send time when the hierarchy failed', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;
      vm.serviceCategoriesStatus = 'failed';

      // The grid treats a category-less card as scope-free (usable); the
      // send guard must agree — 'general' is the placeholder such a
      // selection is stored under, and it names no category.
      const item = {
        id: 'free',
        service: 'Free chat',
        serviceLabels: [],
        source: 'quickHelp',
        category: 'general',
        selected: true
      };
      const state = vm.quickHelpScopeState(item);
      expect(state.broken).toBe(false);
      expect(vm.checkContextConfig({ categoryLabel: null, serviceLabels: [] })).toBe(true);
    });

    it('one refused send shows ONE scopeNotNameable toast, not two', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;
      const notificationService = require('../../services/notificationService');
      notificationService.error.mockClear();

      // A sidebar item with a set category and NO serviceKey trips BOTH
      // the no-filter refusal and the unnamed-item refusal — the user
      // clicked once; they get one toast, not two identical ones.
      vm.$store.commit('conversation/setContextItems', [
        { service: 'Naissances', serviceKey: null, source: 'sidebar', category: '2', selected: true }
      ]);
      vm.checkContextConfig({ categoryLabel: null, serviceLabels: [] });

      const calls = notificationService.error.mock.calls.filter(
        (c) => c[0] === vm.translate('chatbot.scopeNotNameable', '')
      );
      expect(calls).toHaveLength(1);
    });

    it('a DEAD restored tag re-resolves when a later load names it again', async () => {
      const tree = [
        {
          catKey: '2',
          name: 'État civil',
          nameEN: 'Civil Registry',
          children: [{ name: 'Naissances', nameEN: 'Births' }]
        }
      ];
      mockLiveTree(tree);
      const wrapper = await createChatBotWrapperAsync(tree);
      const vm = wrapper.vm;

      // The conversation was saved with two tags; one was renamed away
      // AT RESTORE TIME (the tree had not caught up), the other is live.
      const chatHistoryService = require('../../services/chatHistoryService');
      chatHistoryService.getConversation.mockResolvedValueOnce({
        _key: 'c14',
        title: 'Saved',
        messages: [],
        tags: ['Births', 'Renamed Away'],
        categories: []
      });
      await vm.loadExistingConversation('c14');
      expect(vm.selectedContextItems.some((i) => i.unresolved)).toBe(true);

      // The hierarchy catches up (a locale switch refetches it): the
      // tag is a label of the live tree again, and the chip re-resolves
      // instead of refusing forever.
      const serviceTreeService = require('../../services/serviceTreeService');
      serviceTreeService.getAllCategories.mockImplementation(() =>
        Promise.resolve([
          {
            catKey: '2',
            name: 'État civil',
            nameEN: 'Civil Registry',
            children: [
              { name: 'Naissances', nameEN: 'Births' },
              { name: 'Renommé', nameEN: 'Renamed Away' }
            ]
          }
        ])
      );
      wrapper.vm.$i18n.locale = 'fr';
      await vm.$nextTick();
      await flushPromises();
      await flushPromises();

      expect(vm.selectedContextItems.some((i) => i.unresolved)).toBe(false);
      expect(vm.selectedContextItems.some((i) => i.serviceKey === 'Renamed Away')).toBe(true);
    });

    it('a DEAD restored tag beside a live label refuses the send, not rides along', async () => {
      const tree = [
        {
          catKey: '2',
          name: 'État civil',
          nameEN: 'Civil Registry',
          children: [{ name: 'Naissances', nameEN: 'Births' }]
        }
      ];
      mockLiveTree(tree);
      const wrapper = await createChatBotWrapperAsync(tree);
      const vm = wrapper.vm;

      // One tag resolves (Births), one names nothing anymore. The dead
      // chip rode along under the 'general' placeholder — the no-filter
      // rule stayed quiet as soon as the live label provided a filter,
      // and the send silently dropped the dead tag's scope.
      const chatHistoryService = require('../../services/chatHistoryService');
      chatHistoryService.getConversation.mockResolvedValueOnce({
        _key: 'c13',
        title: 'Saved',
        messages: [],
        tags: ['Births', 'Renamed Away'],
        categories: []
      });

      await vm.loadExistingConversation('c13');

      expect(vm.selectedContextItems).toHaveLength(2);
      // The send is REFUSED: no partial drop of a saved scope.
      expect(vm.checkContextConfig({ categoryLabel: null, serviceLabels: ['Births'] })).toBe(false);
    });

    it('a LEGACY category.<id> tag restores the category scope, not a dead chip', async () => {
      const tree = [{ catKey: '2', name: 'Cultivos', nameEN: 'Crops', children: [] }];
      mockLiveTree(tree);
      const wrapper = await createChatBotWrapperAsync(tree);
      const vm = wrapper.vm;

      // Conversations saved before the redesign carry 'category.<id>' —
      // the old restore's spelling for a category-only scope. The id
      // still names the category through the live tree, so the scope
      // restores as what it was. Restoring it as a label chip made the
      // conversation refuse EVERY follow-up.
      const chatHistoryService = require('../../services/chatHistoryService');
      chatHistoryService.getConversation.mockResolvedValueOnce({
        _key: 'c11',
        title: 'Saved',
        messages: [],
        tags: ['category.2'],
        categories: []
      });

      await vm.loadExistingConversation('c11');

      expect(vm.selectedContextItems).toHaveLength(1);
      expect(vm.selectedContextItems[0].categoryOnly).toBe(true);
      expect(vm.selectedContextItems[0].serviceKey).toBeNull();
      expect(vm.selectedContextItems[0].category).toBe('2');
      expect(vm.currentCategoryId).toBe('2');
      // And the follow-up carries the category's EN label, not a dead tag.
      expect(vm.getCategoryEnLabel(vm.currentCategoryId)).toBe('Crops');
      expect(vm.getContextTags()).toEqual([]);
    }, 15000);

    it('a LEGACY category.general tag names no scope and restores nothing', async () => {
      const tree = [{ catKey: '2', name: 'Cultivos', nameEN: 'Crops', children: [] }];
      mockLiveTree(tree);
      const wrapper = await createChatBotWrapperAsync(tree);
      const vm = wrapper.vm;

      // 'general' is the placeholder a category-less selection was stored
      // under — it names no category in every rule, the legacy spelling
      // included.
      const chatHistoryService = require('../../services/chatHistoryService');
      chatHistoryService.getConversation.mockResolvedValueOnce({
        _key: 'c12',
        title: 'Saved',
        messages: [],
        tags: ['category.general'],
        categories: []
      });

      await vm.loadExistingConversation('c12');

      expect(vm.selectedContextItems).toHaveLength(0);
    }, 15000);

    it('a category-scoped conversation with NO tags restores its scope', async () => {
      const tree = [{ catKey: '2', name: 'Cultivos', nameEN: 'Crops', children: [] }];
      mockLiveTree(tree);
      const wrapper = await createChatBotWrapperAsync(tree);
      const vm = wrapper.vm;

      // The backend ALWAYS returns tags: [] (an array), so the category
      // branch behind `else if` never fired — the conversation reopened
      // unscoped and its follow-up was answered from the whole corpus.
      const chatHistoryService = require('../../services/chatHistoryService');
      chatHistoryService.getConversation.mockResolvedValueOnce({
        _key: 'c10',
        title: 'Saved',
        messages: [],
        tags: [],
        categories: [{ _key: '2', nameEN: 'Crops' }]
      });

      await vm.loadExistingConversation('c10');

      expect(vm.currentCategoryId).toBe('2');
      expect(vm.selectedContextItems).toHaveLength(1);
      expect(vm.selectedContextItems[0].categoryOnly).toBe(true);
      // A follow-up would carry the category's EN label.
      expect(vm.getCategoryEnLabel(vm.currentCategoryId)).toBe('Crops');
    });

    it('a composer entry with a category keeps its scope on the wire', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;

      // A deployment adds a card with placement 'composer' AND a
      // category: the welcome composer's send used to drop the scope
      // (hardcoded empty labels, nulled category) and the query left
      // unfiltered while the chip showed the card.
      const tree = [{ catKey: '2', name: 'Cultivos', nameEN: 'Crops', children: [] }];
      mockLiveTree(tree);
      vm.serviceCategories = tree;
      vm.serviceCategoriesStatus = 'loaded';
      vm.quickHelpButtons = [
        {
          id: 'crops-entry',
          service: 'Crops card',
          serviceLabels: ['Crops'],
          serviceKey: 'crops-entry',
          category: '2',
          placement: 'composer',
          icon: 'x'
        }
      ];
      vm.newMessage = '¿Qué hay?';

      vm.handleWelcomeSend();

      expect(vm.currentCategoryId).toBe('2');
      const item = vm.selectedContextItems.find((i) => i.id === 'crops-entry');
      expect(item).toBeDefined();
      expect(item.serviceLabels).toEqual(['Crops']);
      expect(mockSubmitQueryStream).toHaveBeenCalled();
      const payload = mockSubmitQueryStream.mock.calls.at(-1)[0];
      expect(payload.context.categoryLabel).toBe('Crops');
      expect(payload.context.serviceLabels).toEqual(['Crops']);
    });

    it('a composer entry with NO title installs nothing and sends nothing (#1263)', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;
      const notificationService = require('../../services/notificationService');
      notificationService.error.mockClear();

      const tree = [{ catKey: '2', name: 'Cultivos', nameEN: 'Crops', children: [] }];
      mockLiveTree(tree);
      vm.serviceCategories = tree;
      vm.serviceCategoriesStatus = 'loaded';
      // The composer's own entry, with the scope it declares and NO
      // title: the tile path refuses such a card, the composer path read
      // no title at all — it installed a chip with a blank label and an
      // empty accessible name, and sent the question while the chip
      // promised a scope nobody could read.
      vm.quickHelpButtons = [
        {
          id: 'titleless-entry',
          service: '',
          serviceLabels: ['Crops'],
          serviceKey: 'titleless-entry',
          category: '2',
          placement: 'composer',
          icon: 'x'
        }
      ];
      vm.newMessage = '¿Qué hay?';

      vm.handleWelcomeSend();

      expect(mockSubmitQueryStream).not.toHaveBeenCalled();
      expect(vm.selectedContextItems).toHaveLength(0);
      // The refusal has a face: it names the missing title, the way the
      // grid card's caption does (the title first — the configuration
      // defect outlives a hierarchy outage).
      const lastError = notificationService.error.mock.calls.at(-1)[0];
      expect(lastError).toBe('chatbot.quickHelpTitleMissing');
    });

    it('a composer entry refused while the hierarchy is still LOADING says so, not "could not be loaded"', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;
      const notificationService = require('../../services/notificationService');
      notificationService.error.mockClear();

      vm.serviceCategories = [];
      vm.serviceCategoriesStatus = 'loading';
      vm.quickHelpButtons = [
        {
          id: 'crops-entry',
          service: 'Crops card',
          serviceLabels: [],
          serviceKey: 'crops-entry',
          category: '2',
          placement: 'composer',
          icon: 'x'
        }
      ];
      vm.newMessage = '¿Qué hay?';

      vm.handleWelcomeSend();

      expect(mockSubmitQueryStream).not.toHaveBeenCalled();
      const lastError = notificationService.error.mock.calls.at(-1)[0];
      // The hierarchy is ON ITS WAY — naming a configuration problem
      // points the operator at the wrong thing. And the copy is the
      // CHAT's own, not the admin panel's: the toast is read by the
      // person whose question was held, not by an operator. (The
      // wrapper's $t mock returns the key; the KEY is what
      // distinguishes the two copies.)
      expect(lastError).toBe('chatbot.loading');
    });

    // The mapped shape the grid refuses as a dead tile — an id, no
    // title, no category, no labels, no prompt — routed to the composer.
    // The old send gate covered only scope-declaring entries, so this
    // one read as just-chat and the typed question left UNFILTERED while
    // the grid refused itself.
    const bareComposerEntry = {
      id: 'bare-entry',
      service: '',
      serviceLabels: null,
      serviceKey: 'bare-entry',
      category: null,
      placement: 'composer',
      icon: 'x'
    };

    it('a composer entry with NO title and NO scope refuses too (#1382) — the verdict is placement-independent', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;
      const notificationService = require('../../services/notificationService');
      notificationService.error.mockClear();

      vm.serviceCategories = [];
      vm.serviceCategoriesStatus = 'loaded';
      vm.quickHelpButtons = [{ ...bareComposerEntry }];
      vm.newMessage = '¿Qué hay?';

      vm.handleWelcomeSend();

      expect(mockSubmitQueryStream).not.toHaveBeenCalled();
      expect(vm.selectedContextItems).toHaveLength(0);
      // The refusal names the missing title, the way the grid card's
      // caption does — the same face both mounts show.
      const lastError = notificationService.error.mock.calls.at(-1)[0];
      expect(lastError).toBe('chatbot.quickHelpTitleMissing');
    });

    it('a titleless composer entry announces its id as the accessible name (#1382)', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;
      vm.serviceCategories = [];
      vm.serviceCategoriesStatus = 'loaded';
      // No title resolves: the accessible name must not be empty —
      // the id is the string the loader's gate guarantees.
      vm.quickHelpButtons = [{ ...bareComposerEntry }];
      await wrapper.vm.$nextTick();

      const composer = wrapper.findComponent({ name: 'ChatComposer' });
      expect(composer.exists()).toBe(true);
      expect(composer.props('accessibleName')).toBe('bare-entry');
      // The name must land on the FIELD: an aria-label on the wrapper
      // div (role=generic) is dropped from the accessibility tree.
      expect(composer.find('.chat-composer__field').attributes('aria-label')).toBe('bare-entry');
    });

    it('a WHITESPACE-ONLY title is no title: the entry is broken and the name falls back to the id (#1382)', async () => {
      // A whitespace title passes a truthiness check — the gate must
      // read the same fact the caption assembly implies: whitespace
      // renders a blank label and announces nothing.
      const wrapper = await mountWithButtons([
        {
          id: 'blank-entry',
          title: { en: '   ' },
          icon: { type: 'file', value: '/config/quickhelp/x.svg' },
          category: null,
          placement: 'composer'
        }
      ]);
      const vm = wrapper.vm;

      expect(vm.quickHelpCardBroken(vm.composerEntry)).toBe(true);
      // The visible face: the error icon replaces the sparkle, and the
      // caption names the missing title — the grid's doctrine, both
      // mounts.
      expect(wrapper.find('[data-testid="welcome-composer-error-icon"]').exists()).toBe(true);
      expect(wrapper.find('[data-testid="welcome-composer-error-caption"]').text()).toBe(
        'chatbot.quickHelpTitleMissing'
      );
      // And the accessible name does not inherit the whitespace.
      expect(wrapper.findComponent({ name: 'ChatComposer' }).props('accessibleName')).toBe('blank-entry');
    });

    it('the broken face waits for the hierarchy to settle (#1382)', async () => {
      // Hold the hierarchy's answer: the window under test is the one
      // where the config has landed but the tree has not. The finally
      // restores the resolved mock even on a mid-test failure — a
      // leaked pending promise would push every later test into a
      // loading state far from the real breakage.
      const serviceTreeService = require('../../services/serviceTreeService');
      let resolveTree;
      try {
        serviceTreeService.getAllCategories.mockImplementation(
          () =>
            new Promise((resolve) => {
              resolveTree = resolve;
            })
        );
        const wrapper = await mountWithButtons([
          {
            id: 'scope-entry',
            title: { en: 'Crops card' },
            icon: { type: 'file', value: '/config/quickhelp/x.svg' },
            serviceLabels: ['Crops'],
            category: '2',
            placement: 'composer'
          }
        ]);
        const vm = wrapper.vm;
        // The tree is still ON ITS WAY: the scope cannot be verified
        // yet, and the composer mounts before the grid settles —
        // flashing the error face here would name a failure recovery is
        // about to end.
        expect(vm.serviceCategoriesStatus).toBe('loading');
        expect(vm.composerBrokenFace).toBe(false);
        expect(wrapper.find('[data-testid="welcome-composer-error-icon"]').exists()).toBe(false);
        expect(wrapper.find('[data-testid="welcome-composer-leading-mark"]').exists()).toBe(true);

        // Settled: a scope the tree cannot EN-name (an empty tree) is a
        // real failure — the face appears.
        resolveTree([]);
        await flushPromises();

        expect(vm.composerBrokenFace).toBe(true);
        expect(wrapper.find('[data-testid="welcome-composer-error-icon"]').exists()).toBe(true);
      } finally {
        mockLiveTree([]);
      }
    });

    it('a TITLE-broken entry shows the face while the hierarchy is still loading (#1382)', async () => {
      // The title half of the verdict is a configuration fact: the
      // hierarchy has nothing to do with it, so the face must not wait
      // for the tree the way the scope half does. Same finally-restore
      // as the settle test: a pending tree mock must not leak.
      const serviceTreeService = require('../../services/serviceTreeService');
      let resolveTree;
      try {
        serviceTreeService.getAllCategories.mockImplementation(
          () =>
            new Promise((resolve) => {
              resolveTree = resolve;
            })
        );
        const wrapper = await mountWithButtons([
          {
            id: 'titleless-entry',
            title: { en: '' },
            icon: { type: 'file', value: '/config/quickhelp/x.svg' },
            category: null,
            placement: 'composer'
          }
        ]);
        const vm = wrapper.vm;

        expect(vm.serviceCategoriesStatus).toBe('loading');
        expect(vm.composerBrokenFace).toBe(true);
        expect(wrapper.find('[data-testid="welcome-composer-error-icon"]').exists()).toBe(true);
        expect(wrapper.find('[data-testid="welcome-composer-error-caption"]').text()).toBe(
          'chatbot.quickHelpTitleMissing'
        );

        resolveTree([]);
        await flushPromises();
      } finally {
        mockLiveTree([]);
      }
    });

    it('two services sharing a DISPLAY name are two scopes (identity is the EN key)', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;

      // Same localized display name, different EN names, same category:
      // the dedup keyed on the display swallowed the second pick while
      // the panel highlighted it — and the deselection removed the wrong
      // chip.
      vm.$store.commit('conversation/setContextItems', [
        { service: 'Registro', serviceKey: 'Registry Births', source: 'sidebar', category: '2', selected: true }
      ]);
      vm.handleTreeNodeSelected({ service: 'Registro', serviceKey: 'Registry Taxes', category: '2', selected: true });

      expect(vm.selectedContextItems).toHaveLength(2);
      const keys = vm.selectedContextItems.map((i) => i.serviceKey).sort();
      expect(keys).toEqual(['Registry Births', 'Registry Taxes']);
    });

    it('a PROMPT-ONLY composer entry arms its prompt, not the raw text', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;
      const tree = [{ catKey: '2', name: 'Cultivos', nameEN: 'Crops', children: [] }];
      mockLiveTree(tree);
      vm.serviceCategories = tree;
      vm.serviceCategoriesStatus = 'loaded';
      vm.quickHelpButtons = [
        {
          id: 'persona-entry',
          service: 'Persona card',
          serviceLabels: [],
          serviceKey: 'persona-entry',
          placement: 'composer',
          icon: 'x',
          hiddenPrompt: 'Answer as a domain advisor.'
        }
      ];
      vm.newMessage = 'a plain question';

      vm.handleWelcomeSend();

      expect(mockSubmitQueryStream).toHaveBeenCalled();
      const payload = mockSubmitQueryStream.mock.calls.at(-1)[0];
      expect(payload.messages.at(-1).content).toBe('Answer as a domain advisor.');
      expect(payload.userQuestion).toBe('a plain question');
    });

    it("removing a non-last chip moves the category to the remaining scope's own", async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;

      // Two chips of DIFFERENT categories; the first (whose category the
      // id tracked) is removed: the id must follow the survivor, or the
      // saved conversation names a category nothing in it belongs to.
      vm.$store.commit('conversation/setContextItems', [
        { service: 'A', serviceKey: 'A EN', source: 'sidebar', category: '1', selected: true },
        { service: 'B', serviceKey: 'B EN', source: 'sidebar', category: '2', selected: true }
      ]);
      vm.currentCategoryId = '1';

      vm.removeContextItem(0);

      expect(vm.currentCategoryId).toBe('2');
    });

    it('a saved just-chat tag rebuilds even when the config dropped the entry', async () => {
      const tree = [{ catKey: '2', name: 'Cultivos', nameEN: 'Crops', children: [] }];
      mockLiveTree(tree);
      const wrapper = await createChatBotWrapperAsync(tree);
      const vm = wrapper.vm;

      const chatHistoryService = require('../../services/chatHistoryService');
      chatHistoryService.getConversation.mockResolvedValueOnce({
        _key: 'c15',
        title: 'Saved',
        messages: [],
        tags: ['just-chat'],
        categories: []
      });
      await vm.loadExistingConversation('c15');

      const item = vm.selectedContextItems.find((i) => i.id === 'just-chat');
      expect(item).toBeDefined();
      // And it does not refuse the send: just-chat is unfiltered BY DESIGN.
      expect(vm.checkContextConfig({ categoryLabel: null, serviceLabels: [] })).toBe(true);
    });

    it('selecting a sidebar service REPLACES a live card chip (the mode switch is symmetric)', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;
      const tree = [
        { catKey: '1', name: 'Agriculture', nameEN: 'Agriculture', children: [] },
        {
          catKey: '2',
          name: 'État civil',
          nameEN: 'Civil Registry',
          children: [{ name: 'Naissances', nameEN: 'Births' }]
        }
      ];
      mockLiveTree(tree);
      vm.serviceCategories = tree;
      vm.serviceCategoriesStatus = 'loaded';

      // A card chip is live; the user then picks a sidebar service. Both
      // directions of the mode switch rule: the pick replaces the card,
      // exactly as the card press replaces the pick.
      vm.$store.commit('conversation/setContextItems', [
        {
          service: 'Crops card',
          serviceKey: 'crops',
          source: 'quickHelp',
          id: 'crops',
          serviceLabels: [],
          category: '1',
          selected: true
        }
      ]);
      vm.currentCategoryId = '1';

      vm.handleTreeNodeSelected({ service: 'Naissances', serviceKey: 'Births', category: '2', selected: true });

      expect(vm.selectedContextItems).toHaveLength(1);
      expect(vm.selectedContextItems[0].serviceKey).toBe('Births');
      // The category moved to the pick's own.
      expect(vm.currentCategoryId).toBe('2');
    });

    it('a composer entry with a hiddenPrompt sends it, not the typed text', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;
      const tree = [{ catKey: '2', name: 'Cultivos', nameEN: 'Crops', children: [] }];
      mockLiveTree(tree);
      vm.serviceCategories = tree;
      vm.serviceCategoriesStatus = 'loaded';
      vm.quickHelpButtons = [
        {
          id: 'crops-entry',
          service: 'Crops card',
          serviceLabels: ['Crops'],
          serviceKey: 'crops-entry',
          category: '2',
          placement: 'composer',
          icon: 'x',
          hiddenPrompt: 'You are a crops advisor. Answer in the declared scope.'
        }
      ];
      vm.newMessage = '¿Qué hay?';

      vm.handleWelcomeSend();

      expect(mockSubmitQueryStream).toHaveBeenCalled();
      const payload = mockSubmitQueryStream.mock.calls.at(-1)[0];
      // The typed text is what the user SEES; the configured hidden
      // prompt is what the LLM answers. The tile path always did this.
      // (A scoped send carries the turn inside `messages`.)
      expect(payload.messages.at(-1).content).toBe('You are a crops advisor. Answer in the declared scope.');
      expect(payload.userQuestion).toBe('¿Qué hay?');
      const userTurn = vm.openMessages.filter((m) => m.sender === 'user').at(-1);
      expect(userTurn.content).toBe('¿Qué hay?');
    });

    it('a composer entry send is a MODE SWITCH too: the sidebar selection is replaced', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;
      const tree = [
        { catKey: '1', name: 'Agriculture', nameEN: 'Agriculture', children: [{ name: 'Cultivos', nameEN: 'Crops' }] },
        {
          catKey: '2',
          name: 'État civil',
          nameEN: 'Civil Registry',
          children: [{ name: 'Naissances', nameEN: 'Births' }]
        }
      ];
      mockLiveTree(tree);
      vm.serviceCategories = tree;
      vm.serviceCategoriesStatus = 'loaded';
      vm.quickHelpButtons = [
        {
          id: 'crops-entry',
          service: 'Crops card',
          serviceLabels: [],
          serviceKey: 'crops-entry',
          category: '1',
          placement: 'composer',
          icon: 'x'
        }
      ];
      // A sidebar service of ANOTHER category is selected first.
      vm.$store.commit('conversation/setContextItems', [
        { service: 'Naissances', serviceKey: 'Births', source: 'sidebar', category: '2', selected: true }
      ]);
      vm.newMessage = '¿Qué hay?';

      vm.handleWelcomeSend();

      const item = vm.selectedContextItems.find((i) => i.id === 'crops-entry');
      expect(item).toBeDefined();
      // The card REPLACED the sidebar selection: no union on the wire.
      expect(vm.selectedContextItems).toHaveLength(1);
      expect(mockSubmitQueryStream).toHaveBeenCalled();
      const payload = mockSubmitQueryStream.mock.calls.at(-1)[0];
      expect(payload.context.serviceLabels).toEqual([]);
      expect(payload.context.categoryLabel).toBe('Agriculture');
    });

    it('a BARE-STRING serviceLabels config typo is ONE label, not a scope-less card', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;
      const tree = [
        {
          catKey: '2',
          name: 'État civil',
          nameEN: 'Civil Registry',
          children: [{ name: 'Naissances', nameEN: 'Births' }]
        }
      ];
      mockLiveTree(tree);
      vm.serviceCategories = tree;
      vm.serviceCategoriesStatus = 'loaded';

      // The config declares a bare string where the array belongs. The
      // backend wire rule reads a bare string as ONE label — never as an
      // empty scope — and the card must agree: mapping the typo to null
      // made the card look healthy and sent the question UNFILTERED.
      vm.cachedConfig = {
        features: {
          chat: {
            quickHelp: {
              buttons: [{ id: 'typo', title: 'Typo card', category: '2', serviceLabels: 'Births' }]
            }
          }
        }
      };
      vm.applyQuickHelpButtons();
      vm.quickHelpButtons[0].placement = 'composer';
      vm.newMessage = '¿Qué hay?';

      vm.handleWelcomeSend();

      const payload = mockSubmitQueryStream.mock.calls.at(-1)[0];
      expect(payload.context.serviceLabels).toEqual(['Births']);
    });

    it('a composer entry with LABELS but no category keeps its scope on the wire', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;
      const tree = [
        {
          catKey: '2',
          name: 'État civil',
          nameEN: 'Civil Registry',
          children: [{ name: 'Naissances', nameEN: 'Births' }]
        }
      ];
      mockLiveTree(tree);
      vm.serviceCategories = tree;
      vm.serviceCategoriesStatus = 'loaded';
      // Declares LABELS, no category: the tile path scopes by them; the
      // composer gate keyed on the category alone fell to the else
      // branch, stripped the Quick Help context and sent UNFILTERED.
      vm.quickHelpButtons = [
        {
          id: 'births-entry',
          service: 'Births card',
          serviceLabels: ['Births'],
          serviceKey: 'births-entry',
          placement: 'composer',
          icon: 'x'
        }
      ];
      vm.newMessage = '¿Qué hay?';

      vm.handleWelcomeSend();

      const item = vm.selectedContextItems.find((i) => i.id === 'births-entry');
      expect(item).toBeDefined();
      expect(mockSubmitQueryStream).toHaveBeenCalled();
      const payload = mockSubmitQueryStream.mock.calls.at(-1)[0];
      expect(payload.context.serviceLabels).toEqual(['Births']);
    });

    it('a composer entry whose scope cannot be named yet is refused, not sent unfiltered', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;

      // The composer card renders BEFORE the hierarchy settles (the grid
      // waits for it). Pressing it with the tree still loading installed
      // the chip and sent the query — with no EN category label and no
      // labels, the query left UNFILTERED while the chip showed the card.
      vm.serviceCategories = [];
      vm.serviceCategoriesStatus = 'loading';
      vm.quickHelpButtons = [
        {
          id: 'crops-entry',
          service: 'Crops card',
          serviceLabels: [],
          serviceKey: 'crops-entry',
          category: '2',
          placement: 'composer',
          icon: 'x'
        }
      ];
      vm.newMessage = '¿Qué hay?';

      vm.handleWelcomeSend();

      // Nothing installed, nothing sent — the refusal is visible.
      expect(vm.selectedContextItems).toHaveLength(0);
      expect(vm.currentCategoryId).toBeNull();
      expect(mockSubmitQueryStream).not.toHaveBeenCalled();
      const notificationService = require('../../services/notificationService');
      expect(notificationService.error).toHaveBeenCalled();
    });

    it('a category-only selection is not refused for lacking a service name', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;
      const tree = [{ catKey: '2', name: 'Impuestos', nameEN: 'Taxes', children: [] }];
      mockLiveTree(tree);
      vm.serviceCategories = tree;
      vm.serviceCategoriesStatus = 'loaded';

      // The restored category-only item's scope IS the category — the
      // categoryLabel carries it, and the send must go through.
      vm.$store.commit('conversation/setContextItems', [
        { service: 'Impuestos', serviceKey: null, categoryOnly: true, category: '2', selected: true }
      ]);
      vm.currentCategoryId = '2';

      expect(vm.checkContextConfig({ categoryLabel: 'Taxes', serviceLabels: [] })).toBe(true);
    });

    it('an EMPTY category id declares no scope', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;

      // A cleared selection is not a scope: the hierarchy cannot deny it,
      // and the button must not be reported as broken because of it.
      const button = { id: 'civil', service: 'État civil', serviceLabels: [], category: '', icon: 'x' };
      vm.serviceCategories = [{ catKey: '2', name: 'État civil', nameEN: 'Civil Registry', children: [] }];
      vm.serviceCategoriesStatus = 'loaded';

      expect(vm.quickHelpScopeState(button).broken).toBe(false);
      expect(vm.quickHelpScopeIsNameable('')).toBe(true);
    });

    it('a hierarchy that could not be loaded breaks every scope, and says so', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;
      vm.serviceCategoriesStatus = 'failed';

      // The hierarchy is what NAMES a scope. Without it, no scope can be
      // verified — and the button must say that, not look healthy and
      // swallow the click.
      const button = { id: 'civil', service: 'État civil', serviceLabels: [], category: '2', icon: 'x' };
      const state = vm.quickHelpScopeState(button);
      expect(state.broken).toBe(true);
      expect(state.unavailable).toBe(true);
      expect(vm.quickHelpErrorCaption(button)).toBe('chatbot.quickHelpScopeUnavailable');
    });

    it('the Quick Help grid waits for the hierarchy before it offers a click', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;

      // A button rendered before the hierarchy is known cannot say whether
      // its scope is valid — and a click it cannot answer is a dead click.
      vm.serviceCategoriesStatus = 'loading';
      await vm.$nextTick();
      expect(wrapper.find('.quick-help-grid').exists()).toBe(false);

      vm.serviceCategoriesStatus = 'loaded';
      await vm.$nextTick();
      expect(wrapper.find('.quick-help-grid').exists()).toBe(true);
    });

    it('a restored scope the hierarchy can no longer name blocks the send', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;
      const tree = [{ catKey: '2', name: 'Crops', nameEN: 'Crops', children: [] }];
      mockLiveTree(tree);
      vm.serviceCategories = tree;
      vm.serviceCategoriesStatus = 'loaded';

      // A conversation saved with a Quick Help scope whose category has
      // left the hierarchy: the scope cannot be named any more, so the
      // query would leave with NO filter — the corpus answering outside
      // the scope the button declared. The send is refused, and the user
      // is told why (the warning goes to admins alone — not enough).
      vm.$store.commit('conversation/setContextItems', [
        {
          service: 'Taxes',
          serviceKey: 'taxes',
          serviceLabels: null,
          source: 'quickHelp',
          id: 'taxes',
          category: '5',
          selected: true
        }
      ]);
      vm.currentCategoryId = '5';

      expect(vm.checkContextConfig({ categoryLabel: null, serviceLabels: [] })).toBe(false);
      expect(mockNotificationError).toHaveBeenCalledWith('chatbot.quickHelpCategoryGone');
    });

    it('restores the category scope of a saved conversation', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;

      // The conversation is linked to its category through an edge, so the
      // key of the category comes back with it. Without it the restored
      // conversation loses the scope it was asked in.
      const chatHistoryService = require('../../services/chatHistoryService');
      chatHistoryService.getConversation.mockResolvedValueOnce({
        _key: 'c1',
        title: 'Saved chat',
        messages: [],
        categories: [{ _key: '2', nameEN: 'Crops' }]
      });

      await vm.loadExistingConversation('c1');

      expect(vm.currentCategoryId).toBe('2');
    });

    it('the wire accessor returns the ENGLISH label; the display accessor the localized one', () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;

      // English is the SSOT of the filter wire; the localized name is what
      // the user reads. One lookup, two spellings.
      mockLiveTree([{ catKey: '2', name: 'Impôts', nameEN: 'Taxes' }]);
      vm.serviceCategories = [{ catKey: '2', name: 'Impôts', nameEN: 'Taxes' }];

      expect(vm.getCategoryEnLabel('2')).toBe('Taxes');
      expect(vm.getCategoryDisplayName('2')).toBe('Impôts');
      expect(vm.getCategoryEnLabel('999999')).toBeNull();
      expect(vm.getCategoryDisplayName('999999')).toBeNull();
    });

    it('a restored category-only scope puts no synthetic label on the wire', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;
      const tree = [{ catKey: '2', name: 'Cultivos', nameEN: 'Crops', children: [] }];
      mockLiveTree(tree);
      vm.serviceCategories = tree;
      vm.serviceCategoriesStatus = 'loaded';

      // A conversation linked to its category but carrying no tags: the
      // restored scope IS the category. 'category.<id>' is not a label —
      // it must never reach the wire as a filter (it matches no chunk and
      // the query would abstain instead of answering from the category).
      const chatHistoryService = require('../../services/chatHistoryService');
      chatHistoryService.getConversation.mockResolvedValueOnce({
        _key: 'c9',
        title: 'Saved',
        messages: [],
        categories: [{ _key: '2', nameEN: 'Crops' }]
      });

      await vm.loadExistingConversation('c9');

      const item = vm.selectedContextItems[0];
      expect(item.categoryOnly).toBe(true);
      expect(item.serviceKey).toBeNull();
    });

    it('refuses the send when the picked entity carries no EN translation', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;

      // An entity without an EN translation has no filterable label at all:
      // the localized name matches no chunk. Sending anyway would either
      // leak it as a label (the old bug) or silently widen the query to
      // the whole category — both are out. The send is refused, visibly.
      const tree = [
        {
          catKey: '2',
          name: 'Cultivos',
          nameEN: 'Crops',
          children: [{ name: 'Impuestos', nameEN: null }]
        }
      ];
      mockLiveTree(tree);
      vm.serviceCategories = tree;
      vm.handleTreeNodeSelected({
        category: '2',
        service: 'Impuestos',
        serviceKey: null,
        selected: true
      });
      vm.currentCategoryId = '2';
      vm.newMessage = '¿Cuánto es?';

      await vm.sendMessage();

      expect(mockSubmitQueryStream).not.toHaveBeenCalled();
      expect(mockNotificationError).toHaveBeenCalledWith('chatbot.scopeNotNameable');
    });

    it('restores a Quick Help card with the category scope it was asked in', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;

      // The card knows its own category. A conversation saved with it may
      // carry no category edge (the chat was started before the card was
      // used) — the restored scope is the card's.
      const tree = [{ catKey: '5', name: 'Impuestos', nameEN: 'Taxes' }];
      mockLiveTree(tree);
      vm.serviceCategories = tree;
      const loadConfig = require('../../config-loader').default;
      loadConfig.mockResolvedValue({
        features: {
          chat: {
            quickHelp: {
              buttons: [
                {
                  id: 'taxes',
                  title: { en: 'Taxes' },
                  category: '5',
                  serviceLabels: []
                }
              ]
            }
          }
        }
      });
      const chatHistoryService = require('../../services/chatHistoryService');
      chatHistoryService.getConversation.mockResolvedValueOnce({
        _key: 'c1',
        title: 'Saved chat',
        messages: [],
        tags: ['taxes']
      });

      await vm.loadExistingConversation('c1');

      expect(vm.currentCategoryId).toBe('5');
    });

    it('shows the localized name of a restored scope, and sends the ENGLISH one', async () => {
      // A conversation carries the EN label (a locale-independent identity);
      // the chip shows the localized name the tree carries for it.
      const tree = [{ catKey: '2', name: 'Impôts', nameEN: 'Taxes' }];
      mockLiveTree(tree);
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;
      const chatHistoryService = require('../../services/chatHistoryService');
      chatHistoryService.getConversation.mockResolvedValueOnce({
        _key: 'c1',
        title: 'Saved chat',
        messages: [],
        categories: [{ _key: '2', nameEN: 'Taxes' }]
      });

      await vm.loadExistingConversation('c1');

      expect(vm.selectedContextItems[0].service).toBe('Impôts');

      vm.newMessage = 'suite';
      await vm.sendMessage();
      const payload = mockSubmitQueryStream.mock.calls[0][0];
      expect(payload.context.categoryLabel).toBe('Taxes');
    });

    it('checkContextConfig blocks a Category NN label for every user', () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;

      // The block is user-independent: an unresolved category id filters the
      // corpus down to nothing, whoever asks.
      expect(vm.checkContextConfig({ categoryLabel: 'Category 123', serviceLabels: [] })).toBe(false);

      wrapper.vm.$store.commit('SET_USER', { ...vm.$store.getters.currentUser, roles: ['admin'] });

      expect(vm.checkContextConfig({ categoryLabel: 'Category 123', serviceLabels: [] })).toBe(false);
    });

    it('checkContextConfig blocks when context items present but no filter active', () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;

      // Misconfig symptom: a sidebar context item exists but resolved to no
      // labels. A Quick Help item is exempt — it scopes the answer with its
      // own prompt, and every shipped button declares no labels at all.
      vm.$store.commit('conversation/setContextItems', [
        { service: 'Broken', serviceKey: '', serviceLabels: null, source: 'sidebar', selected: true }
      ]);

      const result = vm.checkContextConfig({
        categoryLabel: null,
        serviceLabels: []
      });

      expect(result).toBe(false);
    });

    it('checkContextConfig does not warn about a missing filter for a Quick Help item', () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;

      // A Quick Help button carries its own prompt. Blocking it because it
      // declares no label would make the button do nothing at all — and the
      // query is allowed, so there is nothing to warn the admin about either.
      wrapper.vm.$store.commit('SET_USER', { ...vm.$store.getters.currentUser, roles: ['admin'] });

      vm.$store.commit('conversation/setContextItems', [
        {
          service: 'Apply for ID',
          serviceKey: 'identity-civil',
          serviceLabels: null,
          source: 'quickHelp',
          selected: true
        }
      ]);

      const result = vm.checkContextConfig({
        categoryLabel: null,
        serviceLabels: []
      });

      expect(result).toBe(true);
      expect(mockNotificationWarning).not.toHaveBeenCalled();
    });

    it('checkContextConfig blocks when a Quick Help item hides a misconfigured item', () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;

      // The Quick Help exemption covers the Quick Help item only. Another
      // selected item that declares no label is a misconfiguration, and the
      // query it would produce is unfiltered.
      vm.$store.commit('conversation/setContextItems', [
        {
          service: 'Apply for ID',
          serviceKey: 'identity-civil',
          serviceLabels: null,
          source: 'quickHelp',
          selected: true
        },
        { service: 'Broken', serviceKey: '', serviceLabels: null, source: 'sidebar', selected: true }
      ]);

      const result = vm.checkContextConfig({
        categoryLabel: null,
        serviceLabels: []
      });

      expect(result).toBe(false);
    });

    it('checkContextConfig allows genuinely empty context (Just Chat)', () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;

      // No context items selected — unfiltered query is legitimate
      vm.$store.commit('conversation/setContextItems', []);
      const result = vm.checkContextConfig({
        categoryLabel: null,
        serviceLabels: []
      });

      expect(result).toBe(true);
    });

    it('checkContextConfig passes for admin with valid labels', () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;

      // Make the user an admin (default user has roles: ['user'])
      wrapper.vm.$store.commit('SET_USER', { ...vm.$store.getters.currentUser, roles: ['admin'] });

      vm.$store.commit('conversation/setContextItems', [
        { service: 'Tomato', serviceKey: 'Tomato', serviceLabels: ['Tomato'], source: 'quickHelp' }
      ]);

      const result = vm.checkContextConfig({
        categoryLabel: null,
        serviceLabels: ['Tomato']
      });

      expect(result).toBe(true);
    });

    it('query-build uses the declared labels of a Quick Help item and the key of a sidebar item', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;

      // Quick Help item (has serviceLabels) + sidebar item (no serviceLabels, uses serviceKey)
      vm.$store.commit('conversation/setContextItems', [
        {
          service: 'Grow',
          serviceKey: 'Tomato',
          serviceLabels: ['Tomato', 'Onion'],
          source: 'quickHelp',
          selected: true
        },
        { service: 'Tomate', serviceKey: 'Tomato', serviceLabels: null, source: 'sidebar', selected: true }
      ]);

      vm.newMessage = 'When do I plant tomatoes?';
      await vm.sendMessage();

      const payload = mockSubmitQueryStream.mock.calls[mockSubmitQueryStream.mock.calls.length - 1][0];
      expect(payload.context.serviceLabels).toEqual(['Tomato', 'Onion', 'Tomato']);
    });

    it('Quick Help button that declares no labels sends no label filter', async () => {
      mockLiveTree(treeCarrying({ 1: ['Tomato', 'Onion'] }));
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;
      vm.serviceCategories = treeCarrying({ 1: ['Tomato', 'Onion'] });

      // Every shipped button config declares no `serviceLabels`. The button id
      // is not a knowledge label: sending it filtered the corpus down to zero
      // documents and left the LLM with no context at all.
      vm.selectQuickHelpOption({
        service: 'Apply for ID',
        serviceLabels: null,
        serviceKey: 'identity-civil',
        id: 'identity-civil',
        category: '1'
      });

      vm.newMessage = 'How do I apply for an ID card?';
      await vm.sendMessage();

      expect(mockSubmitQueryStream).toHaveBeenCalled();
      const payload = mockSubmitQueryStream.mock.calls[mockSubmitQueryStream.mock.calls.length - 1][0];
      expect(payload.context.serviceLabels).toEqual([]);
    });

    it('Quick Help button that declares labels sends exactly those labels', async () => {
      mockLiveTree(treeCarrying({ 1: ['Tomato', 'Onion'] }));
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;
      vm.serviceCategories = treeCarrying({ 1: ['Tomato', 'Onion'] });

      vm.selectQuickHelpOption({
        service: 'Grow',
        serviceLabels: ['Tomato', 'Onion'],
        serviceKey: 'Tomato',
        id: 'grow',
        category: '1'
      });

      vm.newMessage = 'How do I grow tomatoes?';
      await vm.sendMessage();

      expect(mockSubmitQueryStream).toHaveBeenCalled();
      const payload = mockSubmitQueryStream.mock.calls[mockSubmitQueryStream.mock.calls.length - 1][0];
      expect(payload.context.serviceLabels).toEqual(['Tomato', 'Onion']);
    });

    it('sidebar item still contributes its service key as a label', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;

      vm.$store.commit('conversation/setContextItems', [
        { service: 'Tomate', serviceKey: 'Tomato', serviceLabels: null, source: 'sidebar', selected: true }
      ]);

      vm.newMessage = 'When do I plant tomatoes?';
      await vm.sendMessage();

      expect(mockSubmitQueryStream).toHaveBeenCalled();
      const payload = mockSubmitQueryStream.mock.calls[mockSubmitQueryStream.mock.calls.length - 1][0];
      expect(payload.context.serviceLabels).toEqual(['Tomato']);
    });
  });

  // -----------------------------------------------------------------------
  // Subtask 3e: Dialog management
  // -----------------------------------------------------------------------
  describe('Subtask 3e — Dialog management', () => {
    it('opens feedback dialog with correct message', () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;

      // Add a test message
      vm.openMessages.push({
        sender: 'bot',
        content: 'Test bot message',
        queryId: 'test-q-123'
      });

      vm.openFeedbackDialog(vm.openMessages.length - 1);

      expect(vm.feedbackDialog.visible).toBe(true);
      expect(vm.feedbackDialog.message).toBeDefined();
      expect(vm.feedbackDialog.message.queryId).toBe('test-q-123');
    });

    it('closes feedback dialog and resets state', () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;

      vm.feedbackDialog = {
        visible: true,
        message: { queryId: 'test-123', content: 'Test' }
      };

      vm.closeFeedbackDialog();

      expect(vm.feedbackDialog.visible).toBe(false);
      // The message property should still exist but dialog should be closed
      expect(vm.feedbackDialog.message).toBeDefined();
    });

    it('submits feedback successfully', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;

      const feedback = {
        message: { queryId: 'test-query-789', content: 'Test message' },
        rating: 5,
        text: 'Great response!'
      };

      await vm.handleFeedbackSubmit(feedback);

      expect(mockNotificationSuccess).toHaveBeenCalledWith(expect.stringContaining('feedbackSubmitted'));
      expect(vm.feedbackDialog.visible).toBe(false);
    });

    it('handles feedback submission error gracefully', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;

      // Mock service to throw error
      const chatbotService = require('../../services/chatbotService');
      chatbotService.submitFeedback.mockRejectedValueOnce(new Error('API error'));

      const feedback = {
        message: { queryId: 'error-query', content: 'Test' },
        rating: 3,
        text: 'Test feedback'
      };

      await vm.handleFeedbackSubmit(feedback);

      expect(mockNotificationError).toHaveBeenCalledWith(expect.stringContaining('feedbackError'));
      expect(vm.feedbackDialog.visible).toBe(false);
    });

    it('opens save chat dialog for new conversation', () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;

      vm.openMessages.push({
        sender: 'user',
        content: 'Test user message',
        timestamp: new Date().toISOString()
      });

      vm.saveChatToHistory();

      expect(vm.saveChatDialog.visible).toBe(true);
      expect(vm.saveChatDialog.title).toBeDefined();
    });

    it('opens export dialog with generated filename', () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;

      vm.openMessages.push({
        sender: 'user',
        content: 'Export test message',
        timestamp: new Date().toISOString()
      });

      vm.openExportDialog();

      expect(vm.exportDialog.visible).toBe(true);
      expect(vm.exportDialog.filename).toBeDefined();
      expect(vm.exportDialog.filename.length).toBeGreaterThan(0);
    });

    it('exports chat to PDF successfully', () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;

      vm.$store.commit('conversation/setMessages', [
        { sender: 'user', content: 'User message', timestamp: new Date().toISOString() },
        { sender: 'bot', content: 'Bot response', timestamp: new Date().toISOString() }
      ]);

      vm.exportDialog.filename = 'test-export';

      vm.exportChatToPDF();

      // Should call notification success and close dialog
      expect(mockNotificationSuccess).toHaveBeenCalledWith(expect.stringContaining('exportSuccess'));
      expect(vm.exportDialog.visible).toBe(false);
    });

    it('handles export error gracefully', () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;

      // Mock jsPDF to throw error
      const jsPDF = require('jspdf');
      jsPDF.mockImplementationOnce(() => {
        throw new Error('PDF generation failed');
      });

      vm.$store.commit('conversation/setMessages', [{ sender: 'bot', content: 'Test' }]);
      vm.exportDialog.filename = 'error-test';

      vm.exportChatToPDF();

      expect(mockNotificationError).toHaveBeenCalledWith(expect.stringContaining('exportError'));
    });

    it('validates export filename before export', () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;

      vm.exportDialog.filename = '  '; // Whitespace only

      // The export button should be disabled when filename is empty/whitespace
      expect(vm.exportDialog.filename.trim().length).toBe(0);
    });

    it('adds .pdf extension if missing in export filename', () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;

      vm.$store.commit('conversation/setMessages', [{ sender: 'bot', content: 'Test' }]);
      vm.exportDialog.filename = 'test-without-extension';

      vm.exportChatToPDF();

      // Should export successfully (extension is added automatically in the method)
      expect(mockNotificationSuccess).toHaveBeenCalled();
      expect(vm.exportDialog.visible).toBe(false);
    });
  });

  // -----------------------------------------------------------------------
  // Subtask 3f: hasUnsavedChanges computed logic
  // -----------------------------------------------------------------------
  describe('Subtask 3f — hasUnsavedChanges computed', () => {
    it('returns false for new conversation with no messages', () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;

      vm.$store.commit('conversation/setConversationId', null);
      vm.currentChatId = null;
      vm.$store.commit('conversation/setMessages', [{ sender: 'bot', content: 'Welcome', isSaved: true }]);
      vm.$store.commit('conversation/setContextItems', []);

      expect(vm.hasUnsavedChanges()).toBe(false);
    });

    it('returns true for new conversation with user messages', () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;

      vm.$store.commit('conversation/setConversationId', null);
      vm.currentChatId = null;
      vm.$store.commit('conversation/setMessages', [
        { sender: 'bot', content: 'Welcome', isSaved: true },
        { sender: 'user', content: 'User message', isSaved: false }
      ]);

      expect(vm.hasUnsavedChanges()).toBe(true);
    });

    it('returns true for new conversation with context items', () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;

      vm.$store.commit('conversation/setConversationId', null);
      vm.currentChatId = null;
      vm.$store.commit('conversation/setMessages', [{ sender: 'bot', content: 'Welcome', isSaved: true }]);
      vm.$store.commit('conversation/setContextItems', [{ service: 'Test Service', category: 'general' }]);

      expect(vm.hasUnsavedChanges()).toBe(true);
    });

    it('returns true for existing conversation with new unsaved messages', () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;

      vm.$store.commit('conversation/setConversationId', 'existing-conv-123');
      vm.currentChatId = 'existing-conv-123';
      vm.$store.commit('conversation/setMessages', [{ sender: 'bot', content: 'Saved bot message', isSaved: true }]);
      vm.$store.commit('conversation/setContextItems', []);
      // Snapshot: the saved state IS this state; the writes below move the live one.
      vm.$store.commit('conversation/setSavedState');

      vm.$store.commit('conversation/setMessages', [
        { sender: 'bot', content: 'Saved bot message', isSaved: true },
        { sender: 'user', content: 'New user message', isSaved: false }
      ]);

      expect(vm.hasUnsavedChanges()).toBe(true);
    });

    it('returns true when context items differ from saved state', () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;

      vm.$store.commit('conversation/setConversationId', 'conv-456');
      vm.currentChatId = 'conv-456';
      vm.$store.commit('conversation/setMessages', [{ sender: 'bot', content: 'Saved', isSaved: true }]);
      vm.$store.commit('conversation/setContextItems', [{ service: 'Old Service', category: 'general' }]);
      // Snapshot: the saved state IS this state; the writes below move the live one.
      vm.$store.commit('conversation/setSavedState');

      vm.$store.commit('conversation/setMessages', [{ sender: 'bot', content: 'Saved', isSaved: true }]);
      vm.$store.commit('conversation/setContextItems', [{ service: 'New Service', category: 'general' }]);

      expect(vm.hasUnsavedChanges()).toBe(true);
    });

    it('returns true when context item count differs from saved state', () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;

      vm.$store.commit('conversation/setConversationId', 'conv-789');
      vm.currentChatId = 'conv-789';
      vm.$store.commit('conversation/setMessages', [{ sender: 'bot', content: 'Saved', isSaved: true }]);
      vm.$store.commit('conversation/setContextItems', [
        { service: 'Service 1', category: 'general' },
        { service: 'Service 2', category: 'general' }
      ]);
      // Snapshot: the saved state IS this state; the writes below move the live one.
      vm.$store.commit('conversation/setSavedState');

      vm.$store.commit('conversation/setMessages', [{ sender: 'bot', content: 'Saved', isSaved: true }]);
      vm.$store.commit('conversation/setContextItems', [{ service: 'Service 1', category: 'general' }]);

      expect(vm.hasUnsavedChanges()).toBe(true);
    });

    it('returns false when all state matches saved state', () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;

      vm.$store.commit('conversation/setConversationId', 'conv-saved-123');
      vm.currentChatId = 'conv-saved-123';
      vm.$store.commit('conversation/setMessages', [
        { sender: 'bot', content: 'Saved bot', isSaved: true },
        { sender: 'user', content: 'Saved user', isSaved: true }
      ]);
      vm.$store.commit('conversation/setContextItems', [{ service: 'Saved Service', category: 'saved' }]);
      // Snapshot: the saved state IS this state; the writes below move the live one.
      vm.$store.commit('conversation/setSavedState');

      vm.$store.commit('conversation/setMessages', [
        { sender: 'bot', content: 'Saved bot', isSaved: true },
        { sender: 'user', content: 'Saved user', isSaved: true }
      ]);
      vm.$store.commit('conversation/setContextItems', [{ service: 'Saved Service', category: 'saved' }]);

      expect(vm.hasUnsavedChanges()).toBe(false);
    });

    it('detects unsaved bot messages with queryId', () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;

      vm.$store.commit('conversation/setConversationId', 'conv-bot-123');
      vm.currentChatId = 'conv-bot-123';
      vm.$store.commit('conversation/setMessages', [{ sender: 'bot', content: 'Old bot', isSaved: true }]);
      vm.$store.commit('conversation/setContextItems', []);
      // Snapshot: the saved state IS this state; the writes below move the live one.
      vm.$store.commit('conversation/setSavedState');

      vm.$store.commit('conversation/setMessages', [
        { sender: 'bot', content: 'New bot response', isSaved: false, queryId: 'new-query' }
      ]);

      expect(vm.hasUnsavedChanges()).toBe(true);
    });

    it('handles empty selectedContextItems correctly', () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;

      vm.$store.commit('conversation/setConversationId', 'conv-empty-123');
      vm.currentChatId = 'conv-empty-123';
      vm.$store.commit('conversation/setMessages', [{ sender: 'bot', content: 'Saved', isSaved: true }]);
      vm.$store.commit('conversation/setContextItems', []);
      // Snapshot: the saved state IS this state; the writes below move the live one.
      vm.$store.commit('conversation/setSavedState');

      vm.$store.commit('conversation/setMessages', [{ sender: 'bot', content: 'Saved', isSaved: true }]);
      vm.$store.commit('conversation/setContextItems', []);

      expect(vm.hasUnsavedChanges()).toBe(false);
    });

    it('detects changes in context item properties', () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;

      vm.$store.commit('conversation/setConversationId', 'conv-prop-123');
      vm.currentChatId = 'conv-prop-123';
      vm.$store.commit('conversation/setMessages', [{ sender: 'bot', content: 'Saved', isSaved: true }]);
      vm.$store.commit('conversation/setContextItems', [{ service: 'Service Name', category: 'old-category' }]);
      // Snapshot: the saved state IS this state; the writes below move the live one.
      vm.$store.commit('conversation/setSavedState');

      vm.$store.commit('conversation/setMessages', [{ sender: 'bot', content: 'Saved', isSaved: true }]);
      vm.$store.commit('conversation/setContextItems', [{ service: 'Service Name', category: 'new-category' }]);

      expect(vm.hasUnsavedChanges()).toBe(true);
    });
  });

  // -----------------------------------------------------------------------
  // Saving stores every turn exactly once
  // -----------------------------------------------------------------------
  describe('Conversation saving', () => {
    it('records the server key of every saved message', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;
      const chatHistoryService = require('../../services/chatHistoryService');
      chatHistoryService.createConversation.mockResolvedValue({ _key: 'conv-ids' });
      chatHistoryService.addMessage.mockClear().mockResolvedValueOnce({ _key: 'm-7' });

      vm.$store.commit('conversation/appendUserMessage', { sender: 'user', content: 'hello', isSaved: false });
      vm.$store.commit('conversation/appendBotMessage', {
        sender: 'bot',
        content: 'Hi there',
        queryId: 'q1',
        isSaved: false
      });
      vm.saveChatDialog = { visible: true, title: 'Ids', folderId: 'default' };
      await vm.handleSaveChat();

      const bot = vm.openMessages.find((m) => m.sender === 'bot' && m.content === 'Hi there');
      expect(bot.isSaved).toBe(true);
      expect(bot.serverId).toBe('m-7');
    });

    it('records the stored key of the first question, which createConversation posted', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;
      const chatHistoryService = require('../../services/chatHistoryService');
      chatHistoryService.createConversation.mockResolvedValue({ _key: 'conv-init', initialMessageId: 'm-init' });
      chatHistoryService.addMessage.mockClear();

      vm.$store.commit('conversation/appendUserMessage', { sender: 'user', content: 'first q', isSaved: false });
      vm.saveChatDialog = { visible: true, title: 'Init', folderId: 'default' };
      await vm.handleSaveChat();

      const first = vm.openMessages.find((m) => m.sender === 'user' && m.content === 'first q');
      expect(first.isSaved).toBe(true);
      expect(first.serverId).toBe('m-init');
      // The first question rides the conversation's creation, not a second POST.
      expect(chatHistoryService.addMessage).not.toHaveBeenCalled();
    });

    it('stores a repeated user message; only the first question rides as initialMessage', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;
      const chatHistoryService = require('../../services/chatHistoryService');
      chatHistoryService.createConversation.mockResolvedValue({ _key: 'conv-dup' });
      chatHistoryService.addMessage.mockClear();

      vm.$store.commit('conversation/appendUserMessage', { sender: 'user', content: 'hello', isSaved: false });
      vm.$store.commit('conversation/appendBotMessage', {
        sender: 'bot',
        content: 'Hi there',
        queryId: 'q1',
        isSaved: false
      });
      // Same text as the first question — matched by position, not
      // content, or this turn would silently vanish from the transcript.
      vm.$store.commit('conversation/appendUserMessage', { sender: 'user', content: 'hello', isSaved: false });

      vm.saveChatDialog = { visible: true, title: 'Dup', folderId: 'default' };
      await vm.handleSaveChat();

      const payloads = chatHistoryService.addMessage.mock.calls.map((c) => c[0].content);
      expect(payloads).toEqual(['Hi there', 'hello']);
      const open = vm.openMessages;
      // Index 0 is the factory's welcome turn; the first real user
      // question rides as initialMessage and the repeated text at the
      // end is still stored on its own.
      expect(open[1].isSaved).toBe(true);
      expect(open[3].isSaved).toBe(true);
    });

    it('does not persist a failed exchange', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;
      const chatHistoryService = require('../../services/chatHistoryService');
      chatHistoryService.createConversation.mockResolvedValue({ _key: 'conv-fail' });
      chatHistoryService.addMessage.mockClear();

      vm.$store.commit('conversation/appendUserMessage', {
        sender: 'user',
        content: 'first ok question',
        isSaved: false
      });
      vm.$store.commit('conversation/appendUserMessage', {
        sender: 'user',
        content: 'failed question',
        isSaved: false
      });
      // The failed exchange exactly as failStream leaves it: the dead
      // answer never earned a queryId, and its question carries the
      // marker too — the pair leaves as a unit.
      vm.$store.commit('conversation/appendBotMessage', {
        sender: 'bot',
        content: '',
        isStreaming: false,
        isError: true,
        isSaved: false
      });
      vm.$store.commit('conversation/setMessageProperty', [2, 'isError', true]);

      vm.saveChatDialog = { visible: true, title: 'F', folderId: 'default' };
      await vm.handleSaveChat();

      // The first question rides as initialMessage; the failed exchange —
      // question and dead answer — is stored nowhere.
      expect(chatHistoryService.addMessage).not.toHaveBeenCalled();
    });

    it('a failed first exchange hands initialMessage to the first answered one', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;
      const chatHistoryService = require('../../services/chatHistoryService');
      chatHistoryService.createConversation.mockClear();
      chatHistoryService.addMessage.mockClear();

      // The first exchange died exactly as failStream leaves it: dead
      // answer without a queryId, question carrying the marker.
      vm.$store.commit('conversation/appendUserMessage', { sender: 'user', content: 'failed first', isSaved: false });
      vm.$store.commit('conversation/appendBotMessage', {
        sender: 'bot',
        content: '',
        isStreaming: false,
        isError: true,
        isSaved: false
      });
      vm.$store.commit('conversation/setMessageProperty', [1, 'isError', true]);
      vm.$store.commit('conversation/appendUserMessage', {
        sender: 'user',
        content: 'second question',
        isSaved: false
      });
      vm.$store.commit('conversation/appendBotMessage', {
        sender: 'bot',
        content: 'A2',
        queryId: 'q2',
        isSaved: false
      });

      vm.saveChatDialog = { visible: true, title: 'Order', folderId: 'default' };
      await vm.handleSaveChat();

      expect(chatHistoryService.createConversation.mock.calls[0][0].initialMessage).toBe('second question');
      expect(chatHistoryService.addMessage.mock.calls.map((c) => c[0].content)).toEqual(['A2']);
      // And the deliberately-unpersisted question cannot hold the
      // unsaved-changes confirm open forever.
      expect(vm.hasUnsavedChanges()).toBe(false);
    });
  });

  // -----------------------------------------------------------------------
  // The request's message history
  // -----------------------------------------------------------------------
  describe('Request context', () => {
    it('sends the welcome turn, failed exchanges and stub bot turns to no one', async () => {
      // The hierarchy BEFORE the mount: the component reads it while
      // mounting, and the chip's label must be one of its labels or the
      // scope cannot be named. This test used to inherit a tree from a
      // previous one — and passed vacuously, its first question being
      // refused before it ever reached the model.
      mockLiveTree(treeCarrying({ 1: ['Tomato'] }));
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;
      // A context chip routes the send through the conversation branch,
      // the only one that carries a message history.
      vm.$store.commit('conversation/addContextItem', {
        service: 'Tomato',
        serviceKey: 'Tomato',
        serviceLabels: ['Tomato'],
        source: 'quickHelp'
      });

      await vm.sendMessageFromText('First question');
      capturedCallbacks.onError(new Error('boom'));
      await wrapper.vm.$nextTick();

      await vm.sendMessageFromText('Second question');

      // The welcome greeting (no queryId) and the whole failed exchange —
      // question and dead answer — stay out of the model's context; the
      // live question is the only turn it sees.
      expect(capturedQueryData.messages.map((m) => `${m.role}:${m.content}`)).toEqual(['user:Second question']);
    });

    it('the sidebar event routes through the handler; a re-click of the loading chat is swallowed', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;
      const chatHistoryService = require('../../services/chatHistoryService');
      // The first load hangs until the test releases it: the re-click
      // lands while the fetch is still in flight, the exact window the
      // guard must close.
      let resolveFirst;
      chatHistoryService.getConversation.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirst = resolve;
          })
      );
      // The handler registered on the mocked eventBus in created() —
      // drive it the way ChatFolders' emit does.
      const loadHandler = mockEventBusOn.mock.calls.find((c) => c[0] === 'load-conversation')[1];

      const first = loadHandler('conv-9');
      await wrapper.vm.$nextTick();
      expect(chatHistoryService.getConversation).toHaveBeenCalledTimes(1);

      await loadHandler('conv-9');
      expect(chatHistoryService.getConversation).toHaveBeenCalledTimes(1);

      resolveFirst({ _key: 'conv-9', title: 'Loaded chat', messages: [] });
      await first;
      expect(vm.conversationId).toBe('conv-9');
    });

    it('a slower earlier load never overwrites a newer one', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;
      const chatHistoryService = require('../../services/chatHistoryService');
      let resolveA;
      chatHistoryService.getConversation
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolveA = resolve;
            })
        )
        .mockImplementationOnce(() => Promise.resolve({ _key: 'conv-B', title: 'B', messages: [] }));
      const loadHandler = mockEventBusOn.mock.calls.find((c) => c[0] === 'load-conversation')[1];

      const first = loadHandler('conv-A');
      await loadHandler('conv-B');
      expect(vm.conversationId).toBe('conv-B');
      resolveA({ _key: 'conv-A', title: 'A', messages: [] });
      await first;
      // The stale response is dropped: the last click wins, not the
      // last response.
      expect(vm.conversationId).toBe('conv-B');
      expect(vm.currentChatId).toBe('conv-B');
    });

    // A load clears the chips and the transcript BEFORE it awaits, so
    // the welcome grid is clickable while the fetch is still in flight —
    // and a user action in that window is the user SAYING which scope
    // they want. The restore of the loading conversation must not land
    // over it. (The mobile platform closes the same window with its
    // scope epoch; the web's view-ownership token serves the same role.)
    //
    // MUTATION CHECK: delete the loadSeq bump in switchToQuickHelpMode
    // (card-press test) / in handleTreeNodeSelected (sidebar test) and
    // each test fails — the restore replaces the user's chip and takes
    // over the conversation id.
    describe('a user action during a load window supersedes the restore', () => {
      const pressCard = async () => {
        mockLiveTree(treeCarrying({ 2: ['Births'] }));
        const wrapper = createChatBotWrapper();
        const vm = wrapper.vm;
        await vm.ensureServiceCategoriesLoaded();
        // The card carries a hidden prompt; the send is not what is under
        // test here.
        const sendMessageSpy = jest.spyOn(vm, 'sendMessage').mockImplementation(() => {});
        return { wrapper, vm, sendMessageSpy };
      };

      it('a card pressed while a load is in flight keeps its scope — the restore never lands', async () => {
        const { wrapper, vm, sendMessageSpy } = await pressCard();
        const chatHistoryService = require('../../services/chatHistoryService');
        let resolveLoad;
        chatHistoryService.getConversation.mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolveLoad = resolve;
            })
        );
        const loadHandler = mockEventBusOn.mock.calls.find((c) => c[0] === 'load-conversation')[1];
        const pending = loadHandler('conv-race');
        await vm.$nextTick();

        // The user presses a healthy scoped card DURING the window.
        vm.selectQuickHelpOption({
          service: 'Births',
          visibleText: 'q',
          hiddenPrompt: 'p',
          category: '2',
          id: 'race-card'
        });
        expect(vm.selectedContextItems.some((item) => item.id === 'race-card')).toBe(true);

        // The load lands AFTER the press — with the conversation's own
        // scope, which must not replace the pressed card's.
        resolveLoad({
          _key: 'conv-race',
          title: 'Race',
          messages: [{ sender: 'user', content: 'old turn' }],
          tags: ['Births']
        });
        await pending;
        await vm.$nextTick();

        expect(vm.selectedContextItems.some((item) => item.id === 'race-card')).toBe(true);
        expect(vm.conversationId).toBeNull();
        sendMessageSpy.mockRestore();
        wrapper.unmount();
      });

      it('a sidebar service picked while a load is in flight keeps its chip — the restore never lands', async () => {
        const { wrapper, vm } = await pressCard();
        const chatHistoryService = require('../../services/chatHistoryService');
        let resolveLoad;
        chatHistoryService.getConversation.mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolveLoad = resolve;
            })
        );
        const loadHandler = mockEventBusOn.mock.calls.find((c) => c[0] === 'load-conversation')[1];
        const pending = loadHandler('conv-race');
        await vm.$nextTick();

        // The user picks a sidebar service DURING the window — the same
        // supersede, through the other scope-setting path.
        vm.handleTreeNodeSelected({ service: 'Births', serviceKey: 'Births', category: '2', selected: true });
        expect(vm.selectedContextItems.some((item) => item.serviceKey === 'Births')).toBe(true);

        resolveLoad({
          _key: 'conv-race',
          title: 'Race',
          messages: [{ sender: 'user', content: 'old turn' }],
          tags: ['Births']
        });
        await pending;
        await vm.$nextTick();

        expect(vm.selectedContextItems.some((item) => item.serviceKey === 'Births')).toBe(true);
        expect(vm.conversationId).toBeNull();
        wrapper.unmount();
      });
    });

    it('loading a conversation drops the previous one first — even when the fetch fails', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;
      const dispatchSpy = jest.spyOn(vm.$store, 'dispatch');
      const chatHistoryService = require('../../services/chatHistoryService');
      chatHistoryService.getConversation.mockRejectedValueOnce(new Error('network down'));

      vm.$store.commit('conversation/setConversationId', 'conv-old');
      vm.$store.commit('conversation/addContextItem', { service: 'Old', serviceKey: 'old', source: 'quickHelp' });
      vm.$store.commit('conversation/setRelatedDocuments', [{ id: 'doc-1', title: 'Old doc' }]);
      vm.$store.commit('conversation/appendUserMessage', {
        sender: 'user',
        content: 'old transcript turn',
        isSaved: true
      });

      // The real sidebar path: ChatFolders emits load-conversation.
      await vm.loadExistingConversation('conv-9');

      expect(dispatchSpy).toHaveBeenCalledWith('conversation/abortStream');
      expect(vm.selectedContextItems).toEqual([]);
      expect(vm.relatedDocuments).toEqual([]);
      expect(vm.conversationId).toBeNull();
      // The wholesale replacement includes the transcript: the old
      // conversation's turns do not survive a failed load.
      expect(vm.openMessages.some((m) => m.content === 'old transcript turn')).toBe(false);
      // No split brain: the view's own target id is released with the
      // store's, or saves would route into the previous conversation.
      expect(vm.currentChatId).toBeNull();
    });

    it('a question sent during the fetch dies with the replaced conversation', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;
      const chatHistoryService = require('../../services/chatHistoryService');
      let resolveLoad;
      chatHistoryService.getConversation.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveLoad = resolve;
          })
      );
      const loadHandler = mockEventBusOn.mock.calls.find((c) => c[0] === 'load-conversation')[1];
      const loading = loadHandler('conv-9');
      await wrapper.vm.$nextTick();

      // The user sends into the cleared transcript while B is loading.
      await vm.sendMessageFromText('mid-load question');
      expect(vm.isStreaming).toBe(true);

      resolveLoad({
        _key: 'conv-9',
        title: 'B',
        messages: [
          { sender: 'user', content: 'restored question', queryId: 'q1' },
          { sender: 'bot', content: 'B answer', queryId: 'q2' }
        ]
      });
      await loading;

      // The in-flight generation belonged to the replaced conversation
      // and died with it: no answer of its lands in B's transcript.
      const open = vm.openMessages;
      expect(open.some((m) => m.content === 'mid-load question')).toBe(false);
      expect(open.at(-1).content).toBe('B answer');
      expect(vm.isStreaming).toBe(false);
    });

    it('a late load does not land after the conversation was replaced by a new chat', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;
      const chatHistoryService = require('../../services/chatHistoryService');
      let resolveLoad;
      chatHistoryService.getConversation.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveLoad = resolve;
          })
      );
      const loadHandler = mockEventBusOn.mock.calls.find((c) => c[0] === 'load-conversation')[1];
      const loading = loadHandler('conv-9');
      await wrapper.vm.$nextTick();

      vm.startNewChatConfirmed();
      resolveLoad({ _key: 'conv-9', title: 'B', messages: [{ sender: 'user', content: 'x', queryId: 'q1' }] });
      await loading;

      // The welcome screen replaced the conversation; the stale response
      // must not re-attach it.
      expect(vm.conversationId).toBeNull();
      expect(vm.currentChatId).toBeNull();
    });

    it('deleting the chat being loaded prevents the load from landing', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;
      const chatHistoryService = require('../../services/chatHistoryService');
      let resolveLoad;
      chatHistoryService.getConversation.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveLoad = resolve;
          })
      );
      const loadHandler = mockEventBusOn.mock.calls.find((c) => c[0] === 'load-conversation')[1];
      const deleteHandler = mockEventBusOn.mock.calls.find((c) => c[0] === 'chat-deleted')[1];
      const loading = loadHandler('conv-9');
      await wrapper.vm.$nextTick();

      // The chat is deleted from its menu while its load is in flight —
      // the fetch window has conversationId nulled, so the guard must
      // recognise the target through currentChatId.
      deleteHandler('conv-9');
      resolveLoad({ _key: 'conv-9', title: 'Ghost', messages: [{ sender: 'user', content: 'x', queryId: 'q1' }] });
      await loading;

      // The deleted conversation is not resurrected.
      expect(vm.conversationId).toBeNull();
      expect(vm.currentChatId).toBeNull();
      expect(vm.openMessages.some((m) => m.content === 'x')).toBe(false);
    });

    it('a failed load aborts the generation the window opened and restores the welcome', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;
      const chatHistoryService = require('../../services/chatHistoryService');
      let rejectLoad;
      chatHistoryService.getConversation.mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            rejectLoad = reject;
          })
      );
      const loadHandler = mockEventBusOn.mock.calls.find((c) => c[0] === 'load-conversation')[1];
      const loading = loadHandler('conv-9');
      await wrapper.vm.$nextTick();

      await vm.sendMessageFromText('mid-load question');
      rejectLoad(new Error('network down'));
      await loading;

      // No chunk of that generation lands in the welcome turn, and no
      // placeholder spins forever.
      expect(vm.isStreaming).toBe(false);
      const open = vm.openMessages;
      expect(open).toHaveLength(1);
      expect(open[0].sender).toBe('bot');
      expect(vm.hasUnsavedChanges()).toBe(false);
    });

    it('the leave arm saves before resetting, and a canceled dialog keeps the draft', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;
      const chatHistoryService = require('../../services/chatHistoryService');
      chatHistoryService.createConversation.mockClear();

      vm.$store.commit('conversation/appendUserMessage', {
        sender: 'user',
        content: 'MY IMPORTANT DRAFT',
        isSaved: false
      });

      const leaving = vm.saveAndStartNewChat();
      // Yield the microtasks: the un-awaited mutation resets the
      // transcript right here — the correct code keeps the draft until
      // the dialog completes.
      await wrapper.vm.$nextTick();
      expect(vm.saveChatDialog.visible).toBe(true);
      expect(vm.openMessages.some((m) => m.content === 'MY IMPORTANT DRAFT')).toBe(true);

      // Completing the dialog saves through the normal path, and only
      // then does the welcome screen replace the transcript.
      await vm.handleSaveChat();
      await leaving;
      expect(chatHistoryService.createConversation.mock.calls[0][0].initialMessage).toBe('MY IMPORTANT DRAFT');
      expect(vm.openMessages.some((m) => m.content === 'MY IMPORTANT DRAFT')).toBe(false);
    });

    it('canceling the leave dialog keeps the draft and stays on the chat', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;

      // A prior save left the verdict true — this flow's entry reset
      // must not answer its own cancel with that stale success.
      vm.lastSaveSucceeded = true;
      vm.$store.commit('conversation/appendUserMessage', { sender: 'user', content: 'KEPT DRAFT', isSaved: false });

      const leaving = vm.saveAndStartNewChat();
      await wrapper.vm.$nextTick();
      expect(vm.saveChatDialog.visible).toBe(true);

      // The user closes the dialog without saving.
      vm.saveChatDialog.visible = false;
      await leaving;

      // The draft is untouched and no new-chat reset happened.
      expect(vm.openMessages.some((m) => m.content === 'KEPT DRAFT')).toBe(true);
      expect(vm.conversationId).toBeNull();
    });

    it('a failed save does not read as a success for the leave arm', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;
      const chatHistoryService = require('../../services/chatHistoryService');
      // The conversation is created, then a later step fails.
      chatHistoryService.addMessage.mockRejectedValueOnce(new Error('boom'));

      vm.$store.commit('conversation/appendUserMessage', { sender: 'user', content: 'PARTIAL DRAFT', isSaved: false });
      // The first question rides as initialMessage — the failure has to
      // happen in a turn that reaches addMessage.
      vm.$store.commit('conversation/appendUserMessage', { sender: 'user', content: 'follow-up', isSaved: false });
      vm.$store.commit('conversation/appendBotMessage', {
        sender: 'bot',
        content: 'A2',
        queryId: 'q2',
        isSaved: false
      });

      const leaving = vm.saveAndStartNewChat();
      await wrapper.vm.$nextTick();
      await vm.handleSaveChat();
      // The dialog stays open after the failure — the user closes it.
      expect(vm.saveChatDialog.visible).toBe(true);
      vm.saveChatDialog.visible = false;
      await leaving;

      // The transcript was not wiped over an unsaved draft.
      expect(vm.openMessages.some((m) => m.content === 'PARTIAL DRAFT')).toBe(true);
    });

    it('canceling the load-confirm dialog keeps the draft and abandons the pending load', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;
      const chatHistoryService = require('../../services/chatHistoryService');
      chatHistoryService.getConversation.mockClear();

      vm.$store.commit('conversation/appendUserMessage', { sender: 'user', content: 'LOAD-ARM DRAFT', isSaved: false });

      vm.pendingConversationId = 'conv-pending';
      // "Save and load" opens the naming dialog over the pending load.
      const saving = vm.saveAndLoadConversation();
      await wrapper.vm.$nextTick();
      expect(vm.saveChatDialog.visible).toBe(true);

      // The user cancels.
      vm.saveChatDialog.visible = false;
      await saving;

      // The draft survives and the other conversation never loads.
      expect(vm.openMessages.some((m) => m.content === 'LOAD-ARM DRAFT')).toBe(true);
      expect(vm.pendingConversationId).toBeNull();
      expect(chatHistoryService.getConversation).not.toHaveBeenCalled();
    });

    it('the discard arm always loads, whatever an earlier save decided', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;
      const chatHistoryService = require('../../services/chatHistoryService');
      chatHistoryService.getConversation
        .mockResolvedValueOnce({ _key: 'conv-target', title: 'Target', messages: [] })
        .mockResolvedValueOnce({ _key: 'conv-target', title: 'Target', messages: [] });

      // An earlier successful save left the verdict true; the discard
      // arm performs no save and must not read it.
      vm.lastSaveSucceeded = true;
      vm.pendingConversationId = 'conv-target';

      await vm.loadConversationConfirmed();

      expect(chatHistoryService.getConversation).toHaveBeenCalledWith('conv-target');
      expect(vm.conversationId).toBe('conv-target');
      expect(vm.pendingConversationId).toBeNull();

      // And with no save at all before it (the flag false) — the discard
      // arm is the no-save arm; it must not read the flag either way.
      chatHistoryService.getConversation.mockClear();
      vm.lastSaveSucceeded = false;
      vm.pendingConversationId = 'conv-target';
      await vm.loadConversationConfirmed();
      expect(chatHistoryService.getConversation).toHaveBeenCalledWith('conv-target');
    });

    it('canceling the save-and-load dialog does not inherit an earlier save verdict', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;
      const chatHistoryService = require('../../services/chatHistoryService');
      chatHistoryService.getConversation.mockClear();

      // A prior save left the flag true — the arm resets it for its own
      // flow, so a cancel cannot read as a success.
      vm.lastSaveSucceeded = true;
      vm.$store.commit('conversation/setConversationId', null);
      vm.pendingConversationId = 'conv-pending';

      const saving = vm.saveAndLoadConversation();
      await wrapper.vm.$nextTick();
      vm.saveChatDialog.visible = false; // the user cancels
      await saving;

      expect(chatHistoryService.getConversation).not.toHaveBeenCalled();
      expect(vm.pendingConversationId).toBeNull();
    });

    it('the save-and-load update branch records its own verdict', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;
      const chatHistoryService = require('../../services/chatHistoryService');
      chatHistoryService.updateConversation.mockResolvedValueOnce({});
      chatHistoryService.getConversation.mockResolvedValueOnce({
        _key: 'conv-pending',
        title: 'Pending',
        messages: []
      });

      vm.$store.commit('conversation/setConversationId', 'conv-current');
      vm.pendingConversationId = 'conv-pending';

      await vm.saveAndLoadConversation();

      expect(chatHistoryService.updateConversation).toHaveBeenCalledWith('conv-current', expect.anything());
      expect(chatHistoryService.getConversation).toHaveBeenCalledWith('conv-pending');
      expect(vm.conversationId).toBe('conv-pending');
      expect(vm.pendingConversationId).toBeNull();
    });

    it('a failed update abandons the pending load and keeps the transcript', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;
      const chatHistoryService = require('../../services/chatHistoryService');
      chatHistoryService.updateConversation.mockRejectedValueOnce(new Error('network down'));

      vm.$store.commit('conversation/setConversationId', 'conv-current');
      vm.$store.commit('conversation/appendUserMessage', { sender: 'user', content: 'UNSAVED TURN', isSaved: false });
      vm.pendingConversationId = 'conv-pending';

      await vm.saveAndLoadConversation();

      expect(chatHistoryService.getConversation).not.toHaveBeenCalled();
      expect(vm.pendingConversationId).toBeNull();
      expect(vm.openMessages.some((m) => m.content === 'UNSAVED TURN')).toBe(true);
    });

    it('a failed leave-arm update keeps the draft and stays on the chat', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;
      const chatHistoryService = require('../../services/chatHistoryService');
      chatHistoryService.updateConversation.mockRejectedValueOnce(new Error('network down'));

      vm.$store.commit('conversation/setConversationId', 'conv-current');
      vm.currentChatId = 'conv-current';
      vm.$store.commit('conversation/appendUserMessage', { sender: 'user', content: 'ARM DRAFT', isSaved: false });

      await vm.saveAndStartNewChat();

      expect(vm.openMessages.some((m) => m.content === 'ARM DRAFT')).toBe(true);
      expect(vm.currentChatId).toBe('conv-current');
    });

    it('an update never persists the failed exchange and does not prompt', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;
      const chatHistoryService = require('../../services/chatHistoryService');
      chatHistoryService.updateConversation.mockResolvedValueOnce({});
      chatHistoryService.addMessage.mockClear();

      vm.$store.commit('conversation/setConversationId', 'conv-saved');
      vm.currentChatId = 'conv-saved';
      // The saved conversation reopened: answered turn + a follow-up that
      // timed out (failStream's shape).
      vm.$store.commit('conversation/appendUserMessage', { sender: 'user', content: 'answered q', isSaved: true });
      vm.$store.commit('conversation/appendUserMessage', { sender: 'user', content: 'timed out q', isSaved: false });
      vm.$store.commit('conversation/appendBotMessage', {
        sender: 'bot',
        content: '',
        isStreaming: false,
        isError: true,
        isSaved: false
      });
      const failedQuestionIndex = vm.openMessages.findIndex((m) => m.content === 'timed out q');
      vm.$store.commit('conversation/setMessageProperty', [failedQuestionIndex, 'isError', true]);
      vm.$store.commit('conversation/setSavedState');

      await vm.updateExistingChat();

      // Nothing persistable was left: the failed exchange is stored
      // nowhere and cannot hold the unsaved-changes confirm open.
      expect(chatHistoryService.addMessage).not.toHaveBeenCalled();
      expect(vm.hasUnsavedChanges()).toBe(false);
    });

    it('saving a failed-only transcript creates nothing', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;
      const chatHistoryService = require('../../services/chatHistoryService');
      chatHistoryService.createConversation.mockClear();

      vm.$store.commit('conversation/appendUserMessage', {
        sender: 'user',
        content: 'doomed question',
        isSaved: false
      });
      vm.$store.commit('conversation/appendBotMessage', {
        sender: 'bot',
        content: '',
        isStreaming: false,
        isError: true,
        isSaved: false
      });
      const doomedIndex = vm.openMessages.findIndex((m) => m.content === 'doomed question');
      vm.$store.commit('conversation/setMessageProperty', [doomedIndex, 'isError', true]);

      vm.saveChatDialog = { visible: true, title: 'Empty', folderId: 'default' };
      await vm.handleSaveChat();

      expect(chatHistoryService.createConversation).not.toHaveBeenCalled();
      expect(vm.saveChatDialog.visible).toBe(false);
      // The metadata agrees: no preview text or count from the dead turn.
      expect(vm.chatPreview).toBe('New conversation');
    });

    it('a failed-only transcript is not an unsaved change', () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;

      vm.$store.commit('conversation/appendUserMessage', {
        sender: 'user',
        content: 'doomed question',
        isSaved: false
      });
      vm.$store.commit('conversation/appendBotMessage', {
        sender: 'bot',
        content: '',
        isStreaming: false,
        isError: true,
        isSaved: false
      });
      const doomedIndex = vm.openMessages.findIndex((m) => m.content === 'doomed question');
      vm.$store.commit('conversation/setMessageProperty', [doomedIndex, 'isError', true]);

      // Saving it would persist an empty conversation — the prompt is
      // for content a save would keep.
      expect(vm.hasUnsavedChanges()).toBe(false);
    });

    it('deleting the open chat clears its category for the next save', () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;
      const deleteHandler = mockEventBusOn.mock.calls.find((c) => c[0] === 'chat-deleted')[1];

      vm.currentCategoryId = 'cat-42';
      vm.$store.commit('conversation/setConversationId', 'conv-cat');
      deleteHandler('conv-cat');

      expect(vm.currentCategoryId).toBeNull();
    });
  });

  // -----------------------------------------------------------------------
  // Streaming content callbacks
  // -----------------------------------------------------------------------
  describe('SSE onChunk, onMetadata, onTranslation callbacks', () => {
    it('accumulates content via onChunk callback', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;

      vm.newMessage = 'Chunk test';
      await vm.sendMessage();
      await wrapper.vm.$nextTick();

      const botMsgIndex = vm.openMessages.length - 1;
      capturedCallbacks.onChunk('Hello ');
      capturedCallbacks.onChunk('World');

      expect(vm.openMessages[botMsgIndex].content).toContain('Hello World');
    });

    it('processes metadata with confidence score and response time', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;

      vm.newMessage = 'Metadata test';
      await vm.sendMessage();
      await wrapper.vm.$nextTick();

      const botMsgIndex = vm.openMessages.length - 1;
      capturedCallbacks.onMetadata({
        confidence_score: 0.95,
        responseTime: 250
      });

      expect(vm.openMessages[botMsgIndex].confidenceScore).toBe(0.95);
      expect(vm.systemStatus.lastResponseTime).toBe(250);
      expect(vm.systemStatus.online).toBe(true);
    });

    it('populates relatedDocuments from source_documents metadata', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;

      vm.newMessage = 'Sources test';
      await vm.sendMessage();
      await wrapper.vm.$nextTick();

      capturedCallbacks.onMetadata({
        source_documents: [
          { document_id: 'doc-1', document_name: 'Test Doc', url: 'http://example.com/file.pdf', score: 0.9 }
        ]
      });

      expect(vm.relatedDocuments.length).toBe(1);
      expect(vm.relatedDocuments[0].id).toBe('doc-1');
      expect(vm.relatedDocuments[0].title).toBe('Test Doc');
      expect(vm.relatedDocuments[0].type).toBe('PDF');
    });

    // An OKF concept citation has no file extension and no size: the badge
    // names the family. Without the OKF branch, the extension fallback
    // renders the first four characters of the concept name — "HADI" for
    // "hadith nawawi 36".
    it('badges an OKF concept citation as OKF, not as a file extension', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;

      vm.newMessage = 'OKF citation test';
      await vm.sendMessage();
      await wrapper.vm.$nextTick();

      capturedCallbacks.onMetadata({
        source_documents: [
          {
            document_id: 'hadith-nawawi-36',
            document_name: 'hadith nawawi 36',
            url: '',
            score: 0.9,
            concept_id: 'hadith-nawawi-36',
            source: 'okf-concept'
          }
        ]
      });
      await wrapper.vm.$nextTick();

      const badge = wrapper.find('[data-testid="answer-source-card-okf-0"] .file-type-badge');
      expect(badge.exists()).toBe(true);
      expect(badge.text()).toBe('OKF');
      expect(wrapper.find('[data-testid="answer-source-card-okf-0"] .answer-source-card__title').text()).toBe(
        'hadith nawawi 36'
      );
    });

    // A projected web citation is not a file: its url has no extension, so
    // the extension fallback renders the first four characters of the url's
    // path ("GOV/" class garbage — here the badge would read "THE"). The
    // badge names the variant, the mirror of the OKF branch above.
    it('badges a web citation as WEB, not as a file extension', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;

      vm.newMessage = 'Web citation test';
      await vm.sendMessage();
      await wrapper.vm.$nextTick();

      capturedCallbacks.onMetadata({
        source_documents: [
          {
            document_id: 'https://example.gov/policy',
            document_name: 'The policy',
            url: 'https://example.gov/policy',
            score: null,
            source: 'web'
          }
        ]
      });
      await wrapper.vm.$nextTick();

      const badge = wrapper.find('[data-testid="answer-source-card-web-0"] .file-type-badge');
      expect(badge.exists()).toBe(true);
      expect(badge.text()).toBe('WEB');
      expect(wrapper.find('[data-testid="answer-source-card-web-0"] .answer-source-card__title').text()).toBe(
        'The policy'
      );
    });

    // The default kind: an ordinary document citation is neither OKF nor web,
    // so its handle says 'file' — the branch a mutation could silently fold
    // into one of the two named kinds.
    it('keys an ordinary document citation as the file kind', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;

      vm.newMessage = 'File citation test';
      await vm.sendMessage();
      await wrapper.vm.$nextTick();

      capturedCallbacks.onMetadata({
        source_documents: [
          { document_id: 'doc-1', document_name: 'Test Doc', url: 'http://example.com/file.pdf', score: 0.9 }
        ]
      });
      await wrapper.vm.$nextTick();

      const card = wrapper.find('[data-testid="answer-source-card-file-0"]');
      expect(card.exists()).toBe(true);
      expect(card.find('.answer-source-card__title').text()).toBe('Test Doc');
    });

    it('filters duplicate source documents', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;

      vm.newMessage = 'Dup test';
      await vm.sendMessage();
      await wrapper.vm.$nextTick();

      capturedCallbacks.onMetadata({
        source_documents: [{ document_id: 'doc-1', document_name: 'Doc 1', url: 'http://a.pdf', score: 0.9 }]
      });
      capturedCallbacks.onMetadata({
        source_documents: [{ document_id: 'doc-1', document_name: 'Doc 1', url: 'http://a.pdf', score: 0.9 }]
      });

      expect(vm.relatedDocuments.length).toBe(1);
    });

    it('replaces content via onTranslation callback', async () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;

      vm.newMessage = 'Translation test';
      await vm.sendMessage();
      await wrapper.vm.$nextTick();

      const botMsgIndex = vm.openMessages.length - 1;
      capturedCallbacks.onChunk('Original');
      capturedCallbacks.onTranslation('Traduction');

      expect(vm.openMessages[botMsgIndex].content).toBe('Traduction');
    });
  });

  // -----------------------------------------------------------------------
  // removeContextItem
  // -----------------------------------------------------------------------
  describe('removeContextItem', () => {
    it('removes item at specified index', () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;

      vm.$store.commit('conversation/setContextItems', [
        { service: 'Service A', category: 'cat-1' },
        { service: 'Service B', category: 'cat-2' }
      ]);

      vm.removeContextItem(0);

      expect(vm.selectedContextItems.length).toBe(1);
      expect(vm.selectedContextItems[0].service).toBe('Service B');
    });

    it('nullifies currentCategoryId when context becomes empty and no matching quick help', () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;

      vm.currentCategoryId = 'cat-1';
      vm.$store.commit('conversation/setContextItems', [{ service: 'Service A', category: 'cat-1' }]);

      vm.removeContextItem(0);

      expect(vm.selectedContextItems.length).toBe(0);
      expect(vm.currentCategoryId).toBeNull();
    });

    it('clearing the last chip of a category shared by SEVERAL buttons re-installs the CATEGORY, not a sibling', () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;
      const tree = [
        {
          catKey: '2',
          name: 'État civil',
          nameEN: 'Civil Registry',
          children: [
            { name: 'Naissances', nameEN: 'Births' },
            { name: 'Mariages', nameEN: 'Marriages' }
          ]
        }
      ];
      mockLiveTree(tree);
      vm.serviceCategories = tree;
      vm.serviceCategoriesStatus = 'loaded';

      // Two buttons, one category, DIFFERENT labels. No state remembers
      // which one the user pressed: re-installing either would swap the
      // scope's labels for ones nobody chose. The category itself is the
      // only honest scope left.
      vm.quickHelpButtons = [
        {
          id: 'births',
          service: 'Births',
          serviceLabels: ['Births'],
          serviceKey: 'births',
          category: '2',
          icon: 'x'
        },
        {
          id: 'marriages',
          service: 'Marriages',
          serviceLabels: ['Marriages'],
          serviceKey: 'marriages',
          category: '2',
          icon: 'x'
        }
      ];
      vm.currentCategoryId = '2';
      vm.$store.commit('conversation/setContextItems', [
        { service: 'Naissances', serviceKey: 'Births', source: 'sidebar', category: '2', selected: true }
      ]);

      vm.removeContextItem(0);

      expect(vm.selectedContextItems).toHaveLength(1);
      const reinstalled = vm.selectedContextItems[0];
      // The category scope: no label on the wire, the category edge
      // restores it — never a sibling's invented identity.
      expect(reinstalled.categoryOnly).toBe(true);
      expect(reinstalled.serviceKey).toBeNull();
      expect(reinstalled.serviceLabels).toBeUndefined();
      expect(reinstalled.id).toBeUndefined();
      expect(reinstalled.category).toBe('2');
      // The chip names the category, and the category stays active.
      expect(reinstalled.service).toBe('État civil');
      expect(vm.currentCategoryId).toBe('2');
    });

    it('clearing the last chip of a category with ONE button re-installs that button', () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;
      const tree = [
        {
          catKey: '2',
          name: 'État civil',
          nameEN: 'Civil Registry',
          children: [{ name: 'Naissances', nameEN: 'Births' }]
        }
      ];
      mockLiveTree(tree);
      vm.serviceCategories = tree;
      vm.serviceCategoriesStatus = 'loaded';

      vm.quickHelpButtons = [
        {
          id: 'births',
          service: 'Births',
          serviceLabels: ['Births'],
          serviceKey: 'births',
          category: '2',
          icon: 'x'
        }
      ];
      vm.currentCategoryId = '2';
      vm.$store.commit('conversation/setContextItems', [
        { service: 'Naissances', serviceKey: 'Births', source: 'sidebar', category: '2', selected: true }
      ]);

      vm.removeContextItem(0);

      expect(vm.selectedContextItems).toHaveLength(1);
      expect(vm.selectedContextItems[0].id).toBe('births');
      expect(vm.selectedContextItems[0].serviceLabels).toEqual(['Births']);
      expect(vm.selectedContextItems[0].categoryOnly).toBeUndefined();
    });

    it('clearing the last chip refuses the category card the title gate calls broken', () => {
      const wrapper = createChatBotWrapper();
      const vm = wrapper.vm;
      const tree = [
        {
          catKey: '2',
          name: 'État civil',
          nameEN: 'Civil Registry',
          children: [{ name: 'Naissances', nameEN: 'Births' }]
        }
      ];
      mockLiveTree(tree);
      vm.serviceCategories = tree;
      vm.serviceCategoriesStatus = 'loaded';

      // The button's SCOPE is perfectly fine — the TITLE is what resolves to
      // nothing (the configuration defect the grid renders as a broken card
      // and every press refuses). The scope-only verdict calls this card
      // healthy; the card's own verdict calls it broken. Re-installing it
      // would put a chip with a blank label and an empty accessible name on
      // the context panel, and removing that chip would re-add the same
      // blank chip — the user could not recover from here.
      vm.quickHelpButtons = [
        {
          id: 'births',
          service: '',
          serviceLabels: ['Births'],
          serviceKey: 'births',
          category: '2',
          icon: 'x'
        }
      ];
      vm.currentCategoryId = '2';
      vm.$store.commit('conversation/setContextItems', [
        { service: 'Naissances', serviceKey: 'Births', source: 'sidebar', category: '2', selected: true }
      ]);

      vm.removeContextItem(0);

      // The broken card is not re-installed, and the category goes with it:
      // there is no scope left worth keeping.
      expect(vm.selectedContextItems).toHaveLength(0);
      expect(vm.currentCategoryId).toBeNull();
    });
  });

  // -----------------------------------------------------------------------
  // formatMessageTime
  // -----------------------------------------------------------------------
  describe('formatMessageTime', () => {
    it('returns formatted time for valid timestamp', () => {
      const wrapper = createChatBotWrapper();
      const result = wrapper.vm.formatMessageTime('2024-01-15T14:30:00Z');
      // The separator is LOCALE-dependent (e.g. "14:30" en-US, "14.30" some
      // Windows locales) — accept any non-digit separator between HH and MM.
      expect(result).toMatch(/\d{2}\D\d{2}/);
    });

    it('returns empty string for null timestamp', () => {
      const wrapper = createChatBotWrapper();
      expect(wrapper.vm.formatMessageTime(null)).toBe('');
    });

    it('returns empty string for undefined timestamp', () => {
      const wrapper = createChatBotWrapper();
      expect(wrapper.vm.formatMessageTime(undefined)).toBe('');
    });
  });

  describe('translate helper', () => {
    beforeEach(() => {
      jest.clearAllMocks();
    });

    it('returns translated value when key exists', () => {
      const wrapper = createChatBotWrapper();
      // $t mock returns key, simulating a found translation
      expect(wrapper.vm.translate('chatbot.placeholder')).toBe('chatbot.placeholder');
    });

    it('returns fallback when key is missing', () => {
      const wrapper = createChatBotWrapper();
      // $t mock returns key itself (missing translation behavior)
      expect(wrapper.vm.translate('chatbot.thinking', 'Thinking...')).toBe('Thinking...');
    });

    it('returns key when key is missing and no fallback provided', () => {
      const wrapper = createChatBotWrapper();
      expect(wrapper.vm.translate('chatbot.thinking')).toBe('chatbot.thinking');
    });
  });

  describe('quick-help card tint', () => {
    const tintedButton = {
      id: 'identity-civil',
      title: { en: 'Apply for ID' },
      icon: { type: 'file', value: '/config/quickhelp/identity-civil.svg' },
      category: 'civil',
      styles: {
        backgroundColor: '#ecfdf5',
        hoverColor: '#d1fae5',
        outlineColor: '#a7f3d0'
      }
    };

    const untintedButton = {
      id: 'just-chat',
      title: { en: 'Just Chat' },
      icon: { type: 'file', value: '/config/quickhelp/just-chat.svg' },
      category: null
    };

    afterEach(resetQuickHelpButtons);

    it('exposes the button tint as custom properties', () => {
      const wrapper = createChatBotWrapper();

      expect(wrapper.vm.buttonTintStyle(tintedButton)).toEqual({
        '--qh-bg': '#ecfdf5',
        '--qh-hover': '#d1fae5',
        '--qh-outline': '#a7f3d0'
      });
    });

    it('returns undefined when a button declares no styles', () => {
      const wrapper = createChatBotWrapper();

      expect(wrapper.vm.buttonTintStyle(untintedButton)).toBeUndefined();
    });

    it('returns undefined when a button styles block is empty', () => {
      const wrapper = createChatBotWrapper();

      expect(wrapper.vm.buttonTintStyle({ styles: {} })).toBeUndefined();
    });

    it('returns only the declared properties for a partial styles block', () => {
      const wrapper = createChatBotWrapper();

      // toStrictEqual distinguishes {a: undefined} from {} — toEqual
      // does not, so a regression that emits unused undefined bindings
      // would slip past the loose matcher.
      expect(wrapper.vm.buttonTintStyle({ styles: { backgroundColor: '#ecfdf5' } })).toStrictEqual({
        '--qh-bg': '#ecfdf5'
      });
    });

    it('binds the tint onto the quick-help card', async () => {
      const wrapper = await mountWithButtons([tintedButton]);

      const card = wrapper.find('.quick-help-item');
      expect(card.exists()).toBe(true);
      expect(card.attributes('style') || '').toContain('--qh-bg');
    });

    it('does not paint a visible tint on an untinted card', async () => {
      const wrapper = await mountWithButtons([untintedButton]);

      const card = wrapper.find('.quick-help-item');
      expect(card.exists()).toBe(true);
      // An empty-string binding is CSSOM-indistinguishable from a missing
      // declaration (CSS `setProperty(name, '')` removes the property), so
      // a naive impl that returned `{'--qh-bg': '', ...}` would pass this
      // byte-identical DOM check. The empty-value contract is enforced at
      // the method boundary by the `returns undefined` tests above.
      expect(card.attributes('style') || '').not.toContain('--qh-bg');
    });
  });

  describe('Quick Help grid card render', () => {
    const iconButton = {
      id: 'civil',
      title: { en: 'Apply for ID' },
      icon: { type: 'file', value: '/config/quickhelp/identity-civil.svg' },
      category: null
    };

    afterEach(resetQuickHelpButtons);

    it('renders what the configuration names: the resolved title and the icon', async () => {
      // The #1124 regression class, web half: a grid read re-pointed at a
      // key the parse does not populate renders a BLANK card while every
      // state test stays green. These are the widget-level reads — what
      // the card SHOWS, not the state behind it.
      const wrapper = await mountWithButtons([iconButton], { renderStubDefaultSlot: true });

      const card = wrapper.find('.quick-help-item');
      expect(card.exists()).toBe(true);
      // The label is the RESOLVED title (button.service), not a raw key.
      expect(card.find('.quick-help-text').text()).toBe('Apply for ID');
      // The icon binds the configured asset.
      expect(card.find('img.quick-help-icon').attributes('src')).toBe('/config/quickhelp/identity-civil.svg');
    });

    it('a healthy card without a configured icon renders no broken-state icon', async () => {
      // An unconfigured icon is not a BROKEN card: the scope verdict (the
      // only thing that swaps in the error icon) does not read the icon.
      const wrapper = await mountWithButtons(
        [{ id: 'no-icon', title: { en: 'No Icon' }, icon: undefined, category: null }],
        { renderStubDefaultSlot: true }
      );

      const card = wrapper.find('.quick-help-item');
      expect(card.exists()).toBe(true);
      expect(card.classes()).not.toContain('config-error');
      expect(wrapper.find('.config-error-icon').exists()).toBe(false);
      expect(card.find('.quick-help-text').text()).toBe('No Icon');
    });
  });
});

// ---------------------------------------------------------------------------
// Brand-spaced heading
//
// The welcome heading uses <i18n-t> with a named slot for the brand name.
// createChatBotWrapper installs only the store, not the i18n plugin, so
// vue-i18n is absent and <i18n-t> resolves to nothing in every test above —
// a regression that dropped the brand span or emitted the raw key would be
// invisible. This block mounts a real i18n instance (minimal messages,
// legacy mode) and asserts the heading renders the localized sentence and
// the brand name in its own element.
// ---------------------------------------------------------------------------

const { createI18n } = require('vue-i18n');

function createChatBotWrapperWithI18n(
  messages = {
    en: {
      chatbot: {
        whatCanIHelp: 'How can {brandwordmark} help you today?'
      }
    }
  }
) {
  const store = createChatBotStore();
  const i18n = createI18n({
    legacy: true,
    locale: 'en',
    fallbackLocale: 'en',
    messages
  });
  return mount(ChatBotComponent, {
    global: {
      plugins: [store, i18n],
      stubs: chatbotStubs()
    }
  });
}

describe('ChatBotComponent welcome heading', () => {
  beforeEach(() => {
    // Brand name is read from cachedConfig.app.title, which the
    // config-loader mock at the top of this file returns through the
    // loadConfig mock. The default mock returns no `app` block, so
    // brandName is empty and brandWordmarkClass returns ''. To
    // exercise the wordmark class branch (the path the layer paints
    // the brand gradient on), install a config-loader mock that
    // returns the GENIE.AI title.
    const configLoader = require('../../config-loader');
    configLoader.default.mockResolvedValue({
      app: { title: 'GENIE.AI' },
      features: { chat: { quickHelp: { buttons: [] } } }
    });
  });

  it('renders the localized sentence with the brand name in its own element', async () => {
    const wrapper = createChatBotWrapperWithI18n();
    // The component mounts and then resolves the runtime config; until
    // that promise settles, cachedConfig is null and brandName resolves
    // to ''. Wait one tick before asserting the rendered brand element.
    await flushPromises();
    const heading = wrapper.find('h2.quick-help-heading');
    expect(heading.exists()).toBe(true);
    // The localized sentence and the brand name are both rendered as
    // text inside the h2; a regression that emits the raw key or the
    // raw placeholder would fail this match.
    expect(heading.text()).toContain('How can');
    expect(heading.text()).toContain('GENIE.AI');
    // The brand must live in its own element so the layer can paint
    // the gradient. <i18n-t> renders the slot template's root tag,
    // so a regression that flattened the slot to a bare text node
    // would fail this assertion.
    const brand = heading.find('.brand-wordmark');
    expect(brand.exists()).toBe(true);
    expect(brand.text()).toBe('GENIE.AI');
    // No placeholder leakage (the "{brandwordmark}" form would mean
    // the slot never bound). No HTML-tag leakage (would mean the
    // fallback path rendered).
    expect(heading.text()).not.toMatch(/[{}]/);
    expect(heading.text()).not.toMatch(/[<>]/);
  });
});

// ---------------------------------------------------------------------------
// The category a Quick Help CONFIGURATION names
//
// The configuration writes the category's ENGLISH NAME — the label the
// hierarchy publishes and the corpus filters on. The database key stays
// accepted: a configuration written before the change still names a
// category, and a deployment's configuration is edited on its own.
// ---------------------------------------------------------------------------
describe('Quick Help category reference', () => {
  const TREE = [{ catKey: '2', name: 'Civil Registry', nameEN: 'Civil Registry', children: [] }];

  const configLoader = require('../../config-loader');
  let originalConfig;

  beforeEach(() => {
    originalConfig = configLoader.default.getMockImplementation();
    configLoader.default.mockResolvedValue({
      features: {
        chat: {
          quickHelp: {
            buttons: [{ id: 'civil', title: { en: 'Civil' }, category: 'Civil Registry' }]
          }
        }
      }
    });
    // This block sits OUTSIDE the main ChatBotComponent describe, so the
    // file-level hooks do not run here: the mocks are reset by hand, or a
    // test inherits the implementation an earlier block left behind (a
    // conversation whose tags name buttons this config does not carry).
    jest.clearAllMocks();
    const serviceTreeService = require('../../services/serviceTreeService');
    serviceTreeService.getAllCategories.mockReset();
    serviceTreeService.getAllCategories.mockResolvedValue([]);
    const chatHistoryService = require('../../services/chatHistoryService');
    chatHistoryService.getConversation.mockReset();
    chatHistoryService.getConversation.mockResolvedValue({ messages: [] });
  });

  afterEach(() => {
    configLoader.default.mockImplementation(originalConfig);
    // The block restored mocks its beforeEach mutated — the file-level
    // hooks do not run here, so a later block would inherit the empty
    // hierarchy and the empty conversation this block installed.
    const serviceTreeService = require('../../services/serviceTreeService');
    serviceTreeService.getAllCategories.mockReset();
    serviceTreeService.getAllCategories.mockResolvedValue([]);
    const chatHistoryService = require('../../services/chatHistoryService');
    chatHistoryService.getConversation.mockReset();
    chatHistoryService.getConversation.mockResolvedValue({ messages: [] });
  });

  it('resolves a category named by its ENGLISH name', async () => {
    mockLiveTree(TREE);
    const wrapper = await createChatBotWrapperAsync(TREE);

    expect(wrapper.vm.getCategoryEnLabel('Civil Registry')).toBe('Civil Registry');
    expect(wrapper.vm.getCategoryDisplayName('Civil Registry')).toBe('Civil Registry');
  });

  it('still resolves a category named by its database key', async () => {
    mockLiveTree(TREE);
    const wrapper = await createChatBotWrapperAsync(TREE);

    expect(wrapper.vm.getCategoryEnLabel('2')).toBe('Civil Registry');
  });

  it('a name the hierarchy does not carry names no category', async () => {
    mockLiveTree(TREE);
    const wrapper = await createChatBotWrapperAsync(TREE);

    expect(wrapper.vm.getCategoryEnLabel('Taxes')).toBeNull();
  });

  it('a button whose category is named by its ENGLISH name is not broken', async () => {
    mockLiveTree(TREE);
    const wrapper = await createChatBotWrapperAsync(TREE);

    const state = wrapper.vm.quickHelpScopeState({
      id: 'civil',
      category: 'Civil Registry',
      serviceLabels: []
    });

    expect(state.broken).toBe(false);
  });

  it('an entry the hierarchy cannot address by key cannot be addressed by name', async () => {
    // Resolving one would hand the conversation's edge a name where the
    // backend writes `serviceCategories/<key>`: the card would look
    // healthy and the conversation would silently lose its category.
    const wrapper = await createChatBotWrapperAsync([{ name: 'Orphan', nameEN: 'Orphan', children: [] }]);

    expect(wrapper.vm.getCategoryEnLabel('Orphan')).toBeNull();
    expect(wrapper.vm.quickHelpCategoryKey('Orphan')).toBeNull();
  });

  it('a hierarchy key that equals another category NAME resolves the keyed category', async () => {
    // A re-created hierarchy can mint a key ("2024") that equals another
    // category's name. Every key-typed consumer — the saved conversation's
    // edge, the legacy tags — must keep resolving to the KEYED category:
    // the name interpretation would restore the wrong scope.
    const wrapper = await createChatBotWrapperAsync([
      { catKey: '2024', name: 'The Year Area', nameEN: 'The Year Area', children: [] },
      { catKey: '7', name: '2024', nameEN: '2024', children: [] }
    ]);

    expect(wrapper.vm.getCategoryDisplayName('2024')).toBe('The Year Area');
    expect(wrapper.vm.getCategoryEnLabel('2024')).toBe('The Year Area');
  });

  it('a scope restored while the hierarchy was down carries the key once it lands', async () => {
    // The tree was not there at restore: the chips and the selected
    // category keep the configuration's own spelling. The next save would
    // write that spelling as the conversation's edge
    // (`serviceCategories/<categoryId>`) — a document that does not
    // exist. When the hierarchy lands, the installed scope is
    // re-resolved, like the mobile twin re-resolves its restore.
    const serviceTreeService = require('../../services/serviceTreeService');
    let resolveTree;
    const pendingTree = new Promise((resolve) => {
      resolveTree = resolve;
    });
    // The hierarchy is down at the mount, down again at the restore's
    // bounded retry (each failure SETTLES — the load reports a failure,
    // it does not hang), and only the third attempt is held until the
    // test recovers it.
    serviceTreeService.getAllCategories
      .mockRejectedValueOnce(new Error('hierarchy down'))
      .mockRejectedValueOnce(new Error('hierarchy down'))
      .mockImplementation(() => pendingTree);

    const wrapper = createChatBotWrapper();
    const vm = wrapper.vm;
    await flushPromises();

    const chatHistoryService = require('../../services/chatHistoryService');
    chatHistoryService.getConversation.mockResolvedValueOnce({
      _key: 'c1',
      title: 'Saved chat',
      messages: [],
      tags: ['civil']
    });

    await vm.loadExistingConversation('c1');
    // The tree was down: the scope carries the configuration's spelling.
    expect(vm.currentCategoryId).toBe('Civil Registry');

    resolveTree(TREE);
    await vm.ensureServiceCategoriesLoaded();
    await flushPromises();

    expect(vm.currentCategoryId).toBe('2');
    const chip = vm.selectedContextItems.find((item) => item.source === 'quickHelp');
    expect(chip.category).toBe('2');
    // The recovery moved fields the user cannot edit: a conversation that
    // was clean before the tree landed stays clean.
    expect(vm.hasUnsavedChanges()).toBe(false);
  });

  it('a category-only scope restored while the hierarchy was down is repaired', async () => {
    // A conversation saved with a category edge and no tags restores a
    // category-only chip. While the tree is down its display is blank and
    // its category keeps the configuration's spelling; the recovery
    // resolves both — the chip's display IS the category's own name.
    const serviceTreeService = require('../../services/serviceTreeService');
    let resolveTree;
    const pendingTree = new Promise((resolve) => {
      resolveTree = resolve;
    });
    serviceTreeService.getAllCategories
      .mockRejectedValueOnce(new Error('hierarchy down'))
      .mockRejectedValueOnce(new Error('hierarchy down'))
      .mockImplementation(() => pendingTree);

    const wrapper = createChatBotWrapper();
    const vm = wrapper.vm;
    await flushPromises();

    const chatHistoryService = require('../../services/chatHistoryService');
    chatHistoryService.getConversation.mockResolvedValueOnce({
      _key: 'c2',
      title: 'Category-only chat',
      messages: [],
      categoryId: 'Civil Registry'
    });

    await vm.loadExistingConversation('c2');
    expect(vm.currentCategoryId).toBe('Civil Registry');

    resolveTree(TREE);
    await vm.ensureServiceCategoriesLoaded();
    await flushPromises();

    expect(vm.currentCategoryId).toBe('2');
    const chip = vm.selectedContextItems[0];
    expect(chip.categoryOnly).toBe(true);
    expect(chip.category).toBe('2');
    expect(chip.service).toBe('Civil Registry');
  });

  it('an empty key is no key: a reference resolved to it keeps the card broken', async () => {
    // declaresCategoryScope reads an empty id as NO scope: a reference
    // resolved to one would render the card healthy and send the query
    // unfiltered while the card promised a scope.
    const wrapper = await createChatBotWrapperAsync([{ catKey: '', name: 'Ghost', nameEN: 'Ghost', children: [] }]);

    expect(wrapper.vm.getCategoryEnLabel('Ghost')).toBeNull();
    expect(wrapper.vm.quickHelpCategoryKey('Ghost')).toBeNull();

    const button = wrapper.vm.quickHelpButtons.find((b) => b.id === 'civil');
    expect(button.category).toBe('Civil Registry');

    const state = wrapper.vm.quickHelpScopeState({
      id: 'civil',
      category: 'Civil Registry',
      serviceLabels: []
    });
    expect(state.broken).toBe(true);
  });

  it('the no-scope placeholder is never reinterpreted by the recovery', async () => {
    // 'general' names no category in any spelling. A hierarchy category
    // literally named "general" must not hijack a category-less selection
    // into a real scope when the tree lands.
    const generalTree = [
      { catKey: '2', name: 'Civil Registry', nameEN: 'Civil Registry', children: [] },
      { catKey: '9', name: 'General', nameEN: 'general', children: [] }
    ];
    mockLiveTree(generalTree);
    const wrapper = createChatBotWrapper();
    await flushPromises();

    const vm = wrapper.vm;
    vm.currentCategoryId = 'general';
    vm.selectedContextItems.push({
      service: 'Just Chat',
      serviceKey: 'just-chat',
      source: 'quickHelp',
      id: 'just-chat',
      category: 'general',
      selected: true
    });
    vm.reResolveInstalledScopeAgainstHierarchy();

    expect(vm.currentCategoryId).toBe('general');
    expect(vm.selectedContextItems[0].category).toBe('general');
  });

  it('a configuration card with the no-scope placeholder is never reinterpreted', async () => {
    // 'general' declares NO scope in every rule of the file. A hierarchy
    // category literally named "general" must not hijack such a card into
    // a real scope at the configuration mapping.
    const generalTree = [
      { catKey: '2', name: 'Civil Registry', nameEN: 'Civil Registry', children: [] },
      { catKey: '9', name: 'General', nameEN: 'general', children: [] }
    ];
    const configLoader = require('../../config-loader');
    const previous = configLoader.default.getMockImplementation();
    configLoader.default.mockResolvedValue({
      features: {
        chat: {
          quickHelp: {
            buttons: [{ id: 'open', title: { en: 'Open' }, category: 'general' }]
          }
        }
      }
    });
    try {
      mockLiveTree(generalTree);
      const wrapper = createChatBotWrapper();
      await flushPromises();

      const button = wrapper.vm.quickHelpButtons.find((b) => b.id === 'open');
      expect(button.category).toBe('general');
      expect(wrapper.vm.quickHelpScopeState(button).broken).toBe(false);
    } finally {
      configLoader.default.mockImplementation(previous);
    }
  });

  it('the configuration reference is normalized to the hierarchy key', async () => {
    // The conversation's edge speaks the hierarchy's own key
    // (`serviceCategories/<key>`): the reference the configuration wrote
    // is resolved into it.
    mockLiveTree(TREE);
    const wrapper = createChatBotWrapper();
    await flushPromises();

    const button = wrapper.vm.quickHelpButtons.find((b) => b.id === 'civil');
    expect(button.category).toBe('2');
  });

  it('a restored scope carries the hierarchy key, not the name', async () => {
    // The conversation's category edge is written by the backend as
    // `serviceCategories/<key>`: the scope the restore installs must
    // speak the hierarchy's key, even when the hierarchy landed after
    // the configuration did.
    const serviceTreeService = require('../../services/serviceTreeService');
    let resolveTree;
    serviceTreeService.getAllCategories.mockReturnValue(
      new Promise((resolve) => {
        resolveTree = resolve;
      })
    );

    const wrapper = createChatBotWrapper();
    const vm = wrapper.vm;
    await flushPromises();

    resolveTree(TREE);
    await flushPromises();

    const chatHistoryService = require('../../services/chatHistoryService');
    chatHistoryService.getConversation.mockResolvedValueOnce({
      _key: 'c1',
      title: 'Saved chat',
      messages: [],
      tags: ['civil']
    });

    await vm.loadExistingConversation('c1');

    expect(vm.currentCategoryId).toBe('2');
    expect(vm.selectedContextItems[0].category).toBe('2');
  });

  it('resolves the reference when the hierarchy lands after the configuration', async () => {
    // The two loads are independent: the configuration may be read
    // before the hierarchy is there. The buttons are resolved again when
    // the hierarchy lands.
    const serviceTreeService = require('../../services/serviceTreeService');
    let resolveTree;
    serviceTreeService.getAllCategories.mockReturnValue(
      new Promise((resolve) => {
        resolveTree = resolve;
      })
    );

    const wrapper = createChatBotWrapper();
    await flushPromises();

    resolveTree(TREE);
    await flushPromises();

    const button = wrapper.vm.quickHelpButtons.find((b) => b.id === 'civil');
    expect(button.category).toBe('2');
  });
});

// ---------------------------------------------------------------------------
// A Quick Help card with NO TITLE
//
// The configuration's title resolves to nothing (an absent title, an empty
// locale map, or a map whose every entry is empty). The card then carries no
// label — and the press gate refuses it (selectQuickHelpOption's first rule:
// no service, no selection), so the tap did nothing at all: no caption, no
// toast, no state change. A card that LOOKS alive and swallows the press.
//
// The mobile twin fixed the same shape with quickHelpCardBroken —
// the DISPLAY twin of the press gate: every press refusal has a face. The web
// renders the card as the broken card it is, with the caption naming the
// missing title.
// ---------------------------------------------------------------------------
describe('Quick Help card with no title', () => {
  // A card whose title resolves to nothing: the locale map's every entry
  // is empty, so resolveConfigText finds nothing to show.
  const titleLessButton = {
    id: 'title-less',
    title: { en: '' },
    icon: { type: 'file', value: '/config/quickhelp/just-chat.svg' },
    category: null,
    styles: { backgroundColor: '#fff', hoverColor: '#eee', outlineColor: '#ccc' }
  };

  const titledButton = {
    id: 'titled',
    title: { en: 'A titled card' },
    icon: { type: 'file', value: '/config/quickhelp/just-chat.svg' },
    category: null,
    styles: { backgroundColor: '#fff', hoverColor: '#eee', outlineColor: '#ccc' }
  };

  afterEach(resetQuickHelpButtons);

  it('maps a title that resolves to nothing onto an empty label', async () => {
    const wrapper = await mountWithButtons([titleLessButton]);

    const button = wrapper.vm.quickHelpButtons.find((b) => b.id === 'title-less');
    expect(button.service).toBe('');
  });

  it('marks the card broken, the way a broken scope does', async () => {
    const wrapper = await mountWithButtons([titleLessButton]);
    const vm = wrapper.vm;

    const button = vm.quickHelpButtons.find((b) => b.id === 'title-less');
    // The card's own verdict: the scope is fine, the TITLE is not, and
    // the card is broken all the same — it is the display twin of the
    // press refusal.
    expect(vm.quickHelpScopeState(button).broken).toBe(false);
    expect(vm.quickHelpCardBroken(button)).toBe(true);
  });

  it('leaves a card with a title alone', async () => {
    const wrapper = await mountWithButtons([titledButton]);
    const vm = wrapper.vm;

    const button = vm.quickHelpButtons.find((b) => b.id === 'titled');
    expect(vm.quickHelpCardBroken(button)).toBe(false);
  });

  it('names the missing title in the caption', async () => {
    const en = require('../../i18n/locales/en').default;
    const wrapper = createChatBotWrapperWithI18n({ en });
    const vm = wrapper.vm;
    mockLiveTree([]);
    vm.serviceCategories = [];
    vm.serviceCategoriesStatus = 'loaded';

    const button = {
      id: 'title-less',
      service: '',
      serviceLabels: [],
      category: null,
      icon: 'x'
    };

    // The caption IS the locale's own text for the missing title — the
    // expectation reads the same locale file the app translates from, so
    // a copy reword keeps this green while a dropped clause (an empty
    // caption) or a dropped key (the raw key coming back) goes red. The
    // text ships in all 12 locales.
    expect(vm.quickHelpCardCaption(button)).toBe(en.chatbot.quickHelpTitleMissing);
  });

  it('shows the caption and the error icon on the card', async () => {
    const wrapper = await mountWithButtons([titleLessButton], { renderStubDefaultSlot: true });
    await wrapper.vm.$nextTick();

    // The card renders as the broken card: the error class, the warning
    // icon and the caption that says why.
    const card = wrapper.find('.quick-help-item');
    expect(card.classes()).toContain('config-error');
    expect(wrapper.find('.config-error-icon').exists()).toBe(true);
    expect(wrapper.find('[data-testid="quick-help-error-caption"]').exists()).toBe(true);
  });

  it('sends no query when the card is pressed', async () => {
    const wrapper = await mountWithButtons([titleLessButton]);
    const vm = wrapper.vm;

    const button = vm.quickHelpButtons.find((b) => b.id === 'title-less');
    await vm.selectQuickHelpOption(button);

    // The press installs nothing and sends nothing — the caption on the
    // card is what the user reads.
    expect(mockSubmitQueryStream).not.toHaveBeenCalled();
    expect(vm.selectedContextItems).toHaveLength(0);
  });
});

// ===========================================================================
// CAP-3 (chat-source resolution): the okf-concept open branch. A concept
// never goes through the doc-repository /viewbrowser flow — it opens as
// rendered markdown through okf-server; identity-less or unavailable
// concepts degrade to an honest info notice, never a dead link.
// ===========================================================================
describe('CAP-3 okf-concept open branch', () => {
  const documentOpener = require('../../utils/document-opener');

  afterEach(() => {
    documentOpener.openOkfConcept.mockReset();
    documentOpener.openRepositoryDocument.mockReset();
    documentOpener.resolveOkfRepoId.mockReset();
    mockNotificationInfo.mockClear();
    mockNotificationError.mockClear();
  });

  it('opens a concept with repo identity through openOkfConcept', async () => {
    const wrapper = createChatBotWrapper();
    documentOpener.openOkfConcept.mockResolvedValueOnce(undefined);
    await wrapper.vm.openSourceDocument({ id: 'alpha_concept', source: 'okf-concept', repoId: 'repo-1', url: '' });
    expect(documentOpener.openOkfConcept).toHaveBeenCalledWith('repo-1', 'alpha_concept');
    expect(documentOpener.openRepositoryDocument).not.toHaveBeenCalled();
    expect(mockNotificationError).not.toHaveBeenCalled();
    expect(mockNotificationInfo).not.toHaveBeenCalled();
  });

  it('a concept without repo identity resolves the repository live (#2184)', async () => {
    const wrapper = createChatBotWrapper();
    documentOpener.resolveOkfRepoId.mockResolvedValueOnce({ repoId: 'repo-7', status: 'resolved' });
    documentOpener.openOkfConcept.mockResolvedValueOnce(undefined);
    await wrapper.vm.openSourceDocument({ id: 'old_concept', source: 'okf-concept', repoId: null, url: '' });
    expect(documentOpener.resolveOkfRepoId).toHaveBeenCalledWith('old_concept');
    expect(documentOpener.openOkfConcept).toHaveBeenCalledWith('repo-7', 'old_concept');
    expect(mockNotificationInfo).not.toHaveBeenCalled();
  });

  it('a concept whose live resolution finds no repository degrades to the honest info notice', async () => {
    const wrapper = createChatBotWrapper();
    documentOpener.resolveOkfRepoId.mockResolvedValueOnce({ repoId: null, status: 'unavailable' });
    await wrapper.vm.openSourceDocument({ id: 'old_concept', source: 'okf-concept', repoId: null, url: '' });
    expect(documentOpener.openOkfConcept).not.toHaveBeenCalled();
    expect(documentOpener.openRepositoryDocument).not.toHaveBeenCalled();
    expect(mockNotificationInfo).toHaveBeenCalledWith(enChatbot.okfSourceUnavailable);
  });

  it('a failed or rejected-session resolution answers the generic open error', async () => {
    const wrapper = createChatBotWrapper();
    // Every throw maps to the resolver's `failed` arm — a transport failure
    // and a rejected session are the same answer.
    documentOpener.resolveOkfRepoId.mockResolvedValueOnce({ repoId: null, status: 'failed' });
    await wrapper.vm.openSourceDocument({ id: 'old_concept', source: 'okf-concept', repoId: null, url: '' });
    expect(documentOpener.openOkfConcept).not.toHaveBeenCalled();
    expect(mockNotificationInfo).not.toHaveBeenCalled();
    expect(mockNotificationError).toHaveBeenCalled();
  });

  it('a concept the store settled as unavailable never re-queries the resolver', async () => {
    const wrapper = createChatBotWrapper();
    await wrapper.vm.openSourceDocument({
      id: 'gone_concept',
      source: 'okf-concept',
      repoId: null,
      titleResolved: false,
      url: ''
    });
    expect(documentOpener.resolveOkfRepoId).not.toHaveBeenCalled();
    expect(documentOpener.openOkfConcept).not.toHaveBeenCalled();
    expect(mockNotificationInfo).toHaveBeenCalledWith(enChatbot.okfSourceUnavailable);
  });

  it('an unavailable concept (restricted / retracted) shows the info notice, not an error', async () => {
    const wrapper = createChatBotWrapper();
    const unavailable = new Error('not available');
    unavailable.code = 'OKF_CONCEPT_UNAVAILABLE';
    documentOpener.openOkfConcept.mockRejectedValueOnce(unavailable);
    await wrapper.vm.openSourceDocument({ id: 'alpha_concept', source: 'okf-concept', repoId: 'repo-1', url: '' });
    expect(mockNotificationInfo).toHaveBeenCalledWith(enChatbot.okfSourceUnavailable);
    expect(mockNotificationError).not.toHaveBeenCalled();
  });

  it('a transport failure on a concept keeps the generic open-error wording', async () => {
    const wrapper = createChatBotWrapper();
    documentOpener.openOkfConcept.mockRejectedValueOnce(new Error('network down'));
    await wrapper.vm.openSourceDocument({ id: 'alpha_concept', source: 'okf-concept', repoId: 'repo-1', url: '' });
    expect(mockNotificationError).toHaveBeenCalled();
    expect(mockNotificationInfo).not.toHaveBeenCalled();
  });

  it('a legacy document keeps the repository open flow unchanged', async () => {
    const wrapper = createChatBotWrapper();
    documentOpener.openRepositoryDocument.mockResolvedValueOnce(undefined);
    await wrapper.vm.openSourceDocument({ id: 'doc-9', url: '/api/files/doc-9/download' });
    expect(documentOpener.openRepositoryDocument).toHaveBeenCalledWith('doc-9', null);
    expect(documentOpener.openOkfConcept).not.toHaveBeenCalled();
  });
});

// ===========================================================================
// CAP-4 (W5): the original-source rows under a concept card. The origins ride
// the concept fetch (narrowed sources[]); opening goes through openOkfSource,
// where the D4 refusal (403) and a gone file (404) are honest unavailability,
// and a crawl-resource entry with no file_id is a notice, never a fetch.
// ===========================================================================
describe('CAP-4 original-source origin rows', () => {
  const documentOpener = require('../../utils/document-opener');

  afterEach(() => {
    documentOpener.openOkfSource.mockReset();
    mockNotificationInfo.mockClear();
    mockNotificationError.mockClear();
  });

  it('opens an origin with a file id through openOkfSource', async () => {
    const wrapper = createChatBotWrapper();
    documentOpener.openOkfSource.mockResolvedValueOnce(undefined);
    await wrapper.vm.openOriginDocument({ kind: 'document', file_id: 'doc-9', file_name: 'Report.pdf' });
    expect(documentOpener.openOkfSource).toHaveBeenCalledWith('doc-9', null);
    expect(mockNotificationInfo).not.toHaveBeenCalled();
    expect(mockNotificationError).not.toHaveBeenCalled();
  });

  it('a D4-refused or gone source shows the honest info notice, not an error', async () => {
    const wrapper = createChatBotWrapper();
    const unavailable = new Error('not available');
    unavailable.code = 'OKF_SOURCE_UNAVAILABLE';
    documentOpener.openOkfSource.mockRejectedValueOnce(unavailable);
    await wrapper.vm.openOriginDocument({ kind: 'document', file_id: 'doc-9' });
    expect(mockNotificationInfo).toHaveBeenCalledWith(enChatbot.okfSourceUnavailable);
    expect(mockNotificationError).not.toHaveBeenCalled();
  });

  it('a transport failure on an origin keeps the generic open-error wording', async () => {
    const wrapper = createChatBotWrapper();
    const boom = new Error('network down');
    boom.status = 500;
    documentOpener.openOkfSource.mockRejectedValueOnce(boom);
    await wrapper.vm.openOriginDocument({ kind: 'document', file_id: 'doc-9' });
    expect(mockNotificationError).toHaveBeenCalled();
    expect(mockNotificationInfo).not.toHaveBeenCalled();
  });

  it('a crawl-resource origin without a file id notifies without fetching', async () => {
    const wrapper = createChatBotWrapper();
    await wrapper.vm.openOriginDocument({ kind: 'crawl', resource: 'https://example.gov/page' });
    expect(documentOpener.openOkfSource).not.toHaveBeenCalled();
    expect(mockNotificationInfo).toHaveBeenCalledWith(enChatbot.okfSourceUnavailable);
  });

  it('originLabel prefers the file name, then the stripped URL, then the generic wording', () => {
    const wrapper = createChatBotWrapper();
    expect(wrapper.vm.originLabel({ file_name: 'Report.pdf' })).toBe('Report.pdf');
    expect(wrapper.vm.originLabel({ resource: 'https://example.gov/page' })).toBe('example.gov/page');
    expect(wrapper.vm.originLabel({})).toBe(enChatbot.okfOriginalSource);
  });
});

// ===========================================================================
// CAP-4 (W5): the origin rows RENDER only for okf-concept rows with resolved
// origins, one row per entry, under the card — template-level contract.
// ===========================================================================
describe('CAP-4 origin rows rendering', () => {
  it('renders origin rows under a concept card and none for rows without origins', async () => {
    const wrapper = createChatBotWrapper();
    const vm = wrapper.vm;
    vm.$store.commit('conversation/appendUserMessage', { sender: 'user', content: 'q', isSaved: false });
    vm.$store.commit('conversation/appendBotMessage', {
      sender: 'bot',
      content: 'a',
      queryId: 'q1',
      isSaved: false,
      isGrounded: true,
      sourcesOpen: true,
      sources: [
        {
          id: 'alpha_concept',
          title: 'Alpha Concept',
          source: 'okf-concept',
          repoId: 'repo-1',
          okfSources: [{ kind: 'document', file_id: 'doc-9', file_name: 'Report.pdf' }]
        },
        { id: 'doc-7', title: 'Plain.pdf', url: '/api/files/doc-7/download' },
        { id: 'bare_concept', title: 'Bare', source: 'okf-concept', repoId: 'repo-1', okfSources: [] }
      ]
    });
    await wrapper.vm.$nextTick();
    // the card list renders all three; the origin rows render exactly one,
    // under the concept card that RESOLVED its origins
    expect(wrapper.findAll('[data-testid="answer-source-card-okf-0"]').length).toBe(1);
    const origins = wrapper.findAll('.answer-source-origin');
    expect(origins.length).toBe(1);
    expect(origins[0].attributes('data-testid')).toBe('answer-source-origin-0-0');
    expect(origins[0].text()).toContain('Report.pdf');
    // the bare concept row renders no origins (no affordance without a target)
    expect(wrapper.findAll('[data-testid="answer-source-origin-2-0"]').length).toBe(0);
    wrapper.unmount();
  });
});

// ===========================================================================
// #1827 (dangling origin links): an origin whose doc-repo file is gone
// (the card's `missing: true` stamp) renders the MUTED FACT — a span, the
// file name and the localized "not in the document repository" note — never
// a button. The present sibling keeps its working link.
// ===========================================================================
describe('#1827 missing origin rows rendering', () => {
  it('a missing origin is a muted fact; the present sibling keeps its button', async () => {
    const wrapper = createChatBotWrapper();
    const vm = wrapper.vm;
    vm.$store.commit('conversation/appendUserMessage', { sender: 'user', content: 'q', isSaved: false });
    vm.$store.commit('conversation/appendBotMessage', {
      sender: 'bot',
      content: 'a',
      queryId: 'q1',
      isSaved: false,
      isGrounded: true,
      sourcesOpen: true,
      sources: [
        {
          id: 'alpha_concept',
          title: 'Alpha Concept',
          source: 'okf-concept',
          repoId: 'repo-1',
          okfSources: [
            { kind: 'document', file_id: 'gone-file', file_name: 'Removed.pdf', missing: true },
            { kind: 'document', file_id: 'live-file', file_name: 'Present.pdf' }
          ]
        }
      ]
    });
    await wrapper.vm.$nextTick();
    const muted = wrapper.find('[data-testid="answer-source-origin-missing-0-0"]');
    expect(muted.exists()).toBe(true);
    expect(muted.element.tagName).toBe('SPAN');
    expect(muted.text()).toContain('Removed.pdf');
    expect(muted.text()).toContain(enChatbot.okfOriginMissing);
    // the present sibling keeps the clickable row
    const live = wrapper.find('[data-testid="answer-source-origin-0-1"]');
    expect(live.exists()).toBe(true);
    expect(live.element.tagName).toBe('BUTTON');
    expect(live.text()).toContain('Present.pdf');
    wrapper.unmount();
  });
});

// ===========================================================================
// W9 (concept tree browse): the browse affordance on okf-concept cards in
// the answer-card grid. A legacy document gets NO affordance (never a dead
// entry); a repo-less row (#2184, the mobile twin's behaviour) renders the
// affordance and RESOLVES the repository live at click; a row with repo
// identity opens directly. Clicking dispatches the shared store open (one
// dialog for both surfaces).
// Review r0: the composition is exercised for real — the store registers the
// okf module, the click drives the real store path, and the tests assert
// browserVisible and the dialog's visible prop (a rename of the getter /
// :visible / @browse-document wiring can no longer stay green while the
// modal never opens).
// ===========================================================================
describe('W9 browse affordance (answer cards)', () => {
  const documentOpener = require('../../utils/document-opener');

  afterEach(() => {
    // The resolution arms assert on the notifications: a leftover call from
    // the previous test would answer for this one.
    documentOpener.resolveOkfRepoId.mockReset();
    mockNotificationInfo.mockClear();
    mockNotificationError.mockClear();
  });

  // One page for the walk; the hop fetch returns the cited card.
  function primeBrowserMocks() {
    mockTreePage.mockImplementation(async (_r, { offset }) => ({
      total: 2,
      offset,
      limit: 200,
      concepts: [
        { concept_id: 'alpha_concept', title: 'Alpha', links: [] },
        { concept_id: 'beta_concept', title: 'Beta', links: [] }
      ]
    }));
    mockHopFetch.mockResolvedValue({ concept_id: 'alpha_concept', title: 'Alpha', body: '# Alpha', links: [] });
  }

  it('renders the browse affordance on every okf-concept card with a concept id', async () => {
    const wrapper = createChatBotWrapper();
    const vm = wrapper.vm;
    vm.$store.commit('conversation/appendUserMessage', { sender: 'user', content: 'q', isSaved: false });
    vm.$store.commit('conversation/appendBotMessage', {
      sender: 'bot',
      content: 'a',
      queryId: 'q1',
      isSaved: false,
      isGrounded: true,
      sourcesOpen: true,
      sources: [
        { id: 'working', title: 'Working', source: 'okf-concept', repoId: 'repo-1' },
        { id: 'pre_cap1', title: 'Pre-CAP-1', source: 'okf-concept', repoId: null },
        { id: 'doc-7', title: 'Plain.pdf', url: '/api/files/doc-7/download' }
      ]
    });
    await wrapper.vm.$nextTick();
    const browses = wrapper.findAll('.answer-source-browse-btn');
    // The working row AND the repo-less row both carry the affordance
    // (#2184): the repo-less one resolves the repository live at click.
    expect(browses.length).toBe(2);
    expect(browses[0].attributes('data-testid')).toBe('answer-source-browse-0');
    expect(browses[1].attributes('data-testid')).toBe('answer-source-browse-1');
    expect(wrapper.findAll('[data-testid="answer-source-browse-2"]').length).toBe(0);
    wrapper.unmount();
  });

  it('clicking the affordance opens the shared browser at the cited concept', async () => {
    const wrapper = createChatBotWrapper();
    const vm = wrapper.vm;
    const dispatchSpy = jest.spyOn(vm.$store, 'dispatch');
    await vm.browseSourceTree({ id: 'alpha_concept', source: 'okf-concept', repoId: 'repo-1' });
    expect(dispatchSpy).toHaveBeenCalledWith('okf/openConceptBrowser', {
      repoId: 'repo-1',
      conceptId: 'alpha_concept'
    });
    dispatchSpy.mockRestore();
  });

  it('a repo-less row resolves the repository live before opening (#2184)', async () => {
    const wrapper = createChatBotWrapper();
    const vm = wrapper.vm;
    documentOpener.resolveOkfRepoId.mockResolvedValueOnce({ repoId: 'repo-9', status: 'resolved' });
    const dispatchSpy = jest.spyOn(vm.$store, 'dispatch');
    await vm.browseSourceTree({ id: 'alpha_concept', source: 'okf-concept', repoId: null });
    expect(documentOpener.resolveOkfRepoId).toHaveBeenCalledWith('alpha_concept');
    // The resolver answers the CURRENT bundle: the mobile twin pins the
    // resolution to nothing (okf_citation_open.dart), so the browse carries
    // no version either.
    expect(dispatchSpy).toHaveBeenCalledWith('okf/openConceptBrowser', {
      repoId: 'repo-9',
      conceptId: 'alpha_concept'
    });
    expect(mockNotificationInfo).not.toHaveBeenCalled();
    dispatchSpy.mockRestore();
  });

  it('a repo-less row whose resolution is REFUSED answers the honest unavailable notice', async () => {
    const wrapper = createChatBotWrapper();
    const vm = wrapper.vm;
    documentOpener.resolveOkfRepoId.mockResolvedValueOnce({ repoId: null, status: 'unavailable' });
    const dispatchSpy = jest.spyOn(vm.$store, 'dispatch');
    await vm.browseSourceTree({ id: 'alpha_concept', source: 'okf-concept', repoId: null });
    expect(dispatchSpy).not.toHaveBeenCalledWith(
      'okf/openConceptBrowser',
      expect.objectContaining({ conceptId: 'alpha_concept' })
    );
    expect(mockNotificationInfo).toHaveBeenCalled();
    dispatchSpy.mockRestore();
  });

  it('a failed or rejected-session resolution answers the generic open error, never an unavailability claim', async () => {
    const wrapper = createChatBotWrapper();
    const vm = wrapper.vm;
    // Every throw maps to the resolver's `failed` arm — a transport failure
    // and a rejected session are the same answer.
    documentOpener.resolveOkfRepoId.mockResolvedValueOnce({ repoId: null, status: 'failed' });
    const dispatchSpy = jest.spyOn(vm.$store, 'dispatch');
    await vm.browseSourceTree({ id: 'alpha_concept', source: 'okf-concept', repoId: null });
    // A 401 whose redirect never fires (a valid stored user, a revoked
    // token) must still be ANSWERED: silence is never an answer.
    expect(mockNotificationInfo).not.toHaveBeenCalled();
    expect(mockNotificationError).toHaveBeenCalled();
    expect(dispatchSpy).not.toHaveBeenCalledWith(
      'okf/openConceptBrowser',
      expect.objectContaining({ conceptId: 'alpha_concept' })
    );
    dispatchSpy.mockRestore();
  });

  it('the click path grafts NOTHING onto the row — the store owns that write', async () => {
    const wrapper = createChatBotWrapper();
    const vm = wrapper.vm;
    const doc = { id: 'alpha_concept', source: 'okf-concept', repoId: null };
    documentOpener.resolveOkfRepoId.mockResolvedValue({ repoId: 'repo-9', status: 'resolved' });
    const commitSpy = jest.spyOn(vm.$store, 'commit');
    await vm.browseSourceTree(doc);
    // A write-back would have to go through the store's patchSource, which
    // reaches only the sidebar's rows and the LAST message's sources — on
    // a restored transcript (per-message copies) it would leave two copies
    // of one citation, one with a repository and one without. The click
    // path therefore grafts nothing: no direct write on the row, and no
    // conversation mutation.
    expect(doc.repoId).toBeNull();
    expect(commitSpy).not.toHaveBeenCalledWith('conversation/patchSource', expect.anything());
    commitSpy.mockRestore();
  });

  it("the browse resolves and opens the row's CONCEPT id, not its document id (#2184 review)", async () => {
    const wrapper = createChatBotWrapper();
    const vm = wrapper.vm;
    documentOpener.resolveOkfRepoId.mockResolvedValueOnce({ repoId: 'repo-9', status: 'resolved' });
    const dispatchSpy = jest.spyOn(vm.$store, 'dispatch');
    await vm.browseSourceTree({
      id: 'document-slug',
      conceptId: 'concept-slug',
      source: 'okf-concept',
      repoId: null
    });
    // ONE key for the resolution and the browser: the resolver must not
    // validate one concept while the browser opens another.
    expect(documentOpener.resolveOkfRepoId).toHaveBeenCalledWith('concept-slug');
    expect(dispatchSpy).toHaveBeenCalledWith('okf/openConceptBrowser', {
      repoId: 'repo-9',
      conceptId: 'concept-slug'
    });
    dispatchSpy.mockRestore();
  });

  it('canBrowseSource refuses rows without a concept id — a repo-less row still browses (#2184)', () => {
    const wrapper = createChatBotWrapper();
    expect(wrapper.vm.canBrowseSource({ id: 'c', source: 'okf-concept', repoId: 'r' })).toBe(true);
    expect(wrapper.vm.canBrowseSource({ id: 'c', source: 'okf-concept', repoId: null })).toBe(true);
    expect(wrapper.vm.canBrowseSource({ id: null, source: 'okf-concept', repoId: 'r' })).toBe(false);
    expect(wrapper.vm.canBrowseSource({ id: 'doc', url: '/api/files/doc' })).toBe(false);
  });

  it('canBrowseSource refuses a row the store settled as unavailable (#2184 review)', () => {
    const wrapper = createChatBotWrapper();
    // titleResolved === false is the store's TERMINAL marker for a concept
    // the server refuses (restricted / retracted / deleted): the affordance
    // would be an entry that can only dead-end.
    expect(wrapper.vm.canBrowseSource({ id: 'c', source: 'okf-concept', repoId: 'r', titleResolved: false })).toBe(
      false
    );
    expect(wrapper.vm.canBrowseSource({ id: 'c', source: 'okf-concept', repoId: null, titleResolved: false })).toBe(
      false
    );
    expect(wrapper.vm.canBrowseSource({ id: 'c', source: 'okf-concept', repoId: 'r', titleResolved: true })).toBe(true);
  });

  it('closeConceptBrowser closes through the store; the sidebar emit rides the same open', async () => {
    const wrapper = createChatBotWrapper();
    const vm = wrapper.vm;
    const dispatchSpy = jest.spyOn(vm.$store, 'dispatch');
    vm.closeConceptBrowser();
    expect(dispatchSpy).toHaveBeenCalledWith('okf/closeConceptBrowser');
    await vm.handleBrowseDocument({ id: 'c', source: 'okf-concept', repoId: 'r' });
    expect(dispatchSpy).toHaveBeenCalledWith('okf/openConceptBrowser', { repoId: 'r', conceptId: 'c' });
    dispatchSpy.mockRestore();
  });

  it('the REAL store path: clicking the rendered affordance opens the dialog at the cited concept', async () => {
    primeBrowserMocks();
    const wrapper = createChatBotWrapper();
    const vm = wrapper.vm;
    vm.$store.commit('conversation/appendUserMessage', { sender: 'user', content: 'q', isSaved: false });
    vm.$store.commit('conversation/appendBotMessage', {
      sender: 'bot',
      content: 'a',
      queryId: 'q1',
      isSaved: false,
      isGrounded: true,
      sourcesOpen: true,
      sources: [{ id: 'alpha_concept', title: 'Alpha', source: 'okf-concept', repoId: 'repo-1' }]
    });
    await wrapper.vm.$nextTick();
    expect(vm.browserVisible).toBe(false);
    // The CLICK — the @click wiring itself, not a direct method call.
    await wrapper.find('[data-testid="answer-source-browse-0"]').trigger('click');
    await flushPromises();
    // The slice is live: the real actions ran (walk + hop against the mocks).
    expect(vm.browserVisible).toBe(true);
    expect(vm.$store.state.okf.browser.repoId).toBe('repo-1');
    expect(vm.$store.state.okf.browser.startConceptId).toBe('alpha_concept');
    // The dialog instance receives the flag (the :visible binding).
    const dialog = wrapper.findComponent({ name: 'ConceptBrowserDialog' });
    expect(dialog.exists()).toBe(true);
    expect(dialog.props('visible')).toBe(true);
    // Closing through the store flips the same flag the dialog binds.
    vm.closeConceptBrowser();
    await wrapper.vm.$nextTick();
    expect(vm.browserVisible).toBe(false);
    expect(dialog.props('visible')).toBe(false);
    wrapper.unmount();
  });

  it('the sidebar browse-document emit opens the SAME dialog through the parent relay', async () => {
    primeBrowserMocks();
    // The relay stub carries the sidebar's real emit contract (browse-document
    // with the citation row); the full sidebar's own emit behaviour is pinned
    // in RightSideBarComponent.test.js — here the parent's @browse-document
    // binding is what is under test.
    const relaySidebar = {
      template: '<button data-testid="sidebar-browse-relay" @click="$emit(\'browse-document\', doc)" />',
      props: ['documents'],
      data() {
        return { doc: { id: 'beta_concept', title: 'Beta', source: 'okf-concept', repoId: 'repo-1' } };
      }
    };
    const store = createChatBotStore({});
    const wrapper = mount(ChatBotComponent, {
      global: {
        plugins: [store],
        mocks: { $t: (key) => key, $i18n: reactive({ locale: 'en' }) },
        stubs: { ...chatbotStubs(), RightSideBarComponent: relaySidebar }
      }
    });
    await flushPromises();
    expect(wrapper.vm.browserVisible).toBe(false);
    await wrapper.find('[data-testid="sidebar-browse-relay"]').trigger('click');
    await flushPromises();
    expect(wrapper.vm.browserVisible).toBe(true);
    expect(wrapper.vm.$store.state.okf.browser.repoId).toBe('repo-1');
    expect(wrapper.vm.$store.state.okf.browser.startConceptId).toBe('beta_concept');
    const dialog = wrapper.findComponent({ name: 'ConceptBrowserDialog' });
    expect(dialog.exists()).toBe(true);
    expect(dialog.props('visible')).toBe(true);
    wrapper.unmount();
  });

  // -----------------------------------------------------------------------
  // The agent activity line + the verdict truth table
  // -----------------------------------------------------------------------
  describe('the agent activity line', () => {
    // The en catalogue, the way the app resolves it — the label tests need
    // keys that RESOLVE, so this mount's $t is the real vue-i18n instance
    // over the shipped en file (the shared rig, not a hand-rolled resolver).
    const enAgent = enChatbot.agentActivity;
    const tCatalogue = realI18nMock().t;

    function mountStreaming({ t = null } = {}) {
      const wrapper = createChatBotWrapper({}, { t });
      wrapper.vm.$store.commit('conversation/appendBotMessage', {
        sender: 'bot',
        content: '',
        timestamp: '2026-11-22T00:00:00.000Z',
        isSaved: false,
        metadata: {},
        isStreaming: true,
        translationFailed: false
      });
      return wrapper;
    }

    function frame(wrapper, status, operation) {
      wrapper.vm.$store.commit('conversation/agentActivityFrame', { type: 'agent_activity', status, operation });
      return wrapper.vm.$nextTick();
    }

    it('renders as the answer card’s FIRST child with role=status and a polite live region', async () => {
      const wrapper = mountStreaming({ t: tCatalogue });
      await frame(wrapper, 'started', 'search_knowledge');
      // The line rides the turn in flight — the LAST answer card (the
      // transcript carries the welcome answer ahead of it). Older cards
      // must not repeat the live region.
      const cards = wrapper.findAll('[data-testid="answer-card"]');
      const card = cards.at(cards.length - 1);
      const first = card.element.firstElementChild;
      expect(first.getAttribute('data-testid')).toBe('agent-activity-line');
      expect(first.getAttribute('role')).toBe('status');
      expect(first.getAttribute('aria-live')).toBe('polite');
      // Exactly ONE live region: the earlier cards carry no line.
      expect(wrapper.findAll('[data-testid="agent-activity-line"]').length).toBe(1);
      // The state carried by the word, not by the marker alone.
      expect(first.textContent).toContain(enAgent.operations.search_knowledge.running);
      wrapper.unmount();
    });

    it('running state: the per-op handle, the spinner marker (decorative), and the typing indicator replaced', async () => {
      const wrapper = mountStreaming({ t: tCatalogue });
      await frame(wrapper, 'started', 'search_knowledge');
      const line = wrapper.find('[data-testid="agent-activity-line"]');
      expect(line.find('[data-testid="agent-activity-op-search_knowledge"]').exists()).toBe(true);
      // The marker hides from assistive tech; the spinner is the running marker.
      expect(line.find('.agent-activity__marker').attributes('aria-hidden')).toBe('true');
      expect(line.find('.ds-spinner').exists()).toBe(true);
      // The line REPLACES the typing indicator, not stacks beside it.
      expect(wrapper.find('[data-testid="streaming-indicator"]').exists()).toBe(false);
      wrapper.unmount();
    });

    it('completed state: the per-op completed label and the static dot, still pre-chunk', async () => {
      const wrapper = mountStreaming({ t: tCatalogue });
      await frame(wrapper, 'started', 'search_knowledge');
      await frame(wrapper, 'completed', 'search_knowledge');
      const line = wrapper.find('[data-testid="agent-activity-line"]');
      expect(line.text()).toContain(enAgent.operations.search_knowledge.completed);
      expect(line.find('.ds-spinner').exists()).toBe(false);
      expect(line.find('.agent-activity__dot').exists()).toBe(true);
      wrapper.unmount();
    });

    it('failed state: the warning-family chip (never danger) with the failed label', async () => {
      const wrapper = mountStreaming({ t: tCatalogue });
      await frame(wrapper, 'failed', 'read_source');
      const line = wrapper.find('[data-testid="agent-activity-line"]');
      expect(line.text()).toContain(enAgent.operations.read_source.failed);
      // The failed chip IS its class family — warning, never danger.
      expect(line.classes()).toContain('agent-activity--failed');
      expect(line.classes().join(' ')).not.toMatch(/danger/);
      wrapper.unmount();
    });

    it('an operation the catalogue does not curate names itself — the identifier humanized into the translated frame', async () => {
      const wrapper = mountStreaming({ t: tCatalogue });
      // The web tool: real case that shipped as the generic "step completed".
      // All THREE lifecycle states take the named frame — a named key that
      // points at its sibling (running/completed/failed swapped) goes red.
      const states = [
        ['started', 'namedRunning'],
        ['completed', 'namedCompleted'],
        ['failed', 'namedFailed']
      ];
      for (const [status, key] of states) {
        await frame(wrapper, status, 'web_search');
        const line = wrapper.find('[data-testid="agent-activity-line"]');
        expect(line.text()).toContain(enAgent[key].replace('{operation}', 'Web search'));
        // The handle keeps the RAW identifier — the humanized copy is display-only.
        expect(wrapper.find('[data-testid="agent-activity-op-web_search"]').exists()).toBe(true);
      }
      wrapper.unmount();
    });

    it('the humanizer keeps the promised shapes: dash-separated and camelCase identifiers', async () => {
      const wrapper = mountStreaming({ t: tCatalogue });
      await frame(wrapper, 'started', 'web-search');
      expect(wrapper.find('[data-testid="agent-activity-line"]').text()).toContain(
        enAgent.namedRunning.replace('{operation}', 'Web search')
      );
      await frame(wrapper, 'started', 'httpFetch');
      expect(wrapper.find('[data-testid="agent-activity-line"]').text()).toContain(
        enAgent.namedRunning.replace('{operation}', 'HttpFetch')
      );
      wrapper.unmount();
    });

    it('a null operation keeps the generic label — nothing to name; the handle is omitted', async () => {
      const wrapper = mountStreaming({ t: tCatalogue });
      await frame(wrapper, 'started', null);
      const line = wrapper.find('[data-testid="agent-activity-line"]');
      expect(line.text()).toContain(enAgent.working);
      expect(line.find('[data-testid^="agent-activity-op-"]').exists()).toBe(false);
      wrapper.unmount();
    });

    it('the collapse latch: the first chunk removes the line and post-chunk frames never re-open it', async () => {
      const wrapper = mountStreaming({ t: tCatalogue });
      await frame(wrapper, 'started', 'search_knowledge');
      expect(wrapper.find('[data-testid="agent-activity-line"]').exists()).toBe(true);
      // The exact pair the sendStream wiring commits per chunk (the latch's
      // own provenance — frame latched at the first chunk — is the store
      // suite's test: conversation-agent-activity.test.js).
      wrapper.vm.$store.commit('conversation/appendChunk', 'the answer starts');
      wrapper.vm.$store.commit('conversation/collapseAgentActivity');
      await wrapper.vm.$nextTick();
      expect(wrapper.find('[data-testid="agent-activity-line"]').exists()).toBe(false);
      // A post-chunk frame: accepted by the store (parsed, no error), unrendered.
      wrapper.vm.$store.commit('conversation/agentActivityFrame', {
        type: 'agent_activity',
        status: 'completed',
        operation: 'search_knowledge'
      });
      await wrapper.vm.$nextTick();
      expect(wrapper.find('[data-testid="agent-activity-line"]').exists()).toBe(false);
      // The answer itself still streams (the transcript carries the
      // welcome message ahead of it — the last bot bubble is the turn).
      const bubbles = wrapper.findAll('[data-testid="message-bubble-bot"]');
      expect(bubbles.at(bubbles.length - 1).text()).toContain('the answer starts');
      wrapper.unmount();
    });

    it('legacy path invariance: a turn with no activity frame keeps the typing indicator and never renders the line', async () => {
      const wrapper = mountStreaming({ t: tCatalogue });
      await wrapper.vm.$nextTick();
      expect(wrapper.find('[data-testid="streaming-indicator"]').exists()).toBe(true);
      expect(wrapper.find('[data-testid="agent-activity-line"]').exists()).toBe(false);
      wrapper.unmount();
    });

    describe('the verdict truth table', () => {
      // The served-row shape every caption predicate and the sources panel
      // read — one const, the round-0 fixtures repeat it four times.
      const servedRow = {
        id: 'doc-1',
        document_name: 'Doc one',
        url: '',
        categoryLabels: [],
        serviceLabels: [],
        score: 0.9
      };
      // The real metadata path: the metadata frame lands through
      // setLastBotMetadata, exactly as sendStream's onMetadata commits it.
      function mountAnswerWithMetadata(wrapper, metadata, sources = []) {
        wrapper.vm.$store.commit('conversation/setLastBotMetadata', { metadata, sources });
        return wrapper.vm.$nextTick();
      }

      async function mountSettledAnswer() {
        const wrapper = createChatBotWrapper({}, { t: tCatalogue });
        wrapper.vm.$store.commit('conversation/appendBotMessage', {
          sender: 'bot',
          content: 'the delivered answer',
          timestamp: '2026-11-22T00:00:00.000Z',
          isSaved: false,
          metadata: {},
          isStreaming: false,
          translationFailed: false
        });
        return wrapper;
      }

      it('grounded with no translation: no warning, no note, no caption', async () => {
        const wrapper = await mountSettledAnswer();
        await mountAnswerWithMetadata(wrapper, {
          grounding_status: 'grounded',
          is_grounded: true,
          translation_mode: 'none'
        });
        expect(wrapper.find('[data-testid="answer-warning"]').exists()).toBe(false);
        expect(wrapper.find('[data-testid="answer-verification-note"]').exists()).toBe(false);
        expect(wrapper.find('[data-testid="answer-translation-scope"]').exists()).toBe(false);
        wrapper.unmount();
      });

      it('grounded with a delivered translation: the scope caption only', async () => {
        const wrapper = await mountSettledAnswer();
        // The verdict frame wrote translationMode ahead of the metadata frame.
        wrapper.vm.$store.commit('conversation/setLastBotProperty', ['translationMode', 'streaming-units']);
        await mountAnswerWithMetadata(wrapper, {
          grounding_status: 'grounded',
          is_grounded: true,
          translation_mode: 'none'
        });
        expect(wrapper.find('[data-testid="answer-warning"]').exists()).toBe(false);
        expect(wrapper.find('[data-testid="answer-verification-note"]').exists()).toBe(false);
        const caption = wrapper.find('[data-testid="answer-translation-scope"]');
        expect(caption.exists()).toBe(true);
        expect(caption.text()).toContain(enAgent.verificationTranslationScope);
        wrapper.unmount();
      });

      it('the caption falls back to the metadata row when no verdict property exists (a restored answer or the JSON path)', async () => {
        const wrapper = await mountSettledAnswer();
        await mountAnswerWithMetadata(wrapper, {
          grounding_status: 'grounded',
          is_grounded: true,
          translation_mode: 'post-stream'
        });
        expect(wrapper.find('[data-testid="answer-translation-scope"]').exists()).toBe(true);
        wrapper.unmount();
      });

      it('persistence folds the translation mode into the saved metadata (a restored answer keeps the caption)', () => {
        const wrapper = createChatBotWrapper({});
        const saved = wrapper.vm.storableMetadata({
          metadata: { grounding_status: 'grounded', is_grounded: true },
          translationMode: 'streaming-units'
        });
        expect(saved.translation_mode).toBe('streaming-units');
        expect(saved.grounding_status).toBe('grounded');
        // A message with no mode on it saves none — legacy turns persist
        // metadata with nothing added.
        expect(wrapper.vm.storableMetadata({ metadata: { is_grounded: false } }).translation_mode).toBeUndefined();
        wrapper.unmount();
      });

      it('persistence records the answer-translation outcome, presence-keyed', () => {
        const wrapper = createChatBotWrapper({});
        // A delivered translation: the key says so.
        expect(wrapper.vm.storableMetadata({ metadata: {}, translationMode: 'post-stream' }).translation_status).toBe(
          'ok'
        );
        expect(
          wrapper.vm.storableMetadata({ metadata: {}, translationMode: 'streaming-units' }).translation_status
        ).toBe('ok');
        // An attempted-and-failed translation: the warning's own fact.
        expect(
          wrapper.vm.storableMetadata({ metadata: {}, translationMode: 'post-stream', translationFailed: true })
            .translation_status
        ).toBe('failed');
        // No translation asked for, none delivered: the key stays ABSENT —
        // it must never claim a translation that never happened.
        expect(wrapper.vm.storableMetadata({ metadata: {} }).translation_status).toBeUndefined();
        expect(
          wrapper.vm.storableMetadata({ metadata: {}, translationMode: 'none' }).translation_status
        ).toBeUndefined();
        wrapper.unmount();
      });

      it('persistence folds the answer-side status under its lane-explicit key', () => {
        const wrapper = createChatBotWrapper({});
        // The agentic lane's done-frame status saves under the backend's
        // persisted key (the answer-side V05 fact, presence-keyed).
        expect(
          wrapper.vm.storableMetadata({ metadata: { is_grounded: true }, answerTranslationStatus: 'translated' })
            .answer_translation_status
        ).toBe('translated');
        // A legacy turn carries the query-side fact on the metadata frame
        // itself and gains no answer-side key: the two lanes never share a
        // doc.
        const legacy = wrapper.vm.storableMetadata({ metadata: { query_translation_status: 'translated' } });
        expect(legacy.query_translation_status).toBe('translated');
        expect(legacy.answer_translation_status).toBeUndefined();
        wrapper.unmount();
      });

      it('unverified with served sources: the neutral note and NEVER the ungrounded warning', async () => {
        const wrapper = await mountSettledAnswer();
        // The agent metadata assembly: is_grounded is DERIVED false for
        // unverified — the exact case that must not read as ungrounded.
        // The generic caption is the verification-failed-after-evidence
        // note, so this shape carries served sources (#2363): the judge
        // could not complete over them.
        await mountAnswerWithMetadata(wrapper, { grounding_status: 'unverified', is_grounded: false }, [servedRow]);
        const warning = wrapper.find('[data-testid="answer-warning"]');
        expect(warning.exists()).toBe(false);
        const note = wrapper.find('[data-testid="answer-verification-note"]');
        expect(note.exists()).toBe(true);
        expect(note.text()).toContain(enAgent.verificationUnavailable);
        wrapper.unmount();
      });

      it('unverified + insufficient_evidence.required: the dedicated no-evidence caption (#2363)', async () => {
        const wrapper = await mountSettledAnswer();
        // The mechanical insufficiency pair: nothing was drafted from
        // evidence (the drafted text was replaced by the standard
        // message), so the generic "verification could not be completed"
        // note would read as a failure of a verification that never
        // applied. The dedicated caption renders instead — never the
        // generic one, never the ungrounded warning.
        await mountAnswerWithMetadata(
          wrapper,
          {
            grounding_status: 'unverified',
            is_grounded: false,
            insufficient_evidence: { required: true, reasons: ['no_successful_retrieval'] }
          },
          [servedRow]
        );
        expect(wrapper.find('[data-testid="answer-warning"]').exists()).toBe(false);
        expect(wrapper.find('[data-testid="answer-verification-note"]').exists()).toBe(false);
        const note = wrapper.find('[data-testid="answer-insufficiency-note"]');
        expect(note.exists()).toBe(true);
        expect(note.text()).toContain(enAgent.verificationNotApplicable);
        wrapper.unmount();
      });

      it('unverified with nothing served and no insufficiency: the dedicated caption (the social turn, review-round-1 rule)', async () => {
        const wrapper = await mountSettledAnswer();
        // Deliberate update (global review round 1): the zero-dispatch
        // carve-out's display half renders the DEDICATED caption, not
        // silence — a factual draft answered from the model's own
        // knowledge (the search mandate ignored) is unverified with
        // nothing served too, and silence would make the hallucination
        // visually indistinguishable from a greeting. The caption is the
        // honest "nothing here was verified against evidence" marker on
        // both; the acceptance line allows it on the greeting ("no
        // caption (or the dedicated one)").
        await mountAnswerWithMetadata(wrapper, {
          grounding_status: 'unverified',
          is_grounded: false,
          insufficient_evidence: { required: false, reasons: [] }
        });
        expect(wrapper.find('[data-testid="answer-warning"]').exists()).toBe(false);
        expect(wrapper.find('[data-testid="answer-verification-note"]').exists()).toBe(false);
        const note = wrapper.find('[data-testid="answer-insufficiency-note"]');
        expect(note.exists()).toBe(true);
        expect(note.text()).toContain(enAgent.verificationNotApplicable);
        wrapper.unmount();
      });

      it('unverified with an absent decision key and nothing served: the dedicated caption (an older producer)', async () => {
        const wrapper = await mountSettledAnswer();
        // The verdict-less / mixed-version shape (global review round 1):
        // a metadata without insufficient_evidence and without sources
        // takes the dedicated caption too — absence of the decision reads
        // as nothing-served, never as silence.
        await mountAnswerWithMetadata(wrapper, { grounding_status: 'unverified', is_grounded: false });
        expect(wrapper.find('[data-testid="answer-verification-note"]').exists()).toBe(false);
        expect(wrapper.find('[data-testid="answer-insufficiency-note"]').exists()).toBe(true);
        wrapper.unmount();
      });

      it('ungrounded: the existing warning (and neither note)', async () => {
        const wrapper = await mountSettledAnswer();
        await mountAnswerWithMetadata(wrapper, { grounding_status: 'ungrounded', is_grounded: false });
        expect(wrapper.find('[data-testid="answer-warning"]').exists()).toBe(true);
        expect(wrapper.find('[data-testid="answer-verification-note"]').exists()).toBe(false);
        expect(wrapper.find('[data-testid="answer-translation-scope"]').exists()).toBe(false);
        wrapper.unmount();
      });

      it('legacy metadata (no grounding_status): the warning renders on is_grounded false, exactly as before', async () => {
        const wrapper = await mountSettledAnswer();
        await mountAnswerWithMetadata(wrapper, { is_grounded: false, confidence_score: 0.78 });
        expect(wrapper.find('[data-testid="answer-warning"]').exists()).toBe(true);
        expect(wrapper.find('[data-testid="answer-verification-note"]').exists()).toBe(false);
        wrapper.unmount();
      });

      it('ungrounded with served rows: the sources panel collapses by default (#2366)', async () => {
        const wrapper = await mountSettledAnswer();
        // The panel reads as "the basis of this answer"; beside the
        // ungrounded chip that claim is exactly the incoherence #2366
        // fixes. The rows stay reachable (diagnostics one click away) but
        // the panel's DEFAULT state is collapsed — the chip is the
        // headline.
        await mountAnswerWithMetadata(wrapper, { grounding_status: 'ungrounded', is_grounded: false }, [servedRow]);
        const list = wrapper.find('[data-testid="answer-sources-list"]');
        expect(list.exists()).toBe(true);
        expect(list.isVisible()).toBe(false);
        expect(wrapper.find('[data-testid="answer-sources-toggle"]').attributes('aria-expanded')).toBe('false');
        wrapper.unmount();
      });

      it('grounded with served rows: the sources panel opens by default (unchanged)', async () => {
        const wrapper = await mountSettledAnswer();
        await mountAnswerWithMetadata(wrapper, { grounding_status: 'grounded', is_grounded: true }, [servedRow]);
        const list = wrapper.find('[data-testid="answer-sources-list"]');
        expect(list.exists()).toBe(true);
        expect(list.isVisible()).toBe(true);
        expect(wrapper.find('[data-testid="answer-sources-toggle"]').attributes('aria-expanded')).toBe('true');
        wrapper.unmount();
      });
    });
  });

  // -----------------------------------------------------------------------
  // The agent pause card: the paused turn's decision surface, fed through
  // the store exactly as the live agent_pause frame arrives.
  // -----------------------------------------------------------------------
  describe('the agent pause card', () => {
    const enPause = enChatbot.agentPause;
    const tCatalogue = realI18nMock().t;

    // This describe lives outside the top-level beforeEach's scope (it
    // hangs off the W9 describe, which registers none): the decision
    // mock's call counts are cleared here, per test.
    beforeEach(() => {
      jest.clearAllMocks();
    });

    const INPUT_PAUSE = {
      type: 'agent_pause',
      version: 1,
      pauseId: 'pause-1',
      kind: 'input',
      items: [
        { tool: 'book_slot', label: 'Tue 10:00 — Room alpha', argument_summary: 'slot=2026-12-01T10:00; room=alpha' }
      ],
      options: ['10:00', '11:00'],
      mintedAt: 1700000000.5,
      lifetimeS: 3600
    };
    const APPROVAL_PAUSE = {
      ...INPUT_PAUSE,
      kind: 'approval',
      options: []
    };

    // Mount + feed the frame through the store, exactly as the live SSE
    // intake commits it; the done frame's queryId rides the message (the
    // id the decision URL builds from).
    async function mountWithPause(pause = INPUT_PAUSE, { queryId = 'q-turn-1' } = {}) {
      const wrapper = createChatBotWrapper({}, { t: tCatalogue });
      wrapper.vm.$store.commit('conversation/appendBotMessage', {
        sender: 'bot',
        content: '',
        timestamp: '2026-11-22T00:00:00.000Z',
        isSaved: false,
        metadata: {},
        isStreaming: true,
        translationFailed: false
      });
      wrapper.vm.$store.commit('conversation/agentPauseFrame', pause);
      // Production-shape: `done` ALWAYS carries the minted id
      // (query-routes' single doneFrame write) — a done without one is a
      // window production never builds. The live swallow window is the
      // stream still OPEN (isStreaming true, no id yet); `queryId: null`
      // models exactly that by skipping the finalize pair, and the armed
      // state arrives through onDone's exact two commits.
      if (queryId) {
        wrapper.vm.$store.commit('conversation/finishStream', queryId);
        wrapper.vm.$store.commit('conversation/setLastBotProperty', ['queryId', queryId]);
      }
      await wrapper.vm.$nextTick();
      return wrapper;
    }

    it('renders the card with the items’ LABELS as the primary text (the summary is secondary, never the label)', async () => {
      // Production mutation flipped red (the label-only gate): rendering
      // item.argument_summary in the label span makes the card announce
      // the raw bounded summary as the choice's name — labels only.
      const wrapper = await mountWithPause();
      const cards = wrapper.findAll('[data-testid="answer-card"]');
      const card = cards.at(cards.length - 1);
      expect(card.find('[data-testid="agent-pause-card"]').exists()).toBe(true);
      const item = card.find('[data-testid="agent-pause-item-0"]');
      expect(item.exists()).toBe(true);
      expect(item.find('.agent-pause__item-label').text()).toBe(INPUT_PAUSE.items[0].label);
      expect(item.find('.agent-pause__item-label').text()).not.toContain(INPUT_PAUSE.items[0].argument_summary);
      const summary = item.find('.agent-pause__item-summary');
      expect(summary.exists()).toBe(true);
      expect(summary.text()).toBe(INPUT_PAUSE.items[0].argument_summary);
      wrapper.unmount();
    });

    it('an input-kind pause renders one button per option; a click posts chosen_option through the store', async () => {
      const wrapper = await mountWithPause();
      const option0 = wrapper.find('[data-testid="agent-pause-option-0"]');
      const option1 = wrapper.find('[data-testid="agent-pause-option-1"]');
      expect(option0.exists()).toBe(true);
      expect(option1.exists()).toBe(true);
      expect(option0.text()).toBe(INPUT_PAUSE.options[0]);
      // An approval-kind card never shows on an input pause (and vice versa).
      expect(wrapper.find('[data-testid="agent-pause-approve"]').exists()).toBe(false);

      await option1.trigger('click');
      expect(mockSubmitDecisionStream).toHaveBeenCalledTimes(1);
      const [queryId, pauseId, decision, callbacks] = mockSubmitDecisionStream.mock.calls.at(-1);
      expect(queryId).toBe('q-turn-1');
      expect(pauseId).toBe('pause-1');
      expect(decision).toEqual({ call_index: 0, chosen_option: INPUT_PAUSE.options[1] });
      expect(typeof callbacks.onAccepted).toBe('function'); // the acceptance hook is the contract — not just any object
      wrapper.unmount();
    });

    it('an approval-kind pause renders approve/decline; approve posts approve true', async () => {
      // Production mutation flipped red: a decision body without the
      // approve flag (or the wrong call_index) is refused by the endpoint's
      // shape — the card must post exactly { call_index: 0, approve }.
      const wrapper = await mountWithPause(APPROVAL_PAUSE);
      expect(wrapper.find('[data-testid="agent-pause-approve"]').exists()).toBe(true);
      expect(wrapper.find('[data-testid="agent-pause-decline"]').exists()).toBe(true);
      expect(wrapper.find('[data-testid="agent-pause-option-0"]').exists()).toBe(false);

      await wrapper.find('[data-testid="agent-pause-approve"]').trigger('click');
      expect(mockSubmitDecisionStream).toHaveBeenCalledTimes(1);
      expect(mockSubmitDecisionStream.mock.calls.at(-1).slice(0, 3)).toEqual([
        'q-turn-1',
        'pause-1',
        { call_index: 0, approve: true }
      ]);
      wrapper.unmount();
    });

    it('the decision actions render the design-system button, not a native bypass (#2825)', async () => {
      // Production mutation flipped red: hand-styled native <button>s
      // outside the design system drift from every theme change — the
      // pause actions must render DsButton, carrying the variant that
      // says which decision is the affirmative one. The stub the file
      // mounts under renders no DsButton classes, so the guard asserts
      // the PROPS the primitive was given (the stub's own vocabulary).
      const wrapper = await mountWithPause(APPROVAL_PAUSE);
      const card = wrapper.findAll('[data-testid="answer-card"]').at(-1);
      const pauseCard = card.find('[data-testid="agent-pause-card"]');
      const actions = pauseCard.findAllComponents(DsButton);
      expect(actions.length).toBe(2);
      const variantByHandle = {};
      actions.forEach((button) => {
        variantByHandle[button.attributes('data-testid')] = button.props('variant');
      });
      expect(variantByHandle['agent-pause-approve']).toBe('primary');
      expect(variantByHandle['agent-pause-decline']).toBe('secondary');
      wrapper.unmount();

      // An input pause renders one DsButton per option, secondary —
      // never the affirmative variant.
      const inputWrapper = await mountWithPause(INPUT_PAUSE);
      const inputCard = inputWrapper.findAll('[data-testid="answer-card"]').at(-1);
      const inputActions = inputCard.find('[data-testid="agent-pause-card"]').findAllComponents(DsButton);
      expect(inputActions.length).toBe(INPUT_PAUSE.options.length);
      inputActions.forEach((button) => {
        expect(button.props('variant')).toBe('secondary');
      });
      inputWrapper.unmount();
    });

    it('decline posts approve false (its own mount — the first decision unmounts the card)', async () => {
      const wrapper = await mountWithPause(APPROVAL_PAUSE);
      await wrapper.find('[data-testid="agent-pause-decline"]').trigger('click');
      expect(mockSubmitDecisionStream).toHaveBeenCalledTimes(1);
      expect(mockSubmitDecisionStream.mock.calls.at(-1).slice(0, 3)).toEqual([
        'q-turn-1',
        'pause-1',
        { call_index: 0, approve: false }
      ]);
      wrapper.unmount();
    });

    it('no decision POST for a frame without a pauseId (the handler’s malformed-frame defense)', async () => {
      // The binding disables on the same shape; this pin drives the handler
      // DIRECTLY because the disabled UI can no longer reach it — a frame
      // whose upstream carried no pause id stores pauseId: null, and only a
      // programmatic call can present that shape to decidePause.
      const wrapper = await mountWithPause(INPUT_PAUSE);
      const last = wrapper.vm.$store.state.conversation.conversations.open.messages.at(-1);
      last.agentPause.pauseId = null;
      wrapper.vm.decidePause(last, { chosen_option: INPUT_PAUSE.options[0] });
      expect(mockSubmitDecisionStream).not.toHaveBeenCalled();
      wrapper.unmount();
    });

    it('a settled turn whose done carried no queryId renders the controls DISABLED and posts nothing (the malformed-done defense)', async () => {
      // The twin of the streaming window: the stream CLOSED (the mobile
      // terminal writes isStreaming=false and a null queryId in one batch)
      // but the done frame named no turn — a responsive-looking control
      // whose decision would be swallowed by the store action's silent
      // return. The mobile card closes this shape in its binding and
      // handler; the web pair must too (parity — the backend's single
      // done-write carries the id today, the defense costs one term).
      const wrapper = await mountWithPause(INPUT_PAUSE);
      const last = wrapper.vm.$store.state.conversation.conversations.open.messages.at(-1);
      last.queryId = undefined;
      await wrapper.vm.$nextTick();
      expect(wrapper.find('[data-testid="agent-pause-option-0"]').attributes('disabled')).toBeDefined();
      wrapper.vm.decidePause(last, { chosen_option: INPUT_PAUSE.options[0] });
      expect(mockSubmitDecisionStream).not.toHaveBeenCalled();
      wrapper.unmount();
    });

    it('the decision buttons are DISABLED while the turn streams (the swallow window)', async () => {
      // The venue proof's live finding: the card renders on the pause frame
      // while the stream is still open, and a click in that window hit
      // decidePause's silent early-return — the user's decision swallowed
      // with no POST, no error, no retry. The window's signal is the
      // message's streaming flag, not the query id: a CHAINED pause
      // re-pauses with the PREVIOUS turn's id already on the message, and a
      // queryId guard ALONE would arm the buttons on a stale id (the endpoint
      // 404s PAUSE_NOT_FOUND, the retry only works after the resumed done).
      // Streaming-open = disabled; a human sees a grey control, Playwright's
      // actionability waits it out.
      const wrapper = await mountWithPause(INPUT_PAUSE, { queryId: null });
      expect(wrapper.find('[data-testid="agent-pause-option-0"]').attributes('disabled')).toBeDefined();
      expect(wrapper.find('[data-testid="agent-pause-option-1"]').attributes('disabled')).toBeDefined();
      wrapper.unmount();

      const approval = await mountWithPause(APPROVAL_PAUSE, { queryId: null });
      expect(approval.find('[data-testid="agent-pause-approve"]').attributes('disabled')).toBeDefined();
      expect(approval.find('[data-testid="agent-pause-decline"]').attributes('disabled')).toBeDefined();
      approval.unmount();
    });

    it('a chained pause stays DISABLED on the stale id and arms on the resumed done', async () => {
      // The chain: the first pause decided → the resumed stream re-pauses →
      // the message still carries the FIRST turn's queryId — armed-on-id
      // would invite the 404. The buttons arm only when the RESUMED turn's
      // done lands (its own id replaces the stale one through onDone's pair).
      const wrapper = await mountWithPause(APPROVAL_PAUSE);
      const store = wrapper.vm.$store;
      // the first decision accepted: the card clears, the resumed stream opens
      store.commit('conversation/beginAgentResume', 'pause-1');
      // the core pauses again on the resumed run — a new pause frame lands
      store.commit('conversation/agentPauseFrame', {
        ...APPROVAL_PAUSE,
        pauseId: 'pause-2'
      });
      await wrapper.vm.$nextTick();
      expect(wrapper.find('[data-testid="agent-pause-approve"]').attributes('disabled')).toBeDefined();
      // the resumed done lands: the id pair arrives, the buttons arm
      store.commit('conversation/finishStream', 'q-turn-2');
      store.commit('conversation/setLastBotProperty', ['queryId', 'q-turn-2']);
      await wrapper.vm.$nextTick();
      expect(wrapper.find('[data-testid="agent-pause-approve"]').attributes('disabled')).toBeUndefined();
      await wrapper.find('[data-testid="agent-pause-approve"]').trigger('click');
      expect(mockSubmitDecisionStream).toHaveBeenCalledTimes(1);
      expect(mockSubmitDecisionStream.mock.calls.at(-1)[0]).toBe('q-turn-2');
      wrapper.unmount();
    });

    it('the decision buttons ARM when the stream closes (the done frame settles the turn)', async () => {
      const wrapper = await mountWithPause(INPUT_PAUSE, { queryId: null });
      expect(wrapper.find('[data-testid="agent-pause-option-0"]').attributes('disabled')).toBeDefined();
      wrapper.vm.$store.commit('conversation/finishStream', 'q-turn-1');
      wrapper.vm.$store.commit('conversation/setLastBotProperty', ['queryId', 'q-turn-1']);
      await wrapper.vm.$nextTick();
      expect(wrapper.find('[data-testid="agent-pause-option-0"]').attributes('disabled')).toBeUndefined();
      await wrapper.find('[data-testid="agent-pause-option-0"]').trigger('click');
      expect(mockSubmitDecisionStream).toHaveBeenCalledTimes(1);
      expect(mockSubmitDecisionStream.mock.calls.at(-1)[0]).toBe('q-turn-1');
      wrapper.unmount();
    });

    it('the card survives the done frame (a paused turn finished streaming — the decision is still pending)', async () => {
      // Production mutation flipped red: gating the card on msg.isStreaming
      // dismisses the surface the moment the paused stream's done frame
      // lands — the user could never decide.
      const wrapper = await mountWithPause();
      const last = wrapper.vm.$store.state.conversation.conversations.open.messages.at(-1);
      expect(last.isStreaming).toBe(false);
      expect(wrapper.find('[data-testid="agent-pause-card"]').exists()).toBe(true);
      wrapper.unmount();
    });

    it('the decision clears the card on the SERVER’s acceptance; the tap alone moves nothing', async () => {
      // Production mutation flipped red: a card that survives its own
      // decision invites a second POST (the endpoint 409s — the client
      // must not ask twice). The flip side (r1): the reset rides the
      // endpoint's 200, not the tap — a refused decision (409/410,
      // transient) leaves the surface up for a retry while the pause is
      // still live server-side.
      const wrapper = await mountWithPause();
      // While pending, the pause turn's own bubble yields to the card (the
      // welcome card ahead of it is untouched).
      const cards = wrapper.findAll('[data-testid="answer-card"]');
      expect(
        cards
          .at(cards.length - 1)
          .find('[data-testid="message-bubble-bot"]')
          .exists()
      ).toBe(false);
      await wrapper.find('[data-testid="agent-pause-option-0"]').trigger('click');
      await wrapper.vm.$nextTick();
      // The tap alone moved nothing: the card is still up.
      expect(wrapper.find('[data-testid="agent-pause-card"]').exists()).toBe(true);
      // The acceptance (the POST returned 200 — the resumed stream's start)
      // is what clears it.
      mockSubmitDecisionStream.mock.calls.at(-1)[3].onAccepted();
      await wrapper.vm.$nextTick();
      expect(wrapper.find('[data-testid="agent-pause-card"]').exists()).toBe(false);
      wrapper.unmount();
    });

    it('uses the catalogue wording for the decision affordances', async () => {
      const wrapper = await mountWithPause(APPROVAL_PAUSE);
      expect(wrapper.find('[data-testid="agent-pause-approve"]').text()).toBe(enPause.approve);
      expect(wrapper.find('[data-testid="agent-pause-decline"]').text()).toBe(enPause.decline);
      expect(wrapper.find('[data-testid="agent-pause-card"]').text()).toContain(enPause.title);
      wrapper.unmount();
    });

    it('the decision buttons disable while a decision is in flight — the double-tap loser never POSTs', async () => {
      // Production bug flipped red: two taps fired two POSTs; the 409 loser
      // marked the winner's resumed stream errored. The disabled binding on
      // the in-flight store flag is the primary half of that fix.
      const wrapper = await mountWithPause(INPUT_PAUSE);
      await wrapper.find('[data-testid="agent-pause-option-0"]').trigger('click');
      await wrapper.vm.$nextTick();

      // The dispatch set the flag synchronously; no response has arrived.
      expect(wrapper.vm.$store.state.conversation.agentPauseDeciding).toBe(true);
      expect(wrapper.find('[data-testid="agent-pause-option-0"]').attributes('disabled')).toBeDefined();
      // The card itself stays up until the server answers.
      expect(wrapper.find('[data-testid="agent-pause-card"]').exists()).toBe(true);
      wrapper.unmount();
    });

    it('a decision refusal renders the backend’s reason on the card — never the question Retry', async () => {
      const wrapper = await mountWithPause();
      await wrapper.find('[data-testid="agent-pause-option-0"]').trigger('click');
      const callbacks = mockSubmitDecisionStream.mock.calls.at(-1)[3];
      callbacks.onError(
        Object.assign(new Error('the pause expired — its minted lifetime was 3600 seconds'), {
          status: 410,
          code: 'PAUSE_EXPIRED'
        })
      );
      await wrapper.vm.$nextTick();

      const refusal = wrapper.find('[data-testid="agent-pause-refusal"]');
      expect(refusal.exists()).toBe(true);
      expect(refusal.text()).toBe('the pause expired — its minted lifetime was 3600 seconds');
      // The card stays (the retry IS the card); the question-level Retry
      // affordance (armed by isError) never renders for a decision refusal.
      expect(wrapper.find('[data-testid="agent-pause-card"]').exists()).toBe(true);
      expect(wrapper.find('[data-testid="answer-retry"]').exists()).toBe(false);
      wrapper.unmount();
    });

    it('a send during an in-flight decision is refused honestly — no turn committed', async () => {
      // Production bug flipped red: the send raced the decision POST's
      // acceptance — the resume reset wiped the new turn's placeholder and
      // the two answers interleaved into one bubble. The guard refuses
      // before any commit, naming the in-flight decision.
      const wrapper = await mountWithPause(INPUT_PAUSE);
      await wrapper.find('[data-testid="agent-pause-option-0"]').trigger('click');
      const entry = wrapper.vm.$store.state.conversation.conversations.open;
      const before = entry.messages.length;

      await wrapper.vm.sendMessageFromText('a question sent mid-decision');

      expect(entry.messages.length).toBe(before);
      expect(mockNotificationError).toHaveBeenCalled();
      // The decision POST itself was not disturbed (still in flight).
      expect(wrapper.vm.$store.state.conversation.agentPauseDeciding).toBe(true);
      wrapper.unmount();
    });
  });
});

// #2379 — the right drawer's resize close is the CROSSING, not the width.
// The mount-time default (#2233) settles the first view; the coalesced
// resize handler once re-applied `closedForViewport` on EVERY resize
// event, so a drawer the user deliberately opened snapped shut when a
// soft keyboard, an orientation change or a zoom step fired resize at an
// unchanged narrow width. The handler now forces the close only on the
// WIDE→NARROW crossing; the narrow band keeps the user's own choice.
describe('ChatBotComponent handleResize — the right drawer close is the crossing (#2379)', () => {
  let originalRaf;
  let originalCancelRaf;
  let originalInnerWidth;

  beforeEach(() => {
    jest.clearAllMocks();
    localStorage.clear();
    originalRaf = window.requestAnimationFrame;
    originalCancelRaf = window.cancelAnimationFrame;
    originalInnerWidth = window.innerWidth;
    installFrameStub();
  });

  afterEach(() => {
    restoreFrameStub(originalRaf, originalCancelRaf);
    window.innerWidth = originalInnerWidth;
  });

  it('collapses the open right panel when the viewport crosses into the narrow range', async () => {
    window.innerWidth = 1600;
    const wrapper = createChatBotWrapper();
    await flushPromises();
    // In flow the stored choice stands: the panel starts open.
    expect(wrapper.vm.rightSidebarCollapsed).toBe(false);

    window.innerWidth = 1399;
    wrapper.vm.handleResize();
    runFrames();

    expect(wrapper.vm.rightSidebarCollapsed).toBe(true);
    wrapper.unmount();
  });

  // The wiring the handler depends on: the component registers a
  // 'resize' listener with ITS OWN handler, so a viewport change
  // reaches the drawer. Asserted through a spy on the registration
  // rather than a dispatched event: this file mounts the component
  // hundreds of times without unmounting it, so a real dispatch would
  // reach every stale listener of the earlier tests and couple this
  // suite to their teardown.
  it('registers the resize handler on the window', async () => {
    const addEventListener = jest.spyOn(window, 'addEventListener');
    window.innerWidth = 1600;
    const wrapper = createChatBotWrapper();
    await flushPromises();

    // Read the calls and restore the spy BEFORE asserting, so a failing
    // assertion cannot leak the spy into the rest of the file.
    const registered = addEventListener.mock.calls.some(
      ([type, handler]) => type === 'resize' && handler === wrapper.vm.handleResize
    );
    addEventListener.mockRestore();

    expect(registered).toBe(true);
    wrapper.unmount();
  });

  it('keeps a right drawer the user opened when a resize stays inside the narrow range', async () => {
    window.innerWidth = 900;
    const wrapper = createChatBotWrapper();
    await flushPromises();
    // The first view at a narrow width mounts the drawer closed (#2233);
    // the user then opens it through the handle.
    expect(wrapper.vm.rightSidebarCollapsed).toBe(true);
    wrapper.vm.onRightCollapsedChange(false);
    expect(wrapper.vm.rightSidebarCollapsed).toBe(false);

    // The soft keyboard / orientation change / zoom step: resize at an
    // unchanged narrow width.
    wrapper.vm.handleResize();
    runFrames();

    expect(wrapper.vm.rightSidebarCollapsed).toBe(false);
    wrapper.unmount();
  });

  it('does not re-open the right drawer on the narrow→wide crossing (the one-directional rule stands)', async () => {
    window.innerWidth = 900;
    const wrapper = createChatBotWrapper();
    await flushPromises();
    expect(wrapper.vm.rightSidebarCollapsed).toBe(true);

    // A resize that stays narrow, then one that widens past the
    // breakpoint: neither may force the drawer's state.
    wrapper.vm.handleResize();
    runFrames();
    window.innerWidth = 1600;
    wrapper.vm.handleResize();
    runFrames();

    expect(wrapper.vm.rightSidebarCollapsed).toBe(true);
    wrapper.unmount();
  });
});

// The right panel's persisted state belongs to the FIRST render. It was
// restored in `mounted` instead: the panel painted at its expanded
// default, a sibling's mounted hook forced a style recalculation, and the
// restore flipped the class in a queued render — so on every reload the
// panel's own width transition ran default → stored (320 → 24 px for a
// user who had collapsed it, 320 → the stored width for one who had
// resized it). The state is read in `data()` now. A first paint uses the
// props the panel's child is CREATED with, so that is what is read here;
// `wrapper.vm` after the mount cannot tell the two apart. A paint that is
// right and then undone is the same flash, so the probe also reports any
// later render that changed the props.
describe('ChatBotComponent — the right panel is created with its persisted state', () => {
  let originalInnerWidth;

  // The props the right panel's child was created with, and how many
  // renders after that changed them — over one mount. The promises are
  // flushed first: a state assigned in `mounted` queues a render there.
  async function firstRenderedProps() {
    const createdWith = [];
    let changesAfterCreation = 0;
    const RightSideBarProbe = {
      props: ['collapsed', 'width'],
      template: '<div />',
      created() {
        createdWith.push({ collapsed: this.collapsed, width: this.width });
      },
      updated() {
        if (this.collapsed !== createdWith[0].collapsed || this.width !== createdWith[0].width) {
          changesAfterCreation += 1;
        }
      }
    };
    const wrapper = createChatBotWrapper({}, { extraStubs: { RightSideBarComponent: RightSideBarProbe } });
    await flushPromises();
    wrapper.unmount();
    expect(createdWith).toHaveLength(1);
    return { atCreation: createdWith[0], changesAfterCreation };
  }

  beforeEach(() => {
    jest.clearAllMocks();
    localStorage.clear();
    originalInnerWidth = window.innerWidth;
  });

  afterEach(() => {
    window.innerWidth = originalInnerWidth;
    localStorage.clear();
  });

  it('a panel the user collapsed is collapsed on the first render', async () => {
    window.innerWidth = 1600;
    localStorage.setItem('sidebarOpenRight', 'false');

    const { atCreation } = await firstRenderedProps();

    expect(atCreation).toMatchObject({ collapsed: true });
  });

  it('the width the user chose is the width of the first render', async () => {
    window.innerWidth = 1600;
    localStorage.setItem('sidebarOpenRight', 'true');
    localStorage.setItem('sidebarWidthRight', '400');

    const { atCreation } = await firstRenderedProps();

    expect(atCreation).toEqual({ collapsed: false, width: 400 });
  });

  it('below the in-flow breakpoint the first render is the closed drawer, whatever is stored', async () => {
    window.innerWidth = 900;
    localStorage.setItem('sidebarOpenRight', 'true');

    const { atCreation } = await firstRenderedProps();

    expect(atCreation).toMatchObject({ collapsed: true });
  });

  it('with nothing stored the first render is the expanded panel at its default width', async () => {
    window.innerWidth = 1600;

    const { atCreation } = await firstRenderedProps();

    expect(atCreation).toEqual({ collapsed: false, width: SIDEBAR_DEFAULTS.right });
  });

  it('no render after the first one changes the panel, so no transition runs on it', async () => {
    window.innerWidth = 1600;
    localStorage.setItem('sidebarOpenRight', 'false');

    const { changesAfterCreation } = await firstRenderedProps();

    expect(changesAfterCreation).toBe(0);
  });
});
