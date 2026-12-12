// The query-record persistence the query domain needs. One method per real
// need: the collection name, the document-id format and the write options stay
// in the connector, while the service keeps its policy (what to persist, when,
// and its logging).
//
// @typedef {Object} QueryStore
// @property {(document: Object) => Promise<Object>} saveQuery
//   The write result: it carries the document's _key/_id (not its full body),
//   so the caller can address it afterwards.
// @property {(queryId: string, patch: Object) => Promise<Object>} updateQuery
//   Applies the patch and resolves to the UPDATED document (a route that echoes
//   it decides what to project). Rejects when the query does not exist.
// @property {(queryId: string) => Promise<Object>} findQuery
//   The query document AS STORED. Rejects when it does not exist.
// @property {(queryId: string) => Promise<Object>} removeQuery
//   Deletes the query document and resolves to the removal result.
//
// Implemented by adapters/arangodb/query-store; injected by the host.
module.exports = {};
