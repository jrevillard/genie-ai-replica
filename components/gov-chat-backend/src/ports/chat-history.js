// The conversation-history capability the query domain needs: a finished
// query becomes a conversation. The domain states WHAT must happen; the
// chat-history connector decides HOW (ArangoDB today).
//
// @typedef {Object} ConversationFromQueryResult
// @property {Object} conversation - the created conversation document
// @property {Object} userMessage - the user's first message
// @property {Object} [assistantMessage] - present when a response text was given
//
// @typedef {Object} ChatHistory
// @property {(queryId: string, userId: string, options?: Object) => Promise<ConversationFromQueryResult>} createConversationFromQuery
// @property {(queryId: string, conversationId: string, messageId: string, options?: {responseType?: string, confidenceScore?: number}) => Promise<Object>} linkQueryToConversation
//   The implementation owns the defaults (responseType 'primary', confidence 1.0) and returns the stored edge as is; callers forward options untouched.
// @property {(queryId: string, userId: string) => Promise<Array|{forbidden: true}|null>} findMessagesForQuery
//   (array on success, { forbidden: true } when the query belongs to another user, null when it does not exist)
//
// The implementation is injected by the host (index.js composition);
// the domain never requires one.
module.exports = {};
