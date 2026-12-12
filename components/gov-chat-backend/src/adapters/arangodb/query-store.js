// The ArangoDB connector of the query-store port: the document CRUD, the admin
// search and the Inspector reads over the `queries` collection. It owns the collection name, the document-id format and
// the write options; the consuming service keeps its policy, logging and error
// handling. The `queryCategories`/`sessionQueries` edge maintenance is NOT here
// yet -- it is a separate concern the service still performs directly.
const { aql } = require('arangojs');
const { QUERIES_COLLECTION } = require('./collections');
const { documentKey } = require('./document-key');
const { findQueryDocument } = require('./query-document');

// The FILTER fragment for the admin search criteria. An absent criterion adds
// no condition; the caller decides which criteria to pass.
function searchFilter(criteria) {
  const conditions = [];
  if (criteria.userId) conditions.push(aql`q.userId == ${criteria.userId}`);
  if (criteria.sessionId) conditions.push(aql`q.sessionId == ${criteria.sessionId}`);
  if (criteria.text) conditions.push(aql`LOWER(q.text) LIKE CONCAT("%", LOWER(${criteria.text}), "%")`);
  if (criteria.categoryId) conditions.push(aql`q.categoryId == ${criteria.categoryId}`);
  if (criteria.serviceId) conditions.push(aql`q.serviceId == ${criteria.serviceId}`);
  if (criteria.isAnswered !== undefined) conditions.push(aql`q.isAnswered == ${criteria.isAnswered}`);
  if (criteria.startDate) conditions.push(aql`q.timestamp >= ${criteria.startDate}`);
  if (criteria.endDate) conditions.push(aql`q.timestamp <= ${criteria.endDate}`);
  if (criteria.hasFeedback !== undefined) {
    conditions.push(criteria.hasFeedback ? aql`q.userFeedback != null` : aql`q.userFeedback == null`);
  }
  if (criteria.minRating !== undefined) conditions.push(aql`q.userFeedback.rating >= ${criteria.minRating}`);
  if (criteria.maxRating !== undefined) conditions.push(aql`q.userFeedback.rating <= ${criteria.maxRating}`);
  if (criteria.tags && criteria.tags.length > 0) {
    conditions.push(aql`
      LENGTH(
        FOR tag IN ${criteria.tags}
          FILTER tag IN q.metadata.tags
          RETURN tag
      ) == LENGTH(${criteria.tags})
    `);
  }
  if (conditions.length === 0) return aql``;
  let filter = aql`FILTER `;
  conditions.forEach((condition, index) => {
    if (index > 0) filter = aql`${filter} AND `;
    filter = aql`${filter} ${condition}`;
  });
  return filter;
}

// The FILTER fragment for the Inspector read model (already normalized by the
// service): answered queries only.
function inspectorFilter(criteria) {
  const conditions = [];
  if (criteria.userId) conditions.push(aql`q.userId == ${criteria.userId}`);
  if (criteria.startDate) conditions.push(aql`q.timestamp >= ${criteria.startDate}`);
  if (criteria.endDate) conditions.push(aql`q.timestamp <= ${criteria.endDate}`);
  if (criteria.minConfidence !== undefined)
    conditions.push(aql`q.metadata.confidence_score >= ${criteria.minConfidence}`);
  if (criteria.maxConfidence !== undefined)
    conditions.push(aql`q.metadata.confidence_score <= ${criteria.maxConfidence}`);
  if (criteria.searchText) conditions.push(aql`LOWER(q.text) LIKE CONCAT("%", LOWER(${criteria.searchText}), "%")`);
  conditions.push(aql`q.isAnswered == true`);
  let filter = aql`FILTER `;
  conditions.forEach((condition, index) => {
    if (index > 0) filter = aql`${filter} AND `;
    filter = aql`${filter} ${condition}`;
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

    async searchQueries(criteria, { limit, offset }) {
      const filter = searchFilter(criteria);
      const cursor = await getDb().query(aql`
        FOR q IN queries
          ${filter}
          SORT q.timestamp DESC
          LIMIT ${offset}, ${limit}
          RETURN q
      `);
      const queries = await cursor.all();
      const countCursor = await getDb().query(aql`
        FOR q IN queries
          ${filter}
          COLLECT WITH COUNT INTO total
          RETURN total
      `);
      const totalCount = (await countCursor.next()) || 0;
      return { queries, totalCount };
    },

    async findInspectorQueries(criteria, { limit, offset }) {
      const filter = inspectorFilter(criteria);
      // Sequential on purpose: the page is read before its total. Without a
      // stream transaction a concurrent write can still skew the pair.
      const cursor = await getDb().query(aql`
        FOR q IN queries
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
      `);
      const queries = await cursor.all();
      const countCursor = await getDb().query(aql`
        FOR q IN queries
          ${filter}
          COLLECT WITH COUNT INTO total
          RETURN total
      `);
      const totalCount = (await countCursor.next()) || 0;
      return { queries, totalCount };
    }
  };
}

module.exports = { createQueryStore };
