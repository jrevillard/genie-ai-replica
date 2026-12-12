// The query-record persistence and Inspector reads the query domain needs. One
// method per real need: the collection names, the document-id format, the write
// options and the AQL stay in the connector, while the service keeps its policy
// (option parsing, pagination, logging and error handling).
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
// @property {(criteria: Object, page: {limit: number, offset: number}) => Promise<{queries: Array<Object>, totalCount: number}>} searchInspectorQueries
//   One page of ANSWERED queries matching the resolved criteria (userId, date
//   range, confidence range, text), newest first, projected for the Inspector,
//   with the total match count for the pagination block. An unset criterion
//   filters nothing.
// @property {(userId: string) => Promise<{fullName?: string, email?: string}|null>} findQueryOwner
//   The display fields of one query's owner, or null when no user carries that
//   key.
//
// Implemented by adapters/arangodb/query-store; injected by the host.
module.exports = {};
