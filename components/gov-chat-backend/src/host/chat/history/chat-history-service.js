const { logger } = require('../../../../shared-lib');
const { NotFoundError, ForbiddenError, ValidationError } = require('../../../domain/errors');
const { traceQuery } = require('../../observability/db-tracing');
const { pickAllowedFields } = require('../../../domain/chat/history/conversation-fields');
const { paginationOf } = require('../../../domain/pagination');
const { assertPort } = require('../../../domain/port-check');
// The chat-history contract lives in its port (it composes the
// conversation-store surface plus its own three persistence needs).
const { PORT_MEMBERS } = require('../../../ports/chat-history');

/**
 * The service's public API for turning a finished query into a conversation.
 *
 * @typedef {Object} ConversationFromQueryResult
 * @property {Object} conversation - the created conversation document
 * @property {Object} userMessage - the user's first message
 * @property {Object} [assistantMessage] - present when a response text was given
 *
 * @typedef {Object} ChatHistoryApi
 * @property {(queryId: string, userId: string, options?: Object) => Promise<ConversationFromQueryResult>} createConversationFromQuery
 * @property {(queryId: string, conversationId: string, messageId: string, options?: {responseType?: string, confidenceScore?: number}) => Promise<Object>} linkQueryToConversation
 *   The service owns the defaults (responseType 'primary', confidence 1.0) and returns the stored edge as is; callers forward options untouched.
 * @property {(queryId: string, userId: string) => Promise<Array|{forbidden: true}|null>} findMessagesForQuery
 *   (array on success, { forbidden: true } when the query belongs to another user, null when it does not exist)
 */
// The two ownership-gate cores the conversation/folder twins share: the
// access assert (warn + the shared 404 that never distinguishes a foreign
// id from a missing one) and the ownership-filtered read (a truthy row when
// owned, null otherwise; a transport-class failure — an ArangoDB outage —
// propagates unchanged, never disguised as a record that does not exist).
async function assertOwnedAccess(hasAccess, kind, id, userKey) {
  if (!(await hasAccess(id, userKey))) {
    const Kind = kind.charAt(0).toUpperCase() + kind.slice(1);
    logger.warn(`User key ${userKey} has no access to ${kind} ${id}`);
    throw new NotFoundError(`${Kind} ${id} not found`);
  }
}

async function ownedRowOrNull(hasAccess, kind, id, userKey) {
  try {
    const owned = await hasAccess(id, userKey);
    return owned ? { _key: id } : null;
  } catch (error) {
    logger.error(`Error checking ${kind} ownership for ${id}:`, error);
    throw error;
  }
}

class ChatHistoryService {
  constructor() {
    if (ChatHistoryService.instance) {
      return ChatHistoryService.instance;
    }
    this.conversationStore = null; // the chat-history port's connector, injected by the host
    this.documentKey = null; // the ArangoDB id helper, injected by the host
    this.initialized = false;
    logger.info('ChatHistoryService constructor called');
    ChatHistoryService.instance = this;
    return this;
  }

  static getInstance() {
    if (!ChatHistoryService.instance) {
      ChatHistoryService.instance = new ChatHistoryService();
    }
    return ChatHistoryService.instance;
  }

  /**
   * Inject the chat-history port's connector (the ArangoDB adapter in
   * production, a test double in the suite). Shape-checked here so a
   * connector missing a member fails at wiring, naming it.
   * @param {Object} connector
   */
  setConnector(connector) {
    assertPort(connector, 'chat-history', PORT_MEMBERS);
    this.conversationStore = connector;
  }

  /**
   * Inject the document-key helper. The ArangoDB collection/key format is the
   * adapter's vocabulary, so the host provides the function from there rather
   * than this service importing the adapter.
   * @param {Object} helpers
   * @param {(id: string) => string} helpers.documentKey
   */
  setHelpers({ documentKey }) {
    if (typeof documentKey !== 'function') throw new TypeError('documentKey must be a function');
    this.documentKey = documentKey;
  }

  async init() {
    if (this.initialized) {
      logger.debug('ChatHistoryService already initialized, skipping');
      return;
    }
    // The connector is injected at composition (setConnector); init only
    // flips the flag. Initializing without one is a wiring defect.
    if (!this.conversationStore) {
      throw new TypeError('chat-history connector is not set');
    }
    if (!this.documentKey) {
      throw new TypeError('chat-history documentKey helper is not set');
    }
    this.initialized = true;
    logger.info('ChatHistoryService initialized successfully');
  }

  /**
   * Create a new conversation
   * @param {Object} conversationData - Conversation data
   * @returns {Promise<Object>} The created conversation
   */
  async createConversation(conversationData) {
    try {
      logger.info('Creating new conversation with data:', conversationData);

      if (!conversationData.userId) {
        logger.warn('Missing required user ID');
        throw new Error('User ID is required');
      }
      if (!conversationData.userKey) {
        // The ownership edge needs the document key; failing here beats a
        // saved conversation nobody can see (the edge save would reject).
        logger.warn('Missing required user key');
        throw new Error('User key is required');
      }

      let categoryName = '';
      if (conversationData.categoryId) {
        categoryName = (await this.conversationStore.findCategoryName(conversationData.categoryId)) || '';
        logger.info(`Resolved categoryId ${conversationData.categoryId} to name: ${categoryName}`);
      }

      const conversation = await this.conversationStore.saveConversation({
        title: conversationData.title || 'New Conversation',
        lastMessage: conversationData.initialMessage || '',
        created: conversationData.created || new Date().toISOString(),
        updated: conversationData.updated || new Date().toISOString(),
        isStarred: Boolean(conversationData.isStarred) || false,
        isArchived: Boolean(conversationData.isArchived) || false,
        category: categoryName,
        tags: Array.isArray(conversationData.tags) ? conversationData.tags : [],
        messageCount: conversationData.messageCount
      });
      logger.info(`Conversation created with key: ${conversation._key}`);

      await this.conversationStore.saveUserConversation({
        userKey: conversationData.userKey,
        conversationKey: conversation._key,
        role: conversationData.role
      });
      logger.info(`User ${conversationData.userId} linked to conversation ${conversation._key}`);

      // Same policy as the link sync: no edge without a resolved name.
      if (conversationData.categoryId && categoryName) {
        await this.conversationStore.saveConversationCategory({
          conversationKey: conversation._key,
          categoryId: conversationData.categoryId,
          relevanceScore: conversationData.relevanceScore
        });
        logger.info(`Conversation ${conversation._key} linked to category ${conversationData.categoryId}`);
      }

      return conversation;
    } catch (error) {
      logger.error('Error creating conversation:', error);
      throw error;
    }
  }

  /**
   * Add a message to a conversation
   * @param {Object} messageData - Message data
   * @returns {Promise<Object>} The created message
   */
  async addMessage(messageData) {
    try {
      logger.info(`Adding message to conversation ${messageData.conversationId}`);

      if (!messageData.conversationId || !messageData.content || !messageData.sender) {
        logger.warn('Missing required message data');
        throw new Error('conversationId, content, and sender are required');
      }
      if (typeof messageData.content !== 'string') {
        // The snippet below assumes a string; failing after the append would
        // leave a stored message behind a 500.
        logger.warn('Invalid message content type');
        throw new Error('content must be a string');
      }

      // Messages are stored under the bare key (the store normalizes it);
      // a full document id from a client must not create rows the reader can
      // never find.
      const convKey = this.documentKey(messageData.conversationId);

      const message = await this.conversationStore.appendMessage(messageData);
      logger.info(`Message created with key: ${message._key}`);

      // ---------------------------------------------------------
      // NEW: Link Reference Documents (Document Collection Compatible)
      // ---------------------------------------------------------
      if (messageData.metadata && Array.isArray(messageData.metadata.source_documents)) {
        const documents = [];
        for (const doc of messageData.metadata.source_documents) {
          // A malformed entry must not fail the already-stored message.
          if (!doc || typeof doc !== 'object') continue;
          const rawId = doc.document_id || doc.id;
          if (!rawId) continue;
          // An okf-concept source row carries its stable ids onto the
          // snapshot (the exact snake_case names the frontend's
          // translateSources reads), so a restored conversation's sidebar
          // re-resolves the concept through the existing conventions instead
          // of building a dead /api/files/<concept_id>/download URL. Legacy
          // document rows carry none of the identity keys.
          const okfIdentity =
            doc.source === 'okf-concept'
              ? {
                  source: 'okf-concept',
                  concept_id: doc.concept_id || null,
                  repo_id: doc.repo_id || null,
                  bundle_version: doc.bundle_version ?? null
                }
              : {};
          documents.push({
            fileId: rawId,
            // SNAPSHOT: display info stored at link time so the UI never
            // shows "Unknown Document".
            documentName: doc.document_name || doc.title || 'Unknown Document',
            fileName: doc.file_name || doc.document_name || 'Unknown File',
            url: doc.url || null,
            labels: doc.serviceLabels || doc.labels || [],
            categoryLabel: doc.categoryLabel || '',
            confidenceScore: doc.score || 0,
            ...okfIdentity
          });
        }

        // The message is already stored: a link failure is reported, never
        // propagated as a failed message.
        try {
          const { stored, failed } = await this.conversationStore.linkReferenceDocuments({
            conversationId: convKey,
            messageId: message._key,
            documents
          });
          for (const { fileId, reason } of failed) {
            logger.warn(`Failed to save conversationFile mapping for ${fileId}: ${reason}`);
          }
          if (stored > 0) {
            logger.info(`Linked ${stored} reference documents to conversation ${messageData.conversationId}`);
          }
        } catch (linkError) {
          logger.warn(
            `Reference-document linking failed for conversation ${messageData.conversationId}: ${linkError.message}`
          );
        }
      }
      // ---------------------------------------------------------

      // Link to originating query if provided
      if (messageData.queryId) {
        try {
          await this.conversationStore.appendQueryToConversation({
            queryId: messageData.queryId,
            messageId: message._key,
            responseType: messageData.responseType,
            confidenceScore: messageData.confidenceScore,
            userId: messageData.userId
          });
        } catch (error) {
          // The message is already persisted: failing the request would answer
          // 500 for a stored message, and a client retry would store it a
          // second time. The edge is healed when the query completes
          // (linkQueryToConversation's idempotent ensureMessageQueryLink).
          logger.warn(`Failed to create queryMessages edge for query ${messageData.queryId}: ${error.message}`);
        }
      }

      // Update conversation stats
      const snippet =
        messageData.content.length > 100 ? `${messageData.content.substring(0, 97)}...` : messageData.content;

      // Fire and forget. No retry: the increment is NOT idempotent (an
      // ambiguous failure would double-count), and reconciling the stats
      // projection is a separate concern (see the port's contract).
      this.conversationStore
        .touchConversationStats(convKey, snippet)
        .catch((err) => logger.warn(`Background stats update failed: ${err.message}`));

      return message;
    } catch (error) {
      logger.error(`Error adding message to conversation ${messageData.conversationId}:`, error);
      throw error;
    }
  }

  /**
   * Ownership gate for the by-id chat surfaces. Any role on the edge passes,
   * so access shared through the userConversations edge stays possible. A
   * caller without an edge gets the same 404 as a missing resource: the
   * answer must not tell the two apart.
   * @param {String} conversationId - Conversation ID
   * @param {String} userKey - Caller's ArangoDB user key
   */
  async assertConversationAccess(conversationId, userKey) {
    await assertOwnedAccess(this.conversationStore.hasConversationAccess, 'conversation', conversationId, userKey);
  }

  /**
   * The folder twin of {@link assertConversationAccess}.
   * @param {String} folderId - Folder ID
   * @param {String} userKey - Caller's ArangoDB user key
   */
  async assertFolderAccess(folderId, userKey) {
    await assertOwnedAccess(this.conversationStore.hasFolderAccess, 'folder', folderId, userKey);
  }

  /**
   * The caller's own conversation, read through ONE ownership-filtered
   * check (#2466): the addressed id and the caller's edge are compared
   * inside the connector, so a foreign id and a missing one arrive as the
   * same false answer and the route's 404 cannot tell them apart. The
   * userConversations edge — not a document field — is the ownership
   * record, and it stays true for conversations shared to the caller.
   *
   * @param {String} conversationId - The `conversations` doc key addressed.
   * @param {String} userKey - The authenticated caller's `users` doc key.
   * @returns {Promise<Object|null>} A truthy row when owned, null otherwise.
   */
  async getOwnedConversation(conversationId, userKey) {
    return ownedRowOrNull(this.conversationStore.hasConversationAccess, 'conversation', conversationId, userKey);
  }

  /**
   * The caller's own folder — the folder twin of getOwnedConversation
   * (#2466), reading the userFolders edge as the ownership record.
   *
   * @param {String} folderId - The `folders` doc key addressed.
   * @param {String} userKey - The authenticated caller's `users` doc key.
   * @returns {Promise<Object|null>} A truthy row when owned, null otherwise.
   */
  async getOwnedFolder(folderId, userKey) {
    return ownedRowOrNull(this.conversationStore.hasFolderAccess, 'folder', folderId, userKey);
  }

  /**
   * Get a conversation by ID
   * @param {String} conversationId - Conversation ID
   * @param {String} userKey - Caller's ArangoDB user key (ownership check)
   * @returns {Promise<Object>} Conversation details with messages
   */
  async getConversation(conversationId, userKey) {
    try {
      logger.info(`Getting conversation with ID: ${conversationId}`);

      await this.assertConversationAccess(conversationId, userKey);
      const detail = await this.conversationStore.findConversationDetail(conversationId);
      logger.info(
        `Found ${detail.messages.length} messages and ${detail.files.length} files for conversation ${conversationId}`
      );

      return detail;
    } catch (error) {
      logger.error(`Error getting conversation ${conversationId}:`, error);
      throw error;
    }
  }

  /**
   * Get all conversations for a user
   * @param {String} userId - User ID
   * @param {Object} options - Query options (limit, offset, filters).
   *   `userKey` is REQUIRED (the ArangoDB document key): the user edge is
   *   addressed as users/<userKey>, so a call without it matches nothing.
   * @returns {Promise<Object>} Conversations with pagination
   */
  async getUserConversations(userId, options = {}) {
    try {
      logger.info(`Getting conversations for user ${userId}`);

      // The document-id format is the connector's; the service logs the key.
      // userId is the identity (iss_sub), not the document key: a fallback
      // would silently match nothing whenever the two differ, so a missing key
      // is refused instead.
      const userKey = options.userKey;
      if (!userKey) {
        throw new ValidationError("userKey is required to list a user's conversations");
      }
      logger.info(`Using user key: ${userKey}`);

      const limit = options.limit || 20;
      const offset = options.offset || 0;
      const includeArchived = options.includeArchived || false;
      const filterStarred = options.filterStarred || false;
      const searchTerm = options.searchTerm || '';

      logger.info(`Executing conversation list for user key: ${userKey}`);
      const { conversations, totalCount } = await traceQuery(
        () =>
          this.conversationStore.findUserConversations(userKey, {
            limit,
            offset,
            includeArchived,
            filterStarred,
            searchTerm
          }),
        { collection: 'conversations', operation: 'FOR' }
      );
      logger.info(`Found ${conversations.length} conversations for user ${userKey}`);

      return {
        conversations,
        pagination: paginationOf(totalCount, limit, offset)
      };
    } catch (error) {
      logger.error(`Error getting conversations for user ${userId}:`, error);
      throw error;
    }
  }

  /**
   * Get conversation messages
   * @param {String} conversationId - Conversation ID
   * @param {Object} options - Query options (limit, offset, newestFirst)
   * @param {String} userKey - Caller's ArangoDB user key (ownership check)
   * @returns {Promise<Object>} Messages with pagination
   */
  async getConversationMessages(conversationId, options = {}, userKey) {
    try {
      logger.info(`Getting messages for conversation ${conversationId}`);

      await this.assertConversationAccess(conversationId, userKey);
      const limit = options.limit || 50;
      const offset = options.offset || 0;

      const { messages, totalCount } = await this.conversationStore.findConversationMessages(conversationId, {
        limit,
        offset,
        newestFirst: options.newestFirst
      });

      logger.info(`Found ${messages.length} messages for conversation ${conversationId}`);

      return {
        messages,
        pagination: paginationOf(totalCount, limit, offset)
      };
    } catch (error) {
      logger.error(`Error getting messages for conversation ${conversationId}:`, error);
      throw error;
    }
  }

  /**
   * Update conversation properties
   * @param {String} conversationId - Conversation ID
   * @param {Object} updateData - Properties to update
   * @returns {Promise<Object>} Updated conversation
   */
  async updateConversation(conversationId, updateData) {
    try {
      logger.info(`Updating conversation ${conversationId} with data:`, updateData);

      const allowedFields = ['title', 'isStarred', 'isArchived', 'tags', 'category'];

      // Filter out non-allowed fields, and treat null exactly like absent
      // (conversation-fields.pickAllowedFields states why).
      const filteredData = pickAllowedFields(updateData, allowedFields);

      // A categoryId patch replaces the edge AND the displayed name.
      if (updateData.categoryId) {
        const name = await this.conversationStore.findCategoryName(updateData.categoryId);
        // An unknown id must not erase the stored name.
        if (name) filteredData.category = name;
      }

      // The guard tests the PICKED fields: stamped first, `updated` would
      // always make the object non-empty and the guard could never fire.
      if (Object.keys(filteredData).length === 0) {
        logger.warn('No valid fields to update');
        // A client mistake, not a fault: name what the endpoint accepts.
        throw new ValidationError(
          `No valid fields to update (accepted: ${[...allowedFields, 'categoryId'].join(', ')})`
        );
      }

      // Always update the 'updated' timestamp
      filteredData.updated = new Date().toISOString();

      const updatedConv = await this.conversationStore.updateConversationFields(conversationId, filteredData);
      logger.info(`Conversation ${conversationId} updated successfully`);

      if (updateData.categoryId) {
        await this.conversationStore.replaceConversationCategory({
          conversationId,
          categoryId: updateData.categoryId,
          relevanceScore: updateData.relevanceScore
        });
        logger.info(`Conversation ${conversationId} category updated to ${updateData.categoryId}`);
      }

      return updatedConv;
    } catch (error) {
      logger.error(`Error updating conversation ${conversationId}:`, error);
      throw error;
    }
  }

  /**
   * Mark messages as read
   * @param {String} conversationId - Conversation ID
   * @param {Array<String>} messageIds - Optional array of message IDs to mark (if empty, mark all)
   * @returns {Promise<Object>} Result with count of updated messages
   */
  async markMessagesAsRead(conversationId, messageIds = []) {
    try {
      logger.info(`Marking messages as read for conversation ${conversationId}`);

      const result = await this.conversationStore.markMessagesAsRead(conversationId, messageIds);

      // Fire and forget: the timestamp update must not slow the response.
      if (result.count > 0) {
        this.conversationStore
          .touchUserConversation(conversationId)
          .then(() => logger.info(`Updated lastViewedAt for conversation ${conversationId} (background)`))
          .catch((err) => {
            logger.warn(`Background Task Failed: Could not update lastViewedAt for ${conversationId}: ${err.message}`);
          });
      }

      logger.info(`Marked ${result.count} messages as read in conversation ${conversationId}`);
      return result;
    } catch (error) {
      logger.error(`Error marking messages as read in conversation ${conversationId}:`, error);
      throw error;
    }
  }

  /**
   * Delete a conversation and all related messages
   * @param {String} conversationId - Conversation ID
   * @param {String} userId - User ID requesting the deletion (for validation)
   * @returns {Promise<Object>} Result with deleted counts
   */
  async deleteConversation(conversationId, userId, userKey) {
    try {
      logger.info(`Deleting conversation ${conversationId} for user ${userId}`);

      if (!(await this.conversationStore.hasConversationAccess(conversationId, userKey))) {
        throw new ForbiddenError('You do not have permission to delete this conversation');
      }

      const messagesDeleted = await this.conversationStore.deleteConversationGraph(conversationId);
      logger.info(`Conversation ${conversationId} deleted with ${messagesDeleted} messages`);

      return { conversationId, messagesDeleted, success: true };
    } catch (error) {
      logger.error(`Error deleting conversation ${conversationId}:`, error);
      throw error;
    }
  }

  /**
   * Delete ONE saved message of a conversation (the stale half of a retried
   * turn). The caller must hold an edge on the conversation; the
   * (conversation, message) pair is the guard, so a foreign message id
   * deletes nothing. Idempotent: an already-gone message reports
   * deleted=false, and the caller's re-ask never depends on this succeeding.
   * @param {String} conversationId - Conversation ID
   * @param {String} messageId - The saved message's key
   * @param {String} userKey - Caller's ArangoDB user key
   * @returns {Promise<Object>} { conversationId, messageId, deleted }
   */
  async deleteMessage(conversationId, messageId, userKey) {
    try {
      await this.assertConversationAccess(conversationId, userKey);
      const removed = await this.conversationStore.deleteMessageGraph(conversationId, messageId);
      logger.info(`Message ${messageId} of conversation ${conversationId} deleted: ${removed > 0}`);
      return { conversationId, messageId, deleted: removed > 0 };
    } catch (error) {
      logger.error(`Error deleting message ${messageId} of conversation ${conversationId}:`, error);
      throw error;
    }
  }

  /**
   * Purge every chat-history row of ONE user (the reset-data server half,
   * #1473): conversations, messages, folders and the user's queries (the
   * Q&A records carrying the feedback), in one transaction. The store owns
   * the AQL; this method owns the logging. Analytics rows are out of scope:
   * derived data, not chat history.
   * @param {String} userKey - Caller's ArangoDB user key
   * @param {String|null} issSub - Caller's iss_sub (the queries leg's owner
   *   filter; null skips that leg instead of matching ownerless queries)
   * @returns {Promise<Object>} The store's per-kind removal counts
   */
  async purgeChatData(userKey, issSub) {
    try {
      logger.info('ChatHistoryService.purge_chat_data_start', { userKey });
      const purged = await this.conversationStore.purgeUserChatGraph({ userKey, issSub });
      logger.info('ChatHistoryService.purge_chat_data_completed', { userKey, ...purged });
      return purged;
    } catch (error) {
      logger.error('ChatHistoryService.purge_chat_data_failed', {
        userKey,
        error: error.message,
        stack: error.stack
      });
      throw error;
    }
  }

  /**
   * Find messages related to a specific query, enforcing ownership.
   * @param {String} queryId - Query ID
   * @param {String} userId - Caller userId (iss_sub) for ownership validation
   * @returns {Promise<Array|Object|null>} Related messages array on success,
   *   `{ forbidden: true }` if the query exists but belongs to another user,
   *   or `null` if the query does not exist.
   */
  async findMessagesForQuery(queryId, userId) {
    try {
      logger.info(`Finding messages related to query ${queryId} for user ${userId}`);

      // Ownership + existence check: the store reads the owner, the service
      // keeps the policy.
      const { found, ownerId } = await this.conversationStore.findQueryOwner(queryId);
      if (!found) {
        logger.info(`Query ${queryId} not found`);
        return null;
      }
      if (ownerId !== userId) {
        logger.warn(
          ownerId == null
            ? `User ${userId} attempted to access query ${queryId}, which has no owner`
            : `User ${userId} attempted to access query ${queryId} owned by ${ownerId}`
        );
        return { forbidden: true };
      }

      const relatedMessages = await this.conversationStore.findMessagesForQuery(queryId);
      logger.info(`Found ${relatedMessages.length} messages related to query ${queryId}`);

      return relatedMessages;
    } catch (error) {
      logger.error(`Error finding messages for query ${queryId}:`, error);
      throw error;
    }
  }

  /**
   * Find the originating query for a message
   * @param {String} messageId - Message ID
   * @returns {Promise<Object|null>} Query information or null if not found
   */
  async findOriginatingQuery(messageId, userId) {
    try {
      logger.info(`Finding originating query for message ${messageId} for user ${userId}`);

      // Ownership + existence check: only the candidates' owners are read
      // before the full document. A foreign query and a missing one both
      // arrive as null (or no owner at all) - the caller answers one 404
      // for both.
      const ownerIds = await this.conversationStore.findMessageQueryOwner(messageId);
      if (ownerIds.length === 0) {
        logger.info(`No originating query found for message ${messageId}`);
        return null;
      }
      // A message can carry edges from more than one query, and the
      // engine's row order is not ours to assume - the gate asks whether
      // ANY candidate belongs to the caller. The fetch below re-filters by
      // owner, so the returned document is caller-owned by construction
      // whichever row order the engine picks. The refusal logs the caller,
      // never the owner: the owner's identity is the same fact the shared
      // 404 refuses to reveal over the wire.
      if (!ownerIds.includes(userId)) {
        logger.warn(`User ${userId} attempted to access a query of message ${messageId} they do not own`);
        return null;
      }

      // Bounded to the one row the caller consumes (LIMIT 1 in the store).
      const result = await this.conversationStore.findOriginatingQuery(messageId, userId);

      if (result) {
        logger.info(`Found originating query ${result.query._key} for message ${messageId}`);
      } else {
        logger.info(`No originating query found for message ${messageId}`);
      }

      return result;
    } catch (error) {
      logger.error(`Error finding originating query for message ${messageId}:`, error);
      // Only a read FAILURE reaches this catch: the genuine misses (no
      // candidate, foreign owner) returned null above. Swallowing a failure
      // into the same null would answer an ArangoDB outage as the shared
      // 404 and the client's retry would never fire - the error propagates
      // to the route's error path, which answers 5xx.
      throw error;
    }
  }

  /**
   * Link a query to a conversation
   * @param {String} queryId - Query ID
   * @param {String} conversationId - Conversation ID
   * @param {String} messageId - Message ID responding to the query
   * @param {Object} options - Additional options
   * @returns {Promise<Object>} Created relationship
   */
  async linkQueryToConversation(queryId, conversationId, messageId, options = {}) {
    try {
      logger.info(`Linking query ${queryId} to conversation ${conversationId} via message ${messageId}`);

      // Normalize once: every handle below (reads, ownership comparison,
      // category edge) is the bare document key, whatever id form arrived.
      const queryKey = this.documentKey(queryId);
      const conversationKey = this.documentKey(conversationId);
      const messageKey = this.documentKey(messageId);

      // Ensure all IDs exist
      const query = await this.conversationStore.findQuery(queryKey);
      await this.conversationStore.findConversation(conversationKey);
      const message = await this.conversationStore.findMessage(messageKey);

      // Check if message belongs to conversation
      if (message.conversationId !== conversationKey) {
        logger.warn(`Message ${messageId} does not belong to conversation ${conversationId}`);
        throw new Error('Message does not belong to the specified conversation');
      }

      // '' responseType means absent (||); a confidence of 0 is legal but a
      // non-numeric value is junk, not a score.
      const rawConfidence = options.confidenceScore;
      // Number('') is 0 and finite: an empty field is junk, not a score.
      const confidenceScore =
        rawConfidence != null && rawConfidence !== '' && Number.isFinite(Number(rawConfidence))
          ? Number(rawConfidence)
          : 1.0;
      const { created, link: edge } = await this.conversationStore.ensureMessageQueryLink({
        queryId: queryKey,
        messageId: messageKey,
        responseType: options.responseType || 'primary',
        confidenceScore
      });

      if (created) {
        logger.info(`Created link between query ${queryId} and message ${messageId}`);
      } else {
        logger.info(`Link between query ${queryId} and message ${messageId} already exists`);
      }

      // On BOTH paths: the edge can already exist (addMessage saved it) while
      // the conversation still lacks the query's category. The store's check
      // makes this idempotent, so a repeat call heals instead of skipping.
      if (query.categoryId) {
        const { linked, reason } = await this.conversationStore.ensureConversationCategory(
          conversationKey,
          query.categoryId
        );
        if (linked) {
          logger.info(`Updated conversation ${conversationKey} with category from query: ${query.categoryId}`);
        } else {
          logger.warn(`Category ${query.categoryId} not applied on query ${queryId} (${reason})`);
        }
      }

      return edge;
    } catch (error) {
      logger.error(`Error linking query ${queryId} to conversation ${conversationId}:`, error);
      throw error;
    }
  }

  /**
   * Search for conversations by text
   * @param {String} userId - User ID
   * @param {String} searchTerm - Text to search for
   * @param {Object} options - Search options
   * @returns {Promise<Array>} Matching conversations
   */
  async searchConversations(userId, searchTerm, options = {}) {
    try {
      logger.info(`Searching conversations for user ${userId} (term length=${String(searchTerm).length})`);

      // The connector owns the option defaults (and tolerates nullish VALUES).
      const results = await this.conversationStore.searchConversations(options.userKey, searchTerm, options);

      logger.info(`Found ${results.length} conversations matching the term for user ${userId}`);

      return results;
    } catch (error) {
      logger.error(`Error searching conversations for user ${userId}:`, error);
      throw error;
    }
  }

  /**
   * Get conversation statistics for a user
   * @param {String} userId - User ID
   * @returns {Promise<Object>} Conversation statistics
   */
  async getUserConversationStats(userId, userKey) {
    try {
      logger.info(`Getting conversation statistics for user ${userId}`);

      const stats = await this.conversationStore.getConversationStats(userKey);
      logger.info(`Retrieved conversation statistics for user ${userId}`);

      return (
        stats || {
          total: 0,
          active: 0,
          archived: 0,
          starred: 0,
          messageCount: 0,
          avgMessagesPerConversation: 0,
          categoryDistribution: [],
          timeDistribution: [],
          lastUpdated: new Date().toISOString()
        }
      );
    } catch (error) {
      logger.error(`Error getting conversation statistics for user ${userId}:`, error);
      throw error;
    }
  }

  /**
   * Create a conversation from a query
   * @param {String} queryId - Query ID
   * @param {String} userId - User ID
   * @param {Object} options - Additional options
   * @returns {Promise<Object>} The created conversation and message
   */
  async createConversationFromQuery(queryId, userId, options = {}) {
    try {
      logger.info(`Creating conversation from query ${queryId} for user ${userId}`);

      // The owner is checked BEFORE the document is read (#2468): a foreign
      // id and a missing one answer the same 404, and neither fetches the
      // document it may not see.
      const { found, ownerId } = await this.conversationStore.findQueryOwner(queryId);
      if (!found || ownerId !== userId) {
        logger.warn(`Query ${queryId} not found for user ${userId}`);
        throw new NotFoundError('Query not found');
      }
      // findQuery rejects with the domain 404 when the query is absent.
      const query = await this.conversationStore.findQuery(queryId);

      // Extract conversationTitle from options or use the query text (truncated if needed)
      const conversationTitle =
        options.title || (query.text.length > 50 ? `${query.text.substring(0, 47)}...` : query.text);

      // Create conversation
      const conversationData = {
        userId: userId,
        userKey: options.userKey,
        title: conversationTitle,
        lastMessage: query.text,
        categoryId: query.categoryId,
        created: query.timestamp,
        updated: new Date().toISOString(),
        messageCount: 0,
        isStarred: false,
        isArchived: false,
        category: options.category || '',
        tags: options.tags || []
      };

      const conversation = await this.createConversation(conversationData);

      // Add the user query as the first message
      const userMessage = await this.addMessage({
        conversationId: conversation._key,
        content: query.text,
        timestamp: query.timestamp,
        sender: 'user',
        readStatus: true,
        userId: userId
      });

      // If there's a response in options, add it as the assistant's message
      if (options.responseText) {
        const assistantMessage = await this.addMessage({
          conversationId: conversation._key,
          content: options.responseText,
          timestamp: new Date().toISOString(),
          sender: 'assistant',
          readStatus: false,
          queryId: queryId,
          userId: userId,
          responseType: 'primary'
        });

        // Link query to the assistant's message. The conversation and both
        // messages are already stored: a link failure must not answer 500
        // (a client retry would create a SECOND conversation with duplicate
        // messages), and the link is idempotent if it is retried.
        try {
          await this.linkQueryToConversation(queryId, conversation._key, assistantMessage._key, {
            responseType: 'primary'
          });
        } catch (linkError) {
          logger.warn(`Failed to link query ${queryId} to conversation ${conversation._key}: ${linkError.message}`);
        }

        logger.info(`Created conversation ${conversation._key} from query ${queryId} with response`);

        return {
          conversation,
          userMessage,
          assistantMessage
        };
      } else {
        logger.info(`Created conversation ${conversation._key} from query ${queryId} without response`);

        return {
          conversation,
          userMessage
        };
      }
    } catch (error) {
      logger.error(`Error creating conversation from query ${queryId}:`, error);
      throw error;
    }
  }

  /**
   * Get recent conversations
   * @param {String} userId - User ID
   * @param {Number} [limit] - Maximum number of conversations to return (the
   *   connector defaults 5)
   * @param {String} userKey - ArangoDB _key for edge operations. In practice
   *   required: the connector treats a null key as "match nothing" and the
   *   list comes back empty (see #2490).
   * @returns {Promise<Array>} Recent conversations
   */
  async getRecentConversations(userId, limit, userKey) {
    try {
      logger.info(`Getting recent conversations for user ${userId}`);

      const conversations = await this.conversationStore.findRecentConversations(userKey, limit);
      logger.info(`Found ${conversations.length} recent conversations for user ${userId}`);

      return conversations;
    } catch (error) {
      logger.error(`Error getting recent conversations for user ${userId}:`, error);
      throw error;
    }
  }

  /**
   * Create a new folder
   * @param {Object} folderData - Folder data
   * @returns {Promise<Object>} The created folder
   */
  async createFolder(folderData) {
    try {
      logger.info('Creating new folder with data:', folderData);

      if (!folderData.userId) {
        logger.warn('Missing required user ID');
        throw new Error('User ID is required');
      }
      if (!folderData.userKey) {
        logger.warn('Missing required user key');
        throw new Error('User key is required');
      }

      // Every field the route collected is forwarded: dropping them stored a
      // subfolder as a root one.
      const folder = await this.conversationStore.createFolder({
        ...folderData,
        name: folderData.name || 'New Folder',
        order: folderData.order !== undefined ? Number(folderData.order) : undefined
      });
      logger.info(`Folder created with key: ${folder._key}`);
      logger.info(`User ${folderData.userId} linked to folder ${folder._key}`);

      return folder;
    } catch (error) {
      logger.error('Error creating folder:', error);
      throw error;
    }
  }

  /**
   * Get a folder by ID
   * @param {String} folderId - Folder ID
   * @param {String} userKey - Caller's ArangoDB user key (ownership check)
   * @returns {Promise<Object>} Folder details with conversations
   */
  async getFolder(folderId, userKey) {
    try {
      logger.info(`Getting folder with ID: ${folderId}`);

      await this.assertFolderAccess(folderId, userKey);
      const detail = await this.conversationStore.findFolderDetail(folderId);
      logger.info(`Found ${detail.conversations?.length ?? 0} conversations for folder ${folderId}`);

      return detail;
    } catch (error) {
      logger.error(`Error getting folder ${folderId}:`, error);
      throw error;
    }
  }

  /**
   * Get all folders for a user
   * @param {String} userId - User ID
   * @param {Object} options - Query options (includeArchived, etc.)
   * @returns {Promise<Array>} User's folders
   */
  async getUserFolders(userId, options = {}) {
    try {
      logger.info(`Getting folders for user ${userId}`);

      // Edge operations address the user document by key; see #2490 for the
      // userId/userKey mismatch.
      const userKey = options.userKey;
      const folders = await this.conversationStore.findUserFolders(userKey, {
        includeArchived: options.includeArchived,
        // Empty string means root, a convention the caller carries; the
        // connector's default only covers undefined.
        parentFolderId: options.parentFolderId || null
      });

      logger.info(`Found ${folders.length} folders for user ${userId}`);
      return folders;
    } catch (error) {
      logger.error(`Error getting folders for user ${userId}:`, error);
      throw error;
    }
  }

  /**
   * Count the folders a user's folder list would return.
   * @param {String} userId - User ID
   * @param {Object} options - The same filters as getUserFolders
   * @returns {Promise<Number>} The folder count
   */
  async countUserFolders(userId, options = {}) {
    try {
      logger.info(`Counting folders for user ${userId}`);
      return await this.conversationStore.countUserFolders(options.userKey, {
        includeArchived: options.includeArchived,
        parentFolderId: options.parentFolderId || null
      });
    } catch (error) {
      logger.error(`Error counting folders for user ${userId}:`, error);
      throw error;
    }
  }

  /**
   * Update folder properties
   * @param {String} folderId - Folder ID
   * @param {Object} updateData - Properties to update
   * @returns {Promise<Object>} Updated folder
   */
  async updateFolder(folderId, updateData, userKey) {
    try {
      logger.info(`Updating folder ${folderId} with data:`, updateData);

      // Ownership: the route authenticates, the service decides (unlike
      // deleteFolder and the membership writes, this path used to trust the id).
      if (!(await this.conversationStore.hasFolderAccess(folderId, userKey))) {
        logger.warn(`User key ${userKey} has no access to folder ${folderId}`);
        throw new ForbiddenError('You do not have permission to access this folder');
      }

      const allowedFields = ['name', 'description', 'isArchived', 'color', 'icon', 'parentFolderId', 'order'];

      // Filter out non-allowed fields, and treat null exactly like absent
      // (conversation-fields.pickAllowedFields states why).
      const filteredData = pickAllowedFields(updateData, allowedFields);

      // The guard tests the PICKED fields: stamped first, `updated` would
      // always make the object non-empty and the guard could never fire.
      if (Object.keys(filteredData).length === 0) {
        logger.warn('No valid fields to update');
        throw new Error('No valid fields to update');
      }

      // Always update the 'updated' timestamp
      filteredData.updated = new Date().toISOString();

      const updatedFolder = await this.conversationStore.updateFolder(folderId, filteredData);
      logger.info(`Folder ${folderId} updated successfully`);

      return updatedFolder;
    } catch (error) {
      logger.error(`Error updating folder ${folderId}:`, error);
      throw error;
    }
  }

  /**
   * Delete a folder and all related links
   * @param {String} folderId - Folder ID
   * @param {String} userId - User ID requesting the deletion (for validation)
   * @param {Boolean} deleteContents - Whether to delete conversations in the folder
   * @returns {Promise<Object>} Result with deleted counts
   */
  async deleteFolder(folderId, userId, deleteContents = false, userKey, visited = new Set()) {
    try {
      // The entry folder counts as visited: a cycle back to it would otherwise
      // delete it twice and fail the outer removal.
      visited.add(folderId);
      logger.info(`Deleting folder ${folderId} for user ${userId}, deleteContents: ${deleteContents}`);

      // Verify the user has permission to delete this folder
      if (!(await this.conversationStore.hasFolderAccess(folderId, userKey))) {
        logger.warn(`User ${userId} does not have permission to delete folder ${folderId}`);
        throw new ForbiddenError('You do not have permission to delete this folder');
      }

      // Independent reads: one latency unit.
      const [conversationLinks, childFolders] = await Promise.all([
        this.conversationStore.findFolderConversationLinks(folderId),
        this.conversationStore.findChildFolderKeys(folderId)
      ]);

      // The contained work runs BEFORE the folder transaction: a conversation
      // or child deletion owns its own transaction and must never interleave
      // with this one (a nested transaction on the same collections deadlocks).
      if (deleteContents) {
        for (const link of conversationLinks) {
          try {
            await this.deleteConversation(link.conversationId, userId, userKey);
          } catch (error) {
            logger.warn(`Error deleting conversation ${link.conversationId}: ${error.message}`);
          }
        }
        for (const childKey of childFolders) {
          if (visited.has(childKey)) {
            logger.warn(`Folder cycle at ${childKey}: skipping its recursive deletion`);
            continue;
          }
          try {
            await this.deleteFolder(childKey, userId, deleteContents, userKey, visited);
          } catch (error) {
            logger.warn(`Error deleting child folder ${childKey}: ${error.message}`);
          }
        }
      }

      // One transaction owns the folder's own removal; nothing runs inside it.
      // The graph delete sweeps the folder's membership edges itself, so a
      // link added after the read above cannot survive as a dangling edge.
      await this.conversationStore.deleteFolderGraph({ folderId });

      logger.info(`Folder ${folderId} deleted with ${conversationLinks.length} conversation links`);

      return {
        folderId,
        conversationLinksDeleted: conversationLinks.length,
        childFoldersAffected: childFolders.length,
        success: true
      };
    } catch (error) {
      logger.error(`Error deleting folder ${folderId}:`, error);
      throw error;
    }
  }

  /**
   * Add a conversation to a folder
   * @param {String} folderId - Folder ID
   * @param {String} conversationId - Conversation ID
   * @param {String} userId - User ID making the request (for validation)
   * @returns {Promise<Object>} Created relationship
   */
  async addConversationToFolder(folderId, conversationId, userId, userKey) {
    try {
      logger.info(`Adding conversation ${conversationId} to folder ${folderId}`);

      // Permissions: the store reads, the service decides.
      if (!(await this.conversationStore.hasFolderAccess(folderId, userKey))) {
        logger.warn(`User ${userId} does not have permission to access folder ${folderId}`);
        throw new ForbiddenError('You do not have permission to access this folder');
      }
      if (!(await this.conversationStore.hasConversationAccess(conversationId, userKey))) {
        logger.warn(`User ${userId} does not have permission to access conversation ${conversationId}`);
        throw new ForbiddenError('You do not have permission to access this conversation');
      }

      // A conversation lives in at most one folder: move it when it is in
      // another one already.
      const existingLink = await this.conversationStore.findMembershipEdgeByConversation(conversationId);
      if (existingLink) {
        if (existingLink._from === `folders/${this.documentKey(folderId)}`) {
          logger.info(`Conversation ${conversationId} is already in folder ${folderId}`);
          return existingLink;
        }
        await this.conversationStore.removeFolderConversation(existingLink._key);
        logger.info(`Conversation ${conversationId} removed from folder ${existingLink._from.split('/')[1]}`);
      }

      const edge = await this.conversationStore.saveFolderConversation({
        folderId,
        conversationId,
        addedBy: userId
      });

      logger.info(`Conversation ${conversationId} added to folder ${folderId}`);

      return edge;
    } catch (error) {
      logger.error(`Error adding conversation ${conversationId} to folder ${folderId}:`, error);
      throw error;
    }
  }

  /**
   * Remove a conversation from a folder
   * @param {String} folderId - Folder ID
   * @param {String} conversationId - Conversation ID
   * @param {String} userId - User ID making the request (for validation)
   * @returns {Promise<Object>} Result of the operation
   */
  async removeConversationFromFolder(folderId, conversationId, userId, userKey) {
    try {
      logger.info(`Removing conversation ${conversationId} from folder ${folderId}`);

      if (!(await this.conversationStore.hasFolderAccess(folderId, userKey))) {
        logger.warn(`User ${userId} does not have permission to access folder ${folderId}`);
        throw new ForbiddenError('You do not have permission to access this folder');
      }

      const link = await this.conversationStore.findMembershipEdgeInFolder(folderId, conversationId);
      if (!link) {
        logger.warn(`Conversation ${conversationId} not found in folder ${folderId}`);
        throw new NotFoundError('Conversation not found in this folder');
      }

      await this.conversationStore.removeFolderConversation(link._key);
      logger.info(`Conversation ${conversationId} removed from folder ${folderId}`);

      return {
        folderId,
        conversationId,
        success: true
      };
    } catch (error) {
      logger.error(`Error removing conversation ${conversationId} from folder ${folderId}:`, error);
      throw error;
    }
  }

  /**
   * Search for folders by name
   * @param {String} userId - User ID
   * @param {String} searchTerm - Text to search for
   * @param {Object} options - Search options
   * @returns {Promise<Array>} Matching folders
   */
  async searchFolders(userId, searchTerm, options = {}) {
    try {
      logger.info(`Searching folders for user ${userId} (term length=${String(searchTerm).length})`);

      const results = await this.conversationStore.searchFolders(options.userKey, searchTerm, options);

      logger.info(`Found ${results.length} folders matching the term for user ${userId}`);

      return results;
    } catch (error) {
      logger.error(`Error searching folders for user ${userId}:`, error);
      throw error;
    }
  }

  /**
   * Move a conversation between folders
   * @param {String} conversationId - Conversation ID
   * @param {String} sourceFolderId - Source folder ID (null for root)
   * @param {String} targetFolderId - Target folder ID (null for root)
   * @param {String} userId - User iss_sub making the request
   * @param {String} userKey - ArangoDB _key for edge operations
   * @returns {Promise<Object>} Result of the operation
   */
  async moveConversation(conversationId, sourceFolderId, targetFolderId, userId, userKey) {
    try {
      logger.info(
        `Moving conversation ${conversationId} from folder ${sourceFolderId || 'root'} to ${targetFolderId || 'root'}`
      );

      if (!(await this.conversationStore.hasConversationAccess(conversationId, userKey))) {
        logger.warn(`User ${userId} does not have permission to access conversation ${conversationId}`);
        throw new ForbiddenError('You do not have permission to access this conversation');
      }
      if (targetFolderId && !(await this.conversationStore.hasFolderAccess(targetFolderId, userKey))) {
        logger.warn(`User ${userId} does not have permission to access folder ${targetFolderId}`);
        throw new ForbiddenError('You do not have permission to access the target folder');
      }

      const { noChangesNeeded, sourceFolderId: previousFolderId } =
        await this.conversationStore.moveConversationMembership({
          conversationId,
          targetFolderId: targetFolderId || null,
          addedBy: userId
        });

      if (noChangesNeeded) {
        logger.info(`Conversation ${conversationId}: no change needed`);
      } else if (!targetFolderId) {
        logger.info(`Conversation ${conversationId} removed from folder and moved to root`);
      } else if (previousFolderId) {
        logger.info(`Conversation ${conversationId} moved from folder ${previousFolderId} to ${targetFolderId}`);
      } else {
        logger.info(`Conversation ${conversationId} moved from root to folder ${targetFolderId}`);
      }

      return {
        conversationId,
        sourceFolderId: previousFolderId,
        targetFolderId,
        success: true,
        ...(noChangesNeeded ? { noChangesNeeded: true } : {})
      };
    } catch (error) {
      logger.error(`Error moving conversation ${conversationId}:`, error.stack || error);
      throw error;
    }
  }

  /**
   * Find the folder containing a conversation
   * @param {String} conversationId - Conversation ID
   * @returns {Promise<Object|null>} Folder information or null if not in a folder
   */
  async findConversationFolder(conversationId) {
    try {
      logger.info(`Finding folder for conversation ${conversationId}`);

      const result = await this.conversationStore.findConversationFolder(conversationId);
      if (result) {
        logger.info(`Found folder ${result._key} containing conversation ${conversationId}`);
      } else {
        logger.info(`Conversation ${conversationId} is not in any folder`);
      }

      return result || null;
    } catch (error) {
      logger.error(`Error finding folder for conversation ${conversationId}:`, error);
      return null;
    }
  }

  /**
   * Get folder path (breadcrumbs)
   * @param {String} folderId - Folder ID
   * @returns {Promise<Array>} Array of folders representing the path, starting from root
   */
  async getFolderPath(folderId) {
    try {
      logger.info(`Getting path for folder ${folderId}`);

      const path = await this.conversationStore.findFolderPath(folderId);

      logger.info(`Found path with ${path.length} folders for folder ${folderId}`);
      return path;
    } catch (error) {
      logger.error(`Error getting path for folder ${folderId}:`, error);
      throw error;
    }
  }

  /**
   * Reorder folders
   * @param {String} userId - User ID
   * @param {Array} folderOrders - Array of {folderId, order} objects
   * @param {String} parentFolderId - Parent folder ID (null for root folders)
   * @returns {Promise<Object>} Result of the operation
   */
  async reorderFolders(userId, folderOrders, parentFolderId = null, userKey) {
    try {
      logger.info(`Reordering folders for user ${userId} under parent ${parentFolderId || 'root'}`);

      if (!Array.isArray(folderOrders) || folderOrders.length === 0) {
        throw new Error('Invalid folder orders array');
      }

      // The access check stays here; the parent invariant is owned by the
      // transaction (it re-checks at write time).
      for (const item of folderOrders) {
        if (!(await this.conversationStore.hasFolderAccess(item.folderId, userKey))) {
          logger.warn(`User ${userId} does not have permission to access folder ${item.folderId}`);
          throw new ForbiddenError(`You do not have permission to access folder ${item.folderId}`);
        }
      }

      await this.conversationStore.applyFolderOrder(
        folderOrders.map((item) => ({ folderId: item.folderId, order: item.order })),
        parentFolderId || null
      );
      logger.info(`Successfully reordered ${folderOrders.length} folders`);

      return {
        updatedFolders: folderOrders.length,
        success: true
      };
    } catch (error) {
      logger.error(`Error reordering folders for user ${userId}:`, error);
      throw error;
    }
  }
}
const chatHistoryService = ChatHistoryService.getInstance();
module.exports = chatHistoryService;
