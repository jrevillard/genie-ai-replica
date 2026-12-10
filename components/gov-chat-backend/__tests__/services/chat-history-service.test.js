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

jest.mock('../../middleware/errors', () => ({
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
  }
}));

function createMockCollection() {
  return {
    save: jest.fn().mockResolvedValue({ _key: 'doc-1' }),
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
let mockDb;
let mockConversations;
let mockMessages;
let mockUserConversations;
let mockConversationCategories;
let mockQueryMessages;
let mockConversationFiles;
let mockFolders;
let mockUserFolders;
let mockFolderConversations;

beforeEach(() => {
  jest.clearAllMocks();

  // Reset singleton
  const ChatHistoryService = require('../../services/chat-history-service');
  if (ChatHistoryService.instance) {
    delete ChatHistoryService.instance;
  }

  mockConversations = createMockCollection();
  mockMessages = createMockCollection();
  mockUserConversations = createMockCollection();
  mockConversationCategories = createMockCollection();
  mockQueryMessages = createMockCollection();
  mockConversationFiles = createMockCollection();
  mockFolders = createMockCollection();
  mockUserFolders = createMockCollection();
  mockFolderConversations = createMockCollection();

  mockDb = {
    collection: jest.fn().mockImplementation((name) => {
      const map = {
        conversations: mockConversations,
        messages: mockMessages,
        userConversations: mockUserConversations,
        conversationCategories: mockConversationCategories,
        queryMessages: mockQueryMessages,
        conversationFiles: mockConversationFiles,
        folders: mockFolders,
        userFolders: mockUserFolders,
        folderConversations: mockFolderConversations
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
    chatHistoryService = require('../../services/chat-history-service');
  });
  chatHistoryService.initialized = false;
});

describe('ChatHistoryService', () => {
  beforeEach(async () => {
    await chatHistoryService.init();
  });

  describe('init', () => {
    it('should initialize all 9 collections', async () => {
      expect(mockDb.collection).toHaveBeenCalledWith('conversations');
      expect(mockDb.collection).toHaveBeenCalledWith('messages');
      expect(mockDb.collection).toHaveBeenCalledWith('userConversations');
      expect(mockDb.collection).toHaveBeenCalledWith('conversationCategories');
      expect(mockDb.collection).toHaveBeenCalledWith('queryMessages');
      expect(mockDb.collection).toHaveBeenCalledWith('conversationFiles');
      expect(mockDb.collection).toHaveBeenCalledWith('folders');
      expect(mockDb.collection).toHaveBeenCalledWith('userFolders');
      expect(mockDb.collection).toHaveBeenCalledWith('folderConversations');
      expect(chatHistoryService.initialized).toBe(true);
    });

    it('should skip re-initialization', async () => {
      chatHistoryService.initialized = true;
      await chatHistoryService.init();
      const { dbService: ds } = require('../../shared-lib');
      expect(ds.getConnection).toHaveBeenCalledTimes(1);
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
        title: 'New Chat'
      });
      expect(mockConversations.save).toHaveBeenCalledWith(expect.objectContaining({ title: 'New Chat' }));
      expect(result).toBeDefined();
    });

    it('should resolve category name when categoryId is provided', async () => {
      mockDb.query.mockResolvedValueOnce(createMockCursor(['Taxes'])).mockResolvedValue(createMockCursor([]));
      const result = await chatHistoryService.createConversation({
        userId: 'user-1',
        categoryId: 'cat-1'
      });
      expect(result).toBeDefined();
      expect(mockDb.query).toHaveBeenCalled();
    });
  });

  describe('getConversation', () => {
    it('should return conversation by ID', async () => {
      mockDb.query.mockResolvedValue(createMockCursor([]));
      const result = await chatHistoryService.getConversation('conv-1');
      expect(mockConversations.document).toHaveBeenCalledWith('conv-1');
      expect(result).toBeDefined();
    });

    // The files read projects the okf stable ids the snapshot
    // rows carry: without this projection the ids would be written and never
    // served, and the restored sidebar would still build the dead download
    // URL. (The projection is on the FOURTH query — the conversationFiles
    // one in the Promise.all.)
    it('the files query projects the okf stable-id fields', async () => {
      mockDb.query.mockResolvedValue(createMockCursor([]));
      await chatHistoryService.getConversation('conv-1');
      const filesQuery = mockDb.query.mock.calls[3][0];
      const aqlText = filesQuery.strings.join('');
      for (const field of ['source', 'concept_id', 'repo_id', 'bundle_version']) {
        expect(aqlText).toContain(field);
      }
      // Null-safe on bundle_version (mirrors the write side): only "absent"
      // becomes null — a pinned version 0 must survive the read.
      expect(aqlText).toContain('doc.bundle_version == null');
    });

    // Rollback continuity: the legacy read path serves an agentic-era message
    // verbatim — the metadata extras (grounding_status, agent_run) ride
    // through untouched for any consumer, while the render keeps reading the
    // legacy fields. No agentic-specific read exists on this path (ADR
    // agentic-003).
    it('serves an agentic-era message verbatim (extras ride, nothing agentic-specific read)', async () => {
      const agenticMessage = {
        _key: 'm-9',
        sender: 'bot',
        content: 'a',
        metadata: {
          grounding_status: 'grounded',
          agent_run: { run_id: 'run-9' },
          abstained: false,
          source_documents: []
        }
      };
      mockDb.query.mockResolvedValueOnce(createMockCursor([agenticMessage])).mockResolvedValue(createMockCursor([]));
      const result = await chatHistoryService.getConversation('conv-1');
      const msg = result.messages.find((m) => m._key === 'm-9');
      expect(msg.metadata.grounding_status).toBe('grounded');
      expect(msg.metadata.agent_run).toEqual({ run_id: 'run-9' });
      expect(msg.metadata.abstained).toBe(false);
      expect(msg.metadata.source_documents).toEqual([]);
    });
  });

  describe('getUserConversations', () => {
    it('should return paginated user conversations', async () => {
      mockDb.query
        .mockResolvedValueOnce(createMockCursor([{ _key: 'conv-1' }]))
        .mockResolvedValueOnce(createMockCursor([1]));
      const result = await chatHistoryService.getUserConversations('user-1', { userKey: 'user-1' });
      expect(result.conversations).toBeDefined();
      expect(result.pagination).toBeDefined();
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

    it('should throw when conversationId is missing', async () => {
      await expect(chatHistoryService.addMessage({ content: 'Hello', sender: 'user' })).rejects.toThrow();
    });

    // The snapshot row carries the okf-concept stable ids so a
    // restored conversation's sidebar re-resolves the concept through the
    // existing conventions instead of building a dead doc-repo download URL.
    describe('okf snapshot-row identity (rollback continuity)', () => {
      beforeEach(() => {
        mockDb.query.mockResolvedValue(createMockCursor([{ sequence: 0 }]));
      });

      it('an okf-concept source row saves the stable ids under the names the frontend reads', async () => {
        await chatHistoryService.addMessage({
          conversationId: 'conv-1',
          content: 'a',
          sender: 'bot',
          metadata: {
            source_documents: [
              {
                document_id: 'kenya_tax_rules',
                document_name: 'kenya tax rules',
                url: '',
                source: 'okf-concept',
                concept_id: 'kenya_tax_rules',
                repo_id: 'r-kenya',
                bundle_version: 3,
                score: 0.8
              }
            ]
          }
        });
        expect(mockConversationFiles.save).toHaveBeenCalledWith(
          expect.objectContaining({
            conversationId: 'conv-1',
            fileId: 'files/kenya_tax_rules',
            source: 'okf-concept',
            concept_id: 'kenya_tax_rules',
            repo_id: 'r-kenya',
            bundle_version: 3
          })
        );
      });

      it('a legacy document row saves none of the okf identity keys', async () => {
        await chatHistoryService.addMessage({
          conversationId: 'conv-1',
          content: 'a',
          sender: 'bot',
          metadata: {
            source_documents: [{ document_id: 'doc-9', document_name: 'Report.pdf', url: '/files/doc-9', score: 0.7 }]
          }
        });
        const saved = mockConversationFiles.save.mock.calls[0][0];
        expect(saved).toEqual(
          expect.not.objectContaining({
            source: expect.anything(),
            concept_id: expect.anything(),
            repo_id: expect.anything(),
            bundle_version: expect.anything()
          })
        );
      });

      it('a missing bundle_version persists as null, never undefined (the field exists on the row)', async () => {
        await chatHistoryService.addMessage({
          conversationId: 'conv-1',
          content: 'a',
          sender: 'bot',
          metadata: {
            source_documents: [
              { document_id: 'c_1', document_name: 'c 1', url: '', source: 'okf-concept', concept_id: 'c_1' }
            ]
          }
        });
        expect(mockConversationFiles.save).toHaveBeenCalledWith(
          expect.objectContaining({ source: 'okf-concept', concept_id: 'c_1', repo_id: null, bundle_version: null })
        );
      });
    });
  });

  describe('getConversationMessages', () => {
    it('should return paginated messages', async () => {
      mockDb.query
        .mockResolvedValueOnce(createMockCursor([{ _key: 'msg-1', content: 'Hi' }]))
        .mockResolvedValueOnce(createMockCursor([1]));
      const result = await chatHistoryService.getConversationMessages('conv-1');
      expect(result.messages).toBeDefined();
      expect(result.pagination).toBeDefined();
    });
  });

  describe('markMessagesAsRead', () => {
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
  });

  describe('deleteConversation', () => {
    it('should throw ForbiddenError when user lacks permission', async () => {
      mockDb.query.mockResolvedValue(createMockCursor([]));
      await expect(chatHistoryService.deleteConversation('conv-1', 'user-2', 'user-2')).rejects.toThrow();
    });

    it('should delete conversation when user has permission', async () => {
      mockDb.query
        .mockResolvedValueOnce(createMockCursor([{ _key: 'edge-1' }])) // permission check
        .mockResolvedValueOnce(createMockCursor([])) // message IDs
        .mockResolvedValue(createMockCursor([])); // edge/message deletions
      mockConversations.remove.mockResolvedValueOnce({ _key: 'conv-1' });
      const result = await chatHistoryService.deleteConversation('conv-1', 'user-1', 'user-1');
      expect(result).toBeDefined();
      expect(result.success).toBe(true);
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
        .mockResolvedValueOnce(createMockCursor(['messages/msg-1']))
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
          name: 'My Folder'
        });
        expect(mockFolders.save).toHaveBeenCalledWith(expect.objectContaining({ name: 'My Folder', userId: 'user-1' }));
        expect(result).toBeDefined();
      });

      it('should throw when userId is missing', async () => {
        await expect(chatHistoryService.createFolder({ name: 'No User' })).rejects.toThrow();
      });
    });

    describe('getFolder', () => {
      it('should return folder by ID', async () => {
        mockDb.query.mockResolvedValue(createMockCursor([]));
        mockFolders.document.mockResolvedValueOnce({
          _key: 'folder-1',
          name: 'Test Folder'
        });
        const result = await chatHistoryService.getFolder('folder-1');
        expect(result).toBeDefined();
      });
    });

    describe('updateFolder', () => {
      it('should update folder properties', async () => {
        mockConversations.update.mockResolvedValueOnce({
          new: { _key: 'folder-1', name: 'Updated Folder' }
        });
        const result = await chatHistoryService.updateFolder('folder-1', { name: 'Updated Folder' });
        expect(result).toBeDefined();
      });
    });

    describe('deleteFolder', () => {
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
        expect(result).toBeDefined();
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
    it('should return user stats', async () => {
      mockDb.query.mockResolvedValue(createMockCursor([{ count: 5 }]));
      const result = await chatHistoryService.getUserConversationStats('user-1', 'user-1');
      expect(result).toBeDefined();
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
            conversationCategories: mockConversationCategories,
            queryMessages: mockQueryMessages,
            conversationFiles: mockConversationFiles,
            folders: mockFolders,
            userFolders: mockUserFolders,
            folderConversations: mockFolderConversations
          };
          return map[name] || createMockCollection();
        });
        const result = await chatHistoryService.linkQueryToConversation('query-1', 'conv-1', 'msg-1');
        expect(mockQueryMessages.save).toHaveBeenCalled();
        expect(result).toBeDefined();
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
    });

    describe('findOriginatingQuery', () => {
      it('should return null when no originating query found', async () => {
        mockDb.query.mockResolvedValue(createMockCursor([]));
        const result = await chatHistoryService.findOriginatingQuery('msg-1', 'user-1');
        expect(result).toBeNull();
        // The miss answers from the owner lookup alone — the document is
        // never fetched.
        expect(mockDb.query).toHaveBeenCalledTimes(1);
      });

      it('should return the originating query when caller owns it', async () => {
        mockDb.query
          .mockResolvedValueOnce(createMockCursor(['user-1'])) // ownership lookup
          .mockResolvedValueOnce(
            createMockCursor([{ query: { _key: 'q-1', userId: 'user-1' }, relationship: { responseType: 'primary' } }])
          );
        const result = await chatHistoryService.findOriginatingQuery('msg-1', 'user-1');
        expect(result).toEqual({
          query: { _key: 'q-1', userId: 'user-1' },
          relationship: { responseType: 'primary' }
        });
        expect(mockDb.query).toHaveBeenCalledTimes(2);
      });

      it('should return null when caller does not own the query — the gate answers before any fetch', async () => {
        mockDb.query.mockResolvedValueOnce(createMockCursor(['other-user'])); // different owner
        const result = await chatHistoryService.findOriginatingQuery('msg-1', 'user-1');
        expect(result).toBeNull();
        // ONE query: the ownership gate fired and the document was never
        // fetched — this count is what separates the refusal from a fetch
        // that crashed into the catch's null.
        expect(mockDb.query).toHaveBeenCalledTimes(1);
      });

      it('should return the caller-owned document when several queries link one message', async () => {
        // The engine's row order is not ours to assume: the first owner in
        // the owner list may be another user's, and the caller must still
        // get their own document — never a foreign one, never a 404.
        mockDb.query
          .mockResolvedValueOnce(createMockCursor(['attacker-user', 'user-1'])) // ownership lookup, foreign row first
          .mockResolvedValueOnce(
            createMockCursor([{ query: { _key: 'q-1', userId: 'user-1' }, relationship: { responseType: 'primary' } }])
          );
        const result = await chatHistoryService.findOriginatingQuery('msg-1', 'user-1');
        expect(result).toEqual({
          query: { _key: 'q-1', userId: 'user-1' },
          relationship: { responseType: 'primary' }
        });
      });

      it('bounds the document fetch to one row (LIMIT 1)', async () => {
        // The caller reads exactly one document; the AQL carries the bound
        // explicitly instead of relying on cursor.next() to stop the engine.
        mockDb.query
          .mockResolvedValueOnce(createMockCursor(['user-1']))
          .mockResolvedValueOnce(
            createMockCursor([{ query: { _key: 'q-1', userId: 'user-1' }, relationship: { responseType: 'primary' } }])
          );
        await chatHistoryService.findOriginatingQuery('msg-1', 'user-1');
        // The arangojs mock above models the driver's aql tag as
        // {_aql, strings, values}; pin the query TEXT the service authored
        // (the mock is the harness's, not the driver's).
        const docQuery = mockDb.query.mock.calls[1][0];
        expect(docQuery.strings.join('?')).toContain('LIMIT 1');
      });

      it('answers null when the owner gate passes but the document fetch returns nothing', async () => {
        // The gate saw an owner row, yet the re-filtered fetch matched no
        // document: the genuine miss stays a null (the route answers 404) —
        // distinct from the read FAILURE the rethrow cases pin as a reject.
        mockDb.query.mockResolvedValueOnce(createMockCursor(['user-1'])).mockResolvedValueOnce(createMockCursor([]));
        const result = await chatHistoryService.findOriginatingQuery('msg-1', 'user-1');
        expect(result).toBeNull();
        expect(mockDb.query).toHaveBeenCalledTimes(2);
      });

      it('rethrows a read failure instead of answering it as a miss', async () => {
        // An ArangoDB outage is not a 404: the route's error path answers
        // 5xx only if the failure reaches it.
        const outage = new Error('connect ECONNREFUSED 127.0.0.1:8529');
        outage.code = 'ECONNREFUSED';
        mockDb.query.mockRejectedValueOnce(outage);
        await expect(chatHistoryService.findOriginatingQuery('msg-1', 'user-1')).rejects.toBe(outage);
      });

      it('rethrows a failure of the document fetch too', async () => {
        const outage = new Error('socket hang up');
        mockDb.query.mockResolvedValueOnce(createMockCursor(['user-1'])).mockRejectedValueOnce(outage);
        await expect(chatHistoryService.findOriginatingQuery('msg-1', 'user-1')).rejects.toBe(outage);
      });
    });
  });

  describe('createConversationFromQuery', () => {
    it('should create conversation from query', async () => {
      mockDb.query.mockResolvedValueOnce(
        createMockCursor([
          {
            _key: 'query-1',
            userId: 'user-1',
            text: 'Tax question',
            timestamp: '2026-01-01T00:00:00.000Z',
            categoryId: 'cat-1'
          }
        ])
      );
      mockDb.query.mockResolvedValue(createMockCursor([]));
      const result = await chatHistoryService.createConversationFromQuery('query-1', 'user-1');
      expect(mockConversations.save).toHaveBeenCalled();
      expect(result).toBeDefined();
    });

    it('should throw NotFoundError when query not found', async () => {
      mockDb.query.mockResolvedValue(createMockCursor([]));
      await expect(chatHistoryService.createConversationFromQuery('missing', 'user-1')).rejects.toThrow(
        'Query not found'
      );
    });

    it("reads the CALLER'S OWN doc in ONE filter clause — a foreign id and a missing one do the same work (#2468)", async () => {
      // The #2423 oracle's twin: resolve-then-compare fetched the whole
      // document before the ownership comparison, so a foreign id did more
      // work behind the byte-identical 404. The read now carries the owner
      // among its predicates, and the collection is never read directly.
      mockDb.query.mockResolvedValue(createMockCursor([]));
      await expect(chatHistoryService.createConversationFromQuery('query-2', 'attacker')).rejects.toThrow(
        'Query not found'
      );

      expect(mockDb.query).toHaveBeenCalledTimes(1);
      const statement = mockDb.query.mock.calls[0][0];
      expect(statement.strings.join('?')).toContain('FILTER q._key == ? AND q.userId == ?');
      expect(statement.values).toEqual(['query-2', 'attacker']);
      expect(mockConversations.save).not.toHaveBeenCalled();
      expect(mockMessages.save).not.toHaveBeenCalled();
    });
  });

  describe('getRecentConversations', () => {
    it('should return recent conversations for user', async () => {
      mockDb.query.mockResolvedValue(createMockCursor([{ _key: 'conv-1', title: 'Recent' }]));
      const result = await chatHistoryService.getRecentConversations('user-1', 5, 'user-1');
      expect(result).toBeDefined();
      expect(Array.isArray(result)).toBe(true);
    });
  });

  describe('getUserFolders', () => {
    it('should return user folders', async () => {
      mockDb.query.mockResolvedValue(createMockCursor([{ _key: 'folder-1', name: 'Folder 1' }]));
      const result = await chatHistoryService.getUserFolders('user-1');
      expect(result).toBeDefined();
      expect(Array.isArray(result)).toBe(true);
    });
  });

  describe('updateQueryResponseTime', () => {
    it('should update response time for a query', async () => {
      const mockQueries = createMockCollection();
      mockQueries.update.mockResolvedValueOnce({
        new: { _key: 'query-1', responseTime: 2500 }
      });
      mockDb.collection.mockImplementation((name) => {
        if (name === 'queries') return mockQueries;
        const map = {
          conversations: mockConversations,
          messages: mockMessages,
          userConversations: mockUserConversations,
          conversationCategories: mockConversationCategories,
          queryMessages: mockQueryMessages,
          conversationFiles: mockConversationFiles,
          folders: mockFolders,
          userFolders: mockUserFolders,
          folderConversations: mockFolderConversations
        };
        return map[name] || createMockCollection();
      });

      const result = await chatHistoryService.updateQueryResponseTime('query-1', 2500);
      expect(result.responseTime).toBe(2500);
      expect(mockQueries.update).toHaveBeenCalledWith('query-1', expect.objectContaining({ responseTime: 2500 }), {
        returnNew: true
      });
    });

    it('should throw when queryId is missing', async () => {
      await expect(chatHistoryService.updateQueryResponseTime(null, 1000)).rejects.toThrow(
        'queryId and responseTime are required'
      );
    });

    it('should throw when responseTime is missing', async () => {
      await expect(chatHistoryService.updateQueryResponseTime('query-1')).rejects.toThrow(
        'queryId and responseTime are required'
      );
    });

    it('should accept zero as valid responseTime', async () => {
      const mockQueries = createMockCollection();
      mockQueries.update.mockResolvedValueOnce({ new: { _key: 'query-1', responseTime: 0 } });
      mockDb.collection.mockImplementation((name) => {
        if (name === 'queries') return mockQueries;
        return createMockCollection();
      });

      const result = await chatHistoryService.updateQueryResponseTime('query-1', 0);
      expect(result.responseTime).toBe(0);
    });
  });

  describe('getConversationOwnerId', () => {
    it('should return owner user key', async () => {
      mockDb.query.mockResolvedValue(createMockCursor(['user-1']));
      const result = await chatHistoryService.getConversationOwnerId('conv-1');
      expect(result).toBe('user-1');
    });

    it('should return null when no owner found', async () => {
      mockDb.query.mockResolvedValue(createMockCursor([]));
      const result = await chatHistoryService.getConversationOwnerId('conv-1');
      expect(result).toBeNull();
    });

    it('should return null on database error', async () => {
      mockDb.query.mockRejectedValue(new Error('DB error'));
      const result = await chatHistoryService.getConversationOwnerId('conv-1');
      expect(result).toBeNull();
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

      // Permission check + parent check for each folder
      mockDb.query
        .mockResolvedValueOnce(createMockCursor([{ _key: 'uf-1' }])) // perm folder-1
        .mockResolvedValueOnce(createMockCursor([null])) // parent of folder-1 (null = root)
        .mockResolvedValueOnce(createMockCursor([{ _key: 'uf-2' }])) // perm folder-2
        .mockResolvedValueOnce(createMockCursor([null])); // parent of folder-2 (null = root)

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

    it('should throw when folder does not belong to parent', async () => {
      mockDb.query
        .mockResolvedValueOnce(createMockCursor([{ _key: 'uf-1' }])) // has permission
        .mockResolvedValueOnce(createMockCursor(['parent-1'])); // has different parent

      await expect(
        chatHistoryService.reorderFolders('user-1', [{ folderId: 'folder-1', order: 1 }], 'parent-2', 'user-1')
      ).rejects.toThrow('does not belong to the specified parent folder');
    });

    it('should abort transaction on step failure', async () => {
      const mockTrx = {
        step: jest.fn().mockRejectedValue(new Error('Step failed')),
        commit: jest.fn().mockResolvedValue(undefined),
        abort: jest.fn().mockResolvedValue(undefined)
      };
      mockDb.beginTransaction.mockResolvedValue(mockTrx);

      mockDb.query
        .mockResolvedValueOnce(createMockCursor([{ _key: 'uf-1' }])) // perm
        .mockResolvedValueOnce(createMockCursor([null])); // parent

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

      // Permission check + parent check for each duplicate entry (4 queries total)
      mockDb.query
        .mockResolvedValueOnce(createMockCursor([{ _key: 'uf-1' }])) // perm folder-1 (first)
        .mockResolvedValueOnce(createMockCursor([null])) // parent of folder-1
        .mockResolvedValueOnce(createMockCursor([{ _key: 'uf-1' }])) // perm folder-1 (second)
        .mockResolvedValueOnce(createMockCursor([null])); // parent of folder-1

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
        .mockResolvedValueOnce(createMockCursor([null])) // parent of folder-1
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
        { _key: 'fc-1', _to: 'conversations/conv-1' },
        { _key: 'fc-2', _to: 'conversations/conv-2' },
        { _key: 'fc-3', _to: 'conversations/conv-3' }
      ];

      mockDb.query
        .mockResolvedValueOnce(createMockCursor([{ _key: 'uf-1' }])) // permission check
        .mockResolvedValueOnce(createMockCursor(conversationLinks)) // folder conversations
        .mockResolvedValueOnce(createMockCursor([])) // child folders (none)
        .mockResolvedValueOnce(createMockCursor([{ _key: 'conv-1' }])) // getConversationOwnerId (conv-1 exists)
        .mockResolvedValueOnce(createMockCursor([{ _key: 'conv-2' }])) // getConversationOwnerId (conv-2 exists)
        .mockResolvedValueOnce(createMockCursor([{ _key: 'conv-3' }])) // getConversationOwnerId (conv-3 exists)
        .mockResolvedValue(createMockCursor([])); // remaining queries (userFolders edge removal, etc.)

      const result = await chatHistoryService.deleteFolder('folder-1', 'user-1', true, 'user-1');

      expect(result).toBeDefined();
      expect(result.success).toBe(true);
      expect(result.conversationLinksDeleted).toBe(3);

      // Verify folderConversations.remove called for each link (3 times)
      const removeCalls = mockFolderConversations.remove.mock.calls;
      expect(removeCalls.length).toBeGreaterThanOrEqual(3);

      // Verify folders.remove called once for the folder itself
      expect(mockFolders.remove).toHaveBeenCalledWith('folder-1');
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

// ============================================================
// The ownership gates behind the id-addressed routes (#2466)
//
// ONE ownership-filtered read: the addressed id and the caller's owner
// edge compare inside the database, so a foreign id and a missing one
// arrive as the same empty answer. A transport failure rejects — an
// outage is never disguised as a record that does not exist.
// ============================================================
describe('The ownership gates (#2466)', () => {
  beforeEach(async () => {
    await chatHistoryService.init();
  });

  describe('getOwnedConversation', () => {
    it('filters the owner edge against the caller in one query', async () => {
      mockDb.query.mockResolvedValue(createMockCursor([{ _from: 'users/user-1' }]));

      const edge = await chatHistoryService.getOwnedConversation('conv-1', 'user-1');

      expect(edge).toEqual({ _from: 'users/user-1' });
      expect(mockDb.query).toHaveBeenCalledTimes(1);
      const [queryText, bindVars] = mockDb.query.mock.calls[0];
      expect(queryText).toContain('FOR edge IN userConversations');
      expect(queryText).toContain('FILTER edge._to == @conversationId AND edge._from == @userId');
      expect(bindVars).toEqual({ conversationId: 'conversations/conv-1', userId: 'users/user-1' });
    });

    it('normalizes a full document id to its key', async () => {
      mockDb.query.mockResolvedValue(createMockCursor([]));

      await chatHistoryService.getOwnedConversation('conversations/conv-1', 'user-1');

      const [, bindVars] = mockDb.query.mock.calls[0];
      expect(bindVars.conversationId).toBe('conversations/conv-1');
    });

    it('returns null when no owner edge matches (foreign or missing id)', async () => {
      mockDb.query.mockResolvedValue(createMockCursor([]));

      const edge = await chatHistoryService.getOwnedConversation('conv-1', 'user-1');

      expect(edge).toBeNull();
    });

    it('rejects on a transport failure instead of answering null', async () => {
      mockDb.query.mockRejectedValue(new Error('connection refused'));

      await expect(chatHistoryService.getOwnedConversation('conv-1', 'user-1')).rejects.toThrow('connection refused');
    });
  });

  describe('getOwnedFolder', () => {
    it('filters the folder owner edge against the caller in one query', async () => {
      mockDb.query.mockResolvedValue(createMockCursor([{ _from: 'users/user-1' }]));

      const edge = await chatHistoryService.getOwnedFolder('f-1', 'user-1');

      expect(edge).toEqual({ _from: 'users/user-1' });
      const [queryText, bindVars] = mockDb.query.mock.calls[0];
      expect(queryText).toContain('FOR edge IN userFolders');
      expect(queryText).toContain('FILTER edge._to == @folderId AND edge._from == @userId');
      expect(bindVars).toEqual({ folderId: 'folders/f-1', userId: 'users/user-1' });
    });

    it('returns null when no owner edge matches (foreign or missing id)', async () => {
      mockDb.query.mockResolvedValue(createMockCursor([]));

      const edge = await chatHistoryService.getOwnedFolder('f-1', 'user-1');

      expect(edge).toBeNull();
    });

    it('normalizes a full document id to its key, like its conversation twin', async () => {
      mockDb.query.mockResolvedValue(createMockCursor([]));

      await chatHistoryService.getOwnedFolder('folders/f-1', 'user-1');

      const [, bindVars] = mockDb.query.mock.calls[0];
      expect(bindVars.folderId).toBe('folders/f-1');
    });

    it('rejects on a transport failure instead of answering null', async () => {
      mockDb.query.mockRejectedValue(new Error('connection refused'));

      await expect(chatHistoryService.getOwnedFolder('f-1', 'user-1')).rejects.toThrow('connection refused');
    });
  });
});
