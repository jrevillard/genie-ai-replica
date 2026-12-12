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
// The chat-history domain's own persistence is a SECOND contract on the same
// connector (not the ChatHistory one above): the conversation-store surface
// over the chat-history collections (see ./conversation-store.js) plus the
// three needs below.
//
// @typedef {Object} ChatHistoryStore
// @property {(conversationId: string) => Promise<Object>} findConversation
//   the conversation document; rejects when it does not exist (callers use it as an existence check)
// @property {(messageId: string) => Promise<Object>} findMessage
//   the message document; rejects when it does not exist
// @property {(link: {queryId: string, messageId: string, responseType?: string, confidenceScore?: number, userId?: string}) => Promise<Object>} appendQueryToConversation
//   stores the query→message edge and returns the stored edge. The implementation owns the edge layout and the responseType 'primary' default; a confidence of 0 is a value, an absent one is omitted.
//
// The implementation is injected by the host (index.js composition);
// the domain never requires one.
module.exports = {};
