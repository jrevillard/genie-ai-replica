// The query-record persistence the query domain needs. One method per real
// need: the collection name, the document-id format and the write options stay
// in the connector, while the service keeps its policy (what to persist, when,
// and its logging).
//
// @typedef {Object} QueryStore
// @property {(document: Object) => Promise<Object>} saveQuery
//   Stores a new query document and returns it AS STORED (its _key/_id
//   included) so the caller can address it afterwards.
// @property {(queryId: string, patch: Object) => Promise<Object>} updateQuery
//   Applies the patch and resolves to the UPDATED document (the HTTP surface
//   echoes it). Rejects when the query does not exist.
// @property {(queryId: string) => Promise<Object>} findQuery
//   The query document AS STORED. Rejects when it does not exist.
// @property {(queryId: string) => Promise<Object>} removeQuery
//   Deletes the query document and resolves to the removal result.
//
// Implemented by adapters/arangodb/query-store; injected by the host.
module.exports = {};
