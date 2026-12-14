// The ArangoDB connector of the query-edges port: the sticky routed-graph
// read and the `queryCategories`/`sessionQueries` edge maintenance around a
// query document. It owns the AQL, the collection names and the document-id
// format; the consuming service keeps its policy (when to maintain an edge,
// what to log, and whether a failure is fatal).
const { aql } = require('arangojs');
const { COLLECTIONS } = require('./collections');
const { drain } = require('./cursor');

/**
 * @param {{getDb: () => Object}} deps - resolves the live Arango handle on
 *   each call (the service may reconnect)
 */
function createQueryEdges({ getDb }) {
  return {
    async findStickyGraphs(sessionId, userId) {
      // The most recent query that has PERSISTED a routed set -- an EMPTY set
      // counts, so routing that moves on resets the session's stickiness.
      // The userId condition is bound as `userId || null` (anonymous callers
      // have none); the compound index serves the equality filter AND the
      // timestamp DESC sort (#2434).
      const rows = await drain(
        getDb(),
        `FOR q IN queries
           FILTER q.sessionId == @sessionId AND q.userId == @userId AND q.okfRoutedGraphs != null
           SORT q.timestamp DESC
           LIMIT 1
           RETURN q.okfRoutedGraphs`,
        { sessionId, userId: userId || null }
      );
      return Array.isArray(rows[0]) ? rows[0] : [];
    },

    async upsertCategoryEdge(queryId, categoryId) {
      // One handle for the read and the write: a reconnect must not split them.
      const db = getDb();
      const edgeCursor = await db.query(aql`
        FOR edge IN queryCategories
          FILTER edge._from == ${'queries/' + queryId}
          RETURN edge
      `);

      const existingEdge = await edgeCursor.next();

      if (existingEdge) {
        await db.collection(COLLECTIONS.QUERY_CATEGORIES).update(existingEdge._key, {
          _to: `serviceCategories/${categoryId}`,
          updatedAt: new Date().toISOString()
        });
        return { created: false };
      }

      await db.collection(COLLECTIONS.QUERY_CATEGORIES).save({
        _from: `queries/${queryId}`,
        _to: `serviceCategories/${categoryId}`,
        createdAt: new Date().toISOString()
      });
      return { created: true };
    },

    async removeQueryEdges(queryId) {
      // One handle for both removals: a reconnect must not split them.
      const db = getDb();
      await db.query(aql`
        FOR edge IN sessionQueries
          FILTER edge._to == ${'queries/' + queryId}
          REMOVE edge IN sessionQueries
      `);
      await db.query(aql`
        FOR edge IN queryCategories
          FILTER edge._from == ${'queries/' + queryId}
          REMOVE edge IN queryCategories
      `);
    }
  };
}

module.exports = { createQueryEdges };
