// The ArangoDB connector of the query-store port: the document CRUD over the
// `queries` collection. It owns the collection name, the document-id format and
// the write options; the consuming service keeps its policy, logging and error
// handling. The `queryCategories`/`sessionQueries` edge maintenance lives in
// the query-edges connector.
const { aql } = require('arangojs');
const { QUERIES_COLLECTION } = require('./collections');
const { strictDocumentKey } = require('./document-key');
const { findQueryDocument, gradeQueryDocumentError } = require('./query-document');
const { drain } = require('./cursor');
const { NotFoundError } = require('../../domain/errors');

// The write paths obey the same id rule as the read: an id naming another
// collection is a miss, never the same-keyed query.
function writableKey(queryId) {
  const key = strictDocumentKey(queryId, QUERIES_COLLECTION);
  if (key === null) throw new NotFoundError(`Query ${queryId} not found`);
  return key;
}

// One FILTER clause from a condition list; an empty list adds none.
function filterOf(conditions) {
  if (conditions.length === 0) return aql``;
  let filter = aql`FILTER `;
  conditions.forEach((condition, index) => {
    if (index > 0) filter = aql`${filter} AND `;
    filter = aql`${filter} ${condition}`;
  });
  return filter;
}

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
  return filterOf(conditions);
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
  return filterOf(conditions);
}

// One page and its total. Sequential: the page is read before its total, and
// without a stream transaction a concurrent write can still skew the pair.
async function pageAndCount(db, filter, projection, { limit, offset }) {
  const pageCursor = await db.query(aql`
    FOR q IN queries
      ${filter}
      SORT q.timestamp DESC
      LIMIT ${offset}, ${limit}
      RETURN ${projection}
  `);
  const queries = await pageCursor.all();
  const [totalCount] = await drain(
    db,
    aql`
    FOR q IN queries
      ${filter}
      COLLECT WITH COUNT INTO total
      RETURN total
  `
  );
  return { queries, totalCount: totalCount || 0 };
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
      const key = writableKey(queryId);
      try {
        const result = await queries().update(key, patch, { returnNew: true });
        return result.new;
      } catch (error) {
        // Same grading as the read: a missing document is the domain 404.
        throw gradeQueryDocumentError(error, key);
      }
    },

    findQuery(queryId) {
      // The shared read: one id rule, one 404 grading.
      return findQueryDocument(getDb(), queryId);
    },

<<<<<<< HEAD
    async findOwnedQuery(queryId, userId) {
      // Ownership filtered IN THE QUERY (#2423): a fetch-then-compare makes a
      // foreign key distinguishable from a missing one by response time. The
      // id rule and the 404 grading stay the shared read's.
      const key = strictDocumentKey(queryId, QUERIES_COLLECTION);
      if (key === null) throw new NotFoundError(`Query ${queryId} not found`);
      try {
        const cursor = await getDb().query(aql`
          FOR q IN ${getDb().collection(QUERIES_COLLECTION)}
            FILTER q._key == ${key} AND q.userId == ${userId}
            LIMIT 1
            RETURN q
        `);
        return (await cursor.next()) ?? null;
      } catch (error) {
        throw gradeQueryDocumentError(error, key);
      }
    },

=======
>>>>>>> origin/main
    async removeQuery(queryId) {
      // The write path grades a missing document like the read: domain 404.
      const key = writableKey(queryId);
      try {
        return await queries().remove(key);
      } catch (error) {
        throw gradeQueryDocumentError(error, key);
      }
    },

    async searchQueries(criteria, { limit, offset }) {
      return pageAndCount(getDb(), searchFilter(criteria), aql`q`, { limit, offset });
    },

    async findInspectorQueries(criteria, { limit, offset }) {
      const projection = aql`{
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
      }`;
      return pageAndCount(getDb(), inspectorFilter(criteria), projection, { limit, offset });
    }
  };
}

module.exports = { createQueryStore };
