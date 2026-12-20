// The read-only query discovery the query domain needs: saved queries, similar
// queries, popular queries and recommendations. One method per real need, in
// business vocabulary: the AQL, the collection name and the pagination query
// shape stay in the connector, while the service keeps its policy (which words
// are significant, when to fall back to the popular set, its logging and its
// error handling).
//
// @typedef {Object} QueryDiscovery
// @property {(userId: string, page: {limit: number, offset: number}) => Promise<{queries: Array<Object>, totalCount: number}>} findSavedQueries
//   One page of a user's saved queries (newest first) plus the total count for
//   the pagination block; page and count run together.
// @property {(words: Array<string>, limit: number) => Promise<Array<Object>>} findSimilarQueries
//   The queries whose text matches the most of the given words, best match
//   first. The caller decides which words are significant. The words match
//   LITERALLY: LIKE metacharacters in them are not wildcards.
// @property {(limit: number) => Promise<Array<{text: string, count: number}>>} findPopularQueries
//   The most frequently asked query texts, most frequent first.
// @property {(userId: string, limit: number) => Promise<Array<Object>>} findRecentQueries
//   A user's most recent queries, newest first.
// @property {(recommend: {userId: string, categories: Array<string>, services: Array<string>, limit: number}) => Promise<Array<string>>} findRecommendedTexts
//   Query texts from other users that share a category or a service with the
//   caller's history, at most `limit`, in random order.
//
// Implemented by adapters/arangodb/query-discovery. The host will inject it
// once the legacy service moves; for now the service wires it itself.
const PORT_MEMBERS = Object.freeze([
  'findSavedQueries',
  'findSimilarQueries',
  'findPopularQueries',
  'findRecentQueries',
  'findRecommendedTexts'
]);

module.exports = { PORT_MEMBERS };
