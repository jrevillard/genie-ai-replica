// The ArangoDB connector of the query-store port: the document CRUD over the
// `queries` collection and the Query Inspector's paged read. It owns the
// collection names, the document-id format, the write options and the AQL; the
// consuming service keeps its policy (option parsing, pagination, logging and
// error handling). The `queryCategories`/`sessionQueries` edge maintenance
// lives in the query-edges connector.
const { aql } = require('arangojs');
const { QUERIES_COLLECTION } = require('./collections');
const { documentKey } = require('./document-key');
const { findQueryDocument } = require('./query-document');
const { drain } = require('./cursor');

// The Inspector's filter clause: only the criteria the caller resolved (an
// unset one is never a filter) plus the answered-only rule. The collection
// name stays a literal so it is not a bind value.
function inspectorFilter(criteria) {
  const conditions = [];
  if (criteria.userId) conditions.push(aql`q.userId == ${criteria.userId}`);
  if (criteria.startDate) conditions.push(aql`q.timestamp >= ${criteria.startDate}`);
  if (criteria.endDate) conditions.push(aql`q.timestamp <= ${criteria.endDate}`);
  if (criteria.minConfidence !== undefined) {
    conditions.push(aql`q.metadata.confidence_score >= ${criteria.minConfidence}`);
  }
  if (criteria.maxConfidence !== undefined) {
    conditions.push(aql`q.metadata.confidence_score <= ${criteria.maxConfidence}`);
  }
  if (criteria.searchText) {
    conditions.push(aql`LOWER(q.text) LIKE CONCAT("%", LOWER(${criteria.searchText}), "%")`);
  }
  conditions.push(aql`q.isAnswered == true`);

  let filter = aql`FILTER `;
  conditions.forEach((condition, i) => {
    filter = i > 0 ? aql`${filter} AND ${condition}` : aql`${filter} ${condition}`;
  });
  return filter;
}

/**
 * @param {{getDb: () => Object}} deps - resolves the live Arango handle
 */
function createQueryStore({ getDb }) {
  const queries = () => getDb().collection(QUERIES_COLLECTION);
  return {
    async saveQuery(document) {
      return queries().save(document);
    },

    async updateQuery(queryId, patch) {
      // returnNew: the callers that echo the result (feedback, answered,
      // response time, category) serve the UPDATED document, never the write
      // metadata.
      const result = await queries().update(documentKey(queryId), patch, { returnNew: true });
      return result.new;
    },

    findQuery(queryId) {
      // The shared read: one id rule, one 404 grading.
      return findQueryDocument(getDb(), queryId);
    },

    async removeQuery(queryId) {
      return queries().remove(documentKey(queryId));
    },

    async searchInspectorQueries(criteria, { limit, offset }) {
      const filter = inspectorFilter(criteria);
      const rows = await drain(
        getDb(),
        aql`
          FOR q IN queries // the literal: an interpolated name becomes a bind value
            ${filter}
            SORT q.timestamp DESC
            LIMIT ${offset}, ${limit}
            RETURN {
              _key: q._key,
              userId: q.userId,
              timestamp: q.timestamp,
              text: q.text,
              response: q.response,
              responseTime: q.responseTime,
              context: q.context,
              metadata: q.metadata,
              userFeedback: q.userFeedback,
              contextOption: q.contextOption
            }
        `
      );
      const countCursor = await getDb().query(aql`
        FOR q IN queries // the literal: an interpolated name becomes a bind value
          ${filter}
          COLLECT WITH COUNT INTO total
          RETURN total
      `);
      const totalCount = (await countCursor.next()) || 0;
      return { queries: rows, totalCount };
    },

    async findQueryOwner(userId) {
      const cursor = await getDb().query(aql`
        FOR u IN users // the literal: an interpolated name becomes a bind value
          FILTER u._key == ${userId}
          RETURN { fullName: u.fullName, email: u.email }
      `);
      return (await cursor.next()) || null;
    }
  };
}

module.exports = { createQueryStore };
