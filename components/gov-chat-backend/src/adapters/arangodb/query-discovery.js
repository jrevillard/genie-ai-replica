// The ArangoDB connector of the query-discovery port: the read-only queries
// over the `queries` collection. It owns the AQL and the collection name; the
// consuming service keeps its policy (significant words, fallbacks, logging
// and error handling).
const { aql } = require('arangojs');
const { escapeLikePattern } = require('./like-pattern');
const { drain } = require('./cursor');

/**
 * @param {{getDb: () => Object}} deps - resolves the live Arango handle on
 *   each call (the service may reconnect)
 */
function createQueryDiscovery({ getDb }) {
  const all = (query) => drain(getDb(), query);
  return {
    async findSavedQueries(userId, { limit, offset }) {
      // Page and count are independent: one latency unit, not two.
      const [queries, totals] = await Promise.all([
        all(aql`
          FOR q IN queries // the literal: an interpolated name becomes a bind value
            FILTER q.userId == ${userId}
            FILTER q.metadata.isSaved == true
            SORT q.timestamp DESC
            LIMIT ${offset}, ${limit}
            RETURN q
        `),
        all(aql`
          FOR q IN queries // the literal: an interpolated name becomes a bind value
            FILTER q.userId == ${userId}
            FILTER q.metadata.isSaved == true
            COLLECT WITH COUNT INTO total
            RETURN total
        `)
      ]);
      return { queries, totalCount: totals[0] || 0 };
    },

    async findSimilarQueries(rawWords, limit) {
      // A literal, not a wildcard: the words come from a user's text.
      const words = rawWords.map((word) => escapeLikePattern(word.toLowerCase()));
      return all(aql`
        FOR q IN queries // the literal: an interpolated name becomes a bind value
          LET score = (
            FOR word IN ${words}
              FILTER LOWER(q.text) LIKE CONCAT("%", word, "%")
              RETURN 1
          )
          FILTER LENGTH(score) > 0
          SORT LENGTH(score) DESC, q.timestamp DESC
          LIMIT ${limit}
          RETURN q
      `);
    },

    async findPopularQueries(limit) {
      return all(aql`
        FOR q IN queries // the literal: an interpolated name becomes a bind value
          COLLECT text = q.text WITH COUNT INTO count
          SORT count DESC
          LIMIT ${limit}
          RETURN { text, count }
      `);
    },

    async findRecentQueries(userId, limit) {
      return all(aql`
        FOR q IN queries // the literal: an interpolated name becomes a bind value
          FILTER q.userId == ${userId}
          SORT q.timestamp DESC
          LIMIT ${limit}
          RETURN q
      `);
    },

    async findRecommendedTexts({ userId, categories, services, limit }) {
      return all(aql`
        LET categorySimilar = (
          FOR q IN queries // the literal: an interpolated name becomes a bind value
            FILTER q.userId != ${userId}
            FILTER q.categoryId IN ${categories}
            SORT q.timestamp DESC
            LIMIT ${limit * 2}
            RETURN DISTINCT q.text
        )

        LET serviceSimilar = (
          FOR q IN queries // the literal: an interpolated name becomes a bind value
            FILTER q.userId != ${userId}
            FILTER q.serviceId IN ${services}
            SORT q.timestamp DESC
            LIMIT ${limit * 2}
            RETURN DISTINCT q.text
        )

        LET combined = UNION(categorySimilar, serviceSimilar)

        FOR text IN combined
          SORT RAND()
          LIMIT ${limit}
          RETURN text
      `);
    }
  };
}

module.exports = { createQueryDiscovery };
