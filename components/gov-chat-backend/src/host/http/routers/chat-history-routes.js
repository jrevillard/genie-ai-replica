const express = require('express');
const router = express.Router();
const { keycloakAuthMiddleware } = require('../middleware/keycloak-auth-middleware');
const { clientFacingMetadata } = require('../../../../services/agent-run-contract');
const { logger } = require('../../../../shared-lib');
const { parsePositiveInt } = require('../../../../shared-lib');
const { AppError } = require('../../../domain/errors');

module.exports = (chatHistoryService) => {
  // The caller id, or null after answering the router's ONE 401.
  //
  // ONE status for ONE request state: a request whose authenticated user
  // carries no `iss_sub` is UNAUTHENTICATED, and every guarded route in
  // this router answers the same 401 `{error:'UNAUTHENTICATED'}` body
  // (#2426). The answer lives HERE, once — a route's whole guard is
  // `const userId = callerIdOr401(req, res); if (userId === null) return;`
  // — so the contract cannot drift per route and the next body change is
  // one edit, not a twenty-site sweep.
  function callerIdOr401(req, res) {
    const userId = req.user?.iss_sub;
    if (!userId) {
      logger.warn('No user context — JWT middleware should have populated req.user.iss_sub');
      res.status(401).json({ error: 'UNAUTHENTICATED', message: 'User not authenticated' });
      return null;
    }
    return userId;
  }

  // The id-addressed routes' ownership gate (#2466): the addressed record
  // must belong to the caller before the route reads or writes it. A
  // foreign id and a missing one share the route's ONE 404 — neither the
  // service action nor its answer distinguishes them. The gate answers
  // the default body; the routes whose 404 body differs (the
  // not-in-folder lookup, the re-parent target) read
  // getOwnedConversation/getOwnedFolder directly and keep their own.
  async function ownedConversationOr404(req, res, conversationId) {
    const owned = await chatHistoryService.getOwnedConversation(conversationId, req.user._key);
    if (!owned) {
      res.status(404).json({ message: 'Conversation not found' });
      return false;
    }
    return true;
  }

  async function ownedFolderOr404(req, res, folderId, message = 'Folder not found') {
    const owned = await chatHistoryService.getOwnedFolder(folderId, req.user._key);
    if (!owned) {
      res.status(404).json({ message });
      return false;
    }
    return true;
  }

  // Apply authentication middleware to all routes
  router.use(keycloakAuthMiddleware.authenticate);

  /**
   * @swagger
   * "/api/chat/conversations":
   *   get:
   *     summary: Get user conversations
   *     description: Retrieves all conversations for the authenticated user with pagination and filtering options
   *     tags: [Chat History]
   *     parameters:
   *       - in: query
   *         name: limit
   *         schema:
   *           type: integer
   *           default: 20
   *         description: Maximum number of conversations to return
   *       - in: query
   *         name: offset
   *         schema:
   *           type: integer
   *           default: 0
   *         description: Number of records to skip for pagination
   *       - in: query
   *         name: includeArchived
   *         schema:
   *           type: boolean
   *           default: false
   *         description: Whether to include archived conversations
   *       - in: query
   *         name: filterStarred
   *         schema:
   *           type: boolean
   *           default: false
   *         description: Filter to show only starred conversations
   *       - in: query
   *         name: searchTerm
   *         schema:
   *           type: string
   *         description: Text to search for in conversation titles or messages
   *     responses:
   *       200:
   *         description: List of conversations with pagination details
   *       401:
   *         description: Unauthorized
   *       500:
   *         description: Server error
   */
  router.get('/conversations', async (req, res, next) => {
    try {
      const userId = callerIdOr401(req, res);

      if (userId === null) return;

      const userKey = req.user._key;

      const limit = parsePositiveInt(req.query.limit, 20, { min: 1, max: 100 });
      const offset = parsePositiveInt(req.query.offset, 0, { min: 0 });
      const includeArchived = req.query.includeArchived === 'true';
      const filterStarred = req.query.filterStarred === 'true';
      const searchTerm = req.query.searchTerm || '';

      logger.info(
        `Getting conversations for user ${userId} with filters - includeArchived: ${includeArchived}, filterStarred: ${filterStarred}, searchTerm: "${searchTerm}"`
      );

      const options = {
        limit,
        offset,
        includeArchived,
        filterStarred,
        searchTerm,
        userKey
      };

      const result = await chatHistoryService.getUserConversations(userId, options);
      res.json(result);
    } catch (error) {
      logger.error(`Error getting user conversations: ${error.message}`, { stack: error.stack });
      next(error);
    }
  });

  /**
   * @swagger
   * "/api/chat/conversations/{conversationId}":
   *   get:
   *     summary: Get conversation details
   *     description: Retrieves a specific conversation including its messages
   *     tags: [Chat History]
   *     parameters:
   *       - in: path
   *         name: conversationId
   *         required: true
   *         schema:
   *           type: string
   *         description: ID of the conversation to retrieve
   *     responses:
   *       200:
   *         description: Conversation details with messages
   *       401:
   *         description: Unauthorized
   *       404:
   *         description: Conversation not found
   *       500:
   *         description: Server error
   */
  router.get('/conversations/:conversationId', async (req, res, next) => {
    try {
      const { conversationId } = req.params;

      const userId = callerIdOr401(req, res);

      if (userId === null) return;

      if (!(await ownedConversationOr404(req, res, conversationId))) return;

      logger.info(`Getting conversation ${conversationId}`);

      const conversation = await chatHistoryService.getConversation(conversationId, req.user._key);

      if (!conversation) {
        logger.warn(`Conversation ${conversationId} not found`);
        return res.status(404).json({ message: 'Conversation not found' });
      }

      res.json(conversation);
    } catch (error) {
      logger.error(`Error getting conversation ${req.params.conversationId}: ${error.message}`, { stack: error.stack });
      next(error);
    }
  });

  /**
   * @swagger
   * "/api/chat/conversations":
   *   post:
   *     summary: Create a new conversation
   *     description: Creates a new chat conversation
   *     tags: [Chat History]
   *     requestBody:
   *       required: true
   *       content:
   *         application/json:
   *           schema:
   *             type: object
   *             required:
   *               - title
   *             properties:
   *               title:
   *                 type: string
   *                 description: Title of the conversation
   *               categoryId:
   *                 type: string
   *                 description: ID of the service category
   *               initialMessage:
   *                 type: string
   *                 description: Initial message to include in the conversation
   *               tags:
   *                 type: array
   *                 items:
   *                   type: string
   *                 description: Tags associated with the conversation
   *     responses:
   *       201:
   *         description: Conversation created successfully
   *       401:
   *         description: Unauthorized
   *       500:
   *         description: Server error
   */
  router.post('/conversations', async (req, res, next) => {
    try {
      const userId = callerIdOr401(req, res);

      if (userId === null) return;

      const userKey = req.user._key;

      const { title, categoryId, initialMessage, tags } = req.body;

      logger.info(`Creating new conversation for user ${userId} with title "${title}"`);

      const conversationData = {
        userId: userId,
        userKey,
        title: title || 'New Conversation',
        categoryId,
        tags: tags || [],
        created: new Date().toISOString(),
        updated: new Date().toISOString(),
        // messageCount is addMessage's: seeding it here double-counted
        // the initial message.
        isStarred: false,
        isArchived: false
      };

      const conversation = await chatHistoryService.createConversation(conversationData);

      if (initialMessage) {
        const initial = await chatHistoryService.addMessage({
          conversationId: conversation._key,
          content: initialMessage,
          sender: 'user',
          userId: userId
        });
        // The response is the client's first render: it must show the stored
        // message, not an empty conversation. The count comes from the write
        // above, not from a re-read the background stats touch would race.
        conversation.messageCount = (conversation.messageCount ?? 0) + 1;
        // The stored first question's key: a retry of the first failed
        // exchange deletes that saved half through it (the client never
        // posted this message itself, so it has no other way to know it).
        conversation.initialMessageId = initial._key;
      }

      res.status(201).json(conversation);
    } catch (error) {
      logger.error(`Error creating conversation: ${error.message}`, { stack: error.stack });
      next(error);
    }
  });

  /**
   * @swagger
   * "/api/chat/conversations/{conversationId}":
   *   patch:
   *     summary: Update conversation
   *     description: Updates conversation properties like title, starred status, etc.
   *     tags: [Chat History]
   *     parameters:
   *       - in: path
   *         name: conversationId
   *         required: true
   *         schema:
   *           type: string
   *         description: ID of the conversation to update
   *     requestBody:
   *       required: true
   *       content:
   *         application/json:
   *           schema:
   *             type: object
   *             properties:
   *               title:
   *                 type: string
   *                 description: New title for the conversation
   *               isStarred:
   *                 type: boolean
   *                 description: Star status
   *               isArchived:
   *                 type: boolean
   *                 description: Archive status
   *               tags:
   *                 type: array
   *                 items:
   *                   type: string
   *                 description: Tags for the conversation
   *               categoryId:
   *                 type: string
   *                 description: ID of the service category
   *     responses:
   *       200:
   *         description: Conversation updated successfully
   *       401:
   *         description: Unauthorized
   *       404:
   *         description: Conversation not found
   *       500:
   *         description: Server error
   */
  router.patch('/conversations/:conversationId', async (req, res, next) => {
    try {
      const { conversationId } = req.params;

      const userId = callerIdOr401(req, res);

      if (userId === null) return;

      const updateData = { ...req.body, userId: userId };

      if (!(await ownedConversationOr404(req, res, conversationId))) return;

      logger.info(`Updating conversation ${conversationId} with data:`, updateData);

      const updatedConversation = await chatHistoryService.updateConversation(conversationId, updateData);
      res.json(updatedConversation);
    } catch (error) {
      logger.error(`Error updating conversation ${req.params.conversationId}: ${error.message}`, {
        stack: error.stack
      });
      next(error);
    }
  });

  /**
   * @swagger
   * "/api/chat/conversations/{conversationId}":
   *   delete:
   *     summary: Delete conversation
   *     description: Deletes a conversation and all associated messages
   *     tags: [Chat History]
   *     parameters:
   *       - in: path
   *         name: conversationId
   *         required: true
   *         schema:
   *           type: string
   *         description: ID of the conversation to delete
   *     responses:
   *       200:
   *         description: Conversation deleted successfully
   *       401:
   *         description: Unauthorized
   *       403:
   *         description: Forbidden - user doesn't have permission to delete this conversation
   *       404:
   *         description: Conversation not found
   *       500:
   *         description: Server error
   */
  router.delete('/conversations/:conversationId', async (req, res, next) => {
    try {
      const { conversationId } = req.params;

      const userId = callerIdOr401(req, res);

      if (userId === null) return;

      const userKey = req.user._key;

      logger.info(`Deleting conversation ${conversationId} for user ${userId}`);

      const result = await chatHistoryService.deleteConversation(conversationId, userId, userKey);
      res.json(result);
    } catch (error) {
      logger.error(`Error deleting conversation ${req.params.conversationId}: ${error.message}`, {
        stack: error.stack
      });
      next(error);
    }
  });

  /**
   * @swagger
   * "/api/chat/conversations/{conversationId}/messages":
   *   get:
   *     summary: Get conversation messages
   *     description: Retrieves messages for a specific conversation with pagination
   *     tags: [Chat History]
   *     parameters:
   *       - in: path
   *         name: conversationId
   *         required: true
   *         schema:
   *           type: string
   *         description: ID of the conversation
   *       - in: query
   *         name: limit
   *         schema:
   *           type: integer
   *           default: 50
   *         description: Maximum number of messages to return
   *       - in: query
   *         name: offset
   *         schema:
   *           type: integer
   *           default: 0
   *         description: Number of records to skip for pagination
   *       - in: query
   *         name: newestFirst
   *         schema:
   *           type: boolean
   *           default: false
   *         description: Sort messages with newest first
   *     responses:
   *       200:
   *         description: List of messages with pagination details
   *       401:
   *         description: Unauthorized
   *       404:
   *         description: Conversation not found
   *       500:
   *         description: Server error
   */
  router.get('/conversations/:conversationId/messages', async (req, res, next) => {
    try {
      const { conversationId } = req.params;

      const userId = callerIdOr401(req, res);

      if (userId === null) return;

      if (!(await ownedConversationOr404(req, res, conversationId))) return;

      const limit = parsePositiveInt(req.query.limit, 50, { min: 1, max: 100 });
      const offset = parsePositiveInt(req.query.offset, 0, { min: 0 });
      const newestFirst = req.query.newestFirst === 'true';

      logger.info(
        `Getting messages for conversation ${conversationId} with limit ${limit}, offset ${offset}, newestFirst ${newestFirst}`
      );

      const options = { limit, offset, newestFirst };
      const result = await chatHistoryService.getConversationMessages(conversationId, options, req.user._key);

      res.json(result);
    } catch (error) {
      logger.error(`Error getting messages for conversation ${req.params.conversationId}: ${error.message}`, {
        stack: error.stack
      });
      next(error);
    }
  });

  /**
   * @swagger
   * "/api/chat/conversations/{conversationId}/messages":
   *   post:
   *     summary: Add message to conversation
   *     description: Adds a new message to a conversation
   *     tags: [Chat History]
   *     parameters:
   *       - in: path
   *         name: conversationId
   *         required: true
   *         schema:
   *           type: string
   *         description: ID of the conversation
   *     requestBody:
   *       required: true
   *       content:
   *         application/json:
   *           schema:
   *             type: object
   *             required:
   *               - content
   *               - sender
   *             properties:
   *               content:
   *                 type: string
   *                 description: Message content
   *               sender:
   *                 type: string
   *                 enum: [user, assistant]
   *                 description: Sender of the message
   *               queryId:
   *                 type: string
   *                 description: Optional ID of a related query (for assistant messages)
   *               metadata:
   *                 type: object
   *                 description: Additional metadata for the message
   *     responses:
   *       201:
   *         description: Message added successfully
   *       401:
   *         description: Unauthorized
   *       404:
   *         description: Conversation not found
   *       500:
   *         description: Server error
   */
  router.post('/conversations/:conversationId/messages', async (req, res, next) => {
    try {
      const { conversationId } = req.params;
      const userId = callerIdOr401(req, res);

      if (userId === null) return;

      const { content, sender, queryId, metadata } = req.body || {};

      logger.info(`Adding ${sender || 'unknown'} message to conversation ${conversationId}`);

      if (!req.body) {
        logger.warn('Request body is missing');
        return res.status(400).json({ message: 'Request body is required' });
      }

      if (!content) {
        logger.warn('Message content is missing');
        return res.status(400).json({ message: 'Message content is required' });
      }

      if (!sender || !['user', 'assistant'].includes(sender)) {
        logger.warn(`Invalid sender: ${sender}`);
        return res.status(400).json({ message: 'Sender must be either "user" or "assistant"' });
      }

      const messageData = {
        conversationId,
        content,
        sender,
        userId: userId,
        timestamp: new Date().toISOString(),
        queryId,
        metadata: metadata || {}
      };

      // The append is a write on someone else's conversation without this
      // gate: the caller must hold an edge on it.
      await chatHistoryService.assertConversationAccess(conversationId, req.user._key);

      const message = await chatHistoryService.addMessage(messageData);

      if (sender === 'assistant' && queryId) {
        try {
          // linkQueryToConversation resolves the query itself (one read, not two).
          await chatHistoryService.linkQueryToConversation(queryId, conversationId, message._key, {
            responseType: 'primary'
          });
        } catch (queryError) {
          logger.warn(`Skipping query linking for ${queryId}: ${queryError.message}`, {
            stack: queryError.stack
          });
        }
      }

      res.status(201).json(message);
    } catch (error) {
      logger.error(`Error adding message to conversation ${req.params.conversationId}: ${error.message}`, {
        stack: error.stack
      });
      next(error);
    }
  });

  /**
   * @swagger
   * "/api/chat/conversations/{conversationId}/messages/{messageId}":
   *   delete:
   *     summary: Delete one saved message
   *     description: >
   *       Removes one saved message of the conversation (and the rows that hang
   *       off it). Idempotent: an already-gone message answers deleted=false.
   *       The caller must hold an edge on the conversation.
   *     tags: [Chat History]
   *     parameters:
   *       - in: path
   *         name: conversationId
   *         required: true
   *         schema:
   *           type: string
   *         description: ID of the conversation
   *       - in: path
   *         name: messageId
   *         required: true
   *         schema:
   *           type: string
   *         description: ID (key) of the message
   *     responses:
   *       200:
   *         description: Deletion result (deleted is false when the message was already gone)
   *       401:
   *         description: Unauthorized
   *       404:
   *         description: Conversation not found, or the caller has no access to it
   *       500:
   *         description: Server error
   */
  router.delete('/conversations/:conversationId/messages/:messageId', async (req, res, next) => {
    try {
      const { conversationId, messageId } = req.params;

      const userId = callerIdOr401(req, res);

      if (userId === null) return;

      logger.info(`Deleting message ${messageId} of conversation ${conversationId} for user ${userId}`);

      const result = await chatHistoryService.deleteMessage(conversationId, messageId, req.user._key);
      res.json(result);
    } catch (error) {
      logger.error(
        `Error deleting message ${req.params.messageId} of conversation ${req.params.conversationId}:`,
        error
      );
      next(error);
    }
  });

  /**
   * @swagger
   * "/api/chat/conversations/{conversationId}/messages/read":
   *   post:
   *     summary: Mark messages as read
   *     description: Marks all or specific messages in a conversation as read
   *     tags: [Chat History]
   *     parameters:
   *       - in: path
   *         name: conversationId
   *         required: true
   *         schema:
   *           type: string
   *         description: ID of the conversation
   *     requestBody:
   *       content:
   *         application/json:
   *           schema:
   *             type: object
   *             properties:
   *               messageIds:
   *                 type: array
   *                 items:
   *                   type: string
   *                 description: Specific message IDs to mark as read (if empty, marks all messages)
   *     responses:
   *       200:
   *         description: Messages marked as read
   *       401:
   *         description: Unauthorized
   *       404:
   *         description: Conversation not found
   *       500:
   *         description: Server error
   */
  router.post('/conversations/:conversationId/messages/read', async (req, res, next) => {
    try {
      const { conversationId } = req.params;

      const userId = callerIdOr401(req, res);

      if (userId === null) return;

      if (!(await ownedConversationOr404(req, res, conversationId))) return;

      const { messageIds } = req.body;

      logger.info(`Marking messages as read in conversation ${conversationId}`);

      const result = await chatHistoryService.markMessagesAsRead(conversationId, messageIds);
      res.json(result);
    } catch (error) {
      logger.error(`Error marking messages as read in conversation ${req.params.conversationId}: ${error.message}`, {
        stack: error.stack
      });
      next(error);
    }
  });

  /**
   * @swagger
   * "/api/chat/query/{queryId}/messages":
   *   get:
   *     summary: Get messages for a query
   *     description: Retrieves all messages related to a specific query
   *     tags: [Chat History]
   *     parameters:
   *       - in: path
   *         name: queryId
   *         required: true
   *         schema:
   *           type: string
   *         description: ID of the query
   *     responses:
   *       200:
   *         description: Messages related to the query
   *       401:
   *         description: Unauthorized
   *       404:
   *         description: Query not found
   *       500:
   *         description: Server error
   */
  router.get('/query/:queryId/messages', async (req, res, next) => {
    try {
      const userId = callerIdOr401(req, res);
      if (userId === null) return;

      const { queryId } = req.params;
      logger.info(`Finding messages related to query ${queryId} for user ${userId}`);

      const result = await chatHistoryService.findMessagesForQuery(queryId, userId);

      // The shared-404 idiom: a foreign query and a missing one answer the
      // SAME 404 — a 403 for the foreign one would confirm the id exists and
      // belongs to someone else (the #2416 oracle). findMessagesForQuery
      // returns null (missing), {forbidden:true} (foreign) or the messages —
      // == covers a null OR undefined absence.
      if (result == null || result.forbidden) {
        return res.status(404).json({
          success: false,
          message: 'Query not found'
        });
      }

      res.json(result);
    } catch (error) {
      logger.error(`Error finding messages for query ${req.params.queryId}: ${error.message}`, { stack: error.stack });
      next(error);
    }
  });

  /**
   * @swagger
   * "/api/chat/messages/{messageId}/query":
   *   get:
   *     summary: Get originating query for a message
   *     description: Retrieves the query that led to a specific message
   *     tags: [Chat History]
   *     parameters:
   *       - in: path
   *         name: messageId
   *         required: true
   *         schema:
   *           type: string
   *         description: ID of the message
   *     responses:
   *       200:
   *         description: Query information
   *       401:
   *         description: Unauthorized
   *       404:
   *         description: No originating query found
   *       500:
   *         description: Server error
   */
  router.get('/messages/:messageId/query', async (req, res, next) => {
    try {
      const userId = callerIdOr401(req, res);
      if (userId === null) return;
      const { messageId } = req.params;

      logger.info(`Finding originating query for message ${messageId}`);

      // The service enforces ownership: a foreign query and a missing one
      // both arrive as null — one 404, existence never revealed.
      const query = await chatHistoryService.findOriginatingQuery(messageId, userId);

      if (!query) {
        return res.status(404).json({ message: 'No originating query found for this message' });
      }

      // The client-facing strip: the pause block's server-side pair (the
      // signed continuation and the decided single-use fact) never leaves
      // the server — see clientFacingMetadata in agent-run-contract.js.
      res.json({ ...query, query: { ...query.query, metadata: clientFacingMetadata(query.query.metadata) } });
    } catch (error) {
      logger.error(`Error finding originating query for message ${req.params.messageId}: ${error.message}`, {
        stack: error.stack
      });
      next(error);
    }
  });

  /**
   * @swagger
   * "/api/chat/query/{queryId}/conversation":
   *   post:
   *     summary: Create conversation from query
   *     description: Creates a new conversation based on an existing query
   *     tags: [Chat History]
   *     parameters:
   *       - in: path
   *         name: queryId
   *         required: true
   *         schema:
   *           type: string
   *         description: ID of the query
   *     requestBody:
   *       content:
   *         application/json:
   *           schema:
   *             type: object
   *             properties:
   *               title:
   *                 type: string
   *                 description: Optional title for the conversation
   *               responseText:
   *                 type: string
   *                 description: Optional response text to include
   *               tags:
   *                 type: array
   *                 items:
   *                   type: string
   *                 description: Optional tags for the conversation
   *     responses:
   *       201:
   *         description: Conversation created successfully
   *       401:
   *         description: Unauthorized
   *       404:
   *         description: Query not found
   *       500:
   *         description: Server error
   */
  router.post('/query/:queryId/conversation', async (req, res, next) => {
    try {
      const { queryId } = req.params;

      const userId = callerIdOr401(req, res);

      if (userId === null) return;

      const userKey = req.user._key;

      const { title, responseText, tags } = req.body;

      logger.info(`Creating conversation from query ${queryId} for user ${userId}`);

      const result = await chatHistoryService.createConversationFromQuery(queryId, userId, {
        title,
        responseText,
        tags,
        userKey
      });

      res.status(201).json(result);
    } catch (error) {
      // The service's ownership gate answers a foreign query and a missing one
      // with the SAME typed 404 (existence never revealed).
      if (error instanceof AppError) {
        logger.warn(`ChatHistoryService.query_conversation_typed_error ${error.statusCode}`, {
          queryId: req.params.queryId
        });
        return res.status(error.statusCode).json({ message: error.message });
      }
      logger.error(`Error creating conversation from query ${req.params.queryId}: ${error.message}`, {
        stack: error.stack
      });
      next(error);
    }
  });

  /**
   * @swagger
   * "/api/chat/search":
   *   get:
   *     summary: Search conversations
   *     description: Searches for conversations containing specific text
   *     tags: [Chat History]
   *     parameters:
   *       - in: query
   *         name: q
   *         required: true
   *         schema:
   *           type: string
   *         description: Search term
   *       - in: query
   *         name: limit
   *         schema:
   *           type: integer
   *           default: 20
   *         description: Maximum number of results to return
   *       - in: query
   *         name: offset
   *         schema:
   *           type: integer
   *           default: 0
   *         description: Number of results to skip for pagination
   *       - in: query
   *         name: includeArchived
   *         schema:
   *           type: boolean
   *           default: false
   *         description: Whether to include archived conversations
   *     responses:
   *       200:
   *         description: Search results
   *       401:
   *         description: Unauthorized
   *       500:
   *         description: Server error
   */
  router.get('/search', async (req, res, next) => {
    try {
      const userId = callerIdOr401(req, res);

      if (userId === null) return;

      const userKey = req.user._key;

      const searchTerm = req.query.q;
      const limit = parsePositiveInt(req.query.limit, 20, { min: 1, max: 100 });
      const offset = parsePositiveInt(req.query.offset, 0, { min: 0 });
      const includeArchived = req.query.includeArchived === 'true';

      if (searchTerm === undefined || searchTerm === null) {
        return res.status(400).json({ message: 'Search term is required' });
      }
      if (searchTerm === '') {
        return res.status(400).json({ message: 'Search term cannot be empty' });
      }

      logger.info(`Searching conversations for user ${userId} (term length=${String(searchTerm).length})`);

      const options = { limit, offset, includeArchived, userKey };
      const results = await chatHistoryService.searchConversations(userId, searchTerm, options);

      res.json(results);
    } catch (error) {
      logger.error(`Error searching conversations: ${error.message}`, { stack: error.stack });
      next(error);
    }
  });

  /**
   * @swagger
   * "/api/chat/recent":
   *   get:
   *     summary: Get recent conversations
   *     description: Retrieves recent conversations for the user
   *     tags: [Chat History]
   *     parameters:
   *       - in: query
   *         name: limit
   *         schema:
   *           type: integer
   *           default: 5
   *         description: Maximum number of conversations to return
   *     responses:
   *       200:
   *         description: Recent conversations
   *       401:
   *         description: Unauthorized
   *       500:
   *         description: Server error
   */
  router.get('/recent', async (req, res, next) => {
    try {
      const userId = callerIdOr401(req, res);

      if (userId === null) return;

      const userKey = req.user._key;

      const limit = parsePositiveInt(req.query.limit, 5, { min: 1, max: 50 });

      logger.info(`Getting ${limit} recent conversations for user ${userId}`);

      const conversations = await chatHistoryService.getRecentConversations(userId, limit, userKey);
      res.json(conversations);
    } catch (error) {
      logger.error(`Error getting recent conversations: ${error.message}`, { stack: error.stack });
      next(error);
    }
  });

  /**
   * @swagger
   * "/api/chat/stats":
   *   get:
   *     summary: Get conversation statistics
   *     description: Retrieves statistics about the user's conversations
   *     tags: [Chat History]
   *     responses:
   *       200:
   *         description: Conversation statistics
   *       401:
   *         description: Unauthorized
   *       500:
   *         description: Server error
   */
  router.get('/stats', async (req, res, next) => {
    try {
      const userId = callerIdOr401(req, res);

      if (userId === null) return;

      const userKey = req.user._key;

      logger.info(`Getting conversation statistics for user ${userId}`);

      const stats = await chatHistoryService.getUserConversationStats(userId, userKey);
      res.json(stats);
    } catch (error) {
      logger.error(`Error getting conversation statistics: ${error.message}`, { stack: error.stack });
      next(error);
    }
  });

  /**
   * @swagger
   * "/api/chat/folders":
   *   get:
   *     summary: Get user folders
   *     description: Retrieves all folders for the authenticated user
   *     tags: [Chat History]
   *     parameters:
   *       - in: query
   *         name: includeArchived
   *         schema:
   *           type: boolean
   *           default: false
   *         description: Whether to include archived folders
   *       - in: query
   *         name: parentFolderId
   *         schema:
   *           type: string
   *         description: ID of parent folder to get subfolders (omit for root folders)
   *     responses:
   *       200:
   *         description: List of folders
   *       401:
   *         description: Unauthorized
   *       500:
   *         description: Server error
   */
  router.get('/folders', async (req, res, next) => {
    try {
      const userId = callerIdOr401(req, res);

      if (userId === null) return;

      const userKey = req.user._key;

      const includeArchived = req.query.includeArchived === 'true';
      const parentFolderId = req.query.parentFolderId || null;

      logger.info(
        `Getting folders for user ${userId} with filters - includeArchived: ${includeArchived}, parentFolderId: ${parentFolderId || 'root'}`
      );

      const options = {
        includeArchived,
        parentFolderId,
        userKey
      };

      const folders = await chatHistoryService.getUserFolders(userId, options);
      res.json(folders);
    } catch (error) {
      logger.error(`Error getting user folders: ${error.message}`, { stack: error.stack });
      next(error);
    }
  });

  /**
   * @swagger
   * "/api/chat/folders":
   *   post:
   *     summary: Create a new folder
   *     description: Creates a new folder for organizing conversations
   *     tags: [Chat History]
   *     requestBody:
   *       required: true
   *       content:
   *         application/json:
   *           schema:
   *             type: object
   *             required:
   *               - name
   *             properties:
   *               name:
   *                 type: string
   *                 description: Name of the folder
   *               description:
   *                 type: string
   *                 description: Optional description of the folder
   *               parentFolderId:
   *                 type: string
   *                 description: Optional ID of parent folder
   *               color:
   *                 type: string
   *                 description: Optional color for the folder
   *               icon:
   *                 type: string
   *                 description: Optional icon for the folder
   *     responses:
   *       201:
   *         description: Folder created successfully
   *       401:
   *         description: Unauthorized
   *       500:
   *         description: Server error
   */
  router.post('/folders', async (req, res, next) => {
    try {
      const userId = callerIdOr401(req, res);

      if (userId === null) return;

      const userKey = req.user._key;

      const { name, description, parentFolderId, color, icon } = req.body;

      if (!name) {
        return res.status(400).json({ message: 'Folder name is required' });
      }

      logger.info(`Creating new folder for user ${userId} with name "${name}"`);

      if (parentFolderId) {
        try {
          const parentFolder = await chatHistoryService.getFolder(parentFolderId, userKey);

          const ownerCheck = parentFolder.owners.some((owner) => owner.iss_sub === userId);
          if (!ownerCheck) {
            return res.status(403).json({
              message: 'You do not have permission to create subfolders in this folder'
            });
          }
        } catch {
          return res.status(404).json({ message: 'Parent folder not found' });
        }
      }

      // A count is all the next order needs: the whole list projection (with
      // its per-folder counts) was a full scan for one number.
      const order = await chatHistoryService.countUserFolders(userId, {
        // Empty string means root, the same convention the list route uses.
        parentFolderId: parentFolderId || null,
        userKey
      });

      const folderData = {
        userId: userId,
        userKey,
        name,
        description: description || '',
        created: new Date().toISOString(),
        updated: new Date().toISOString(),
        isArchived: false,
        color: color || '#808080',
        icon: icon || 'folder',
        parentFolderId: parentFolderId || null,
        order
      };

      const folder = await chatHistoryService.createFolder(folderData);
      res.status(201).json(folder);
    } catch (error) {
      logger.error(`Error creating folder: ${error.message}`, { stack: error.stack });
      next(error);
    }
  });

  // Specific folder routes MUST come before /folders/:folderId to avoid parameterized match

  /**
   * @swagger
   * "/api/chat/folders/search":
   *   get:
   *     summary: Search folders
   *     description: Searches for folders by name or description
   *     tags: [Chat History]
   *     parameters:
   *       - in: query
   *         name: q
   *         required: true
   *         schema:
   *           type: string
   *         description: Search term
   *       - in: query
   *         name: includeArchived
   *         schema:
   *           type: boolean
   *           default: false
   *         description: Whether to include archived folders
   *     responses:
   *       200:
   *         description: Search results
   *       401:
   *         description: Unauthorized
   *       500:
   *         description: Server error
   */
  router.get('/folders/search', async (req, res, next) => {
    try {
      const userId = callerIdOr401(req, res);

      if (userId === null) return;

      const userKey = req.user._key;

      const searchTerm = req.query.q;
      const includeArchived = req.query.includeArchived === 'true';

      if (searchTerm === undefined || searchTerm === null) {
        return res.status(400).json({ message: 'Search term is required' });
      }
      if (searchTerm === '') {
        return res.status(400).json({ message: 'Search term cannot be empty' });
      }

      logger.info(`Searching folders for user ${userId} (term length=${String(searchTerm).length})`);

      const options = { includeArchived, userKey };
      const results = await chatHistoryService.searchFolders(userId, searchTerm, options);

      res.json(results);
    } catch (error) {
      logger.error(`Error searching folders: ${error.message}`, { stack: error.stack });
      next(error);
    }
  });

  /**
   * @swagger
   * "/api/chat/folders/reorder":
   *   post:
   *     summary: Reorder folders
   *     description: Updates the order of folders at the same level
   *     tags: [Chat History]
   *     requestBody:
   *       required: true
   *       content:
   *         application/json:
   *           schema:
   *             type: object
   *             required:
   *               - folderOrders
   *             properties:
   *               folderOrders:
   *                 type: array
   *                 items:
   *                   type: object
   *                   properties:
   *                     folderId:
   *                       type: string
   *                     order:
   *                       type: integer
   *               parentFolderId:
   *                 type: string
   *                 description: Parent folder ID (null for root folders)
   *     responses:
   *       200:
   *         description: Folders reordered successfully
   *       401:
   *         description: Unauthorized
   *       403:
   *         description: Forbidden - user doesn't have permission
   *       400:
   *         description: Invalid request data
   *       500:
   *         description: Server error
   */
  router.post('/folders/reorder', async (req, res, next) => {
    try {
      const { folderOrders, parentFolderId } = req.body;

      if (!Array.isArray(folderOrders) || folderOrders.length === 0) {
        return res.status(400).json({ message: 'Invalid folder orders data' });
      }

      const userId = callerIdOr401(req, res);

      if (userId === null) return;

      const userKey = req.user._key;

      logger.info(
        `Reordering ${folderOrders.length} folders for user ${userId} under parent ${parentFolderId || 'root'}`
      );

      const result = await chatHistoryService.reorderFolders(userId, folderOrders, parentFolderId, userKey);
      res.json(result);
    } catch (error) {
      logger.error(`Error reordering folders: ${error.message}`, { stack: error.stack });
      next(error);
    }
  });

  /**
   * @swagger
   * "/api/chat/folders/{folderId}":
   *   get:
   *     summary: Get folder details
   *     description: Retrieves a specific folder including its conversations
   *     tags: [Chat History]
   *     parameters:
   *       - in: path
   *         name: folderId
   *         required: true
   *         schema:
   *           type: string
   *         description: ID of the folder to retrieve
   *     responses:
   *       200:
   *         description: Folder details with conversations
   *       401:
   *         description: Unauthorized
   *       404:
   *         description: Folder not found
   *       500:
   *         description: Server error
   */
  router.get('/folders/:folderId', async (req, res, next) => {
    try {
      const { folderId } = req.params;

      const userId = callerIdOr401(req, res);

      if (userId === null) return;

      if (!(await ownedFolderOr404(req, res, folderId))) return;

      logger.info(`Getting folder ${folderId}`);

      const folder = await chatHistoryService.getFolder(folderId, req.user._key);

      if (!folder) {
        logger.warn(`Folder ${folderId} not found`);
        return res.status(404).json({ message: 'Folder not found' });
      }

      res.json(folder);
    } catch (error) {
      logger.error(`Error getting folder ${req.params.folderId}: ${error.message}`, { stack: error.stack });
      next(error);
    }
  });

  /**
   * @swagger
   * "/api/chat/folders/{folderId}":
   *   patch:
   *     summary: Update folder
   *     description: Updates folder properties
   *     tags: [Chat History]
   *     parameters:
   *       - in: path
   *         name: folderId
   *         required: true
   *         schema:
   *           type: string
   *         description: ID of the folder to update
   *     requestBody:
   *       required: true
   *       content:
   *         application/json:
   *           schema:
   *             type: object
   *             properties:
   *               name:
   *                 type: string
   *                 description: New name for the folder
   *               description:
   *                 type: string
   *                 description: New description for the folder
   *               isArchived:
   *                 type: boolean
   *                 description: Archive status
   *               color:
   *                 type: string
   *                 description: Color for the folder
   *               icon:
   *                 type: string
   *                 description: Icon for the folder
   *               parentFolderId:
   *                 type: string
   *                 description: ID of parent folder (null for root)
   *     responses:
   *       200:
   *         description: Folder updated successfully
   *       401:
   *         description: Unauthorized
   *       404:
   *         description: Folder not found
   *       500:
   *         description: Server error
   */
  router.patch('/folders/:folderId', async (req, res, next) => {
    try {
      const { folderId } = req.params;

      const userId = callerIdOr401(req, res);

      if (userId === null) return;

      const updateData = { ...req.body, userId: userId };

      if (!(await ownedFolderOr404(req, res, folderId))) return;

      logger.info(`Updating folder ${folderId} with data:`, updateData);

      if (updateData.parentFolderId !== undefined) {
        if (updateData.parentFolderId === folderId) {
          return res.status(400).json({
            message: 'A folder cannot be its own parent'
          });
        }

        if (updateData.parentFolderId) {
          // The re-parent target is addressed by id too (#2466): moving a
          // folder under another user's folder mutates that user's tree.
          if (!(await ownedFolderOr404(req, res, updateData.parentFolderId, 'Target parent folder not found'))) return;

          try {
            const folderPath = await chatHistoryService.getFolderPath(updateData.parentFolderId);
            if (folderPath.some((f) => f._key === folderId)) {
              return res.status(400).json({
                message: 'Cannot move a folder to its own subfolder'
              });
            }
          } catch {
            return res.status(404).json({ message: 'Target parent folder not found' });
          }
        }
      }

      const updatedFolder = await chatHistoryService.updateFolder(folderId, updateData, req.user?._key);
      res.json(updatedFolder);
    } catch (error) {
      logger.error(`Error updating folder ${req.params.folderId}: ${error.message}`, { stack: error.stack });
      next(error);
    }
  });

  /**
   * @swagger
   * "/api/chat/folders/{folderId}":
   *   delete:
   *     summary: Delete folder
   *     description: Deletes a folder and optionally its contents
   *     tags: [Chat History]
   *     parameters:
   *       - in: path
   *         name: folderId
   *         required: true
   *         schema:
   *           type: string
   *         description: ID of the folder to delete
   *       - in: query
   *         name: deleteContents
   *         schema:
   *           type: boolean
   *           default: false
   *         description: Whether to delete contained conversations and subfolders
   *     responses:
   *       200:
   *         description: Folder deleted successfully
   *       401:
   *         description: Unauthorized
   *       403:
   *         description: Forbidden - user doesn't have permission to delete this folder
   *       404:
   *         description: Folder not found
   *       500:
   *         description: Server error
   */
  router.delete('/folders/:folderId', async (req, res, next) => {
    try {
      const { folderId } = req.params;
      const deleteContents = req.query.deleteContents === 'true';

      const userId = callerIdOr401(req, res);

      if (userId === null) return;

      const userKey = req.user._key;

      logger.info(`Deleting folder ${folderId} for user ${userId}, deleteContents: ${deleteContents}`);

      const result = await chatHistoryService.deleteFolder(folderId, userId, deleteContents, userKey);
      res.json(result);
    } catch (error) {
      logger.error(`Error deleting folder ${req.params.folderId}: ${error.message}`, { stack: error.stack });
      next(error);
    }
  });

  /**
   * @swagger
   * "/api/chat/folders/{folderId}/path":
   *   get:
   *     summary: Get folder path
   *     description: Retrieves the folder path (breadcrumbs)
   *     tags: [Chat History]
   *     parameters:
   *       - in: path
   *         name: folderId
   *         required: true
   *         schema:
   *           type: string
   *         description: ID of the folder
   *     responses:
   *       200:
   *         description: Folder path
   *       401:
   *         description: Unauthorized
   *       404:
   *         description: Folder not found
   *       500:
   *         description: Server error
   */
  router.get('/folders/:folderId/path', async (req, res, next) => {
    try {
      const { folderId } = req.params;

      const userId = callerIdOr401(req, res);

      if (userId === null) return;

      if (!(await ownedFolderOr404(req, res, folderId))) return;

      logger.info(`Getting path for folder ${folderId}`);

      const path = await chatHistoryService.getFolderPath(folderId);
      res.json(path);
    } catch (error) {
      logger.error(`Error getting path for folder ${req.params.folderId}: ${error.message}`, { stack: error.stack });
      next(error);
    }
  });

  /**
   * @swagger
   * "/api/chat/folders/{folderId}/conversations/{conversationId}":
   *   post:
   *     summary: Add conversation to folder
   *     description: Adds a conversation to a folder
   *     tags: [Chat History]
   *     parameters:
   *       - in: path
   *         name: folderId
   *         required: true
   *         schema:
   *           type: string
   *         description: ID of the folder
   *       - in: path
   *         name: conversationId
   *         required: true
   *         schema:
   *           type: string
   *         description: ID of the conversation to add
   *     responses:
   *       200:
   *         description: Conversation added to folder
   *       401:
   *         description: Unauthorized
   *       403:
   *         description: Forbidden - user doesn't have permission
   *       404:
   *         description: Folder or conversation not found
   *       500:
   *         description: Server error
   */
  router.post('/folders/:folderId/conversations/:conversationId', async (req, res, next) => {
    try {
      const { folderId, conversationId } = req.params;

      const userId = callerIdOr401(req, res);

      if (userId === null) return;

      const userKey = req.user._key;

      logger.info(`Adding conversation ${conversationId} to folder ${folderId} by user ${userId}`);

      const result = await chatHistoryService.addConversationToFolder(folderId, conversationId, userId, userKey);
      res.json(result);
    } catch (error) {
      logger.error(`Error adding conversation to folder: ${error.message}`, { stack: error.stack });
      next(error);
    }
  });

  /**
   * @swagger
   * "/api/chat/folders/{folderId}/conversations/{conversationId}":
   *   delete:
   *     summary: Remove conversation from folder
   *     description: Removes a conversation from a folder
   *     tags: [Chat History]
   *     parameters:
   *       - in: path
   *         name: folderId
   *         required: true
   *         schema:
   *           type: string
   *         description: ID of the folder
   *       - in: path
   *         name: conversationId
   *         required: true
   *         schema:
   *           type: string
   *         description: ID of the conversation to remove
   *     responses:
   *       200:
   *         description: Conversation removed from folder
   *       401:
   *         description: Unauthorized
   *       403:
   *         description: Forbidden - user doesn't have permission
   *       404:
   *         description: Folder, conversation, or relationship not found
   *       500:
   *         description: Server error
   */
  router.delete('/folders/:folderId/conversations/:conversationId', async (req, res, next) => {
    try {
      const { folderId, conversationId } = req.params;

      const userId = callerIdOr401(req, res);

      if (userId === null) return;

      const userKey = req.user._key;

      logger.info(`Removing conversation ${conversationId} from folder ${folderId} by user ${userId}`);

      const result = await chatHistoryService.removeConversationFromFolder(folderId, conversationId, userId, userKey);
      res.json(result);
    } catch (error) {
      logger.error(`Error removing conversation from folder: ${error.message}`, { stack: error.stack });
      next(error);
    }
  });

  /**
   * @swagger
   * "/api/chat/conversations/{conversationId}/folder":
   *   get:
   *     summary: Get conversation's folder
   *     description: Finds which folder a conversation belongs to
   *     tags: [Chat History]
   *     parameters:
   *       - in: path
   *         name: conversationId
   *         required: true
   *         schema:
   *           type: string
   *         description: ID of the conversation
   *     responses:
   *       200:
   *         description: Folder information
   *       401:
   *         description: Unauthorized
   *       404:
   *         description: Conversation not found or not in any folder
   *       500:
   *         description: Server error
   */
  router.get('/conversations/:conversationId/folder', async (req, res, next) => {
    try {
      const { conversationId } = req.params;

      const userId = callerIdOr401(req, res);

      if (userId === null) return;

      // This route's 404 answers "not in any folder" — a foreign
      // conversation shares that body rather than the default one (#2466).
      const owned = await chatHistoryService.getOwnedConversation(conversationId, req.user._key);
      if (!owned) {
        return res.status(404).json({
          message: 'Conversation not found or not in any folder',
          inFolder: false
        });
      }

      logger.info(`Finding folder for conversation ${conversationId}`);

      const folder = await chatHistoryService.findConversationFolder(conversationId);

      if (!folder) {
        return res.status(404).json({
          message: 'Conversation not found or not in any folder',
          inFolder: false
        });
      }

      res.json({
        folder,
        inFolder: true
      });
    } catch (error) {
      logger.error(`Error finding folder for conversation ${req.params.conversationId}: ${error.message}`, {
        stack: error.stack
      });
      next(error);
    }
  });

  /**
   * @swagger
   * "/api/chat/conversations/{conversationId}/move":
   *   post:
   *     summary: Move conversation
   *     description: Moves a conversation from one folder to another
   *     tags: [Chat History]
   *     parameters:
   *       - in: path
   *         name: conversationId
   *         required: true
   *         schema:
   *           type: string
   *         description: ID of the conversation to move
   *     requestBody:
   *       required: true
   *       content:
   *         application/json:
   *           schema:
   *             type: object
   *             properties:
   *               sourceFolderId:
   *                 type: string
   *                 description: Source folder ID (null for root)
   *               targetFolderId:
   *                 type: string
   *                 description: Target folder ID (null for root)
   *     responses:
   *       200:
   *         description: Conversation moved successfully
   *       401:
   *         description: Unauthorized
   *       403:
   *         description: Forbidden - user doesn't have permission
   *       404:
   *         description: Conversation, source, or target folder not found
   *       500:
   *         description: Server error
   */
  router.post('/conversations/:conversationId/move', async (req, res, next) => {
    try {
      const { conversationId } = req.params;
      const { sourceFolderId, targetFolderId } = req.body;

      const userId = callerIdOr401(req, res);

      if (userId === null) return;

      const userKey = req.user._key;

      logger.info(
        `Moving conversation ${conversationId} from folder ${sourceFolderId || 'root'} to ${targetFolderId || 'root'} by user ${userId}`
      );

      const result = await chatHistoryService.moveConversation(
        conversationId,
        sourceFolderId,
        targetFolderId,
        userId,
        userKey
      );
      res.json(result);
    } catch (error) {
      logger.error(`Error moving conversation ${req.params.conversationId}: ${error.message}`, { stack: error.stack });
      next(error);
    }
  });

  return router;
};
