// The ArangoDB connector of the chat-history port. It owns every Arango name
// and every AQL statement the chat-history service still needs directly: the
// conversation-store surface (composed from the sibling connector over the
// same handle) plus the query-message link and the two document reads.
const { createConversationStore } = require('./conversation-store');
const { documentKey } = require('./document-key');

const CONVERSATIONS_COLLECTION = 'conversations';
const MESSAGES_COLLECTION = 'messages';
const QUERY_MESSAGES_COLLECTION = 'queryMessages';

/**
 * @param {{getDb: () => Object}} deps - resolves the live Arango handle on
 *   each call (the service may reconnect)
 */
function createChatHistory({ getDb }) {
  const conversationStore = createConversationStore({ getDb });
  const conversations = () => getDb().collection(CONVERSATIONS_COLLECTION);
  const messages = () => getDb().collection(MESSAGES_COLLECTION);
  const queryMessages = () => getDb().collection(QUERY_MESSAGES_COLLECTION);

  return {
    // The conversation-store port's surface, served by the same injected
    // connector: the service consumes both through one object.
    ...conversationStore,

    /**
     * @param {string} conversationId - bare key or full document id
     * @returns {Promise<Object>} the conversation document (rejects when absent)
     */
    findConversation(conversationId) {
      return conversations().document(conversationId);
    },

    /**
     * @param {string} messageId - bare key or full document id
     * @returns {Promise<Object>} the message document (rejects when absent)
     */
    findMessage(messageId) {
      return messages().document(messageId);
    },

    /**
     * Store the edge linking a query to the message that answered it.
     * @param {{queryId: string, messageId: string, responseType?: string,
     *   confidenceScore?: number, userId?: string}} link
     * @returns {Promise<Object>} the stored edge
     */
    async appendQueryToConversation({ queryId, messageId, responseType, confidenceScore, userId }) {
      const edge = {
        _from: `queries/${documentKey(queryId)}`,
        _to: `messages/${documentKey(messageId)}`,
        responseType: responseType || 'primary',
        createdAt: new Date().toISOString().split('.')[0] + 'Z'
      };
      // A confidence of 0 is a legal score; only an absent one is omitted.
      if (confidenceScore !== undefined) edge.confidenceScore = Number(confidenceScore);
      if (userId) edge.userId = userId;
      return queryMessages().save(edge);
    }
  };
}

module.exports = { createChatHistory };
