// The conversation persistence the chat-history domain needs. One method per
// real need, in business vocabulary: the AQL, the collection names and the
// document-id format stay in the connector.
//
// @typedef {Object} ConversationStore
// @property {(conversationId: string) => Promise<Object>} findConversationDetail
//   The conversation document merged with its messages (each carrying its
//   query id when a query produced it), its categories, its owners and its
//   linked files. Rejects when the conversation does not exist.
//
// Implemented by adapters/arangodb/conversation-store; injected by host.
module.exports = {};
