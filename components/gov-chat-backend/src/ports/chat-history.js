// The chat-history persistence capability: the conversation-store surface over
// the chat-history collections (see ./conversation-store.js) plus the three
// needs below. The domain states WHAT must persist; the connector decides HOW
// (ArangoDB today).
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
const { PORT_MEMBERS: CONVERSATION_STORE_MEMBERS } = require('./conversation-store');

// The conversation store is the base contract; chat-history adds the
// three reads/writes its consumers name.
const PORT_MEMBERS = Object.freeze([
  ...CONVERSATION_STORE_MEMBERS,
  'findConversation',
  'findMessage',
  'appendQueryToConversation'
]);

module.exports = { PORT_MEMBERS };
