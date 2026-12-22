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
// @property {(queryId: string, userId: string) => Promise<Object|null>} findOwnedQuery
//   The CALLER's own query document, ownership filtered in the store; null when it
//   does not exist or belongs to somebody else (the two share one answer - no oracle).
// @property {(queryId: string) => Promise<Object>} removeQuery
//   Deletes the query document and resolves to the removal result.
// @property {(criteria: Object, page: {limit: number, offset: number}) => Promise<{queries: Array<Object>, totalCount: number}>} searchQueries
//   One page of query documents matching the criteria (newest first) plus the
//   total match count for the pagination block. An absent criterion is not
//   filtered on; the connector owns which document field each criterion reads.
// @property {(criteria: Object, page: {limit: number, offset: number}) => Promise<{queries: Array<Object>, totalCount: number}>} findInspectorQueries
//   One page of ANSWERED query documents matching the criteria, projected for
//   the Query Inspector, plus the total match count. The projection is the
//   Inspector's read model: it carries the text, the response, the context and
//   the metadata.
//
// Implemented by adapters/arangodb/query-store; injected by the host.
const PORT_MEMBERS = Object.freeze([
  'saveQuery',
  'updateQuery',
  'findQuery',
  'findOwnedQuery',
  'removeQuery',
  'searchQueries',
  'findInspectorQueries'
]);

module.exports = { PORT_MEMBERS };
