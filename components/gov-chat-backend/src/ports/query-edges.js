// The edge maintenance the query domain needs around a query document: the
// sticky routed-graph read, the category edge upsert and the edge removal on
// delete. One method per real need, in business vocabulary: the AQL, the edge
// collection names and the document-id format stay in the connector, while the
// service keeps its policy (when to maintain an edge, what to log, and whether
// a failure is fatal).
//
// @typedef {Object} QueryEdges
// @property {(sessionId: string, userId?: string|null) => Promise<Array<string>>} findStickyGraphs
//   The routed-graph set persisted on the most recent query of the session
//   AND user that carries one. An EMPTY set counts: it is how routing moves on and
//   resets the session's stickiness. Empty when the conversation has none.
// @property {(queryId: string, categoryId: string) => Promise<{created: boolean}>} upsertCategoryEdge
//   Links the query to the category: creates the edge, or repoints the one
//   that already exists. `created` says which happened.
// @property {(queryId: string) => Promise<void>} removeQueryEdges
//   Removes every edge that names the query (its session link and its
//   category link).
//
// Implemented by adapters/arangodb/query-edges.
const PORT_MEMBERS = Object.freeze(['findStickyGraphs', 'upsertCategoryEdge', 'removeQueryEdges']);

module.exports = { PORT_MEMBERS };
