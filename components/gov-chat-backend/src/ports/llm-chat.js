// The chat capability the domain needs: ask the assistant, get its answer.
// The domain decides WHAT to ask; a connector knows HOW to reach it.
//
// @typedef {Object} LlmChatRequest
// @property {string} url - where the connector sends (the connector owns the URL shape)
// @property {Object} payload - the conversation payload the domain built
// @property {Object} [headers] - caller identity and trace headers to forward
//
// @typedef {Object} LlmChatResult
// @property {string|null} response - the assistant's answer
// @property {Object|null} metadata - sources and routing metadata, as the connector returns them
// @property {number} responseTime - milliseconds spent in the connector
//
// @typedef {Object} LlmChat
// @property {(request: LlmChatRequest) => Promise<LlmChatResult>} chat
//
// An implementation is injected by the host (composition root); the domain
// never requires one.
const PORT_MEMBERS = Object.freeze(['chat']);

module.exports = { PORT_MEMBERS };
