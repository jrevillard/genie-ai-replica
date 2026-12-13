'use strict';

require('../setup-env');

jest.mock('dotenv', () => ({ config: jest.fn() }));

jest.mock(
  '../../shared-lib',
  () => ({
    logger: {
      info: jest.fn(),
      error: jest.fn(),
      warn: jest.fn(),
      debug: jest.fn()
    },
    dbService: { getConnection: jest.fn() }
  }),
  { virtual: true }
);

jest.mock('arangojs', () => ({
  aql: (strings, ...values) => ({ _aql: true, strings, values })
}));

jest.mock('../../src/domain/errors', () => ({
  NotFoundError: class NotFoundError extends Error {
    constructor(msg) {
      super(msg);
      this.name = 'NotFoundError';
    }
  },
  ForbiddenError: class ForbiddenError extends Error {
    constructor(msg) {
      super(msg);
      this.name = 'ForbiddenError';
    }
  },
  ValidationError: class ValidationError extends Error {
    constructor(msg) {
      super(msg);
      this.name = 'ValidationError';
      this.statusCode = 400;
    }
  }
}));

function createMockCollection() {
  return {
    // Like arangojs: metadata only, plus `new` when asked for it.
    save: jest
      .fn()
      .mockImplementation(async (doc, opts) =>
        opts && opts.returnNew ? { _key: 'doc-1', new: { ...doc, _key: 'doc-1' } } : { _key: 'doc-1' }
      ),
    update: jest.fn().mockImplementation(async (_id, data, opts) => {
      if (opts && opts.returnNew) {
        return { new: { _key: _id, ...data } };
      }
      return { _key: _id, ...data };
    }),
    document: jest.fn().mockResolvedValue({
      _key: 'conv-1',
      _id: 'conversations/conv-1',
      title: 'Test Conversation'
    }),
    remove: jest.fn().mockResolvedValue({ _key: 'doc-1' }),
    ensureIndex: jest.fn()
  };
}

function createMockCursor(results) {
  return {
    next: jest.fn().mockResolvedValue(results.length > 0 ? results[0] : null),
    all: jest.fn().mockResolvedValue(results)
  };
}

let chatHistoryService;
let connector;
let mockDb;
let mockConversations;
let mockMessages;
let mockUserConversations;
let mockQueryMessages;
let mockFolders;
let mockUserFolders;
let mockFolderConversations;
let mockConversationCategories;

beforeEach(() => {
  jest.clearAllMocks();

  // Reset singleton
  const ChatHistoryService = require('../../src/host/chat/history/chat-history-service');
  if (ChatHistoryService.instance) {
    delete ChatHistoryService.instance;
  }

  mockConversations = createMockCollection();
  mockMessages = createMockCollection();
  mockUserConversations = createMockCollection();
  mockQueryMessages = createMockCollection();
  mockFolders = createMockCollection();
  mockUserFolders = createMockCollection();
  mockFolderConversations = createMockCollection();
  mockConversationCategories = createMockCollection();

  mockDb = {
    collection: jest.fn().mockImplementation((name) => {
      const map = {
        conversations: mockConversations,
        messages: mockMessages,
        userConversations: mockUserConversations,
        queryMessages: mockQueryMessages,
        folders: mockFolders,
        userFolders: mockUserFolders,
        folderConversations: mockFolderConversations,
        conversationCategories: mockConversationCategories
      };
      return map[name] || createMockCollection();
    }),
    query: jest.fn(),
    beginTransaction: jest.fn().mockResolvedValue({
      step: jest.fn().mockImplementation(async (fn) => fn()),
      commit: jest.fn().mockResolvedValue(undefined),
      abort: jest.fn().mockResolvedValue(undefined)
    })
  };

  const { dbService } = require('../../shared-lib');
  dbService.getConnection.mockResolvedValue(mockDb);

  jest.isolateModules(() => {
    chatHistoryService = require('../../src/host/chat/history/chat-history-service');
    // The port connector the host injects in production: the real adapter over
    // the fake handle, so the service's persistence runs the shipped code.
    const { createChatHistory } = require('../../src/adapters/arangodb/chat-history');
    connector = createChatHistory({ getDb: () => mockDb });
    chatHistoryService.setConnector(connector);
    chatHistoryService.setHelpers({
      documentKey: require('../../src/adapters/arangodb/document-key').documentKey
    });
  });
  chatHistoryService.initialized = false;
});

describe('ChatHistoryService', () => {
  afterEach(() => jest.restoreAllMocks());
  beforeEach(async () => {
    await chatHistoryService.init();
  });

  describe('init', () => {
    it('adopts the injected connector', async () => {
      expect(chatHistoryService.initialized).toBe(true);
    });

    it('refuses to initialize without a connector', async () => {
      chatHistoryService.conversationStore = null;
      chatHistoryService.initialized = false;
      await expect(chatHistoryService.init()).rejects.toThrow('chat-history connector is not set');
    });
  });

  describe('createConversation', () => {
    it('should throw when userId is missing', async () => {
      await expect(chatHistoryService.createConversation({})).rejects.toThrow('User ID is required');
    });

    it('should create conversation and user edge', async () => {
      mockDb.query.mockResolvedValue(createMockCursor([]));
      const result = await chatHistoryService.createConversation({
        userId: 'user-1',
        userKey: 'user-1',
        title: 'New Chat'
      });
      expect(mockConversations.save).toHaveBeenCalledWith(expect.objectContaining({ title: 'New Chat' }), {
        returnNew: true
      });
      expect(result).toBeDefined();
    });

    it('should resolve category name when categoryId is provided', async () => {
      mockDb.query.mockResolvedValueOnce(createMockCursor(['Taxes'])).mockResolvedValue(createMockCursor([]));
      const result = await chatHistoryService.createConversation({
        userId: 'user-1',
        userKey: 'user-1',
        categoryId: 'cat-1'
      });
      // The resolved name reaches the document and the edge is written.
      expect(mockConversations.save.mock.calls[0][0]).toMatchObject({ category: 'Taxes' });
      expect(mockConversationCategories.save).toHaveBeenCalledWith(
        expect.objectContaining({ _to: 'serviceCategories/cat-1' })
      );
      expect(result).toBeDefined();
    });
  });

  describe('connector wiring', () => {
    it.each([
      'appendMessage',
      'findMessagesForQuery',
      'findQuery',
      'findConversation',
      'findMessage',
      'appendQueryToConversation'
    ])('refuses a connector without %s', (missing) => {
      const broken = { ...connector, [missing]: undefined };
      expect(() => chatHistoryService.setConnector(broken)).toThrow(
        new RegExp(`chat-history does not implement the port \\(${missing}\\)`)
      );
    });
  });

  describe('getConversation', () => {
    it('should return the store detail for the conversation', async () => {
      jest.spyOn(connector, 'hasConversationAccess').mockResolvedValue(true);
      mockConversations.document.mockResolvedValue({ _key: 'conv-1', title: 't' });
      mockDb.query.mockResolvedValue(createMockCursor([]));
      const result = await chatHistoryService.getConversation('conversations/conv-1', 'caller-1');
      // The document id is normalized to its key before reaching the store.
      expect(mockConversations.document).toHaveBeenCalledWith('conv-1');
      expect(result).toMatchObject({ _key: 'conv-1', title: 't', messages: [], files: [] });
    });

    it('should answer 404 to a caller with no edge on the conversation', async () => {
      jest.spyOn(connector, 'hasConversationAccess').mockResolvedValue(false);
      mockDb.query.mockResolvedValue(createMockCursor([]));

      await expect(chatHistoryService.getConversation('conv-1', 'stranger')).rejects.toMatchObject({
        name: 'NotFoundError'
      });
      // Nothing of the conversation is read for a caller that cannot see it.
      expect(mockConversations.document).not.toHaveBeenCalled();
    });

    it('should propagate a store failure', async () => {
      jest.spyOn(connector, 'hasConversationAccess').mockResolvedValue(true);
      // The document read runs in parallel with the queries: a real db answers
      // both, so the fixture must too, or the un-awaited rejection crashes.
      mockDb.query.mockResolvedValue(createMockCursor([]));
      mockConversations.document.mockRejectedValue(new Error('document not found'));
      await expect(chatHistoryService.getConversation('missing', 'caller-1')).rejects.toThrow('document not found');
    });
  });

  describe('getUserConversations', () => {
    it('should return paginated user conversations', async () => {
      mockDb.query
        .mockResolvedValueOnce(createMockCursor([{ _key: 'conv-1' }]))
        .mockResolvedValueOnce(createMockCursor([1]));
      const result = await chatHistoryService.getUserConversations('user-1', {
        userKey: 'user-1',
        includeArchived: true,
        filterStarred: false,
        searchTerm: 'tax'
      });
      expect(result.conversations).toBeDefined();
      expect(result.pagination).toBeDefined();
    });

    it('rejects a missing userKey instead of silently listing nothing', async () => {
      const store = jest
        .spyOn(chatHistoryService.conversationStore, 'findUserConversations')
        .mockResolvedValue({ conversations: [], totalCount: 0 });

      await expect(chatHistoryService.getUserConversations('user-1')).rejects.toMatchObject({
        name: 'ValidationError'
      });
      expect(store).not.toHaveBeenCalled();
      store.mockRestore();
    });

    it('forwards every option to the store', async () => {
      const store = jest
        .spyOn(chatHistoryService.conversationStore, 'findUserConversations')
        .mockResolvedValue({ conversations: [], totalCount: 0 });

      await chatHistoryService.getUserConversations('user-1', {
        userKey: 'user-1',
        includeArchived: true,
        filterStarred: false,
        searchTerm: 'tax'
      });

      expect(store).toHaveBeenCalledWith('user-1', {
        limit: 20,
        offset: 0,
        includeArchived: true,
        filterStarred: false,
        searchTerm: 'tax'
      });
      store.mockRestore();
    });
  });

  describe('addMessage', () => {
    it('should add message to conversation', async () => {
      mockDb.query.mockResolvedValue(createMockCursor([{ sequence: 0 }]));
      const result = await chatHistoryService.addMessage({
        conversationId: 'conv-1',
        content: 'Hello',
        sender: 'user'
      });
      expect(mockMessages.save).toHaveBeenCalled();
      expect(result).toBeDefined();
    });

    it('builds the reference snapshots and reports a link failure without failing the message', async () => {
      mockDb.query.mockResolvedValue(createMockCursor([{ sequence: 0 }]));
      const { logger } = require('../../shared-lib');
      const store = jest
        .spyOn(chatHistoryService.conversationStore, 'linkReferenceDocuments')
        .mockResolvedValue({ stored: 1, failed: [{ fileId: 'files/bad', reason: 'boom' }] });

      await chatHistoryService.addMessage({
        conversationId: 'conversations/conv-1',
        content: 'Hello',
        sender: 'user',
        metadata: {
          source_documents: [
            { document_id: 'a' },
            { document_id: 'files/bad', document_name: 'Bad', score: 0.4 },
            { title: 'no id' }
          ]
        }
      });

      // The id-less doc is skipped; ids go to the store as the caller sent
      // them (the adapter owns the storage format).
      const batch = store.mock.calls[0][0];
      expect(batch).toMatchObject({ conversationId: 'conv-1', messageId: expect.any(String) });
      expect(batch.documents.map((document) => document.fileId)).toEqual(['a', 'files/bad']);
      expect(batch.documents[1]).toMatchObject({ documentName: 'Bad', confidenceScore: 0.4 });
      // Display fallbacks for a doc that carries none of them.
      expect(batch.documents[0]).toMatchObject({
        documentName: 'Unknown Document',
        fileName: 'Unknown File',
        url: null,
        labels: [],
        categoryLabel: ''
      });
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('files/bad: boom'));
      // The info line claims only the success that happened.
      expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('Linked 1 reference documents'));
      expect(logger.info).not.toHaveBeenCalledWith(expect.stringContaining('Linked 2 reference documents'));
    });

    it('does not fail the message when the store rejects the link', async () => {
      mockDb.query.mockResolvedValue(createMockCursor([{ sequence: 0 }]));
      const store = jest
        .spyOn(chatHistoryService.conversationStore, 'linkReferenceDocuments')
        .mockRejectedValue(new Error('stale handle'));

      const { logger } = require('../../shared-lib');
      await expect(
        chatHistoryService.addMessage({
          conversationId: 'conv-1',
          content: 'Hello',
          sender: 'user',
          metadata: { source_documents: [{ document_id: 'a' }] }
        })
      ).resolves.toBeDefined();
      expect(store).toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('stale handle'));
    });

    it('touches the stats with the normalized key and the snippet', async () => {
      mockDb.query.mockResolvedValue(createMockCursor([{ sequence: 0 }]));
      const touch = jest
        .spyOn(chatHistoryService.conversationStore, 'touchConversationStats')
        .mockResolvedValue(undefined);

      await chatHistoryService.addMessage({
        conversationId: 'conversations/conv-1',
        content: 'Hello',
        sender: 'user'
      });

      expect(touch).toHaveBeenCalledWith('conv-1', 'Hello');
      // No retry on success.
      expect(touch).toHaveBeenCalledTimes(1);
    });

    it('swallows a stats-touch rejection', async () => {
      mockDb.query.mockResolvedValue(createMockCursor([{ sequence: 0 }]));
      const { logger } = require('../../shared-lib');
      const touch = jest
        .spyOn(chatHistoryService.conversationStore, 'touchConversationStats')
        .mockRejectedValue(new Error('db hiccup'));

      await expect(
        chatHistoryService.addMessage({ conversationId: 'conv-1', content: 'Hello', sender: 'user' })
      ).resolves.toBeDefined();
      await new Promise((resolve) => setImmediate(resolve));
      expect(touch).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('db hiccup'));
    });

    it('should throw when conversationId is missing', async () => {
      await expect(chatHistoryService.addMessage({ content: 'Hello', sender: 'user' })).rejects.toThrow();
    });
  });

  describe('getConversationMessages', () => {
    it('should return paginated messages', async () => {
      jest.spyOn(connector, 'hasConversationAccess').mockResolvedValue(true);
      mockDb.query
        .mockResolvedValueOnce(createMockCursor([{ _key: 'msg-1', content: 'Hi' }]))
        .mockResolvedValueOnce(createMockCursor([1]));
      const result = await chatHistoryService.getConversationMessages('conv-1', {}, 'caller-1');
      expect(result.messages).toBeDefined();
      expect(result.pagination).toBeDefined();
    });

    it('should answer 404 to a caller with no edge on the conversation', async () => {
      jest.spyOn(connector, 'hasConversationAccess').mockResolvedValue(false);

      await expect(chatHistoryService.getConversationMessages('conv-1', {}, 'stranger')).rejects.toMatchObject({
        name: 'NotFoundError'
      });
    });
  });

  describe('markMessagesAsRead', () => {
    it('swallows a failing lastViewedAt touch', async () => {
      mockDb.query.mockResolvedValue(createMockCursor([{ _key: 'msg-1' }]));
      jest
        .spyOn(chatHistoryService.conversationStore, 'touchUserConversation')
        .mockRejectedValue(new Error('db hiccup'));
      const { logger } = require('../../shared-lib');

      await expect(chatHistoryService.markMessagesAsRead('conv-1', ['msg-1'])).resolves.toMatchObject({ count: 1 });

      // The rejection is handled by the chain's catch, not left unhandled.
      await new Promise((resolve) => setImmediate(resolve));
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('db hiccup'));
    });

    it('should mark messages as read', async () => {
      mockDb.query.mockResolvedValue(createMockCursor([{ _key: 'msg-1' }]));
      const result = await chatHistoryService.markMessagesAsRead('conv-1', ['msg-1']);
      expect(mockDb.query).toHaveBeenCalled();
      expect(result).toBeDefined();
      expect(result.count).toBe(1);
    });

    it('should mark all messages when no IDs provided', async () => {
      mockDb.query
        .mockResolvedValueOnce(createMockCursor([{ _key: 'msg-1' }]))
        .mockResolvedValueOnce(createMockCursor([{ _key: 'msg-2' }]));
      const result = await chatHistoryService.markMessagesAsRead('conv-1');
      expect(result).toBeDefined();
    });
  });

  describe('updateConversation', () => {
    it('should update conversation properties', async () => {
      mockConversations.update.mockResolvedValueOnce({
        new: { _key: 'conv-1', title: 'Updated', updated: '2026-01-01T00:00:00.000Z' }
      });
      const result = await chatHistoryService.updateConversation('conv-1', { title: 'Updated' });
      expect(mockConversations.update).toHaveBeenCalledWith(
        'conv-1',
        expect.objectContaining({ title: 'Updated' }),
        expect.any(Object)
      );
      expect(result.title).toBe('Updated');
    });

    it('ignores null fields so a partial update cannot erase stored values', async () => {
      // Regression: the Flutter OpenAPI client's generated toJson() serialises
      // every optional field, emitting null for the ones the caller never set.
      // A star toggle therefore arrived as { isStarred: true, isArchived: null,
      // title: null }. Letting those nulls through overwrote isArchived: false,
      // and the list query filters on `isArchived == false` — in AQL
      // `null == false` is false — so the conversation disappeared from the
      // user's own list and from the web app.
      mockConversations.update.mockResolvedValueOnce({
        new: { _key: 'conv-1', isStarred: true, isArchived: false }
      });

      await chatHistoryService.updateConversation('conv-1', {
        isStarred: true,
        isArchived: null,
        title: null,
        tags: [],
        categoryId: null
      });

      const patch = mockConversations.update.mock.calls[0][1];
      expect(patch.isStarred).toBe(true);
      expect(patch).not.toHaveProperty('isArchived');
      expect(patch).not.toHaveProperty('title');
    });

    it('rejects a patch with no accepted field as a typed 400 naming them', async () => {
      await expect(
        chatHistoryService.updateConversation('conv-1', { title: null, unknownField: 'x' })
      ).rejects.toMatchObject({ statusCode: 400, message: expect.stringContaining('title') });
      expect(mockConversations.update).not.toHaveBeenCalled();
    });
  });

  describe('deleteConversation', () => {
    it('should throw ForbiddenError when user lacks permission', async () => {
      mockDb.query.mockResolvedValue(createMockCursor([]));
      await expect(chatHistoryService.deleteConversation('conv-1', 'user-2', 'user-2')).rejects.toThrow();
    });

    it('should delete conversation when user has permission', async () => {
      mockDb.query
        .mockResolvedValueOnce(createMockCursor([{ _key: 'edge-1' }])) // permission check
        .mockResolvedValue(createMockCursor([])); // the graph deletion's queries
      const trx = {
        step: jest.fn().mockImplementation(async (fn) => fn()),
        commit: jest.fn().mockResolvedValue(undefined),
        abort: jest.fn().mockResolvedValue(undefined)
      };
      mockDb.beginTransaction.mockResolvedValue(trx);
      mockConversations.remove.mockResolvedValueOnce({ _key: 'conv-1' });
      const result = await chatHistoryService.deleteConversation('conv-1', 'user-1', 'user-1');
      // The deletion actually ran: the document was removed in a committed
      // transaction.
      expect(mockConversations.remove).toHaveBeenCalledWith('conv-1');
      expect(trx.commit).toHaveBeenCalled();
      expect(result).toMatchObject({ conversationId: 'conv-1', success: true });
    });

    it('should abort transaction when a step fails', async () => {
      const mockTrx = {
        step: jest.fn().mockRejectedValue(new Error('step failed')),
        commit: jest.fn().mockResolvedValue(undefined),
        abort: jest.fn().mockResolvedValue(undefined)
      };
      mockDb.beginTransaction.mockResolvedValue(mockTrx);
      mockDb.query
        .mockResolvedValueOnce(createMockCursor([{ _key: 'edge-1' }]))
        .mockResolvedValue(createMockCursor([]));
      await expect(chatHistoryService.deleteConversation('conv-1', 'user-1', 'user-1')).rejects.toThrow();
      expect(mockTrx.abort).toHaveBeenCalled();
      expect(mockTrx.commit).not.toHaveBeenCalled();
    });
  });

  describe('folder CRUD', () => {
    describe('createFolder', () => {
      it('should create folder and user edge', async () => {
        mockFolders.save.mockResolvedValueOnce({ _key: 'folder-1' });
        const result = await chatHistoryService.createFolder({
          userId: 'user-1',
          userKey: 'user-1',
          name: 'My Folder',
          parentFolderId: 'parent-1'
        });
        // The parent travels: dropping it stored a subfolder as a root one.
        expect(mockFolders.save).toHaveBeenCalledWith(expect.objectContaining({ parentFolderId: 'parent-1' }));
        expect(mockFolders.save).toHaveBeenCalledWith(expect.objectContaining({ name: 'My Folder', userId: 'user-1' }));
        expect(result).toBeDefined();
      });

      it('should throw when userId is missing', async () => {
        await expect(chatHistoryService.createFolder({ name: 'No User' })).rejects.toThrow();
      });

      it('should throw when the user key is missing, before any write', async () => {
        mockFolders.save.mockClear();
        await expect(chatHistoryService.createFolder({ userId: 'user-1', name: 'n' })).rejects.toThrow(
          'User key is required'
        );
        expect(mockFolders.save).not.toHaveBeenCalled();
      });
    });

    describe('getFolder', () => {
      it('delegates to the conversation store', async () => {
        jest.spyOn(connector, 'hasFolderAccess').mockResolvedValue(true);
        const detail = { _key: 'folder-1', name: 'Test Folder', conversations: [], owners: [], childFolders: [] };
        const store = jest.spyOn(chatHistoryService.conversationStore, 'findFolderDetail').mockResolvedValue(detail);

        const result = await chatHistoryService.getFolder('folder-1', 'caller-1');

        expect(store).toHaveBeenCalledWith('folder-1');
        expect(result).toBe(detail);
        store.mockRestore();
      });

      it('answers 404 to a caller with no edge on the folder', async () => {
        jest.spyOn(connector, 'hasFolderAccess').mockResolvedValue(false);
        const store = jest.spyOn(chatHistoryService.conversationStore, 'findFolderDetail');

        await expect(chatHistoryService.getFolder('folder-1', 'stranger')).rejects.toMatchObject({
          name: 'NotFoundError'
        });
        expect(store).not.toHaveBeenCalled();
        store.mockRestore();
      });

      it('propagates a store failure', async () => {
        jest.spyOn(connector, 'hasFolderAccess').mockResolvedValue(true);
        const store = jest
          .spyOn(chatHistoryService.conversationStore, 'findFolderDetail')
          .mockRejectedValue(new Error('document not found'));

        await expect(chatHistoryService.getFolder('missing', 'caller-1')).rejects.toThrow('document not found');
        store.mockRestore();
      });
    });

    describe('updateFolder', () => {
      it('should update folder properties', async () => {
        mockDb.query.mockResolvedValueOnce(createMockCursor([1])); // access edge
        mockFolders.update.mockResolvedValueOnce({
          new: { _key: 'folder-1', name: 'Updated Folder' }
        });
        const result = await chatHistoryService.updateFolder('folder-1', { name: 'Updated Folder' }, 'user-1');
        expect(result).toBeDefined();
      });

      it('should refuse a caller without access, without writing', async () => {
        mockDb.query.mockResolvedValueOnce(createMockCursor([])); // no access edge
        mockFolders.update.mockClear();
        await expect(chatHistoryService.updateFolder('folder-1', { name: 'Hijack' }, 'user-2')).rejects.toThrow(
          /permission/
        );
        expect(mockFolders.update).not.toHaveBeenCalled();
      });
    });

    describe('deleteFolder', () => {
      it('terminates on a folder cycle and removes each folder once', async () => {
        const store = chatHistoryService.conversationStore;
        jest.spyOn(store, 'hasFolderAccess').mockResolvedValue(true);
        jest.spyOn(store, 'findFolderConversationLinks').mockResolvedValue([]);
        // A <-> B
        const children = { A: ['B'], B: ['A'] };
        let current = 'A';
        jest.spyOn(store, 'findChildFolderKeys').mockImplementation(async () => children[current] || []);
        const graph = jest.spyOn(store, 'deleteFolderGraph').mockImplementation(async ({ folderId }) => {
          current = folderId === 'A' ? 'B' : 'A';
        });

        await expect(chatHistoryService.deleteFolder('A', 'user-1', true, 'key-9')).resolves.toMatchObject({
          success: true
        });
        // A and B, each once.
        expect(graph.mock.calls.map(([arg]) => arg.folderId)).toEqual(['B', 'A']);
      });

      it('leaves the reparent of survivors to the transaction', async () => {
        const store = chatHistoryService.conversationStore;
        jest.spyOn(store, 'hasFolderAccess').mockResolvedValue(true);
        jest.spyOn(store, 'findFolderConversationLinks').mockResolvedValue([]);
        jest.spyOn(store, 'findChildFolderKeys').mockResolvedValueOnce(['child-1']).mockResolvedValue([]);
        // The child's own graph deletion fails (a db error, not an access denial).
        const graph = jest
          .spyOn(store, 'deleteFolderGraph')
          .mockRejectedValueOnce(new Error('db error'))
          .mockResolvedValue(undefined);

        await chatHistoryService.deleteFolder('folder-1', 'user-1', true, 'key-9');

        // The transaction reparents whatever is still attached and sweeps the
        // folder's own membership edges, so the call carries only the folder.
        expect(graph).toHaveBeenLastCalledWith({ folderId: 'folder-1' });
      });

      it('should throw ForbiddenError when user lacks permission', async () => {
        mockDb.query.mockResolvedValue(createMockCursor([]));
        await expect(chatHistoryService.deleteFolder('folder-1', 'user-2', false, 'user-2')).rejects.toThrow();
      });
    });
  });

  describe('folder-conversation operations', () => {
    describe('addConversationToFolder', () => {
      it('should add conversation to folder', async () => {
        mockDb.query
          .mockResolvedValueOnce(createMockCursor([{ _key: 'uf-1' }])) // folder permission
          .mockResolvedValueOnce(createMockCursor([{ _key: 'uc-1' }])) // conv permission
          .mockResolvedValueOnce(createMockCursor([])); // existing link check
        const result = await chatHistoryService.addConversationToFolder('folder-1', 'conv-1', 'user-1', 'user-1');
        expect(result).toBeDefined();
        expect(mockFolderConversations.save).toHaveBeenCalled();
      });

      it('returns the existing link when the conversation is already there, prefixed id included', async () => {
        const existing = { _key: 'fc-1', _from: 'folders/folder-1' };
        mockDb.query
          .mockResolvedValueOnce(createMockCursor([{ _key: 'uf-1' }])) // folder permission
          .mockResolvedValueOnce(createMockCursor([{ _key: 'uc-1' }])) // conv permission
          .mockResolvedValueOnce(createMockCursor([existing])); // existing link check
        mockFolderConversations.save.mockClear();
        mockFolderConversations.remove.mockClear();

        const result = await chatHistoryService.addConversationToFolder(
          'folders/folder-1',
          'conv-1',
          'user-1',
          'user-1'
        );

        expect(result).toBe(existing);
        expect(mockFolderConversations.remove).not.toHaveBeenCalled();
        expect(mockFolderConversations.save).not.toHaveBeenCalled();
      });
    });

    describe('removeConversationFromFolder', () => {
      it('should remove conversation from folder', async () => {
        mockDb.query
          .mockResolvedValueOnce(createMockCursor([{ _key: 'uf-1' }])) // folder permission
          .mockResolvedValueOnce(createMockCursor([{ _key: 'fc-1' }])); // existing link
        const result = await chatHistoryService.removeConversationFromFolder('folder-1', 'conv-1', 'user-1', 'user-1');
        expect(result).toBeDefined();
        expect(mockFolderConversations.remove).toHaveBeenCalled();
      });
    });

    describe('moveConversation', () => {
      it('should move conversation between folders', async () => {
        mockDb.query
          .mockResolvedValueOnce(createMockCursor([{ _key: 'uc-1' }])) // conv permission
          .mockResolvedValueOnce(createMockCursor([{ _key: 'uf-2' }])) // target folder permission
          .mockResolvedValueOnce(
            createMockCursor([{ _key: 'fc-1', _from: 'folders/folder-1', _to: 'conversations/conv-1' }])
          ) // existing link
          .mockResolvedValue(createMockCursor([])); // transaction queries
        const result = await chatHistoryService.moveConversation('conv-1', 'folder-1', 'folder-2', 'user-1', 'user-1');
        // The response reports the folder the move actually read, not the
        // caller's stale source id.
        expect(result).toMatchObject({
          conversationId: 'conv-1',
          sourceFolderId: 'folder-1',
          targetFolderId: 'folder-2',
          success: true
        });
      });

      it('reports the no-change outcome as such', async () => {
        const store = jest.spyOn(chatHistoryService.conversationStore, 'hasConversationAccess').mockResolvedValue(true);
        const folder = jest.spyOn(chatHistoryService.conversationStore, 'hasFolderAccess').mockResolvedValue(true);
        const move = jest
          .spyOn(chatHistoryService.conversationStore, 'moveConversationMembership')
          .mockResolvedValue({ noChangesNeeded: true, sourceFolderId: 'folder-2' });

        const result = await chatHistoryService.moveConversation('conv-1', 'folder-1', 'folder-2', 'user-1', 'u1');

        expect(move).toHaveBeenCalledWith({ conversationId: 'conv-1', targetFolderId: 'folder-2', addedBy: 'user-1' });
        expect(result).toMatchObject({ noChangesNeeded: true, sourceFolderId: 'folder-2' });
        store.mockRestore();
        folder.mockRestore();
        move.mockRestore();
      });
    });
  });

  describe('searchConversations', () => {
    it('should return matching conversations', async () => {
      mockDb.query.mockResolvedValue(createMockCursor([{ _key: 'conv-1', title: 'Tax Question' }]));
      const result = await chatHistoryService.searchConversations('user-1', 'tax');
      expect(result).toBeDefined();
      expect(Array.isArray(result)).toBe(true);
    });
  });

  describe('searchFolders', () => {
    it('should return matching folders', async () => {
      mockDb.query.mockResolvedValue(createMockCursor([{ _key: 'folder-1', name: 'Tax Docs' }]));
      const result = await chatHistoryService.searchFolders('user-1', 'tax');
      expect(result).toBeDefined();
      expect(Array.isArray(result)).toBe(true);
    });
  });

  describe('getUserConversationStats', () => {
    it('returns the store stats', async () => {
      const stats = { total: 3, active: 2, archived: 1, messageCount: 5 };
      mockDb.query.mockResolvedValue(createMockCursor([stats]));
      const result = await chatHistoryService.getUserConversationStats('user-1', 'user-1');
      expect(result).toEqual(stats);
    });

    it('falls back to zeroed stats when the store yields nothing', async () => {
      mockDb.query.mockResolvedValue(createMockCursor([]));
      const result = await chatHistoryService.getUserConversationStats('user-1', 'user-1');
      expect(result).toEqual({
        total: 0,
        active: 0,
        archived: 0,
        starred: 0,
        messageCount: 0,
        avgMessagesPerConversation: 0,
        categoryDistribution: [],
        timeDistribution: [],
        lastUpdated: expect.any(String)
      });
    });
  });

  describe('query linking', () => {
    describe('linkQueryToConversation', () => {
      it('should link query to conversation message', async () => {
        mockMessages.document.mockResolvedValueOnce({
          _key: 'msg-1',
          _id: 'messages/msg-1',
          conversationId: 'conv-1'
        });
        mockDb.query.mockResolvedValueOnce(createMockCursor([]));
        mockDb.collection.mockImplementation((name) => {
          if (name === 'queries') return createMockCollection();
          const map = {
            conversations: mockConversations,
            messages: mockMessages,
            userConversations: mockUserConversations,
            queryMessages: mockQueryMessages,
            folders: mockFolders,
            userFolders: mockUserFolders,
            folderConversations: mockFolderConversations,
            conversationCategories: mockConversationCategories
          };
          return map[name] || createMockCollection();
        });
        const result = await chatHistoryService.linkQueryToConversation('query-1', 'conv-1', 'msg-1', {
          confidenceScore: 0,
          responseType: 'followup'
        });
        expect(mockQueryMessages.save).toHaveBeenCalled();
        // A legitimate 0 is kept.
        expect(mockQueryMessages.save.mock.calls[0][0].confidenceScore).toBe(0);
        expect(mockQueryMessages.save.mock.calls[0][0].responseType).toBe('followup');
        expect(result).toBeDefined();
      });

      it('defaults the link options', async () => {
        mockMessages.document.mockResolvedValueOnce({ _key: 'msg-1', conversationId: 'conv-1' });
        mockDb.query.mockResolvedValueOnce(createMockCursor([]));
        mockDb.collection.mockImplementation((name) => {
          if (name === 'queries') return createMockCollection();
          const map = {
            conversations: mockConversations,
            messages: mockMessages,
            queryMessages: mockQueryMessages
          };
          return map[name] || createMockCollection();
        });

        await chatHistoryService.linkQueryToConversation('query-1', 'conv-1', 'msg-1');

        expect(mockQueryMessages.save.mock.calls[0][0]).toMatchObject({
          responseType: 'primary',
          confidenceScore: 1.0
        });
      });

      it('normalizes full document ids before comparing and syncing', async () => {
        mockMessages.document.mockResolvedValueOnce({ _key: 'msg-1', conversationId: 'conv-1' });
        mockDb.collection.mockImplementation((name) => {
          if (name === 'queries') {
            return Object.assign(createMockCollection(), {
              document: jest.fn().mockResolvedValue({ _key: 'q1', categoryId: 'cat1' })
            });
          }
          const map = { messages: mockMessages, conversations: mockConversations };
          return map[name] || createMockCollection();
        });
        const store = chatHistoryService.conversationStore;
        jest.spyOn(store, 'ensureMessageQueryLink').mockResolvedValue({ created: true, link: { _key: 'e1' } });
        const ensure = jest.spyOn(store, 'ensureConversationCategory').mockResolvedValue({ linked: true });

        await chatHistoryService.linkQueryToConversation('queries/q1', 'conversations/conv-1', 'messages/msg-1');

        // The ownership comparison and the category edge both use the bare key.
        expect(ensure).toHaveBeenCalledWith('conv-1', 'cat1');
      });

      it('rejects a non-numeric confidence instead of storing it', async () => {
        mockMessages.document.mockResolvedValueOnce({ _key: 'msg-1', conversationId: 'conv-1' });
        mockDb.query.mockResolvedValueOnce(createMockCursor([]));
        mockDb.collection.mockImplementation((name) => {
          if (name === 'queries') return createMockCollection();
          const map = {
            conversations: mockConversations,
            messages: mockMessages,
            queryMessages: mockQueryMessages
          };
          return map[name] || createMockCollection();
        });

        await chatHistoryService.linkQueryToConversation('query-1', 'conv-1', 'msg-1', { confidenceScore: '' });

        expect(mockQueryMessages.save.mock.calls[0][0].confidenceScore).toBe(1.0);
      });
    });

    describe('category sync', () => {
      async function linkWithCategory(outcome, created = true) {
        mockMessages.document.mockResolvedValueOnce({ _key: 'msg-1', conversationId: 'conv-1' });
        mockDb.collection.mockImplementation((n) => {
          if (n === 'queries') {
            return Object.assign(createMockCollection(), {
              document: jest.fn().mockResolvedValue({ _key: 'q1', categoryId: 'cat1' })
            });
          }
          // The connector resolves its collections per call: hand back the
          // shared mocks the assertions configure.
          const map = { messages: mockMessages, conversations: mockConversations };
          return map[n] || createMockCollection();
        });
        const store = chatHistoryService.conversationStore;
        jest.spyOn(store, 'ensureMessageQueryLink').mockResolvedValue({ created, link: { _key: 'e1' } });
        const ensure = jest.spyOn(store, 'ensureConversationCategory').mockResolvedValue(outcome);

        await chatHistoryService.linkQueryToConversation('q1', 'conv-1', 'msg-1');
        return ensure;
      }

      it('asks the store to ensure the category and logs the success', async () => {
        const { logger } = require('../../shared-lib');
        const ensure = await linkWithCategory({ linked: true });
        expect(ensure).toHaveBeenCalledWith('conv-1', 'cat1');
        expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('Updated conversation conv-1'));
      });

      it('syncs the category even when the link already exists', async () => {
        const ensure = await linkWithCategory({ linked: true }, false);
        expect(ensure).toHaveBeenCalledWith('conv-1', 'cat1');
      });

      it('warns, without failing, when the category does not resolve', async () => {
        const { logger } = require('../../shared-lib');
        await linkWithCategory({ linked: false, reason: 'unknown-category' });
        expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('Category cat1 not applied'));
      });
    });

    describe('findMessagesForQuery', () => {
      it('should return messages linked to a query when caller owns the query', async () => {
        mockDb.query
          .mockResolvedValueOnce(createMockCursor(['user-1'])) // ownership lookup
          .mockResolvedValueOnce(createMockCursor([{ _key: 'msg-1', content: 'Hello' }]));
        const result = await chatHistoryService.findMessagesForQuery('query-1', 'user-1');
        expect(result).toBeDefined();
        expect(Array.isArray(result)).toBe(true);
      });

      it('should return null when query does not exist', async () => {
        mockDb.query.mockResolvedValueOnce(createMockCursor([])); // no owner found
        const result = await chatHistoryService.findMessagesForQuery('missing', 'user-1');
        expect(result).toBeNull();
      });

      it('should return forbidden when caller does not own the query', async () => {
        mockDb.query.mockResolvedValueOnce(createMockCursor(['owner-user'])); // different owner
        const result = await chatHistoryService.findMessagesForQuery('query-1', 'other-user');
        expect(result).toEqual({ forbidden: true });
      });

      it('should return forbidden, not null, when the query document has no userId', async () => {
        // The query EXISTS but carries no owner: that is the forbidden branch
        // (what the pre-port code answered), never "not found".
        mockDb.query.mockResolvedValueOnce(createMockCursor([undefined]));
        const result = await chatHistoryService.findMessagesForQuery('query-1', 'user-1');
        expect(result).toEqual({ forbidden: true });
      });
    });

    describe('findOriginatingQuery', () => {
      it('should return null when no originating query found', async () => {
        mockDb.query.mockResolvedValue(createMockCursor([]));
        const result = await chatHistoryService.findOriginatingQuery('msg-1');
        expect(result).toBeNull();
      });
    });
  });

  describe('createConversationFromQuery', () => {
    it('should create conversation from query', async () => {
      const mockQueriesColl = createMockCollection();
      mockQueriesColl.document.mockResolvedValueOnce({
        _key: 'query-1',
        userId: 'user-1',
        text: 'Tax question',
        timestamp: '2026-01-01T00:00:00.000Z',
        categoryId: 'cat-1'
      });
      mockDb.collection.mockImplementation((name) => {
        if (name === 'queries') return mockQueriesColl;
        const map = {
          conversations: mockConversations,
          messages: mockMessages,
          userConversations: mockUserConversations,
          queryMessages: mockQueryMessages,
          folders: mockFolders,
          userFolders: mockUserFolders,
          folderConversations: mockFolderConversations,
          conversationCategories: mockConversationCategories
        };
        return map[name] || createMockCollection();
      });
      mockDb.query.mockResolvedValue(createMockCursor([]));
      const findQuery = jest.spyOn(chatHistoryService.conversationStore, 'findQuery');
      const result = await chatHistoryService.createConversationFromQuery('query-1', 'user-1', { userKey: 'user-1' });
      // The read goes through the port, never the db directly.
      expect(findQuery).toHaveBeenCalledWith('query-1');
      expect(mockConversations.save).toHaveBeenCalled();
      expect(result).toBeDefined();
    });

    it('should throw NotFoundError when query not found', async () => {
      const mockQueriesColl = createMockCollection();
      mockQueriesColl.document.mockRejectedValueOnce(new Error('Not found'));
      mockDb.collection.mockImplementation((name) => {
        if (name === 'queries') return mockQueriesColl;
        return createMockCollection();
      });
      await expect(chatHistoryService.createConversationFromQuery('missing', 'user-1')).rejects.toThrow();
    });
  });

  describe('getRecentConversations', () => {
    it('forwards the key and the limit to the store', async () => {
      const store = jest
        .spyOn(chatHistoryService.conversationStore, 'findRecentConversations')
        .mockResolvedValue([{ _key: 'conv-1' }]);

      const result = await chatHistoryService.getRecentConversations('user-1', 7, 'key-9');

      expect(store).toHaveBeenCalledWith('key-9', 7);
      expect(result).toEqual([{ _key: 'conv-1' }]);
    });
  });

  describe('getUserFolders', () => {
    it('delegates to the conversation store with the key and filters', async () => {
      const store = jest
        .spyOn(chatHistoryService.conversationStore, 'findUserFolders')
        .mockResolvedValue([{ _key: 'folder-1' }]);

      const result = await chatHistoryService.getUserFolders('user-1', {
        userKey: 'user-1',
        includeArchived: true,
        parentFolderId: 'p1'
      });

      expect(store).toHaveBeenCalledWith('user-1', { includeArchived: true, parentFolderId: 'p1' });
      expect(result).toEqual([{ _key: 'folder-1' }]);
    });
  });

  describe('countUserFolders', () => {
    it('asks the store for the count with the same filters as the list', async () => {
      const store = jest.spyOn(chatHistoryService.conversationStore, 'countUserFolders').mockResolvedValue(3);

      const count = await chatHistoryService.countUserFolders('user-1', {
        userKey: 'user-1',
        parentFolderId: 'p1'
      });

      expect(store).toHaveBeenCalledWith('user-1', { includeArchived: undefined, parentFolderId: 'p1' });
      expect(count).toBe(3);
    });
  });

  describe('findConversationFolder', () => {
    it('should return folder containing the conversation', async () => {
      mockDb.query.mockResolvedValue(
        createMockCursor([{ _id: 'folders/folder-1', _key: 'folder-1', name: 'My Folder', parentFolderId: null }])
      );
      const result = await chatHistoryService.findConversationFolder('conv-1');
      expect(result).toBeDefined();
      expect(result._key).toBe('folder-1');
    });

    it('should return null when conversation is not in any folder', async () => {
      mockDb.query.mockResolvedValue(createMockCursor([]));
      const result = await chatHistoryService.findConversationFolder('conv-1');
      expect(result).toBeNull();
    });

    it('should return null on database error', async () => {
      mockDb.query.mockRejectedValue(new Error('DB error'));
      const result = await chatHistoryService.findConversationFolder('conv-1');
      expect(result).toBeNull();
    });
  });

  describe('getFolderPath', () => {
    it('should return path for root-level folder', async () => {
      mockFolders.document.mockResolvedValueOnce({
        _key: 'folder-1',
        name: 'Root Folder',
        parentFolderId: null
      });

      const result = await chatHistoryService.getFolderPath('folder-1');
      expect(result).toHaveLength(1);
      expect(result[0]._key).toBe('folder-1');
    });

    it('should return full breadcrumb path for nested folder', async () => {
      mockFolders.document
        .mockResolvedValueOnce({ _key: 'folder-2', name: 'Child', parentFolderId: 'folder-1' })
        .mockResolvedValueOnce({ _key: 'folder-1', name: 'Root', parentFolderId: null });

      const result = await chatHistoryService.getFolderPath('folder-2');
      expect(result).toHaveLength(2);
      expect(result[0]._key).toBe('folder-1');
      expect(result[1]._key).toBe('folder-2');
    });

    it('should throw when folder not found', async () => {
      mockFolders.document.mockRejectedValue(new Error('Not found'));

      await expect(chatHistoryService.getFolderPath('missing')).rejects.toThrow('Not found');
    });
  });

  describe('reorderFolders', () => {
    it('should reorder folders with valid permissions', async () => {
      const mockTrx = {
        step: jest.fn().mockImplementation(async (fn) => fn()),
        commit: jest.fn().mockResolvedValue(undefined),
        abort: jest.fn().mockResolvedValue(undefined)
      };
      mockDb.beginTransaction.mockResolvedValue(mockTrx);

      mockDb.query
        .mockResolvedValueOnce(createMockCursor([{ _key: 'uf-1' }])) // perm folder-1
        .mockResolvedValueOnce(createMockCursor([{ _key: 'uf-2' }])) // perm folder-2
        .mockResolvedValue(createMockCursor(['folder-1', 'folder-2'])); // the batched in-transaction update

      const result = await chatHistoryService.reorderFolders(
        'user-1',
        [
          { folderId: 'folder-1', order: 1 },
          { folderId: 'folder-2', order: 2 }
        ],
        null,
        'user-1'
      );

      expect(result.success).toBe(true);
      expect(result.updatedFolders).toBe(2);
      expect(mockTrx.commit).toHaveBeenCalled();
    });

    it('should throw when folderOrders is not an array', async () => {
      await expect(chatHistoryService.reorderFolders('user-1', 'invalid', null, 'user-1')).rejects.toThrow(
        'Invalid folder orders array'
      );
    });

    it('should throw when folderOrders is empty', async () => {
      await expect(chatHistoryService.reorderFolders('user-1', [], null, 'user-1')).rejects.toThrow(
        'Invalid folder orders array'
      );
    });

    it('should throw ForbiddenError when user lacks permission', async () => {
      mockDb.query.mockResolvedValueOnce(createMockCursor([])); // no permission

      await expect(
        chatHistoryService.reorderFolders('user-1', [{ folderId: 'folder-1', order: 1 }], null, 'user-1')
      ).rejects.toThrow();
    });

    it('rejects when a folder no longer belongs to the parent (checked in the transaction)', async () => {
      const mockTrx = {
        step: jest.fn().mockImplementation(async (fn) => fn()),
        commit: jest.fn().mockResolvedValue(undefined),
        abort: jest.fn().mockResolvedValue(undefined)
      };
      mockDb.beginTransaction.mockResolvedValue(mockTrx);
      mockDb.query
        .mockResolvedValueOnce(createMockCursor([{ _key: 'uf-1' }])) // has permission
        .mockResolvedValueOnce(createMockCursor([])); // nothing updated

      await expect(
        chatHistoryService.reorderFolders('user-1', [{ folderId: 'folder-1', order: 1 }], 'parent-2', 'user-1')
      ).rejects.toThrow(/folder-1 no longer belong/);
      expect(mockTrx.abort).toHaveBeenCalled();
    });

    it('should abort transaction on step failure', async () => {
      const mockTrx = {
        step: jest.fn().mockRejectedValue(new Error('Step failed')),
        commit: jest.fn().mockResolvedValue(undefined),
        abort: jest.fn().mockResolvedValue(undefined)
      };
      mockDb.beginTransaction.mockResolvedValue(mockTrx);

      mockDb.query.mockResolvedValueOnce(createMockCursor([{ _key: 'uf-1' }])); // perm

      await expect(
        chatHistoryService.reorderFolders('user-1', [{ folderId: 'folder-1', order: 1 }], null, 'user-1')
      ).rejects.toThrow('Step failed');
      expect(mockTrx.abort).toHaveBeenCalled();
    });

    // DW-84: duplicate folder IDs — service processes both entries (no dedup logic)
    it('should process duplicate folder IDs without deduplication', async () => {
      const mockTrx = {
        step: jest.fn().mockImplementation(async (fn) => fn()),
        commit: jest.fn().mockResolvedValue(undefined),
        abort: jest.fn().mockResolvedValue(undefined)
      };
      mockDb.beginTransaction.mockResolvedValue(mockTrx);

      mockDb.query
        .mockResolvedValueOnce(createMockCursor([{ _key: 'uf-1' }])) // perm folder-1 (first)
        .mockResolvedValueOnce(createMockCursor([{ _key: 'uf-1' }])) // perm folder-1 (second)
        .mockResolvedValue(createMockCursor(['folder-1', 'folder-2'])); // the batched in-transaction update

      const result = await chatHistoryService.reorderFolders(
        'user-1',
        [
          { folderId: 'folder-1', order: 1 },
          { folderId: 'folder-1', order: 2 }
        ],
        null,
        'user-1'
      );

      expect(result.success).toBe(true);
      expect(result.updatedFolders).toBe(2);
      expect(mockTrx.commit).toHaveBeenCalled();
    });

    // DW-84: non-existent folderId — permission check throws ForbiddenError
    it('should throw ForbiddenError when folderId does not exist', async () => {
      mockDb.query.mockResolvedValueOnce(createMockCursor([])); // no permission doc

      await expect(
        chatHistoryService.reorderFolders('user-1', [{ folderId: 'MISSING', order: 1 }], null, 'user-1')
      ).rejects.toThrow();
    });

    // DW-84: mixed valid/invalid IDs — aborts on first error in validation loop
    it('should abort on first invalid folderId in mixed valid/invalid array', async () => {
      mockDb.query
        .mockResolvedValueOnce(createMockCursor([{ _key: 'uf-1' }])) // perm folder-1 (valid)
        .mockResolvedValueOnce(createMockCursor([])); // no permission for MISSING (invalid)

      await expect(
        chatHistoryService.reorderFolders(
          'user-1',
          [
            { folderId: 'folder-1', order: 1 },
            { folderId: 'MISSING', order: 2 }
          ],
          null,
          'user-1'
        )
      ).rejects.toThrow();
    });
  });

  describe('deleteFolder', () => {
    it('checks the child folder with the caller user key', async () => {
      const store = chatHistoryService.conversationStore;
      jest.spyOn(store, 'findFolderConversationLinks').mockResolvedValue([]);
      jest.spyOn(store, 'findChildFolderKeys').mockResolvedValueOnce(['child-1']).mockResolvedValue([]);
      const mockTrx = {
        step: jest.fn().mockImplementation(async (fn) => fn()),
        commit: jest.fn().mockResolvedValue(undefined),
        abort: jest.fn().mockResolvedValue(undefined)
      };
      mockDb.beginTransaction.mockResolvedValue(mockTrx);
      // Every permission check answers "yes" and its bind values are kept.
      const checked = [];
      mockDb.query.mockImplementation((template) => {
        checked.push(template.values);
        return Promise.resolve(createMockCursor([{ _key: 'edge' }]));
      });

      await chatHistoryService.deleteFolder('folder-1', 'user-1', true, 'key-9');

      // The recursion used to omit the key, so the child check queried
      // users/undefined and the child was silently left behind.
      const childCheck = checked.find((values) => values.includes('folders/child-1'));
      expect(childCheck).toEqual(expect.arrayContaining(['folders/child-1', 'users/key-9']));
    });

    // DW-215: Verify cascade side effects (folderConversations.remove, deleteConversation, folders.remove)
    it('should cascade-remove conversation links and conversations when deleteContents=true', async () => {
      const mockTrx = {
        step: jest.fn().mockImplementation(async (fn) => fn()),
        commit: jest.fn().mockResolvedValue(undefined),
        abort: jest.fn().mockResolvedValue(undefined)
      };
      mockDb.beginTransaction.mockResolvedValue(mockTrx);

      // 3 conversation links returned from folderConversations query
      const conversationLinks = [
        { edgeKey: 'fc-1', conversationId: 'conv-1' },
        { edgeKey: 'fc-2', conversationId: 'conv-2' },
        { edgeKey: 'fc-3', conversationId: 'conv-3' }
      ];

      mockDb.query
        .mockResolvedValueOnce(createMockCursor([{ _key: 'uf-1' }])) // permission check
        .mockResolvedValueOnce(createMockCursor(conversationLinks)) // folder conversations
        .mockResolvedValueOnce(createMockCursor([])) // child folders (none)
        .mockResolvedValueOnce(createMockCursor([{ _key: 'conv-1' }])) // permission check for conv-1
        .mockResolvedValueOnce(createMockCursor([{ _key: 'conv-2' }])) // permission check for conv-2
        .mockResolvedValueOnce(createMockCursor([{ _key: 'conv-3' }])) // permission check for conv-3
        .mockResolvedValue(createMockCursor([])); // remaining queries (userFolders edge removal, etc.)

      const result = await chatHistoryService.deleteFolder('folder-1', 'user-1', true, 'user-1');

      expect(result).toBeDefined();
      expect(result.success).toBe(true);
      expect(result.conversationLinksDeleted).toBe(3);

      // The folder's membership edges are swept in one query, by source.
      const linkRemoval = mockDb.query.mock.calls
        .map(([template]) => template)
        .find(
          (template) =>
            template.strings &&
            template.strings.join('').includes('FILTER edge._from') &&
            template.strings.join('').includes('REMOVE edge IN folderConversations')
        );
      expect(linkRemoval).toBeDefined();
      expect(linkRemoval.values.flat()).toContain('folders/folder-1');

      // Verify folders.remove called once for the folder itself
      expect(mockFolders.remove).toHaveBeenCalledWith('folder-1');
      // Every conversation deletion checked permission with the caller's key
      // (a missing key silently skipped all of them).
      const permissionValues = mockDb.query.mock.calls.map(([template]) => template && template.values).flat();
      expect(permissionValues).toContain('users/user-1');
      expect(permissionValues).not.toContain('users/undefined');
    });

    it('should remove links but not conversations when deleteContents=false', async () => {
      const mockTrx = {
        step: jest.fn().mockImplementation(async (fn) => fn()),
        commit: jest.fn().mockResolvedValue(undefined),
        abort: jest.fn().mockResolvedValue(undefined)
      };
      mockDb.beginTransaction.mockResolvedValue(mockTrx);

      const conversationLinks = [
        { _key: 'fc-1', _to: 'conversations/conv-1' },
        { _key: 'fc-2', _to: 'conversations/conv-2' }
      ];

      mockDb.query
        .mockResolvedValueOnce(createMockCursor([{ _key: 'uf-1' }])) // permission check
        .mockResolvedValueOnce(createMockCursor(conversationLinks)) // folder conversations
        .mockResolvedValueOnce(createMockCursor([])) // child folders
        .mockResolvedValue(createMockCursor([])); // remaining queries

      const result = await chatHistoryService.deleteFolder('folder-1', 'user-1', false, 'user-1');

      expect(result).toBeDefined();
      expect(result.success).toBe(true);
      // folders.remove still called for the folder itself
      expect(mockFolders.remove).toHaveBeenCalledWith('folder-1');
    });
  });
});
