// test-translator.js - Unit and Integration Tests for aql-to-sql.js

const { AqlToSqlTranslator } = require('../aql-to-sql.js'); // Adjust path if needed
const { writeJUnitReport } = require('./aql-junit.js');
const dbService = require('../db-connection-service'); // Adjust path if needed

// --- Test Configuration ---

const RUN_INTEGRATION_TESTS = process.argv.includes('--integration');

// =================================================================
// Test Suite Definition
// =================================================================

// Instantiate with all known edge collections from the services
const translator = new AqlToSqlTranslator([
  'userSessions',
  'userConversations',
  'conversationCategories',
  'queryMessages',
  'categoryServices',
  'sessionQueries',
  'userFolders',
  'folderConversations'
]);

// --- The nested-FOR semantics every nested case below relies on ---
//
// AQL's nested FOR is a CROSS PRODUCT, and SORT/LIMIT are stream operators over
// the rows produced so far - the ArangoDB AQL docs: 'a cross product of the
// array elements returned by the individual FOR statements', and SORT 'forces a
// sort of the array of already produced intermediate results in the current
// block'. The inner loop's clauses are therefore the global ORDER BY/LIMIT of
// the joined stream, which is what the translation emits (#2529's premise - that
// they apply per outer iteration - holds only for a correlated subquery).

// The suite with REFINED expectedSql based on MetaAI feedback. The run's
// summary prints the case count: a number in this comment would go stale.
const testSuite = [
  // --- from admin-dashboard-service.js (19 tests) ---
  {
    description: '[ADS-1] Get MAU',
    aql: `FOR s IN sessions FILTER s.startTime >= @oneMonthAgoDate COLLECT userId = s.userId INTO groups RETURN userId`,
    expectedSql: `SELECT s.userId FROM sessions LET s = @this WHERE s.startTime >= :oneMonthAgoDate GROUP BY s.userId`
  },
  {
    description: '[ADS-2] Get Last Month Analytics',
    aql: `FOR a IN analytics FILTER a.period == 'monthly' AND a.startDate >= @twoMonthsAgoDate AND a.startDate < @oneMonthAgoDate SORT a.startDate DESC LIMIT 1 RETURN a`,
    expectedSql: `SELECT a FROM analytics LET a = @this WHERE a.period == 'monthly' AND a.startDate >= :twoMonthsAgoDate AND a.startDate < :oneMonthAgoDate ORDER BY a.startDate DESC LIMIT 1`
  },
  {
    description: '[ADS-3] Get Avg Response Time',
    aql: `FOR q IN queries FILTER q.timestamp >= @startDate COLLECT AGGREGATE avgTime = AVERAGE(q.responseTime * 1000), count = COUNT() RETURN { avgTime, count }`,
    expectedSql: `SELECT avg(q.responseTime * 1000) AS avgTime, COUNT(*) AS count FROM queries LET q = @this WHERE q.timestamp >= :startDate`
  },
  {
    description: '[ADS-4] storeAnalytics check existing',
    aql: `FOR a IN analytics FILTER a.period == @period AND a.startDate == @startDate LIMIT 1 RETURN a`,
    expectedSql: `SELECT a FROM analytics LET a = @this WHERE a.period == :period AND a.startDate == :startDate LIMIT 1`
  },
  {
    description: '[ADS-5] storeAnalytics update',
    aql: `UPDATE @key WITH @data IN analytics`,
    expectedSql: `UPDATE analytics SET content = :data WHERE @rid = :key`
  },
  {
    description: '[ADS-6] storeAnalytics insert',
    aql: `INSERT @data INTO analytics`,
    expectedSql: `INSERT :data INTO analytics`
  },
  {
    description: '[ADS-7] Get previous MAU',
    aql: `FOR s IN sessions FILTER s.startTime >= @twoMonthsAgoDate AND s.startTime < @oneMonthAgoDate COLLECT userId = s.userId INTO groups RETURN userId`,
    expectedSql: `SELECT s.userId FROM sessions LET s = @this WHERE s.startTime >= :twoMonthsAgoDate AND s.startTime < :oneMonthAgoDate GROUP BY s.userId`
  },
  {
    description: '[ADS-8] Get last month avg response time',
    aql: `FOR q IN queries FILTER q.timestamp >= @twoMonthsAgoDate AND q.timestamp < @oneMonthAgoDate COLLECT AGGREGATE avgTime = AVERAGE(q.responseTime * 1000) RETURN avgTime`,
    expectedSql: `SELECT avg(q.responseTime * 1000) AS avgTime FROM queries LET q = @this WHERE q.timestamp >= :twoMonthsAgoDate AND q.timestamp < :oneMonthAgoDate`
  },
  {
    description: '[ADS-9] Get last month error rate',
    aql: `FOR a IN analytics FILTER a.period == 'monthly' AND a.startDate >= @twoMonthsAgoDate AND a.startDate < @oneMonthAgoDate SORT a.startDate DESC LIMIT 1 RETURN a.errorRate`,
    expectedSql: `SELECT a.errorRate FROM analytics LET a = @this WHERE a.period == 'monthly' AND a.startDate >= :twoMonthsAgoDate AND a.startDate < :oneMonthAgoDate ORDER BY a.startDate DESC LIMIT 1`
  },
  {
    description: '[ADS-10] Get last reindex time',
    aql: `FOR a IN analytics FILTER a.event == 'reindex' SORT a.timestamp DESC LIMIT 1 RETURN a.timestamp`,
    expectedSql: `SELECT a.timestamp FROM analytics LET a = @this WHERE a.event == 'reindex' ORDER BY a.timestamp DESC LIMIT 1`
  },
  {
    description: '[ADS-11] Get total user count',
    aql: `RETURN LENGTH(FOR u IN users RETURN 1)`,
    expectedSql: `SELECT COUNT(*) FROM (SELECT 1 FROM users LET u = @this)`
  },
  {
    description: '[ADS-12] Get active users (last day) - REFINED',
    aql: `LET oneDayAgo = DATE_SUBTRACT(DATE_NOW(), 1, "day") RETURN LENGTH( FOR s IN sessions FILTER s.startTime >= oneDayAgo OR s.active == true COLLECT userId = s.userId RETURN 1 )`,
    expectedSql: `WITH oneDayAgo AS (SELECT date_add(sysdate(), 'day', -1) AS date) SELECT COUNT(*) FROM (SELECT 1 FROM sessions LET s = @this WHERE s.startTime >= (SELECT date FROM oneDayAgo) OR s.active == true GROUP BY s.userId)`,
    knownIssue: '#2546'
  },
  {
    description: '[ADS-13] Get new users (last month)',
    aql: `LET oneMonthAgo = DATE_SUBTRACT(DATE_NOW(), 1, "month") RETURN LENGTH( FOR u IN users FILTER DATE_TIMESTAMP(u.createdAt) >= DATE_TIMESTAMP(oneMonthAgo) RETURN 1 )`,
    expectedSql: `WITH oneMonthAgo AS (date_add(sysdate(), 'month', -1)) SELECT COUNT(*) FROM (SELECT 1 FROM users LET u = @this WHERE date(u.createdAt) >= date(oneMonthAgo))`,
    knownIssue: '#2546'
  },
  {
    description: '[ADS-14] Get sample user list',
    aql: `FOR u IN users SORT u.updatedAt DESC LIMIT 10 RETURN { _key: u._key, loginName: u.loginName, email: u.email, fullName: HAS(u, "personalIdentification") ? u.personalIdentification.fullName : "", role: HAS(u, "role") ? u.role : "User" }`,
    expectedSql: `SELECT u._key AS _key, u.loginName AS loginName, u.email AS email, (u.personalIdentification IS NOT NULL AND u.personalIdentification != {}) ? u.personalIdentification.fullName : "" AS fullName, (u.role IS NOT NULL AND u.role != {}) ? u.role : "User" AS role FROM users LET u = @this ORDER BY u.updatedAt DESC LIMIT 10`
  },
  {
    description: '[ADS-15] Check DB Health',
    aql: `RETURN 1`,
    expectedSql: `SELECT 1 as health_check`
  },
  {
    description: '[ADS-16] searchUsers count with term',
    aql: `RETURN LENGTH( FOR u IN users FILTER LOWER(u.loginName) LIKE @term RETURN 1 )`,
    expectedSql: `SELECT COUNT(*) FROM (SELECT 1 FROM users LET u = @this WHERE lower(u.loginName) LIKE :term)`,
    knownIssue: '#2547'
  },
  {
    description: '[ADS-17] searchUsers with term',
    aql: `FOR u IN users FILTER LOWER(u.loginName) LIKE @term SORT u.updatedAt DESC LIMIT @offset, @limit RETURN { _key: u._key, loginName: u.loginName, email: u.email, role: u.role }`,
    expectedSql: `SELECT u._key AS _key, u.loginName AS loginName, u.email AS email, u.role AS role FROM users LET u = @this WHERE lower(u.loginName) LIKE :term ORDER BY u.updatedAt DESC LIMIT :limit OFFSET :offset`
  },
  {
    description: '[ADS-18] searchUsers count no term',
    aql: `RETURN LENGTH( FOR u IN users RETURN 1 )`,
    expectedSql: `SELECT COUNT(*) FROM (SELECT 1 FROM users LET u = @this)`
  },
  {
    description: '[ADS-19] searchUsers no term',
    aql: `FOR u IN users SORT u.updatedAt DESC LIMIT @offset, @limit RETURN { _key: u._key, loginName: u.loginName, email: u.email, role: u.role }`,
    expectedSql: `SELECT u._key AS _key, u.loginName AS loginName, u.email AS email, u.role AS role FROM users LET u = @this ORDER BY u.updatedAt DESC LIMIT :limit OFFSET :offset`
  },

  // --- from auth-service.js (10 tests) ---
  {
    description: '[AUTH-1] Cleanup unused verification tokens - REFINED',
    aql: `FOR t IN verificationTokens FILTER t.userId == 'users/someUserKey' AND t.used == false REMOVE t IN verificationTokens`,
    expectedSql: `DELETE FROM verificationTokens WHERE userId == 'users/someUserKey' AND used == false`
  },
  {
    description: '[AUTH-2] Remove token on email failure - REFINED',
    aql: `FOR t IN verificationTokens FILTER t.token == @token REMOVE t IN verificationTokens`,
    expectedSql: `DELETE FROM verificationTokens WHERE token == :token`
  },
  {
    description: '[AUTH-3] Get verification token',
    aql: `FOR t IN verificationTokens FILTER t.token == @token RETURN t`,
    expectedSql: `SELECT t FROM verificationTokens LET t = @this WHERE t.token == :token`
  },
  {
    description: '[AUTH-4] Get pending email change token',
    aql: `FOR u IN users FILTER u.pendingEmailChange.token == @token RETURN { userId: u._id, token: u.pendingEmailChange.token, email: u.pendingEmailChange.email, expiresAt: DATE_ADD(u.updatedAt, 24, 'hour'), used: false }`,
    expectedSql: `SELECT u._id AS userId, u.pendingEmailChange.token AS token, u.pendingEmailChange.email AS email, date_add(u.updatedAt, 'hour', 24) AS expiresAt, false AS used FROM users LET u = @this WHERE u.pendingEmailChange.token == :token`,
    knownIssue: '#2546'
  },
  {
    description: '[AUTH-5] Validate reset token',
    aql: `FOR t IN passwordResetTokens FILTER t.token == @token RETURN t`,
    expectedSql: `SELECT t FROM passwordResetTokens LET t = @this WHERE t.token == :token`
  },
  {
    description: '[AUTH-6] Mark reset token as used - REFINED',
    aql: `FOR t IN passwordResetTokens FILTER t.token == @token UPDATE t WITH { used: true } IN passwordResetTokens RETURN NEW`,
    expectedSql: `UPDATE passwordResetTokens SET used = true WHERE token == :token RETURN AFTER`,
    knownIssue: '#2549'
  },
  {
    description: '[AUTH-7] Get user by login name or email',
    aql: `FOR u IN users FILTER u.loginName == @loginName OR u.email == @email RETURN u`,
    expectedSql: `SELECT u FROM users LET u = @this WHERE u.loginName == :loginName OR u.email == :email`
  },
  {
    description: '[AUTH-8] Get user by email',
    aql: `FOR u IN users FILTER u.email == @email RETURN u`,
    expectedSql: `SELECT u FROM users LET u = @this WHERE u.email == :email`
  },
  {
    description: '[AUTH-9] Cleanup expired reset tokens - REFINED',
    aql: `FOR t IN passwordResetTokens FILTER t.expiresAt < @now AND t.used == false REMOVE t IN passwordResetTokens RETURN OLD`,
    expectedSql: `DELETE FROM passwordResetTokens WHERE expiresAt < :now AND used == false RETURN BEFORE`
  },
  {
    description: '[AUTH-10] Cleanup expired verification tokens - REFINED',
    aql: `FOR t IN verificationTokens FILTER t.expiresAt < @now AND t.used == false REMOVE t IN verificationTokens RETURN OLD`,
    expectedSql: `DELETE FROM verificationTokens WHERE expiresAt < :now AND used == false RETURN BEFORE`
  },

  // --- from analytics-service.js (7 tests) ---
  {
    description: '[ANALYTICS-1] getUniqueUsersCount test query',
    aql: `FOR a IN analytics FILTER a.type == 'query' LIMIT 5 RETURN a.userId`,
    expectedSql: `SELECT a.userId FROM analytics LET a = @this WHERE a.type == 'query' LIMIT 5`
  },
  {
    description: '[ANALYTICS-2] getUniqueUsersCount main query',
    aql: `LET usersList = ( FOR a IN analytics FILTER a.type == 'query' AND a.timestamp >= @startDate AND a.timestamp <= @endDate AND a.userId != null AND a.userId != "" RETURN DISTINCT a.userId ) RETURN LENGTH(usersList)`,
    expectedSql: `WITH usersList AS (SELECT DISTINCT a.userId FROM analytics LET a = @this WHERE a.type == 'query' AND a.timestamp >= :startDate AND a.timestamp <= :endDate AND a.userId != null AND a.userId != "") SELECT size(usersList)`
  },
  {
    description: '[ANALYTICS-3] getDashboardAnalytics test query',
    aql: `RETURN { test: "Connection is working" }`,
    expectedSql: `SELECT "Connection is working" AS test`
  },
  {
    description: '[ANALYTICS-4] getDashboardAnalytics main query (simplified)',
    aql: `LET totalQueriesCount = ( FOR a IN analytics FILTER a.type == 'query' AND a.timestamp >= @startDate AND a.timestamp <= @endDate COLLECT WITH COUNT INTO count RETURN count )[0] RETURN { queries: { total: totalQueriesCount } }`,
    expectedSql: `WITH totalQueriesCount AS ((SELECT COUNT(*) AS count FROM analytics LET a = @this WHERE a.type == 'query' AND a.timestamp >= :startDate AND a.timestamp <= :endDate)[0]) SELECT {"total": totalQueriesCount} AS queries`
  },
  {
    description: '[ANALYTICS-5] getTimeSeriesData query',
    aql: `FOR q IN queries FILTER q.timestamp >= @startDate AND q.timestamp <= @endDate COLLECT dateGroup = DATE_FORMAT(q.timestamp, @dateFormat) INTO groups LET uniqueUsers = LENGTH(UNIQUE(groups[*].q.userId)) LET totalQueries = LENGTH(groups) RETURN { date: dateGroup, totalQueries: totalQueries, uniqueUsers: uniqueUsers }`,
    expectedSql: `SELECT dateGroup AS date, size(groups) AS totalQueries, size((SELECT COLLECT(DISTINCT value) FROM UNNEST(groups[*].q.userId) AS value)) AS uniqueUsers FROM queries LET q = @this WHERE q.timestamp >= :startDate AND q.timestamp <= :endDate GROUP BY dateGroup = format_date(q.timestamp, :dateFormat)`,
    knownIssue: '#2548'
  },
  {
    description: '[ANALYTICS-6] getSatisfactionGaugeData query',
    aql: `FOR q IN queries FILTER q.userFeedback != null AND q.userFeedback.rating != null AND DATE_TIMESTAMP(q.timestamp) >= @start AND DATE_TIMESTAMP(q.timestamp) <= @end COLLECT categoryId = q.categoryId AGGREGATE totalRatings = COUNT(), sumRatings = SUM(TO_NUMBER(q.userFeedback.rating)) FILTER totalRatings > 0 RETURN { categoryId, average: (sumRatings / totalRatings) }`,
    expectedSql: `SELECT categoryId, (sumRatings / totalRatings) AS average FROM queries LET q = @this WHERE q.userFeedback != null AND q.userFeedback.rating != null AND date(q.timestamp) >= :start AND date(q.timestamp) <= :end GROUP BY categoryId = q.categoryId LET totalRatings = COUNT(*), sumRatings = sum(toFloat(q.userFeedback.rating)) HAVING totalRatings > 0`,
    knownIssue: '#2548'
  },
  {
    description: '[ANALYTICS-7] getSatisfactionHeatmapData query',
    aql: `FOR q IN queries FILTER q.userFeedback != null AND q.userFeedback.rating != null AND DATE_TIMESTAMP(q.timestamp) >= @start AND DATE_TIMESTAMP(q.timestamp) <= @end COLLECT categoryId = q.categoryId AGGREGATE totalRatings = COUNT(), sumRatings = SUM(TO_NUMBER(q.userFeedback.rating)) RETURN { categoryId, average: totalRatings > 0 ? (sumRatings / totalRatings) : 0 }`,
    expectedSql: `SELECT categoryId, (totalRatings > 0) ? (sumRatings / totalRatings) : 0 AS average FROM queries LET q = @this WHERE q.userFeedback != null AND q.userFeedback.rating != null AND date(q.timestamp) >= :start AND date(q.timestamp) <= :end GROUP BY categoryId = q.categoryId LET totalRatings = COUNT(*), sumRatings = sum(toFloat(q.userFeedback.rating))`,
    knownIssue: '#2548'
  },

  // --- from chat-history-service.js (53 tests) ---
  {
    description: '[CHS-1] createConversation get category name',
    aql: `FOR cat IN serviceCategories FILTER cat._key == @categoryId RETURN cat.nameEN`,
    expectedSql: `SELECT cat.nameEN FROM serviceCategories LET cat = @this WHERE cat._key == :categoryId`
  },
  {
    description: '[CHS-2] createConversation count messages',
    aql: `FOR msg IN messages FILTER msg.conversationId == @generatedKey RETURN msg`,
    expectedSql: `SELECT msg FROM messages LET msg = @this WHERE msg.conversationId == :generatedKey`
  },
  {
    description: '[CHS-3] addMessage get latest sequence',
    aql: `FOR msg IN messages FILTER msg.conversationId == @conversationId SORT msg.sequence DESC LIMIT 1 RETURN msg.sequence`,
    expectedSql: `SELECT msg.sequence FROM messages LET msg = @this WHERE msg.conversationId == :conversationId ORDER BY msg.sequence DESC LIMIT 1`
  },
  {
    description: '[CHS-4] getConversation messagesCursor - REFINED',
    aql: `FOR msg IN messages FILTER msg.conversationId == @conversationId SORT msg.sequence ASC LET queryLink = ( FOR edge IN queryMessages FILTER edge._to == CONCAT('messages/', msg._key) FOR q IN queries FILTER q._id == edge._from RETURN q._key )[0] RETURN MERGE(msg, { queryId: queryLink })`,
    expectedSql: `SELECT msg, (SELECT q._key FROM queryMessages LET edge = @this JOIN queries ON q._id = edge._from WHERE edge._to == concat('messages/', msg._key))[0] AS queryLink FROM messages LET msg = @this WHERE msg.conversationId == :conversationId ORDER BY msg.sequence ASC`,
    knownIssue: '#2550'
  },
  {
    description: '[CHS-5] getConversation get category details - REFINED',
    aql: `FOR edge IN conversationCategories FILTER edge._from == @conversationId FOR cat IN serviceCategories FILTER cat._id == edge._to RETURN { _id: cat._id, nameEN: cat.nameEN, relevanceScore: edge.relevanceScore }`,
    expectedSql: `SELECT cat._id AS _id, cat.nameEN AS nameEN, edge.relevanceScore AS relevanceScore FROM conversationCategories AS edge JOIN serviceCategories AS cat ON cat._id = edge._to WHERE edge._from == :conversationId`
  },
  {
    description: '[CHS-6] getConversation get owners - REFINED',
    aql: `FOR edge IN userConversations FILTER edge._to == @conversationId FOR user IN users FILTER user._id == edge._from RETURN { _id: user._id, role: edge.role }`,
    expectedSql: `SELECT user._id AS _id, edge.role AS role FROM userConversations AS edge JOIN users AS user ON user._id = edge._from WHERE edge._to == :conversationId`
  },
  {
    description: '[CHS-7] getUserConversations main query - REFINED',
    aql: `FOR edge IN userConversations FILTER edge._from == @userId LET conversation = DOCUMENT(edge._to) FILTER conversation.isArchived == false SORT conversation.updated DESC LIMIT @offset, @limit RETURN conversation`,
    expectedSql: `SELECT conversation FROM (SELECT expand(outE('userConversations').in) FROM :userId) LET conversation = @this WHERE conversation.isArchived == false ORDER BY conversation.updated DESC LIMIT :limit OFFSET :offset`,
    knownIssue: '#2551'
  },
  {
    description: '[CHS-8] getUserConversations count query - REFINED',
    aql: `RETURN LENGTH( FOR edge IN userConversations FILTER edge._from == @userId LET conversation = DOCUMENT(edge._to) FILTER conversation.isArchived == false RETURN 1 )`,
    expectedSql: `SELECT COUNT(*) FROM (SELECT 1 FROM (SELECT expand(outE('userConversations').in) FROM :userId) LET conversation = @this WHERE conversation.isArchived == false)`,
    knownIssue: '#2551'
  },
  {
    description: '[CHS-9] getConversationMessages main query',
    aql: `FOR msg IN messages FILTER msg.conversationId == @conversationId SORT msg.sequence DESC LIMIT @offset, @limit LET queryInfo = ( FOR edge IN queryMessages FILTER edge._to == CONCAT('messages/', msg._key) RETURN 1 )[0] RETURN MERGE(msg, { queryInfo: queryInfo })`,
    expectedSql: `SELECT msg, (SELECT 1 FROM queryMessages LET edge = @this WHERE edge._to == concat('messages/', msg._key))[0] AS queryInfo FROM messages LET msg = @this WHERE msg.conversationId == :conversationId ORDER BY msg.sequence DESC LIMIT :limit OFFSET :offset`,
    knownIssue: '#2550'
  },
  {
    description: '[CHS-10] getConversationMessages count query',
    aql: `FOR msg IN messages FILTER msg.conversationId == @conversationId COLLECT WITH COUNT INTO total RETURN total`,
    expectedSql: `SELECT COUNT(*) AS total FROM messages LET msg = @this WHERE msg.conversationId == :conversationId`
  },
  {
    description: '[CHS-11] updateConversation remove category edges - REFINED',
    aql: `FOR edge IN conversationCategories FILTER edge._from == @conversationId REMOVE edge IN conversationCategories`,
    expectedSql: `DELETE FROM conversationCategories WHERE _from == :conversationId`
  },
  {
    description: '[CHS-12] markMessagesAsRead update specific',
    aql: `FOR msgId IN @messageIdsJson UPDATE { _key: msgId, readStatus: true } IN messages FILTER OLD.conversationId == "convId" AND OLD.readStatus == false RETURN NEW`,
    expectedSql: `FOR msgId IN :messageIdsJson UPDATE messages SET readStatus = true WHERE _key = msgId AND OLD.conversationId == "convId" AND OLD.readStatus == false RETURN AFTER`,
    knownIssue: '#2549'
  },
  {
    description: '[CHS-13] markMessagesAsRead update all',
    aql: `FOR msg IN messages FILTER msg.conversationId == "convId" AND msg.readStatus == false UPDATE msg WITH { readStatus: true } IN messages RETURN NEW`,
    expectedSql: `UPDATE messages SET readStatus = true WHERE conversationId == "convId" AND readStatus == false RETURN AFTER`,
    knownIssue: '#2549'
  },
  {
    description: '[CHS-14] markMessagesAsRead update last viewed',
    // The AQL names no RETURN clause, so the statement carries none: the
    // UPDATE family only ends with RETURN AFTER when the AQL asks for
    // RETURN NEW/OLD ([CHS-12], [CHS-13], [AUTH-6]). The bind variable
    // survives the payload split, and the WHERE stays before the SET's
    // value.
    aql: `FOR edge IN userConversations FILTER edge._from == 'users/123' AND edge._to == 'conversations/abc' UPDATE edge WITH { lastViewedAt: @currentTime } IN userConversations`,
    expectedSql: `UPDATE userConversations SET lastViewedAt = :currentTime WHERE _from == 'users/123' AND _to == 'conversations/abc'`
  },
  {
    description: '[CHS-15] getConversationOwnerId',
    aql: `FOR edge IN userConversations FILTER edge._to == @conversationId AND edge.role == 'owner' RETURN SUBSTRING(edge._from, 6)`,
    expectedSql: `SELECT SUBSTRING(edge._from, 6) FROM userConversations LET edge = @this WHERE edge._to == :conversationId AND edge.role == 'owner'`
  },
  {
    description: '[CHS-16] deleteConversation permission check',
    aql: `FOR edge IN userConversations FILTER edge._to == 'conversations/abc' AND edge._from == 'users/123' RETURN edge`,
    expectedSql: `SELECT edge FROM userConversations LET edge = @this WHERE edge._to == 'conversations/abc' AND edge._from == 'users/123'`
  },
  {
    description: '[CHS-17] deleteConversation get message IDs',
    aql: `FOR msg IN messages FILTER msg.conversationId == "convId" RETURN msg._id`,
    expectedSql: `SELECT msg._id FROM messages LET msg = @this WHERE msg.conversationId == "convId"`
  },
  {
    description: '[CHS-18] deleteConversation delete query-message edges - REFINED',
    aql: `FOR edge IN queryMessages FILTER edge._to == @messageId REMOVE edge IN queryMessages`,
    expectedSql: `DELETE FROM queryMessages WHERE _to == :messageId`
  },
  {
    description: '[CHS-19] deleteConversation delete messages - REFINED',
    aql: `FOR msg IN messages FILTER msg.conversationId == "convId" REMOVE msg IN messages RETURN OLD`,
    expectedSql: `DELETE FROM messages WHERE conversationId == "convId" RETURN BEFORE`
  },
  {
    description: '[CHS-20] deleteConversation delete user edges - REFINED',
    aql: `FOR edge IN userConversations FILTER edge._to == 'conversations/abc' REMOVE edge IN userConversations`,
    expectedSql: `DELETE FROM userConversations WHERE _to == 'conversations/abc'`
  },
  {
    description: '[CHS-21] deleteConversation delete category edges - REFINED',
    aql: `FOR edge IN conversationCategories FILTER edge._from == 'conversations/abc' REMOVE edge IN conversationCategories`,
    expectedSql: `DELETE FROM conversationCategories WHERE _from == 'conversations/abc'`
  },
  {
    description: '[CHS-22] findMessagesForQuery - REFINED',
    aql: `FOR edge IN queryMessages FILTER edge._from == 'queries/123' FOR msg IN messages FILTER msg._id == edge._to LET conversation = ( FOR conv IN conversations FILTER conv._key == msg.conversationId RETURN conv )[0] RETURN { message: msg, conversation: conversation }`,
    expectedSql: `SELECT msg AS message, (SELECT conv FROM conversations LET conv = @this WHERE conv._key == msg.conversationId)[0] AS conversation FROM queryMessages as edge JOIN messages as msg ON msg._id = edge._to WHERE edge._from == 'queries/123'`,
    knownIssue: '#2550'
  },
  {
    description: '[CHS-23] findOriginatingQuery owner gate - REFINED',
    // The OWNER GATE of chat-history-service.js findOriginatingQuery,
    // verbatim (the first query: edge candidates joined to their query,
    // returning the owner ids the gate checks in JS).
    aql: `FOR edge IN queryMessages FILTER edge._to == 'messages/abc' FOR q IN queries FILTER q._id == edge._from RETURN q.userId`,
    expectedSql: `SELECT q.userId FROM queryMessages AS edge JOIN queries AS q ON q._id = edge._from WHERE edge._to == 'messages/abc'`
  },
  {
    description: '[CHS-23b] findOriginatingQuery document fetch - REFINED (#2445)',
    // The second query of the same service function, verbatim: the post-join FILTER lands
    // in the SQL WHERE, the trailing LIMIT becomes the SQL LIMIT clause, and the nested
    // RETURN object is projected as an ArcadeDB map literal aliased to its key.
    // The inner loop's clauses are the global ORDER BY/LIMIT - see the nested-FOR
    // semantics note at the top of this file.
    aql: `FOR edge IN queryMessages FILTER edge._to == 'messages/abc' FOR q IN queries FILTER q._id == edge._from FILTER q.userId == 'user-1' LIMIT 1 RETURN { query: q, relationship: { responseType: edge.responseType, confidenceScore: edge.confidenceScore, createdAt: edge.createdAt } }`,
    expectedSql: `SELECT q AS query, {"responseType": edge.responseType, "confidenceScore": edge.confidenceScore, "createdAt": edge.createdAt} AS relationship FROM queryMessages AS edge JOIN queries AS q ON q._id = edge._from WHERE (edge._to == 'messages/abc') AND (q.userId == 'user-1') LIMIT 1`
  },
  {
    description: '[CHS-23b2] findOriginatingQuery projection without the inner LIMIT (#2529)',
    // The [CHS-23b] shape without its inner LIMIT: the nested RETURN
    // object is projected as an ArcadeDB map literal aliased to its key.
    aql: `FOR edge IN queryMessages FILTER edge._to == 'messages/abc' FOR q IN queries FILTER q._id == edge._from FILTER q.userId == 'user-1' RETURN { query: q, relationship: { responseType: edge.responseType, confidenceScore: edge.confidenceScore, createdAt: edge.createdAt } }`,
    expectedSql: `SELECT q AS query, {"responseType": edge.responseType, "confidenceScore": edge.confidenceScore, "createdAt": edge.createdAt} AS relationship FROM queryMessages AS edge JOIN queries AS q ON q._id = edge._from WHERE (edge._to == 'messages/abc') AND (q.userId == 'user-1')`
  },
  {
    description: '[CHS-23c] nested FOR post-join FILTER only (#2445)',
    // The second FILTER after the join must be translated into the WHERE
    // clause, never concatenated verbatim ("AND  FILTER ..." was the #2445
    // defect — an inert or invalid filter).
    aql: `FOR edge IN queryMessages FILTER edge._to == 'messages/abc' FOR q IN queries FILTER q._id == edge._from FILTER q.userId == 'user-1' RETURN q.userId`,
    expectedSql: `SELECT q.userId FROM queryMessages AS edge JOIN queries AS q ON q._id = edge._from WHERE (edge._to == 'messages/abc') AND (q.userId == 'user-1')`
  },
  {
    description: '[CHS-23d] nested FOR trailing LIMIT carried to SQL (#2445)',
    // A trailing LIMIT must become the SQL LIMIT clause, not ride inside the WHERE text.
    // The inner loop's clauses are the global ORDER BY/LIMIT - see the nested-FOR
    // semantics note at the top of this file.
    aql: `FOR edge IN queryMessages FILTER edge._to == 'messages/abc' FOR q IN queries FILTER q._id == edge._from LIMIT 1 RETURN q`,
    expectedSql: `SELECT q FROM queryMessages AS edge JOIN queries AS q ON q._id = edge._from WHERE edge._to == 'messages/abc' LIMIT 1`
  },
  {
    description: '[CHS-23e] nested FOR nested RETURN object only (#2445)',
    // A nested object in RETURN projects as a map literal aliased to its
    // key (the old output flattened the inner object and swapped its key
    // and value: "{ responseType AS relationship }").
    aql: `FOR edge IN queryMessages FILTER edge._to == 'messages/abc' FOR q IN queries FILTER q._id == edge._from RETURN { query: q, relationship: { responseType: edge.responseType } }`,
    expectedSql: `SELECT q AS query, {"responseType": edge.responseType} AS relationship FROM queryMessages AS edge JOIN queries AS q ON q._id = edge._from WHERE edge._to == 'messages/abc'`
  },
  {
    description: '[CHS-23f] nested RETURN shorthand entry keeps its name (#2445 review)',
    // A colon-less entry inside a NESTED object is AQL shorthand for
    // `extra: extra`; the nested projection must not slice the alias.
    aql: `FOR edge IN queryMessages FILTER edge._to == 'messages/abc' FOR q IN queries FILTER q._id == edge._from RETURN { relationship: { responseType: edge.responseType, extra } }`,
    expectedSql: `SELECT {"responseType": edge.responseType, "extra": extra} AS relationship FROM queryMessages AS edge JOIN queries AS q ON q._id = edge._from WHERE edge._to == 'messages/abc'`
  },
  {
    description: '[CHS-23g] post-join FILTER string ending in LIMIT stays a literal (#2445 review)',
    // A filter value that happens to end in "LIMIT 1" is string content,
    // not a clause: the trailing-LIMIT extraction must not split it.
    aql: `FOR edge IN queryMessages FILTER edge._to == 'messages/abc' FOR q IN queries FILTER q._id == edge._from FILTER q.text == 'please LIMIT 1' RETURN q`,
    expectedSql: `SELECT q FROM queryMessages AS edge JOIN queries AS q ON q._id = edge._from WHERE (edge._to == 'messages/abc') AND (q.text == 'please LIMIT 1')`
  },
  {
    description: '[CHS-23h] RETURN object string value keeps its comma (#2445 review)',
    // A comma inside a quoted projection value is content, not a field
    // separator.
    aql: `FOR edge IN queryMessages FILTER edge._to == 'messages/abc' FOR q IN queries FILTER q._id == edge._from RETURN { query: q, label: 'admin, user' }`,
    expectedSql: `SELECT q AS query, 'admin, user' AS label FROM queryMessages AS edge JOIN queries AS q ON q._id = edge._from WHERE edge._to == 'messages/abc'`
  },
  {
    description: '[CHS-23i] post-join FILTER string with LIMIT pair stays a literal (fix review)',
    // The comma form of the in-string LIMIT was VISIBLY corrupt before the
    // capture restriction (the WHERE ate the string, LIMIT ate the pair) —
    // the real regression guard for the numeric/bind-only capture.
    aql: `FOR edge IN queryMessages FILTER edge._to == 'messages/abc' FOR q IN queries FILTER q._id == edge._from FILTER q.text == 'say LIMIT 2, 5' RETURN q`,
    expectedSql: `SELECT q FROM queryMessages AS edge JOIN queries AS q ON q._id = edge._from WHERE (edge._to == 'messages/abc') AND (q.text == 'say LIMIT 2, 5')`
  },
  {
    description: '[CHS-24] linkQueryToConversation existing link check',
    aql: `FOR edge IN queryMessages FILTER edge._from == @queryId AND edge._to == @messageId RETURN edge`,
    expectedSql: `SELECT edge FROM queryMessages LET edge = @this WHERE edge._from == :queryId AND edge._to == :messageId`
  },
  {
    description: '[CHS-25] linkQueryToConversation category exists check',
    aql: `FOR edge IN conversationCategories FILTER edge._from == @conversationId AND edge._to == @categoryId RETURN edge`,
    expectedSql: `SELECT edge FROM conversationCategories LET edge = @this WHERE edge._from == :conversationId AND edge._to == :categoryId`
  },
  {
    description: '[CHS-26] linkQueryToConversation get category name',
    aql: `FOR cat IN serviceCategories FILTER cat._key == @categoryId RETURN cat.nameEN`,
    expectedSql: `SELECT cat.nameEN FROM serviceCategories LET cat = @this WHERE cat._key == :categoryId`
  },
  {
    description: '[CHS-27] searchConversations - REFINED',
    aql: `FOR edge IN userConversations FILTER edge._from == 'users/123' FOR conv IN conversations FILTER conv._id == edge._to AND LIKE(LOWER(conv.title), "%term%") RETURN { conversation: conv }`,
    expectedSql: `SELECT conv AS conversation FROM userConversations AS edge JOIN conversations AS conv ON conv._id = edge._to WHERE (edge._from == 'users/123') AND (like(lower(conv.title), "%term%"))`
  },
  {
    description: '[CHS-28] getUserConversationStats - REFINED',
    aql: `LET userConvs = ( FOR edge IN userConversations FILTER edge._from == 'users/123' FOR conv IN conversations FILTER conv._id == edge._to RETURN conv ) LET totalCount = LENGTH(userConvs) RETURN { total: totalCount }`,
    expectedSql: `WITH userConvs AS (SELECT conv FROM userConversations AS edge JOIN conversations AS conv ON conv._id = edge._to WHERE edge._from == 'users/123'), totalCount AS (size(userConvs)) SELECT totalCount AS total`
  },
  {
    description: '[CHS-29] getRecentConversations - REFINED',
    aql: `FOR edge IN userConversations FILTER edge._from == 'users/123' FOR conv IN conversations FILTER conv._id == edge._to AND conv.isArchived == false SORT conv.updated DESC LIMIT 5 RETURN conv`,
    expectedSql: `SELECT conv FROM userConversations AS edge JOIN conversations AS conv ON conv._id = edge._to WHERE (edge._from == 'users/123') AND (conv.isArchived == false) ORDER BY conv.updated DESC LIMIT 5`
  },
  {
    description: '[CHS-30] getFolder conversations - REFINED',
    aql: `FOR edge IN folderConversations FILTER edge._from == 'folders/abc' FOR conv IN conversations FILTER conv._id == edge._to SORT conv.updated DESC RETURN conv`,
    expectedSql: `SELECT conv FROM folderConversations AS edge JOIN conversations AS conv ON conv._id = edge._to WHERE edge._from == 'folders/abc' ORDER BY conv.updated DESC`
  },
  {
    description: '[CHS-31] getFolder owners - REFINED',
    aql: `FOR edge IN userFolders FILTER edge._to == 'folders/abc' FOR user IN users FILTER user._id == edge._from RETURN user`,
    expectedSql: `SELECT user FROM userFolders AS edge JOIN users AS user ON user._id = edge._from WHERE edge._to == 'folders/abc'`
  },
  {
    description: '[CHS-32] getFolder child folders',
    aql: `FOR folder IN folders FILTER folder.parentFolderId == 'abc' SORT folder.order ASC, folder.created ASC RETURN folder`,
    expectedSql: `SELECT folder FROM folders LET folder = @this WHERE folder.parentFolderId == 'abc' ORDER BY folder.order ASC, folder.created ASC`
  },
  {
    description: '[CHS-33] getUserFolders base query',
    aql: `FOR edge IN userFolders FILTER edge._from == @userId LET folder = DOCUMENT(edge._to) RETURN { _id: folder._id }`,
    expectedSql: `SELECT folder._id AS _id FROM (SELECT expand(outE('userFolders').in) FROM :userId) LET folder = @this`,
    knownIssue: '#2551'
  },
  {
    description: '[CHS-34] getUserFolders folder keys query',
    aql: `FOR folder IN folders FILTER folder._id IN @folderIds RETURN folder`,
    expectedSql: `SELECT folder FROM folders LET folder = @this WHERE folder._id IN :folderIds`
  },
  {
    description: '[CHS-35] getUserFolders main query',
    aql: `FOR edge IN userFolders FILTER edge._from == @userId LET folder = DOCUMENT(edge._to) LET conversationCount = LENGTH( FOR convEdge IN folderConversations FILTER convEdge._from == folder._id RETURN 1 ) RETURN { name: folder.name, conversationCount: conversationCount }`,
    expectedSql: `SELECT folder.name AS name, conversationCount AS conversationCount FROM (SELECT expand(outE('userFolders').in) FROM :userId) LET folder = @this WITH conversationCount AS (SELECT COUNT(*) FROM (SELECT 1 FROM folderConversations LET convEdge = @this WHERE convEdge._from == folder._id))`,
    knownIssue: '#2550'
  },
  {
    description: '[CHS-36] deleteFolder permission query',
    aql: `FOR edge IN userFolders FILTER edge._to == 'folders/abc' AND edge._from == 'users/123' RETURN edge`,
    expectedSql: `SELECT edge FROM userFolders LET edge = @this WHERE edge._to == 'folders/abc' AND edge._from == 'users/123'`
  },
  {
    description: '[CHS-37] deleteFolder conversation link query',
    aql: `FOR edge IN folderConversations FILTER edge._from == 'folders/abc' RETURN edge`,
    expectedSql: `SELECT edge FROM folderConversations LET edge = @this WHERE edge._from == 'folders/abc'`
  },
  {
    description: '[CHS-38] deleteFolder delete user edge - REFINED',
    aql: `FOR edge IN userFolders FILTER edge._to == 'folders/abc' REMOVE edge IN userFolders`,
    expectedSql: `DELETE FROM userFolders WHERE _to == 'folders/abc'`
  },
  {
    description: '[CHS-39] deleteFolder get child folders',
    aql: `FOR folder IN folders FILTER folder.parentFolderId == 'abc' RETURN folder._key`,
    expectedSql: `SELECT folder._key FROM folders LET folder = @this WHERE folder.parentFolderId == 'abc'`
  },
  {
    description: '[CHS-40] addConversationToFolder folder permission',
    aql: `FOR edge IN userFolders FILTER edge._to == 'folders/abc' AND edge._from == 'users/123' RETURN edge`,
    expectedSql: `SELECT edge FROM userFolders LET edge = @this WHERE edge._to == 'folders/abc' AND edge._from == 'users/123'`
  },
  {
    description: '[CHS-41] addConversationToFolder convo permission',
    aql: `FOR edge IN userConversations FILTER edge._to == 'conversations/xyz' AND edge._from == 'users/123' RETURN edge`,
    expectedSql: `SELECT edge FROM userConversations LET edge = @this WHERE edge._to == 'conversations/xyz' AND edge._from == 'users/123'`
  },
  {
    description: '[CHS-42] addConversationToFolder existing link',
    aql: `FOR edge IN folderConversations FILTER edge._to == 'conversations/xyz' RETURN edge`,
    expectedSql: `SELECT edge FROM folderConversations LET edge = @this WHERE edge._to == 'conversations/xyz'`
  },
  {
    description: '[CHS-43] removeConversationFromFolder permission',
    aql: `FOR edge IN userFolders FILTER edge._to == 'folders/abc' AND edge._from == 'users/123' RETURN edge`,
    expectedSql: `SELECT edge FROM userFolders LET edge = @this WHERE edge._to == 'folders/abc' AND edge._from == 'users/123'`
  },
  {
    description: '[CHS-44] removeConversationFromFolder link query',
    aql: `FOR edge IN folderConversations FILTER edge._from == 'folders/abc' AND edge._to == 'conversations/xyz' RETURN edge`,
    expectedSql: `SELECT edge FROM folderConversations LET edge = @this WHERE edge._from == 'folders/abc' AND edge._to == 'conversations/xyz'`
  },
  {
    description: '[CHS-45] searchFolders - REFINED',
    aql: `FOR edge IN userFolders FILTER edge._from == 'users/123' FOR folder IN folders FILTER folder._id == edge._to AND LIKE(LOWER(folder.name), "%term%") RETURN folder`,
    expectedSql: `SELECT folder FROM userFolders AS edge JOIN folders AS folder ON folder._id = edge._to WHERE (edge._from == 'users/123') AND (like(lower(folder.name), "%term%"))`
  },
  {
    description: '[CHS-46] moveConversation convo permission',
    aql: `FOR edge IN userConversations FILTER edge._to == 'conversations/xyz' AND edge._from == 'users/123' RETURN edge`,
    expectedSql: `SELECT edge FROM userConversations LET edge = @this WHERE edge._to == 'conversations/xyz' AND edge._from == 'users/123'`
  },
  {
    description: '[CHS-47] moveConversation folder permission',
    aql: `FOR edge IN userFolders FILTER edge._to == 'folders/abc' AND edge._from == 'users/123' RETURN edge`,
    expectedSql: `SELECT edge FROM userFolders LET edge = @this WHERE edge._to == 'folders/abc' AND edge._from == 'users/123'`
  },
  {
    description: '[CHS-48] moveConversation existing link',
    aql: `FOR edge IN folderConversations FILTER edge._to == 'conversations/xyz' RETURN edge`,
    expectedSql: `SELECT edge FROM folderConversations LET edge = @this WHERE edge._to == 'conversations/xyz'`
  },
  {
    description: '[CHS-49] findConversationFolder - REFINED',
    aql: `FOR edge IN folderConversations FILTER edge._to == 'conversations/xyz' LET folder = DOCUMENT(edge._from) RETURN folder`,
    expectedSql: `SELECT folder FROM (SELECT expand(inE('folderConversations').out) FROM conversations WHERE _key = 'xyz') LET folder = @this`,
    knownIssue: '#2551'
  },
  {
    description: '[CHS-50] reorderFolders permission check',
    aql: `FOR edge IN userFolders FILTER edge._to == 'folders/abc' AND edge._from == 'users/123' RETURN edge`,
    expectedSql: `SELECT edge FROM userFolders LET edge = @this WHERE edge._to == 'folders/abc' AND edge._from == 'users/123'`
  },
  {
    description: '[CHS-51] reorderFolders folder parent check',
    aql: `FOR folder IN folders FILTER folder._key == 'abc' RETURN folder.parentFolderId`,
    expectedSql: `SELECT folder.parentFolderId FROM folders LET folder = @this WHERE folder._key == 'abc'`
  },
  {
    description: '[CHS-59] update { _key, ...} in messages',
    aql: `UPDATE { _key: "123", readStatus: true } IN messages`,
    expectedSql: `UPDATE messages SET readStatus = true WHERE _key = "123"`
  },

  // --- from database-operations-service.js (1 test) ---
  {
    description: '[DB-OPS-1] Test Connection',
    aql: `RETURN 1`,
    expectedSql: `SELECT 1 as health_check`
  },

  // --- translator shape regressions (#2511, #2515) ---
  {
    description: '[#2511-1] nested FOR SORT becomes the SQL ORDER BY (#2511, confirmed by #2529)',
    // A SORT between the post-join FILTER and the RETURN used to ride inside the WHERE
    // clause - invalid SQL. The SORT is the SQL ORDER BY, and it stays the ORDER BY:
    // The inner loop's clauses are the global ORDER BY/LIMIT - see the nested-FOR
    // semantics note at the top of this file.
    aql: `FOR edge IN queryMessages FILTER edge._to == 'messages/abc' FOR q IN queries FILTER q._id == edge._from FILTER q.userId == 'u1' SORT q.created DESC LIMIT 1 RETURN q`,
    expectedSql: `SELECT q FROM queryMessages AS edge JOIN queries AS q ON q._id = edge._from WHERE (edge._to == 'messages/abc') AND (q.userId == 'u1') ORDER BY q.created DESC LIMIT 1`
  },
  {
    description: '[#2511-2] nested FOR SORT without a trailing LIMIT (#2511, confirmed by #2529)',
    // The ORDER BY is emitted on its own - the trailing LIMIT is not required for the SORT
    // to leave the WHERE. The inner loop's clauses are the global ORDER BY/LIMIT -
    // semantics note at the top of this file.
    aql: `FOR edge IN queryMessages FILTER edge._to == 'messages/abc' FOR q IN queries FILTER q._id == edge._from FILTER q.userId == 'u1' SORT q.created DESC RETURN q`,
    expectedSql: `SELECT q FROM queryMessages AS edge JOIN queries AS q ON q._id = edge._from WHERE (edge._to == 'messages/abc') AND (q.userId == 'u1') ORDER BY q.created DESC`
  },
  {
    description: '[#2511-3] SORT inside a string literal stays a literal',
    // The clause split is quote-aware: a keyword inside a literal is
    // content, never a clause boundary.
    aql: `FOR edge IN queryMessages FILTER edge._to == 'messages/abc' FOR q IN queries FILTER q._id == edge._from FILTER q.text == 'SORT 1' RETURN q`,
    expectedSql: `SELECT q FROM queryMessages AS edge JOIN queries AS q ON q._id = edge._from WHERE (edge._to == 'messages/abc') AND (q.text == 'SORT 1')`
  },
  {
    description: '[#2515-1] bare RETURN projects a nested object and a quoted comma',
    // The bare-RETURN path used the naive projection form: the nested
    // object flattened with key and value swapped, and the quoted comma
    // cut the field in two.
    aql: `RETURN { a: { b: c }, d: 'x,y' }`,
    expectedSql: `SELECT {"b": c} AS a, 'x,y' AS d`
  },
  {
    description: '[#2515-2] top LET projects a nested object',
    // The top-LET path used the same naive projection form.
    aql: `LET x = 1 RETURN { a: { b: c }, d: 'x,y' }`,
    expectedSql: `WITH x AS (1) SELECT {"b": c} AS a, 'x,y' AS d`
  },
  {
    description: '[#2515-3] core FOR loop projects a nested object',
    // The core FOR loop path used the same naive projection form.
    aql: `FOR u IN users RETURN { a: { b: c }, d: 'x,y' }`,
    expectedSql: `SELECT {"b": c} AS a, 'x,y' AS d FROM users LET u = @this`
  },
  {
    description: '[#2515-4] function arguments keep a quoted comma',
    // The argument split was quote-blind: CONCAT('a,b', c) was cut into
    // three arguments.
    aql: `FOR u IN users RETURN { label: CONCAT('a,b', c) }`,
    expectedSql: `SELECT concat('a,b', c) AS label FROM users LET u = @this`
  },
  {
    description: '[#2515-5] escaped quote in a literal keeps the field whole',
    // A backslash escapes the next character inside a literal: the
    // escaped quote does not close it, so the embedded comma is content.
    // The emit converts the AQL escape to the SQL one: the escaped quote
    // becomes a doubled quote (#2532).
    aql: `FOR u IN users RETURN { label: 'a\\'b, c' }`,
    expectedSql: `SELECT 'a''b, c' AS label FROM users LET u = @this`
  },
  {
    description: '[#2511-4] an attribute named like a clause stays an attribute',
    // AQL clauses are whitespace-separated: `q.limit` is a field
    // access, never a LIMIT clause. The inner SORT this query carried
    // before #2529 made the shape a refusal case ([#2529-3]); the
    // attribute pin lives on in the SORT-less shape below.
    aql: `FOR edge IN queryMessages FILTER edge._to == 'messages/abc' FOR q IN queries FILTER q._id == edge._from FILTER q.limit == 3 RETURN q`,
    expectedSql: `SELECT q FROM queryMessages AS edge JOIN queries AS q ON q._id = edge._from WHERE (edge._to == 'messages/abc') AND (q.limit == 3)`
  },
  {
    description: '[#2515-6] a DISTINCT projection projects the payload',
    // The DISTINCT prefix is stripped from the projection and re-emitted
    // before it - never a raw brace literal.
    aql: `RETURN DISTINCT { a: b }`,
    expectedSql: `SELECT DISTINCT b AS a`
  },
  {
    description: '[#2515-7] a DISTINCT projection in a FOR loop',
    aql: `FOR trans IN serviceTranslations FILTER trans.serviceId == @k RETURN DISTINCT { label: trans.translation }`,
    expectedSql: `SELECT DISTINCT trans.translation AS label FROM serviceTranslations LET trans = @this WHERE trans.serviceId == :k`
  },
  {
    description: '[#2515-8] LENGTH() without an argument does not throw',
    // A degenerate query translates to itself instead of crashing the
    // translator on a missing operand.
    aql: `RETURN LENGTH()`,
    expectedSql: `SELECT LENGTH()`
  },
  {
    description: '[#2515-9] a function name inside a literal stays literal',
    // The function translation never rewrites text inside a string
    // literal: the value is data, not a call.
    aql: `FOR u IN users RETURN { label: 'DATE_NOW()' }`,
    expectedSql: `SELECT 'DATE_NOW()' AS label FROM users LET u = @this`
  },
  {
    description: '[#2515-10] a top LET whose value is a subquery',
    // The LET value holds a subquery with its own RETURN: the value is
    // the subquery, the projection is the top-level RETURN.
    aql: `LET mine = ( FOR m IN convs FILTER m.x == 1 RETURN m.id ) RETURN { k: mine }`,
    expectedSql: `WITH mine AS (SELECT m.id FROM convs LET m = @this WHERE m.x == 1) SELECT mine AS k`
  },

  // --- from query-service.js (12 tests) ---
  {
    description: '[QS-1] setQueryCategory find edge',
    aql: `FOR edge IN queryCategories FILTER edge._from == @queryId RETURN edge`,
    expectedSql: `SELECT edge FROM queryCategories LET edge = @this WHERE edge._from == :queryId`
  },
  {
    description: '[QS-2] searchQueries main query',
    aql: `FOR q IN queries FILTER q.userId == @userId AND q.userFeedback != null SORT q.timestamp DESC LIMIT @offset, @limit RETURN q`,
    expectedSql: `SELECT q FROM queries LET q = @this WHERE q.userId == :userId AND q.userFeedback != null ORDER BY q.timestamp DESC LIMIT :limit OFFSET :offset`
  },
  {
    description: '[QS-3] searchQueries count query',
    aql: `FOR q IN queries FILTER q.userId == @userId AND q.userFeedback != null COLLECT WITH COUNT INTO total RETURN total`,
    expectedSql: `SELECT COUNT(*) AS total FROM queries LET q = @this WHERE q.userId == :userId AND q.userFeedback != null`
  },
  {
    description: '[QS-4] deleteQuery delete session edge - REFINED',
    aql: `FOR edge IN sessionQueries FILTER edge._to == @queryId REMOVE edge IN sessionQueries`,
    expectedSql: `DELETE FROM sessionQueries WHERE _to == :queryId`
  },
  {
    description: '[QS-5] deleteQuery delete category edge - REFINED',
    aql: `FOR edge IN queryCategories FILTER edge._from == @queryId REMOVE edge IN queryCategories`,
    expectedSql: `DELETE FROM queryCategories WHERE _from == :queryId`
  },
  {
    description: '[QS-6] getSimilarQueries',
    aql: `FOR q IN queries LET score = ( FOR word IN @words FILTER LOWER(q.text) LIKE CONCAT("%", word, "%") RETURN 1 ) FILTER LENGTH(score) > 0 SORT LENGTH(score) DESC, q.timestamp DESC LIMIT @limit RETURN q`,
    expectedSql: `SELECT q FROM queries LET q = @this WITH score AS (SELECT 1 FROM UNNEST(:words) AS word WHERE lower(q.text) LIKE concat("%", word, "%")) HAVING size(score) > 0 ORDER BY size(score) DESC, q.timestamp DESC LIMIT :limit`,
    knownIssue: '#2550'
  },
  {
    description: '[QS-7] getSavedQueries main query',
    aql: `FOR q IN queries FILTER q.userId == @userId AND q.metadata.isSaved == true SORT q.timestamp DESC LIMIT @offset, @limit RETURN q`,
    expectedSql: `SELECT q FROM queries LET q = @this WHERE q.userId == :userId AND q.metadata.isSaved == true ORDER BY q.timestamp DESC LIMIT :limit OFFSET :offset`
  },
  {
    description: '[QS-8] getSavedQueries count query',
    aql: `FOR q IN queries FILTER q.userId == @userId AND q.metadata.isSaved == true COLLECT WITH COUNT INTO total RETURN total`,
    expectedSql: `SELECT COUNT(*) AS total FROM queries LET q = @this WHERE q.userId == :userId AND q.metadata.isSaved == true`
  },
  {
    description: '[QS-9] getQueryRecommendations recent queries',
    aql: `FOR q IN queries FILTER q.userId == @userId SORT q.timestamp DESC LIMIT 10 RETURN q`,
    expectedSql: `SELECT q FROM queries LET q = @this WHERE q.userId == :userId ORDER BY q.timestamp DESC LIMIT 10`
  },
  {
    description: '[QS-10] getQueryRecommendations main query',
    aql: `LET categorySimilar = ( FOR q IN queries FILTER q.userId != @userId AND q.categoryId IN @categories RETURN DISTINCT q.text ) LET serviceSimilar = ( FOR q IN queries FILTER q.userId != @userId AND q.serviceId IN @services RETURN DISTINCT q.text ) LET combined = UNION(categorySimilar, serviceSimilar) FOR text IN combined SORT RAND() LIMIT @limit RETURN text`,
    expectedSql: `WITH categorySimilar AS (SELECT DISTINCT q.text FROM queries LET q = @this WHERE q.userId != :userId AND q.categoryId IN :categories), serviceSimilar AS (SELECT DISTINCT q.text FROM queries LET q = @this WHERE q.userId != :userId AND q.serviceId IN :services), combined AS (UNIONALL(categorySimilar, serviceSimilar)) SELECT text FROM combined ORDER BY RAND() LIMIT :limit`,
    knownIssue: '#2550'
  },
  {
    description: '[QS-11] getPopularQueries',
    aql: `FOR q IN queries COLLECT text = q.text WITH COUNT INTO count SORT count DESC LIMIT @limit RETURN { text, count }`,
    expectedSql: `SELECT text, COUNT(*) AS count FROM queries LET q = @this GROUP BY text = q.text ORDER BY count DESC LIMIT :limit`,
    knownIssue: '#2548'
  },
  {
    description: '[QS-12] linkQueryToMessage find message',
    aql: `FOR msg IN messages FILTER msg._key == @messageId RETURN { _key: msg._key, conversationId: msg.conversationId }`,
    expectedSql: `SELECT msg._key AS _key, msg.conversationId AS conversationId FROM messages LET msg = @this WHERE msg._key == :messageId`
  },

  // --- from service-category-service.js (8 tests) ---
  {
    description: '[SCS-1] getCategoryTranslations',
    aql: `FOR trans IN serviceCategoryTranslations FILTER trans.serviceCategoryId == @categoryKey RETURN { lang: LOWER(trans.languageCode), text: trans.translation }`,
    expectedSql: `SELECT lower(trans.languageCode) AS lang, trans.translation AS text FROM serviceCategoryTranslations LET trans = @this WHERE trans.serviceCategoryId == :categoryKey`
  },
  {
    description: '[SCS-2] getServiceTranslations',
    aql: `FOR trans IN serviceTranslations FILTER trans.serviceId == @serviceKey RETURN { lang: LOWER(trans.languageCode), text: trans.translation }`,
    expectedSql: `SELECT lower(trans.languageCode) AS lang, trans.translation AS text FROM serviceTranslations LET trans = @this WHERE trans.serviceId == :serviceKey`
  },
  {
    description: '[SCS-3] getAllCategoriesWithServices - REFINED',
    aql: `FOR category IN serviceCategories SORT category.order ASC LET categoryTranslation = FIRST( FOR trans IN serviceCategoryTranslations FILTER trans.serviceCategoryId == category._key AND trans.languageCode == @upperLocale RETURN trans.translation ) LET services = ( FOR edge IN categoryServices FILTER edge._from == category._id FOR service IN services FILTER service._id == edge._to LET serviceTranslation = FIRST( FOR trans IN serviceTranslations FILTER trans.serviceId == service._key AND trans.languageCode == @upperLocale RETURN trans.translation ) SORT edge.order ASC RETURN serviceTranslation ) RETURN { catKey: category._key, name: categoryTranslation, children: services }`,
    expectedSql: `SELECT category._key AS catKey, (SELECT trans.translation FROM serviceCategoryTranslations LET trans = @this WHERE trans.serviceCategoryId == category._key AND trans.languageCode == :upperLocale)[0] AS name, (SELECT serviceTranslation FROM (SELECT expand(outE('categoryServices').in) FROM category) LET service = @this WITH serviceTranslation AS ((SELECT trans.translation FROM serviceTranslations LET trans = @this WHERE trans.serviceId == service._key AND trans.languageCode == :upperLocale)[0]) ORDER BY edge.order ASC) AS children FROM serviceCategories LET category = @this ORDER BY category.order ASC`,
    knownIssue: '#2550'
  },
  {
    description: '[SCS-4] getCategoryWithServices - REFINED',
    aql: `LET category = DOCUMENT(@categoryId) LET services = ( FOR edge IN categoryServices FILTER edge._from == @categoryId RETURN DOCUMENT(edge._to) ) RETURN { category, services }`,
    expectedSql: `WITH category AS (SELECT * FROM :categoryId), services AS (SELECT expand(outE('categoryServices').in) FROM :categoryId) SELECT category, services`,
    knownIssue: '#2550'
  },
  {
    description: '[SCS-5] deleteCategory delete service translations - REFINED',
    aql: `FOR edge IN categoryServices FILTER edge._from == @categoryId LET service = DOCUMENT(edge._to) FOR trans IN serviceTranslations FILTER trans.serviceId == service._key REMOVE trans IN serviceTranslations`,
    expectedSql: `FOR service IN (SELECT expand(outE('categoryServices').in) FROM :categoryId) DELETE FROM serviceTranslations WHERE serviceId == service._key`,
    knownIssue: '#2549'
  },
  {
    description: '[SCS-6] deleteCategory delete services and edges - REFINED',
    aql: `FOR edge IN categoryServices FILTER edge._from == @categoryId LET service = DOCUMENT(edge._to) REMOVE edge IN categoryServices REMOVE service IN services`,
    expectedSql: `LET services_to_delete = (SELECT expand(outE('categoryServices').in) FROM :categoryId) FOR service IN services_to_delete DELETE service._id FROM services; DELETE FROM categoryServices WHERE _from == :categoryId`,
    knownIssue: '#2549'
  },
  {
    description: '[SCS-7] deleteCategory delete category translations - REFINED',
    aql: `FOR trans IN serviceCategoryTranslations FILTER trans.serviceCategoryId == @categoryKey REMOVE trans IN serviceCategoryTranslations`,
    expectedSql: `DELETE FROM serviceCategoryTranslations WHERE serviceCategoryId == :categoryKey`
  },
  {
    description: '[SCS-8] searchCategoriesAndServices - REFINED',
    aql: `LET matchingCategories = ( FOR trans IN serviceCategoryTranslations FILTER trans.languageCode == @upperLocale AND LOWER(trans.translation) LIKE @lowerQuery RETURN { key: trans.serviceCategoryId, name: trans.translation } ) LET matchingServices = ( FOR trans IN serviceTranslations FILTER trans.languageCode == @upperLocale AND LOWER(trans.translation) LIKE @lowerQuery LET service = DOCUMENT(CONCAT('services/', trans.serviceId)) RETURN { key: service._key, name: trans.translation } ) RETURN { categories: matchingCategories, services: matchingServices }`,
    expectedSql: `WITH matchingCategories AS (SELECT trans.serviceCategoryId AS key, trans.translation AS name FROM serviceCategoryTranslations LET trans = @this WHERE trans.languageCode == :upperLocale AND lower(trans.translation) LIKE :lowerQuery), matchingServices AS (SELECT service._key AS key, trans.translation AS name FROM serviceTranslations LET trans = @this WHERE trans.languageCode == :upperLocale AND lower(trans.translation) LIKE :lowerQuery WITH service AS (SELECT * FROM services WHERE @rid = concat('services/', trans.serviceId))) SELECT matchingCategories, matchingServices`,
    knownIssue: '#2550'
  },

  // --- from session-service.js (6 tests) ---
  {
    description: '[SS-1] getActiveSession',
    aql: `FOR session IN sessions FILTER session.userId == @userId AND session.active == true AND session.endTime == null SORT session.startTime DESC LIMIT 1 RETURN session`,
    expectedSql: `SELECT session FROM sessions LET session = @this WHERE session.userId == :userId AND session.active == true AND session.endTime == null ORDER BY session.startTime DESC LIMIT 1`
  },
  {
    description: '[SS-2] getUserSessions (active only)',
    aql: `FOR session IN sessions FILTER session.userId == @userId AND session.active == true SORT session.startTime DESC RETURN session`,
    expectedSql: `SELECT session FROM sessions LET session = @this WHERE session.userId == :userId AND session.active == true ORDER BY session.startTime DESC`
  },
  {
    description: '[SS-3] getUserSessions (all)',
    aql: `FOR session IN sessions FILTER session.userId == @userId SORT session.startTime DESC RETURN session`,
    expectedSql: `SELECT session FROM sessions LET session = @this WHERE session.userId == :userId ORDER BY session.startTime DESC`
  },
  {
    description: '[SS-4] cleanupExpiredSessions',
    aql: `FOR session IN sessions FILTER session.active == true AND session.startTime < @expirationTime AND (session.lastActiveTime == null OR session.lastActiveTime < @expirationTime) RETURN session`,
    expectedSql: `SELECT session FROM sessions LET session = @this WHERE session.active == true AND session.startTime < :expirationTime AND (session.lastActiveTime == null OR session.lastActiveTime < :expirationTime)`
  },
  {
    description: '[SS-5] getSessionStats',
    aql: `LET totalSessions = ( FOR session IN sessions FILTER session.startTime >= @startDate AND session.startTime <= @endDate COLLECT WITH COUNT INTO count RETURN count )[0] LET uniqueUsers = ( FOR session IN sessions FILTER session.startTime >= @startDate AND session.startTime <= @endDate COLLECT userId = session.userId WITH COUNT INTO count RETURN count )[0] RETURN { totalSessions, uniqueUsers }`,
    expectedSql: `WITH totalSessions AS (SELECT COUNT(*) AS count FROM sessions LET session = @this WHERE session.startTime >= :startDate AND session.startTime <= :endDate)[0], uniqueUsers AS (SELECT COUNT(DISTINCT userId) AS count FROM sessions LET session = @this WHERE session.startTime >= :startDate AND session.startTime <= :endDate)[0] SELECT totalSessions, uniqueUsers`,
    knownIssue: '#2548'
  },

  // --- from test-worker.js (1 test) ---
  {
    description: '[WORKER-1] Health Check',
    aql: `RETURN 1`,
    expectedSql: `SELECT 1 as health_check`
  },

  // --- from the W-Y1 review batch: #2529, #2530, #2532, #2534, #2535 ---
  {
    description: '[#2529-1] a nested-FOR inner SORT+LIMIT is the ORDER BY/LIMIT of the joined stream (#2529)',
    // The inner loop's clauses are the global ORDER BY/LIMIT - see the nested-FOR
    // semantics note at the top of this file.
    aql: `FOR edge IN userConversations FILTER edge._to == :cid FOR conv IN conversations FILTER conv._id == edge._from SORT conv.updated DESC LIMIT 1 RETURN conv`,
    expectedSql: `SELECT conv FROM userConversations AS edge JOIN conversations AS conv ON conv._id = edge._from WHERE edge._to == :cid ORDER BY conv.updated DESC LIMIT 1`
  },
  {
    description: '[#2529-2] a nested-FOR inner SORT alone is the ORDER BY of the joined stream (#2529)',
    // The inner loop's clauses are the global ORDER BY/LIMIT - see the nested-FOR
    // semantics note at the top of this file.
    aql: `FOR edge IN userConversations FILTER edge._to == :cid FOR conv IN conversations FILTER conv._id == edge._from SORT conv.updated DESC RETURN conv`,
    expectedSql: `SELECT conv FROM userConversations AS edge JOIN conversations AS conv ON conv._id = edge._from WHERE edge._to == :cid ORDER BY conv.updated DESC`
  },
  {
    description: '[#2529-3] the [#2511-4] shape with its inner SORT (#2529)',
    // The attribute named like a clause stays an attribute, and the inner SORT is the
    // joined stream's ORDER BY. The inner loop's clauses are the global ORDER BY/LIMIT -
    // semantics note at the top of this file.
    aql: `FOR edge IN queryMessages FILTER edge._to == 'messages/abc' FOR q IN queries FILTER q._id == edge._from FILTER q.limit == 3 SORT q.created DESC RETURN q`,
    expectedSql: `SELECT q FROM queryMessages AS edge JOIN queries AS q ON q._id = edge._from WHERE (edge._to == 'messages/abc') AND (q.limit == 3) ORDER BY q.created DESC`
  },
  {
    description: '[#2529-4] a nested-FOR inner LIMIT whose operand is not numeric is filter content, not a refusal',
    // A literal that happens to end in "LIMIT 1" is string content
    // (#2445 review): it must stay in the WHERE text, never become a
    // clause - and never trip the #2529 refusal either.
    aql: `FOR edge IN queryMessages FILTER edge._to == 'messages/abc' FOR q IN queries FILTER q._id == edge._from FILTER q.text == 'abc LIMIT 1' RETURN q`,
    expectedSql: `SELECT q FROM queryMessages AS edge JOIN queries AS q ON q._id = edge._from WHERE (edge._to == 'messages/abc') AND (q.text == 'abc LIMIT 1')`
  },
  {
    description: '[#2530-1] a clause keyword inside a literal is not a clause (#2530)',
    aql: `FOR u IN users FILTER u.text == 'LIMIT 5' RETURN u`,
    expectedSql: `SELECT u FROM users LET u = @this WHERE u.text == 'LIMIT 5'`
  },
  {
    description: '[#2530-2] a clause keyword inside an attribute name is not a clause (#2530)',
    aql: `FOR q IN queries FILTER q.filter == 5 RETURN q`,
    expectedSql: `SELECT q FROM queries LET q = @this WHERE q.filter == 5`
  },
  {
    description: '[#2530-3] a SORT keyword inside a literal is not an ORDER BY (#2530)',
    aql: `FOR u IN users FILTER u.note == 'SORT 1' RETURN u`,
    expectedSql: `SELECT u FROM users LET u = @this WHERE u.note == 'SORT 1'`
  },
  {
    description: '[#2532-1] an escaped quote in a literal becomes a doubled quote (#2532)',
    // AQL escapes an apostrophe as \'; ArcadeDB/SQL escapes it by
    // doubling. The literal content must survive the emit verbatim
    // apart from that conversion.
    aql: `FOR u IN users FILTER u.name == 'it\\'s' RETURN u`,
    expectedSql: `SELECT u FROM users LET u = @this WHERE u.name == 'it''s'`
  },
  {
    description: '[#2532-2] an escaped backslash in a literal passes through (#2532)',
    // A backslash escaping a backslash is not a quote escape: the
    // literal keeps its content and its closing quote.
    aql: `FOR u IN users FILTER u.path == 'a\\\\b' RETURN u`,
    expectedSql: `SELECT u FROM users LET u = @this WHERE u.path == 'a\\\\b'`
  },
  {
    description: '[#2534-1] a function called with too few arguments passes through (#2534)',
    // HAS takes two arguments; one is invalid AQL. The pre-!1400
    // behavior was pass-through (the database rejects it); the
    // translator must not crash on its way there.
    aql: `RETURN HAS(x)`,
    expectedSql: `SELECT HAS(x)`
  },
  {
    description: '[#2534-2] a wrong-arity call emits no undefined operands (#2534)',
    // DATE_DIFF takes three arguments; two produced
    // "DATEDIFF(undefined, a, b)" - the undefined operand leaked into
    // the SQL. Pass-through, like every degenerate call.
    aql: `RETURN DATE_DIFF(a, b)`,
    expectedSql: `SELECT DATE_DIFF(a, b)`
  },
  {
    description: '[#2534-3] a correct-arity call still translates (#2534)',
    aql: `RETURN DATE_DIFF(a, b, 'days')`,
    expectedSql: `SELECT DATEDIFF('days', a, b)`
  },
  {
    description: '[#2535-1] a LET subquery holding a literal with a parenthesis is one group (#2535)',
    // The ')' inside the literal must not close the paren group early:
    // the strip sees the WHOLE parenthesized subquery, and the WITH
    // clause is built from the query inside it.
    aql: `LET mine = ( FOR m IN convs FILTER m.f == ')' RETURN m ) RETURN mine`,
    expectedSql: `WITH mine AS (SELECT m FROM convs LET m = @this WHERE m.f == ')') SELECT mine`
  },
  {
    description: '[#2529-5] a join-less nested FOR must be refused (#2561)',
    // A nested FOR with no join key reaches the core-FOR path, which folds both loops into
    // one statement: the translation is invalid SQL (the inner collection is dropped,
    // the outer variable is never introduced). #2561's direction is a refusal - a clear
    // refusal beats invalid SQL - so the case states the refusal. The translator still
    // translates the shape, which is the known defect the case carries.
    aql: `FOR a IN xs FILTER a.k == b.k FOR b IN ys SORT b.n DESC RETURN b`,
    expectedError: 'nested FOR without a join condition',
    expectedErrorStatus: 400,
    expectedErrorCode: 'aql_unsupported_shape',
    knownIssue: '#2561'
  },
  {
    description: '[#2529-6] a join-less nested FOR with an inner LIMIT must be refused too (#2561)',
    // The same broken family as [#2529-5], with a LIMIT.
    aql: `FOR a IN xs FILTER a.k == b.k FOR b IN ys LIMIT 1 RETURN b`,
    expectedError: 'nested FOR without a join condition',
    expectedErrorStatus: 400,
    expectedErrorCode: 'aql_unsupported_shape',
    knownIssue: '#2561'
  },
  {
    description: '[#2529-7] a top-level SORT/LIMIT stays global (#2529)',
    // The refusal is about the INNER loop's clauses: the same clauses
    // written on a single loop are global in AQL, and the translation
    // keeps them global.
    aql: `FOR a IN xs FILTER a.k == 1 SORT a.n DESC LIMIT 2 RETURN a`,
    expectedSql: `SELECT a FROM xs LET a = @this WHERE a.k == 1 ORDER BY a.n DESC LIMIT 2`
  },
  {
    description: '[#2529-8] a nested query without a join key must be refused too (#2561)',
    // LENGTH() over a nested FOR reaches the same join-less family: the inner loop is
    // folded into the derived table. The same refusal as [#2529-5].
    aql: `RETURN LENGTH(FOR a IN xs FILTER a.k == b.k FOR b IN ys SORT b.n DESC RETURN b)`,
    expectedError: 'nested FOR without a join condition',
    expectedErrorStatus: 400,
    expectedErrorCode: 'aql_unsupported_shape',
    knownIssue: '#2561'
  },
  {
    description: '[#2534-4] a wrong-arity aggregate passes through (#2534)',
    // The aggregate calls its handler directly, so the handler's arity
    // guard would escape as an unhandled error. The call passes through
    // unchanged, like every other wrong-arity call.
    aql: `FOR u IN users COLLECT AGGREGATE x = DATE_DIFF(u.a) RETURN x`,
    expectedSql: `SELECT DATE_DIFF(u.a) AS x FROM users LET u = @this`
  },
  {
    description: '[#2564-1] an UPDATE payload value holding a comma survives the split (#2564)',
    // A comma separates two payload entries only OUTSIDE a string
    // literal: a value that holds a comma is ONE entry, and it survives
    // whole. The bare comma split cut it in half and the rejoin wrote a
    // rewritten value (`status: "x,y"` became `SET status = "x, y"`).
    aql: `UPDATE { _key: 'x', note: 'a, b' } IN coll`,
    expectedSql: `UPDATE coll SET note = 'a, b' WHERE _key = 'x'`
  },
  {
    description: '[#2564-2] a FOR-loop UPDATE payload value holding a comma survives too (#2564)',
    // The FOR-loop UPDATE clause shares the payload split with the
    // direct form, so it reads the same value whole.
    aql: `FOR u IN users FILTER u.k == 1 UPDATE u WITH { status: "x,y" } IN users`,
    expectedSql: `UPDATE users SET status = "x,y" WHERE k == 1`
  },
  {
    description: '[#2564-3] an UPDATE payload value holding a colon survives the split (#2564)',
    // The key/value separator is the FIRST colon of the fragment: a
    // literal holding a colon used to split the value in two, and the
    // statement carried a truncated, unterminated literal.
    aql: `UPDATE { _key: 'x', note: 'a:b' } IN coll`,
    expectedSql: `UPDATE coll SET note = 'a:b' WHERE _key = 'x'`
  },
  {
    description: '[#2564-4] an UPDATE payload that cannot be read is refused, not crashed (#2564)',
    // A payload fragment that is not a key/value pair cannot be
    // translated: the statement must not set a column the AQL never
    // named, and the translator must not crash on it either.
    aql: `UPDATE { _key: 'x', note } IN coll`,
    expectedError: 'UPDATE payload value could not be read',
    expectedErrorStatus: 400,
    expectedErrorCode: 'aql_unsupported_shape'
  },
  {
    description: '[#2564-5] an UPDATE payload with an empty entry is refused (#2564)',
    // The payload's entries are the commas outside the literals: an
    // entry that is not there is not dropped silently - the rest of the
    // payload would be applied without it.
    aql: `UPDATE { _key: 'x', , count: 2 } IN coll`,
    expectedError: 'UPDATE payload value could not be read',
    expectedErrorStatus: 400,
    expectedErrorCode: 'aql_unsupported_shape'
  },
  {
    description: '[#2564-6] a FOR-loop UPDATE value keeps the loop prefix it holds (#2564)',
    // The loop variable's prefix is stripped from the emitted statement,
    // but not from inside a string literal: the value survives whole.
    aql: `FOR u IN users FILTER u.k == 1 UPDATE u WITH { note: 'a, u.b' } IN users`,
    expectedSql: `UPDATE users SET note = 'a, u.b' WHERE k == 1`
  },
  {
    description: '[#2564-7] an UPDATE payload whose key holds a comma is refused (#2564)',
    // The key is read outside the literals too: a comma inside the
    // quoted key is content, and the payload it leaves cannot be read.
    aql: `UPDATE { _key: 'a,b', note: 'x' } IN coll`,
    expectedError: 'UPDATE payload value could not be read',
    expectedErrorStatus: 400,
    expectedErrorCode: 'aql_unsupported_shape'
  },
  {
    description: '[#2564-8] a FOR-loop UPDATE payload value holding a brace survives the payload read (#2564)',
    // The payload's closing brace is the one that matches the opening
    // one: a `}` inside a literal is content, so the payload is read
    // whole and the statement stays the WRITE it is.
    aql: `FOR u IN users UPDATE u WITH { note: 'a}b' } IN users`,
    expectedSql: `UPDATE users SET note = 'a}b'`
  },
  {
    description: '[#2564-9] a FOR-loop UPDATE payload whose key is a literal is refused (#2564)',
    // The key is an attribute name: a key that opens with a quote is a
    // literal, and the SQL SET clause cannot carry one.
    aql: `FOR u IN users UPDATE u WITH { 'a' : 1 } IN users`,
    expectedError: 'UPDATE payload value could not be read',
    expectedErrorStatus: 400,
    expectedErrorCode: 'aql_unsupported_shape'
  },
  {
    description: '[#2564-10] a FOR-loop UPDATE payload that is never closed is refused (#2564)',
    // A payload that cannot be read must not fall back to the SELECT the
    // statement would otherwise be: a WRITE that reads as a READ writes
    // nothing and says nothing.
    aql: `FOR u IN users UPDATE u WITH { note: 'a' IN users`,
    expectedError: 'UPDATE payload value could not be read',
    expectedErrorStatus: 400,
    expectedErrorCode: 'aql_unsupported_shape'
  },
  {
    description:
      '[#2860-1] a FOR-loop UPDATE with an expression payload is refused, not degraded into a SELECT (#2860)',
    // The payload reader only opens at a literal brace (`WITH {`): a
    // payload written as an expression (`WITH MERGE(KEEP(u, [...]), {...})`,
    // the erasure-tombstone shape) matched nothing, and the statement
    // silently became the SELECT the FOR-loop assembly produces - a WRITE
    // that reads as a READ writes nothing and says nothing.
    aql: `FOR u IN users FILTER u._key == :k UPDATE u WITH MERGE(KEEP(u, ['a']), { updatedAt: DATE_NOW() }) IN users`,
    expectedError: 'UPDATE payload could not be read',
    expectedErrorStatus: 400,
    expectedErrorCode: 'aql_unsupported_shape'
  },
  {
    description: '[#2860-2] a FOR-loop UPDATE with a bind-variable payload is refused too (#2860)',
    // A bind variable is an expression payload of its own: the same
    // fall-through made the statement a SELECT, never a write.
    aql: `FOR u IN users FILTER u._key == :k UPDATE u WITH @patch IN users`,
    expectedError: 'UPDATE payload could not be read',
    expectedErrorStatus: 400,
    expectedErrorCode: 'aql_unsupported_shape'
  },
  {
    description:
      '[#2869-1] a FOR-loop UPDATE whose payload is read but whose IN target is a bind variable is refused (#2869)',
    // The payload IS read, but the text after it is `IN :coll`: the
    // target-collection match takes a collection NAME only, so a bind
    // variable never matches - and the match used to leave the statement
    // the SELECT the FOR-loop assembly produces: the write never happens
    // and nothing says so.
    aql: `FOR u IN users FILTER u.k == 1 UPDATE u WITH { deleted: true } IN :coll`,
    expectedError: 'UPDATE target collection could not be read',
    expectedErrorStatus: 400,
    expectedErrorCode: 'aql_unsupported_shape'
  },
  {
    description: '[#2869-2] a FOR-loop UPDATE truncated before its IN target is refused too (#2869)',
    // The statement ends right after the payload: there is no target to
    // read, and the same silent fall-through used to make the read look
    // successful.
    aql: `FOR u IN users FILTER u.k == 1 UPDATE u WITH { deleted: true }`,
    expectedError: 'UPDATE target collection could not be read',
    expectedErrorStatus: 400,
    expectedErrorCode: 'aql_unsupported_shape'
  },
  {
    description: '[#2869-3] a FOR-loop UPDATE with an INTO target is refused like the others (#2869)',
    // `INTO` shares the `IN` prefix, but it is not the target form: the
    // anchored match refuses it instead of silently degrading the write.
    // The expected substring pins the message's cause list, which names
    // what the caller wrote.
    aql: `FOR u IN users UPDATE u WITH { deleted: true } INTO users`,
    expectedError: 'a bind-variable or INTO target is not supported',
    expectedErrorStatus: 400,
    expectedErrorCode: 'aql_unsupported_shape'
  },
  {
    description: '[#2870-1] a FOR-loop REPLACE statement is refused, not ridden raw into the WHERE (#2870)',
    // REPLACE is not a clause keyword of the scanner, so the whole
    // statement rides into the FILTER clause and the emitted SQL mixes
    // SELECT with raw AQL - the database rejects it with an opaque error
    // naming SQL no caller wrote (the user-profile reset shape). Refusing
    // is the honest floor; supporting REPLACE would be a feature.
    aql: `FOR u IN users FILTER u._key == :k REPLACE u WITH MERGE(KEEP(u, ['a']), { updatedAt: DATE_NOW() }) IN users`,
    expectedError: 'A REPLACE statement cannot be expressed',
    expectedErrorStatus: 400,
    expectedErrorCode: 'aql_unsupported_shape'
  },
  {
    description: '[#2870-2] an attribute named replace is content, never the statement (#2870)',
    // A keyword glued to an attribute (`u.replace`) is a field access:
    // the clause scanner must not refuse the query for it.
    aql: `FOR u IN users FILTER u.replace == 1 RETURN u`,
    expectedSql: `SELECT u FROM users LET u = @this WHERE u.replace == 1`
  },
  {
    description: '[#2870-3] REPLACE inside a literal is content, never the statement (#2870)',
    // The word in a quoted value is text: the refusal must not fire on it.
    aql: `FOR u IN users FILTER u.note == 'please REPLACE u WITH x' RETURN u`,
    expectedSql: `SELECT u FROM users LET u = @this WHERE u.note == 'please REPLACE u WITH x'`
  },
  {
    description: '[#2871-1] a WITH { in a literal before an expression payload is not the payload anchor (#2871)',
    // The payload anchor used to match anywhere - inside a literal too:
    // a value holding `see WITH { doc` anchored the reader there, the
    // literal's closing quote then opened a phantom literal in the
    // payload read, and the statement was refused with the WRONG cause
    // ("closing brace is missing"). The anchor is literal-aware now, so
    // the shape refuses with the expression-payload cause it really has.
    aql: `FOR u IN users UPDATE u WITH MERGE(KEEP(u, ['a']), { note: 'see WITH { doc' }) IN users`,
    expectedError: 'carries no `{ … }` payload literal',
    expectedErrorStatus: 400,
    expectedErrorCode: 'aql_unsupported_shape'
  },
  {
    description: '[#2871-2] a payload value holding WITH { keeps its payload read literal-aware (#2871)',
    // The real payload opens first (`u WITH {`), so the read is correct
    // and the value keeps the text it holds - before and after the
    // literal-aware anchor.
    aql: `FOR u IN users UPDATE u WITH { note: 'a WITH { b' } IN users`,
    expectedSql: `UPDATE users SET note = 'a WITH { b'`
  },
  {
    description: '[#2870-4] a collection named replace is content, never the statement (#2870)',
    // AQL does not reserve `replace`: a collection with that name is
    // legal, and the guard must not turn its reads into refusals.
    aql: `FOR doc IN replace RETURN doc`,
    expectedSql: `SELECT doc FROM replace LET doc = @this`
  },
  {
    description: '[#2870-5] a bare variable named replace is content too (#2870)',
    // The same reservation rule for a bare identifier: the guard reads
    // the statement SHAPE (the WITH the REPLACE carries), not the word.
    aql: `FOR u IN users FILTER replace == 1 RETURN u`,
    expectedSql: `SELECT u FROM users LET u = @this WHERE replace == 1`
  },
  {
    description: '[#2870-6] a variable named replace followed by a COLLECT WITH is not the statement (#2870)',
    // COLLECT WITH COUNT carries a WITH of its own: an identifier named
    // `replace` earlier in the query must not make the guard read that
    // WITH as the REPLACE payload one.
    aql: `FOR u IN users FILTER replace == 1 COLLECT WITH COUNT INTO c RETURN c`,
    expectedSql: `SELECT COUNT(*) AS c FROM users LET u = @this WHERE replace == 1`
  },
  {
    description: '[#2870-7] a REPLACE behind a route that skips the clause parser is refused too (#2870)',
    // The guard lives in translateQuery, before the dispatch: a nested
    // query carried by RETURN LENGTH() never reaches the core-FOR clause
    // parser, and the statement used to ride raw into the emitted SQL
    // there.
    aql: `RETURN LENGTH(FOR u IN users FILTER u.k == 1 REPLACE u WITH { x: 1 } IN users)`,
    // The excerpt names the FRAGMENT the guard refused (the guard runs on
    // every translateQuery call, the nested query included), not the
    // outer statement.
    expectedError: "SQL form: 'FOR u IN users FILTER u.k == 1 REPLACE u WITH { x: 1 } IN users'",
    expectedErrorStatus: 400,
    expectedErrorCode: 'aql_unsupported_shape'
  },
  {
    description: '[#2870-8] a variable named replace is content on the LET routes too (#2870)',
    // The top-LET route never reaches the clause parser either: the
    // identifier must stay content there like everywhere else.
    aql: `LET replace = 1 RETURN replace`,
    expectedSql: `WITH replace AS (1) SELECT replace`
  },
  {
    description: '[#2870-9] a COLLECT WITH COUNT on a variable named replace is not the statement (#2870)',
    // COLLECT <var> WITH COUNT INTO carries its WITH DIRECTLY after the
    // variable: when the variable is named `replace`, that adjacency is
    // COLLECT's, never a REPLACE payload's - WITH COUNT is not a legal
    // REPLACE payload shape.
    aql: `FOR u IN users COLLECT replace WITH COUNT INTO c RETURN c`,
    expectedSql: `SELECT COUNT(*) AS c FROM users LET u = @this`
  },
  {
    description: '[#2870-10] a REPLACE payload variable named count is the statement, not a COLLECT WITH (#2870)',
    // COLLECT's clause is the fixed phrase `WITH COUNT INTO`: a WITH
    // whose next token is only `count` is a REPLACE payload (a variable
    // named count), and the statement must still refuse - reading past a
    // bare WITH COUNT would let a legal REPLACE ride raw into the
    // emitted SQL.
    aql: `REPLACE u WITH count IN users`,
    expectedError: 'A REPLACE statement cannot be expressed',
    expectedErrorStatus: 400,
    expectedErrorCode: 'aql_unsupported_shape'
  },
  {
    description: '[#2564-11] a REMOVE filter keeps the loop prefix its literal holds (#2564)',
    // The loop variable's prefix is stripped from the filter - but not
    // from inside a string literal: the literal is a VALUE, and
    // rewriting it would make the DELETE match the wrong rows.
    aql: `FOR u IN users FILTER u.name == 'u.x' REMOVE u IN users`,
    expectedSql: `DELETE FROM users WHERE name == 'u.x'`
  },
  {
    description: '[#2534-5] a multi-argument aggregate keeps its arguments (#2534)',
    // The aggregate list was split on bare commas, so a function call
    // with several arguments was cut in half: the fragments no longer
    // parse as an aggregate and the translator crashed.
    aql: `FOR u IN users COLLECT AGGREGATE x = DATE_DIFF(u.a, u.b, u.c) RETURN x`,
    expectedSql: `SELECT DATEDIFF(u.c, u.a, u.b) AS x FROM users LET u = @this`
  },
  {
    description: '[#2532-3] an UPDATE payload literal is escaped like the others (#2532)',
    aql: `UPDATE { _key: 'x', note: 'it\\'s' } IN coll`,
    expectedSql: `UPDATE coll SET note = 'it''s' WHERE _key = 'x'`
  },
  {
    description: '[#2577-1] a WHERE after the UPDATE target is carried into the statement (#2577)',
    // Without it the statement updates EVERY row of the collection -
    // valid SQL, wrong data.
    aql: `FOR u IN users UPDATE u WITH { _key: "k" } IN users WHERE k == 1`,
    expectedSql: `UPDATE users SET _key = "k" WHERE k == 1`
  },
  {
    description: '[#2577-2] RETURN OLD is emitted exactly once (#2577)',
    aql: `FOR u IN users UPDATE u WITH { _key: "k" } IN users RETURN OLD`,
    expectedSql: `UPDATE users SET _key = "k" RETURN BEFORE`
  },
  {
    description: '[#2577-3] RETURN NEW is emitted exactly once (#2577)',
    aql: `FOR u IN users UPDATE u WITH { _key: "k" } IN users RETURN NEW`,
    expectedSql: `UPDATE users SET _key = "k" RETURN AFTER`
  },
  {
    description: '[#2577-4] a WHERE written after RETURN still filters, and RETURN survives once (#2577)',
    aql: `FOR u IN users UPDATE u WITH { _key: "k" } IN users RETURN BEFORE WHERE k == 1 RETURN BEFORE`,
    expectedSql: `UPDATE users SET _key = "k" WHERE k == 1 RETURN BEFORE`
  },
  {
    description: '[#2577-5] FILTER and RETURN NEW together: one WHERE, one RETURN AFTER (#2577)',
    aql: `FOR u IN users FILTER u.k == 1 UPDATE u WITH { used: true } IN users RETURN NEW`,
    expectedSql: `UPDATE users SET used = true WHERE k == 1 RETURN AFTER`
  },
  {
    description: '[#2581-1] a LIMIT operand that is not a number or a bind var is refused (#2581)',
    // `LIMIT 0, null` used to land inside the WHERE clause as raw text.
    aql: `FOR e IN links FILTER e._to == x FOR q IN docs FILTER q._id == e._to LIMIT 0, null RETURN q`,
    expectedError: 'LIMIT operand could not be read',
    expectedErrorStatus: 400,
    expectedErrorCode: 'aql_unsupported_shape'
  },
  {
    description: '[#2581-2] a FILTER written after a LIMIT is refused in the nested path (#2581)',
    // SQL applies every FILTER before the LIMIT; AQL applies them in the
    // order written - the translation would select different rows.
    aql: `FOR e IN links FILTER e._to == x FOR q IN docs FILTER q._id == e._to LIMIT 5 FILTER q.y == 1 RETURN q`,
    expectedError: 'FILTER clause follows a LIMIT',
    expectedErrorStatus: 400,
    expectedErrorCode: 'aql_unsupported_shape'
  },
  {
    description: '[#2581-3] a FILTER written after a LIMIT is refused in the core-FOR path (#2581)',
    aql: `FOR u IN users FILTER u.a == 1 LIMIT 5 FILTER u.b == 2 RETURN u`,
    expectedError: 'FILTER clause follows a LIMIT',
    expectedErrorStatus: 400,
    expectedErrorCode: 'aql_unsupported_shape'
  },
  {
    description: '[#2581-4] a SORT written after a LIMIT is refused too (#2581)',
    aql: `FOR u IN users FILTER u.a == 1 LIMIT 5 SORT u.b RETURN u`,
    expectedError: 'SORT clause follows a LIMIT',
    expectedErrorStatus: 400,
    expectedErrorCode: 'aql_unsupported_shape'
  },
  {
    description: '[#2585-1] a nested object in a FOR-loop UPDATE payload is carried whole (#2585)',
    // The `\\{([^}]+)\\}` match stopped at the first `}`: the payload was
    // cut short and the statement degraded to a SELECT.
    aql: `FOR u IN users FILTER u.k == 1 UPDATE u WITH { meta: { a: 1 } } IN users`,
    expectedSql: `UPDATE users SET meta = { a: 1 } WHERE k == 1`
  },
  {
    description: '[#2577-6] joined filters are parenthesized, so an OR keeps its meaning (#2577)',
    // Two filters joined by a bare AND would let the OR of the first one
    // leak into the second: `a OR b AND c` is not `(a OR b) AND c`.
    aql: `FOR u IN users FILTER u.a == 1 OR u.b == 2 FILTER u.c == 3 UPDATE u WITH { x: 1 } IN users`,
    expectedSql: `UPDATE users SET x = 1 WHERE (a == 1 OR b == 2) AND (c == 3)`
  },
  {
    description: '[#2577-7] a WHERE inside an UPDATE payload subquery is not a WHERE boundary (#2577)',
    aql: `FOR u IN users FILTER u.a == 1 UPDATE u WITH { x: (SELECT * FROM other WHERE a == 1) } IN users`,
    expectedSql: `UPDATE users SET x = (SELECT * FROM other WHERE a == 1) WHERE a == 1`
  },
  {
    description: '[#2581-5] an UPDATE after a LIMIT is refused (#2581)',
    aql: `FOR u IN users LIMIT 5 UPDATE u WITH { x: 1 } IN users WHERE u.a == 1`,
    expectedError: 'An UPDATE clause follows a LIMIT',
    expectedErrorStatus: 400,
    expectedErrorCode: 'aql_unsupported_shape'
  },
  {
    description: '[#2577-9] an attribute named options is not an OPTIONS clause (#2577)',
    aql: `FOR u IN users UPDATE u WITH { x: 1 } IN users WHERE options == 1`,
    expectedSql: `UPDATE users SET x = 1 WHERE options == 1`
  },
  {
    description: '[#2577-11] a real OPTIONS after an options attribute is still refused (#2577)',
    // The attribute splits the body too: the guard must check every
    // segment, not only the first one after the split.
    aql: `FOR u IN users UPDATE u WITH { x: 1 } IN users WHERE options == 1 OPTIONS { ignoreErrors: true }`,
    expectedError: 'OPTIONS clause follows a WHERE',
    expectedErrorStatus: 400,
    expectedErrorCode: 'aql_unsupported_shape'
  },
  {
    description: '[#2577-10] an OPTIONS after a post-RETURN WHERE is refused too (#2577)',
    aql: `FOR u IN users UPDATE u WITH { x: 1 } IN users RETURN AFTER WHERE u.a == 1 OPTIONS { ignoreErrors: true }`,
    expectedError: 'OPTIONS after an UPDATE RETURN',
    expectedErrorStatus: 400,
    expectedErrorCode: 'aql_unsupported_shape'
  },
  {
    description: '[#2581-6] an unanchored LIMIT pair no longer drops a trailing token (#2581)',
    aql: `FOR u IN users FILTER u.a == 1 LIMIT 0, 5 extra RETURN u`,
    expectedError: 'LIMIT operand could not be read',
    expectedErrorStatus: 400,
    expectedErrorCode: 'aql_unsupported_shape'
  },
  {
    description: '[#2577-8] an OPTIONS after a WHERE is refused, not carried into the WHERE (#2577)',
    aql: `FOR u IN users UPDATE u WITH { x: 1 } IN users WHERE u.a == 1 OPTIONS { ignoreErrors: true }`,
    expectedError: 'OPTIONS clause follows a WHERE',
    expectedErrorStatus: 400,
    expectedErrorCode: 'aql_unsupported_shape'
  },
  {
    description: '[#2577-12] a SORT between filters keeps its SQL position (#2577)',
    // The assembly no longer re-splits the statement: the ORDER BY is a
    // clause of its own, never inside the WHERE.
    aql: `FOR u IN users FILTER u.a == 1 SORT u.b FILTER u.c == 2 UPDATE u WITH { x: 1 } IN users`,
    expectedSql: `UPDATE users SET x = 1 WHERE (a == 1) AND (c == 2) ORDER BY b`
  },
  {
    description: '[#2577-13] a WHERE written before a LIMIT is applied before it, like AQL (#2577)',
    // The WHERE comes after the RETURN token but BEFORE the LIMIT: AQL
    // filters then limits, exactly like the SQL form.
    aql: `FOR u IN users UPDATE u WITH { x: 1 } IN users WHERE u.a == 1 RETURN OLD WHERE u.b == 2 LIMIT 5`,
    expectedSql: `UPDATE users SET x = 1 WHERE (a == 1) AND (b == 2) LIMIT 5 RETURN BEFORE`
  },
  {
    description: '[#2577-14] a payload key named where no longer splits the statement (#2577)',
    aql: `FOR u IN users UPDATE u WITH { where: 1 } IN users FILTER k == 3`,
    expectedSql: `UPDATE users SET where = 1 WHERE k == 3`
  },
  {
    description: '[#2577-15] a nested UPDATE in a payload keeps its own RETURN (#2577)',
    aql: `FOR u IN users UPDATE u WITH { x: (FOR o IN others UPDATE o WITH { y: 1 } IN others RETURN AFTER) } IN users RETURN OLD`,
    expectedSql: `UPDATE users SET x = (FOR o IN others UPDATE o WITH { y: 1 } IN others RETURN AFTER) RETURN BEFORE`
  },
  {
    description: '[#2577-16] a post-RETURN WHERE still filters when the RETURN expression is dropped (#2577)',
    aql: `FOR u IN users UPDATE u WITH { x: 1 } IN users RETURN { a: u.a } WHERE k == 1`,
    expectedSql: `UPDATE users SET x = 1 WHERE k == 1`
  },
  {
    description: '[#2577-17] an OPTIONS after an UPDATE RETURN is refused, not dropped (#2577)',
    aql: `FOR u IN users UPDATE u WITH { x: 1 } IN users RETURN OLD OPTIONS { ignoreErrors: true }`,
    expectedError: 'OPTIONS after an UPDATE RETURN',
    expectedErrorStatus: 400,
    expectedErrorCode: 'aql_unsupported_shape'
  },
  {
    description: '[#2581-7] a second LIMIT is refused (#2581)',
    aql: `FOR u IN users FILTER u.a == 1 LIMIT 5 LIMIT 10 RETURN u`,
    expectedError: 'LIMIT clause follows a LIMIT',
    expectedErrorStatus: 400,
    expectedErrorCode: 'aql_unsupported_shape'
  },
  {
    description: '[#2577-18] a COLLECT in an UPDATE is refused, so its filter can never be dropped (#2577)',
    aql: `FOR u IN users COLLECT c = u.a INTO g KEEP u UPDATE u WITH { x: 1 } IN users FILTER c > 1`,
    expectedError: 'COLLECT in an UPDATE statement',
    expectedErrorStatus: 400,
    expectedErrorCode: 'aql_unsupported_shape'
  },
  {
    description: '[#2577-19] a bare options after AND is an operand, not an OPTIONS clause (#2577)',
    aql: `FOR u IN users UPDATE u WITH { x: 1 } IN users WHERE u.a == 1 AND options`,
    expectedSql: `UPDATE users SET x = 1 WHERE a == 1 AND options`
  },
  {
    description: '[#2577-20] an empty post-RETURN WHERE adds no empty filter (#2577)',
    aql: `FOR u IN users UPDATE u WITH { x: 1 } IN users RETURN OLD WHERE`,
    expectedSql: `UPDATE users SET x = 1 RETURN BEFORE`
  },
  {
    description: '[#2577-21] a WHERE written BEFORE a LIMIT stays valid (#2577)',
    // AQL filters then limits here, exactly like the SQL form.
    aql: `FOR u IN users UPDATE u WITH { x: 1 } IN users RETURN OLD WHERE b == 2 LIMIT 5`,
    expectedSql: `UPDATE users SET x = 1 WHERE b == 2 LIMIT 5 RETURN BEFORE`
  },
  {
    description: '[#2577-22] options after && || ! is an operand, not an OPTIONS clause (#2577)',
    // AQL spells AND/OR/NOT as &&/||/! too: the operand-operator set must
    // hold the alternative spellings.
    aql: `FOR u IN users UPDATE u WITH { x: 1 } IN users FILTER u.a == 1 && options || !options`,
    expectedSql: `UPDATE users SET x = 1 WHERE a == 1 && options || !options`
  },
  {
    description: '[#2577-23] two WHEREs after the UPDATE target are both kept (#2577)',
    aql: `FOR u IN users UPDATE u WITH { x: 1 } IN users WHERE u.a == 1 WHERE u.b == 2`,
    expectedSql: `UPDATE users SET x = 1 WHERE (a == 1) AND (b == 2)`
  },
  {
    description: '[#2667] a LET before an UPDATE is refused, not glued into the statement (#2667)',
    // The WITH clause the LET builds must never land in front of the
    // UPDATE the loop rewrites: the statement used to glue them into one
    // invalid SQL line. The LET-in-UPDATE refusal (#2577 review) closes
    // it - this case pins the refusal.
    aql: `FOR u IN users LET x = 1 UPDATE u WITH { a: x } IN users`,
    expectedError: 'A LET clause in an UPDATE statement',
    expectedErrorStatus: 400,
    expectedErrorCode: 'aql_unsupported_shape'
  },
  {
    description:
      '[#2668] the UPDATE prefix strip is word-bounded: an attribute ending in the variable name survives (#2668)',
    // `menu.` contains `u.` at its third character; an unbounded strip
    // corrupted it into `mena`.
    aql: `FOR u IN users UPDATE u WITH { x: 1 } IN users WHERE menu.a == 1`,
    expectedSql: `UPDATE users SET x = 1 WHERE menu.a == 1`
  },
  {
    description: '[#2668] the REMOVE prefix strip is word-bounded too (#2668)',
    aql: `FOR u IN users FILTER menu.a == 1 REMOVE u IN users`,
    expectedSql: `DELETE FROM users WHERE menu.a == 1`
  },
  {
    description: '[#2668] the REMOVE strip never rewrites a literal that holds the prefix (#2668)',
    aql: `FOR u IN users FILTER u.a == 'u.x' REMOVE u IN users`,
    expectedSql: `DELETE FROM users WHERE a == 'u.x'`
  },
  {
    description: '[#2756] the REMOVE prefix strip is case-sensitive, like the UPDATE one (#2756)',
    // AQL identifiers are case-sensitive: `U.` is not the loop variable
    // `u.`. The `gi` flag stripped it anyway, so the DELETE dropped a
    // prefix the AQL never meant as the loop variable.
    aql: `FOR u IN users FILTER U.name == 1 REMOVE u IN users`,
    expectedSql: `DELETE FROM users WHERE U.name == 1`
  },
  {
    description: '[#2671] an OPTIONS before a trailing WHERE is refused, and the WHERE is never silently lost (#2671)',
    // The WHERE is gathered today, but the OPTIONS between the target
    // collection and the WHERE was dropped without a word - it changes
    // how the write behaves (ignoreErrors, keepNull).
    aql: `FOR u IN users UPDATE u WITH { x: 1 } IN users OPTIONS { ignoreErrors: true } WHERE u.a == 1`,
    expectedError: 'OPTIONS clause after an UPDATE target',
    expectedErrorStatus: 400,
    expectedErrorCode: 'aql_unsupported_shape'
  },
  {
    description: '[#2671] an OPTIONS after the target collection with no WHERE is refused too (#2671)',
    aql: `FOR u IN users UPDATE u WITH { x: 1 } IN users OPTIONS { ignoreErrors: true }`,
    expectedError: 'OPTIONS clause after an UPDATE target',
    expectedErrorStatus: 400,
    expectedErrorCode: 'aql_unsupported_shape'
  },
  {
    description: '[#2671] a WHERE right after the UPDATE target is still gathered (#2671)',
    aql: `FOR u IN users UPDATE u WITH { x: 1 } IN users WHERE u.a == 1`,
    expectedSql: `UPDATE users SET x = 1 WHERE a == 1`
  },
  {
    description: '[#2671] a bare OPTIONS with no body is refused, not dropped (#2671 global review)',
    // The leading region is no expression: an OPTIONS keyword there is
    // the clause whatever follows it, and dropping it silently would let
    // the write proceed without it.
    aql: `FOR u IN users UPDATE u WITH { x: 1 } IN users OPTIONS`,
    expectedError: 'OPTIONS clause after an UPDATE target',
    expectedErrorStatus: 400,
    expectedErrorCode: 'aql_unsupported_shape'
  },
  {
    description: '[#2671] an OPTIONS whose body is not an object is refused too (#2671 global review)',
    aql: `FOR u IN users UPDATE u WITH { x: 1 } IN users OPTIONS ignoreErrors`,
    expectedError: 'OPTIONS clause after an UPDATE target',
    expectedErrorStatus: 400,
    expectedErrorCode: 'aql_unsupported_shape'
  },
  {
    description: '[#2672] the nested-FOR filters are parenthesized before the AND join (#2672)',
    // A bare AND join let an OR inside one filter leak into the next
    // (AND binds tighter): `a OR b AND c` is not `(a OR b) AND c`.
    aql: `FOR q IN queries FILTER q.x == 1 OR q.y == 2 FOR d IN documents FILTER d._id == q._to FILTER d.c == 3 RETURN { _id: d._id }`,
    expectedSql: `SELECT d._id AS _id FROM queries AS q JOIN documents AS d ON d._id = q._to WHERE (q.x == 1 OR q.y == 2) AND (d.c == 3)`
  },
  {
    description: '[#2672] a nested FOR with no extra filter keeps the outer filter unparenthesized (#2672)',
    aql: `FOR q IN queries FILTER q.x == 1 FOR d IN documents FILTER d._id == q._to RETURN d._id`,
    expectedSql: `SELECT d._id FROM queries AS q JOIN documents AS d ON d._id = q._to WHERE q.x == 1`
  },
  {
    description: '[#2757] a join as one OR operand leaves a dangling OR: refused, not emitted (#2757)',
    // The join strip leaves `d.a == 1 OR` behind, which flowed verbatim
    // into the WHERE: invalid SQL the database refuses at query time.
    aql: `FOR q IN queries FILTER q.x == 1 FOR d IN documents FILTER d.a == 1 OR d._id == q._to RETURN d._id`,
    expectedError: 'top-level OR',
    expectedErrorStatus: 400,
    expectedErrorCode: 'aql_unsupported_shape'
  },
  {
    description: '[#2757] a join leading an OR operand leaves a leading OR: refused too (#2757)',
    aql: `FOR q IN queries FILTER q.x == 1 FOR d IN documents FILTER d._id == q._to OR d.a == 1 RETURN d._id`,
    expectedError: 'top-level OR',
    expectedErrorStatus: 400,
    expectedErrorCode: 'aql_unsupported_shape'
  },
  {
    description: '[#2757] the join between two operands leaves a doubled OR: refused (#2757)',
    aql: `FOR q IN queries FILTER q.x == 1 FOR d IN documents FILTER d.a == 1 OR d._id == q._to OR d.b == 2 RETURN d._id`,
    expectedError: 'top-level OR',
    expectedErrorStatus: 400,
    expectedErrorCode: 'aql_unsupported_shape'
  },
  {
    description:
      '[#2827] a parenthesized join conjunct translates: the strip removes the whole conjunct (#2757, #2827)',
    // The old strip removed the join TEXT wherever it sat: the parenthesized
    // join left `() AND d.a == 1` and the guard refused it. The strip now
    // removes the whole conjunct, parentheses included - a parenthesized
    // join is the same conjunct, so the query translates.
    aql: `FOR q IN queries FILTER q.x == 1 FOR d IN documents FILTER (d._id == q._to) AND d.a == 1 RETURN d._id`,
    expectedSql: `SELECT d._id FROM queries AS q JOIN documents AS d ON d._id = q._to WHERE (q.x == 1) AND (d.a == 1)`
  },
  {
    description: '[#2757] the join strip never refuses a readable remainder (#2757)',
    // The guard is about the SEAM: a join followed by AND and a join
    // followed by a parenthesized group both read fine after the strip.
    aql: `FOR q IN queries FILTER q.x == 1 FOR d IN documents FILTER d._id == q._to AND d.a == 1 RETURN d._id`,
    expectedSql: `SELECT d._id FROM queries AS q JOIN documents AS d ON d._id = q._to WHERE (q.x == 1) AND (d.a == 1)`
  },
  {
    description: '[#2757] a join left operand of && is refused too (#2757)',
    aql: `FOR q IN queries FILTER q.x == 1 FOR d IN documents FILTER d._id == q._to && d.a == 1 RETURN d._id`,
    expectedError: 'whole top-level conjunct of the inner FILTER',
    expectedErrorStatus: 400,
    expectedErrorCode: 'aql_unsupported_shape'
  },
  {
    description: '[#2757] a prefix NOT operand is readable, not a dangling operator (#2757)',
    // NOT (and its ! spelling) opens an operand: the strip leaves
    // `AND !d.a`, which is a complete expression.
    aql: `FOR q IN queries FILTER q.x == 1 FOR d IN documents FILTER d._id == q._to AND !d.a RETURN d._id`,
    expectedSql: `SELECT d._id FROM queries AS q JOIN documents AS d ON d._id = q._to WHERE (q.x == 1) AND (!d.a)`
  },
  {
    description: '[#2757] a bind variable named and is not a conjunction (#2757)',
    aql: `FOR q IN queries FILTER q.x == 1 FOR d IN documents FILTER d._id == q._to AND @and == 1 RETURN d._id`,
    expectedSql: `SELECT d._id FROM queries AS q JOIN documents AS d ON d._id = q._to WHERE (q.x == 1) AND (:and == 1)`
  },
  {
    description: '[#2757] an empty call argument list is not an empty operand (#2757)',
    // COUNT() is a complete operand; `() AND x` is refused (above).
    aql: `FOR q IN queries FILTER q.x == 1 FOR d IN documents FILTER d._id == q._to AND COUNT() > 0 RETURN d._id`,
    expectedSql: `SELECT d._id FROM queries AS q JOIN documents AS d ON d._id = q._to WHERE (q.x == 1) AND (COUNT(*) > 0)`
  },
  {
    description: '[#2757] a bind variable named and in operator position stays readable (#2757)',
    // The text reaches the guard after @and was rewritten to :and, so the
    // preceding character is a colon.
    aql: `FOR q IN queries FILTER q.x == 1 FOR d IN documents FILTER d._id == q._to AND @and AND d.x == 1 RETURN d._id`,
    expectedSql: `SELECT d._id FROM queries AS q JOIN documents AS d ON d._id = q._to WHERE (q.x == 1) AND (:and AND d.x == 1)`
  },
  {
    description: '[#2757] a parenthesized join alone is dropped, not refused (#2757)',
    // The join is the group's whole content: after the strip the filter
    // holds an empty group only, which is no filter - the same outcome as
    // the unparenthesized join.
    aql: `FOR q IN queries FILTER q.x == 1 FOR d IN documents FILTER (d._id == q._to) RETURN d._id`,
    expectedSql: `SELECT d._id FROM queries AS q JOIN documents AS d ON d._id = q._to WHERE q.x == 1`
  },
  {
    description: '[#2757] a doubly parenthesized join is dropped too (#2757)',
    aql: `FOR q IN queries FILTER q.x == 1 FOR d IN documents FILTER ((d._id == q._to)) RETURN d._id`,
    expectedSql: `SELECT d._id FROM queries AS q JOIN documents AS d ON d._id = q._to WHERE q.x == 1`
  },
  {
    description: '[#2757] a spaced != comparison is not read as a prefix ! (#2757)',
    // The conjunction branch matched the `!` of `!=` first, so the `=`
    // then hit the comparison branch in operand position and refused.
    aql: `FOR q IN queries FILTER q.x == 1 FOR d IN documents FILTER d._id == q._to AND d.x != 1 RETURN d._id`,
    expectedSql: `SELECT d._id FROM queries AS q JOIN documents AS d ON d._id = q._to WHERE (q.x == 1) AND (d.x != 1)`
  },
  {
    description: '[#2757] a comparison left by the join strip is refused (#2757)',
    aql: `FOR q IN queries FILTER q.x == 1 FOR d IN documents FILTER d._id == q._to == 1 RETURN d._id`,
    expectedError: 'whole top-level conjunct of the inner FILTER',
    expectedErrorStatus: 400,
    expectedErrorCode: 'aql_unsupported_shape'
  },
  {
    description: '[#2757] a trailing comma in a call is refused (#2757)',
    aql: `FOR q IN queries FILTER q.x == 1 FOR d IN documents FILTER d._id == q._to AND CONCAT(d.a,) == 1 RETURN d._id`,
    expectedError: 'join condition leaves an unreadable filter',
    expectedErrorStatus: 400,
    expectedErrorCode: 'aql_unsupported_shape'
  },
  {
    description: '[#2757] a glued && left by the join strip is refused (#2757)',
    // `&&` is a symbol operator: it cannot be an attribute name, so the
    // glue rule (which protects `q.and`) must not skip it.
    aql: `FOR q IN queries FILTER q.x == 1 FOR d IN documents FILTER d.flag&&d._id == q._to RETURN d._id`,
    expectedError: 'whole top-level conjunct of the inner FILTER',
    expectedErrorStatus: 400,
    expectedErrorCode: 'aql_unsupported_shape'
  },
  {
    description: '[#2757] a glued || left by the join strip is refused (#2757)',
    aql: `FOR q IN queries FILTER q.x == 1 FOR d IN documents FILTER d.flag||d._id == q._to RETURN d._id`,
    expectedError: 'whole top-level conjunct of the inner FILTER',
    expectedErrorStatus: 400,
    expectedErrorCode: 'aql_unsupported_shape'
  },
  {
    description: '[#2757] an empty FIRST argument in a call is refused (#2757)',
    // The trailing comma is refused; the leading one drops an argument
    // silently (`CONCAT(, d.a)` becomes `concat(d.a)`).
    aql: `FOR q IN queries FILTER q.x == 1 FOR d IN documents FILTER d._id == q._to AND CONCAT(, d.a) == 1 RETURN d._id`,
    expectedError: 'join condition leaves an unreadable filter',
    expectedErrorStatus: 400,
    expectedErrorCode: 'aql_unsupported_shape'
  },
  {
    description: '[#2757] the XOR() function is an operand, not an infix operator (#2757)',
    // AQL has no infix XOR - XOR is only a function - so a call in
    // operand position is readable.
    aql: `FOR q IN queries FILTER q.x == 1 FOR d IN documents FILTER d._id == q._to AND XOR(d.a, d.b) RETURN d._id`,
    expectedSql: `SELECT d._id FROM queries AS q JOIN documents AS d ON d._id = q._to WHERE (q.x == 1) AND (XOR(d.a, d.b))`
  },
  {
    description: '[#2757] a keyword operator left without its left operand is refused (#2757)',
    // `join IN [1, 2]`: the join is the LEFT operand of IN, so the strip
    // leaves a leading IN.
    aql: `FOR q IN queries FILTER q.x == 1 FOR d IN documents FILTER d.a == 1 AND d._id == q._to IN [1, 2] RETURN d._id`,
    expectedError: 'whole top-level conjunct of the inner FILTER',
    expectedErrorStatus: 400,
    expectedErrorCode: 'aql_unsupported_shape'
  },
  {
    description: '[#2757] a trailing keyword operator is refused (#2757)',
    aql: `FOR q IN queries FILTER q.x == 1 FOR d IN documents FILTER d._id == q._to AND d.a IN RETURN d._id`,
    expectedError: 'join condition leaves an unreadable filter',
    expectedErrorStatus: 400,
    expectedErrorCode: 'aql_unsupported_shape'
  },
  {
    description: '[#2757] NOT IN, LIKE and BETWEEN stay readable (#2757)',
    aql: `FOR q IN queries FILTER q.x == 1 FOR d IN documents FILTER d._id == q._to AND d.a NOT IN [1, 2] AND d.b LIKE 'x%' AND d.c BETWEEN 1 AND 5 RETURN d._id`,
    expectedSql: `SELECT d._id FROM queries AS q JOIN documents AS d ON d._id = q._to WHERE (q.x == 1) AND (d.a NOT IN [1, 2] AND d.b LIKE 'x%' AND d.c BETWEEN 1 AND 5)`
  },
  {
    description: '[#2757] a keyword function with a space before its parenthesis is a call too (#2757)',
    aql: `FOR q IN queries FILTER q.x == 1 FOR d IN documents FILTER d._id == q._to AND LIKE (d.b, 'x%') RETURN d._id`,
    expectedSql: `SELECT d._id FROM queries AS q JOIN documents AS d ON d._id = q._to WHERE (q.x == 1) AND (like(d.b, 'x%'))`
  },
  {
    description: '[#2757] a join inside a ternary leaves a bare separator: refused (#2757)',
    // `:` in operand position is a separator without its other branch -
    // the emitted WHERE would be invalid SQL.
    aql: `FOR q IN queries FILTER q.x == 1 FOR d IN documents FILTER d.x == 1 ? d.y : d._id == q._to RETURN d._id`,
    expectedError: 'whole top-level conjunct of the inner FILTER',
    expectedErrorStatus: 400,
    expectedErrorCode: 'aql_unsupported_shape'
  },
  {
    description: '[#2757] a join inside the other ternary branch is refused too (#2757)',
    aql: `FOR q IN queries FILTER q.x == 1 FOR d IN documents FILTER d.x == 1 ? d._id == q._to : d.y RETURN d._id`,
    expectedError: 'whole top-level conjunct of the inner FILTER',
    expectedErrorStatus: 400,
    expectedErrorCode: 'aql_unsupported_shape'
  },
  {
    description: '[#2757] a complete ternary stays readable (#2757)',
    aql: `FOR q IN queries FILTER q.x == 1 FOR d IN documents FILTER d._id == q._to AND (d.x == 1 ? d.y : d.z) RETURN d._id`,
    expectedSql: `SELECT d._id FROM queries AS q JOIN documents AS d ON d._id = q._to WHERE (q.x == 1) AND ((d.x == 1 ? d.y : d.z))`
  },
  {
    description: '[#2757] an array slice with an omitted bound stays readable (#2757)',
    // The `:` of `a[1:]` is a slice bound, not a ternary separator.
    aql: `FOR q IN queries FILTER q.x == 1 FOR d IN documents FILTER d._id == q._to AND d.items[1:] != [] RETURN d._id`,
    expectedSql: `SELECT d._id FROM queries AS q JOIN documents AS d ON d._id = q._to WHERE (q.x == 1) AND (d.items[1:] != [])`
  },
  {
    description: '[#2757] a ternary else branch with no space after the colon stays readable (#2757)',
    aql: `FOR q IN queries FILTER q.x == 1 FOR d IN documents FILTER d._id == q._to AND (d.x ? d.a :d.b) RETURN d._id`,
    expectedSql: `SELECT d._id FROM queries AS q JOIN documents AS d ON d._id = q._to WHERE (q.x == 1) AND ((d.x ? d.a :d.b))`
  },
  {
    description: '[#2757] a ternary then branch that is a bind variable stays readable (#2757)',
    aql: `FOR q IN queries FILTER q.x == 1 FOR d IN documents FILTER d._id == q._to AND (d.x ? @x : d.y) RETURN d._id`,
    expectedSql: `SELECT d._id FROM queries AS q JOIN documents AS d ON d._id = q._to WHERE (q.x == 1) AND ((d.x ? :x : d.y))`
  },
  {
    description: '[#2757] a slice inside a ternary branch is not the ternary separator (#2757)',
    // The `:` of `d.items[1:]` sits inside brackets: it closes no ternary.
    aql: `FOR q IN queries FILTER q.x == 1 FOR d IN documents FILTER d._id == q._to AND (d.x ? d.items[1:] : d.y) != [] RETURN d._id`,
    expectedSql: `SELECT d._id FROM queries AS q JOIN documents AS d ON d._id = q._to WHERE (q.x == 1) AND ((d.x ? d.items[1:] : d.y) != [])`
  },
  {
    description: '[#2757] an object key colon is not the ternary separator (#2757)',
    // The key colon of `{ k: 1 }` must not resolve the `?` - the else
    // branch is left empty by the join strip.
    aql: `FOR q IN queries FILTER q.x == 1 FOR d IN documents FILTER d.x ? { k: 1 } : d._id == q._to RETURN d._id`,
    expectedError: 'whole top-level conjunct of the inner FILTER',
    expectedErrorStatus: 400,
    expectedErrorCode: 'aql_unsupported_shape'
  },
  {
    description: '[#2757] a join leaving a ternary branch inside an array index is refused (#2757)',
    // The `:` resolves the `?` and leaves the else-branch empty.
    aql: `FOR q IN queries FILTER q.x == 1 FOR d IN documents FILTER d.items[d.x == 1 ? d.y : d._id == q._to] == 1 RETURN d._id`,
    expectedError: 'whole top-level conjunct of the inner FILTER',
    expectedErrorStatus: 400,
    expectedErrorCode: 'aql_unsupported_shape'
  },
  {
    description: '[#2757] an array slice with an omitted start stays readable (#2757)',
    aql: `FOR q IN queries FILTER q.x == 1 FOR d IN documents FILTER d._id == q._to AND d.items[:2] != [] RETURN d._id`,
    expectedSql: `SELECT d._id FROM queries AS q JOIN documents AS d ON d._id = q._to WHERE (q.x == 1) AND (d.items[:2] != [])`
  },
  {
    description: '[#2757] a join as one array element leaves an empty element: refused (#2757)',
    // A comma inside brackets is an element separator too: `[, 2]`
    // silently loses the first element.
    aql: `FOR q IN queries FILTER q.x == 1 FOR d IN documents FILTER d.a IN [d._id == q._to, 2] RETURN d._id`,
    expectedError: 'whole top-level conjunct of the inner FILTER',
    expectedErrorStatus: 400,
    expectedErrorCode: 'aql_unsupported_shape'
  },
  {
    description: '[#2581-10] a LET after a LIMIT is hoisted, not refused (#2581)',
    // LET is row-wise: the WITH alias filters nothing, the LIMIT still
    // bounds the FROM stream.
    aql: `FOR u IN users LIMIT 10 LET x = u.a RETURN x`,
    expectedSql: `SELECT x WITH x = u.a FROM users LET u = @this LIMIT 10`
  },
  {
    description: '[#2581-9] a second LIMIT in the nested-FOR path is refused (#2581)',
    aql: `FOR e IN links FILTER e._to == x FOR q IN docs FILTER q._id == e._to LIMIT 5 LIMIT 10 RETURN q`,
    expectedError: 'LIMIT clause follows a LIMIT',
    expectedErrorStatus: 400,
    expectedErrorCode: 'aql_unsupported_shape'
  },
  {
    description: '[#2581-8] an OPTIONS after a FILTER operand is refused in the UPDATE path (#2581)',
    aql: `FOR u IN users UPDATE u WITH { x: 1 } IN users FILTER u.a == 1 OPTIONS @o`,
    expectedError: 'OPTIONS clause follows a WHERE',
    expectedErrorStatus: 400,
    expectedErrorCode: 'aql_unsupported_shape'
  },

  // --- #2822 MERGE ---
  {
    description: '[#2822-1] a two-argument MERGE becomes a nested map.merge (#2822)',
    // The old handler joined the arguments with ', ' — the translated
    // UPDATE carried "metadata = a, b", invalid SQL. ArcadeDB's map.merge
    // keeps the AQL semantics (the later map's entries override), and `||`
    // is array concatenation there, never a merge.
    aql: `FOR doc IN queries FILTER doc._key == :queryId UPDATE doc WITH { metadata: MERGE(doc.metadata || {}, { agent_run: MERGE(doc.metadata.agent_run || {}, :patch) }) } IN queries`,
    expectedSql: `UPDATE queries SET metadata = map.merge(metadata || {}, { agent_run: map.merge(metadata.agent_run || {}, :patch) }) WHERE _key == :queryId`
  },
  {
    description: '[#2822-2] a three-argument MERGE nests left to right (#2822)',
    aql: `RETURN MERGE(a, b, c)`,
    expectedSql: `SELECT map.merge(a, map.merge(b, c))`
  },
  {
    description: '[#2822-3] a single-argument MERGE passes its argument through (#2822)',
    aql: `RETURN MERGE(msg)`,
    expectedSql: `SELECT msg`
  },
  {
    description: '[#2822-4] a MERGE with no argument passes through unchanged (#2822)',
    // Wrong arity is invalid AQL: the call passes through like every
    // degenerate call (#2534), the database rejects it.
    aql: `RETURN MERGE()`,
    expectedSql: `SELECT MERGE()`
  },

  // --- #2823 COLLECT ---
  {
    description: '[#2823-1] a COLLECT group expression holding a multi-argument call survives whole (#2823)',
    // The old `[^ ]+` cut the group expression at its first space: the
    // SELECT alias and the GROUP BY were both truncated mid-call.
    aql: `FOR u IN users COLLECT g = DATE_FORMAT(u.ts, "%Y") INTO gs RETURN g`,
    expectedSql: `SELECT format_date(u.ts, "%Y") FROM users LET u = @this GROUP BY format_date(u.ts, "%Y")`
  },
  {
    description: '[#2823-2] a COLLECT group expression without INTO keeps the groups default (#2823)',
    aql: `FOR u IN users COLLECT g = DATE_FORMAT(u.ts, "%Y") RETURN g`,
    expectedSql: `SELECT format_date(u.ts, "%Y") FROM users LET u = @this GROUP BY format_date(u.ts, "%Y")`
  },

  // --- #2827 the join strip ---
  {
    description: '[#2827-1] a literal holding the join text keeps its content (#2827)',
    // The strip was a plain String.replace over the whole remainder: the
    // literal's content was emptied and the REAL join stayed.
    aql: `FOR q IN queries FILTER q.x == 1 FOR d IN documents FILTER d.note == 'd._id == q._to' AND d._id == q._to RETURN d._id`,
    expectedSql: `SELECT d._id FROM queries AS q JOIN documents AS d ON d._id = q._to WHERE (q.x == 1) AND (d.note == 'd._id == q._to')`
  },
  {
    description: '[#2827-2] a SORT carrying the join text is not emptied by the strip (#2827)',
    // The strip ran over the raw remainder BEFORE the clause split, so it
    // also rewrote SORT content ("ORDER BY " with no operand). Splitting
    // first scopes the strip to the join's own FILTER segment; a SORT
    // whose content happens to match the join pattern is a boolean sort
    // expression and stays whole.
    aql: `FOR q IN queries FILTER q.x == 1 FOR d IN documents FILTER d._id == q._to AND d.a == 1 SORT d._id == q._to LIMIT 5 RETURN d._id`,
    expectedSql: `SELECT d._id FROM queries AS q JOIN documents AS d ON d._id = q._to WHERE (q.x == 1) AND (d.a == 1) ORDER BY d._id == q._to LIMIT 5`
  },
  {
    description: '[#2827-3] an attribute starting with the join attribute is not half-consumed (#2827)',
    // The join regex had no word boundary: `q._tox` matched as `q._to`
    // and the filter kept only "x". The shape is join-less (the attribute
    // is not the join key), so it belongs to the #2561 join-less family.
    aql: `FOR q IN queries FILTER q.x == 1 FOR d IN documents FILTER d._id == q._tox RETURN d._id`,
    expectedError: 'nested FOR without a join condition',
    expectedErrorStatus: 400,
    expectedErrorCode: 'aql_unsupported_shape',
    knownIssue: '#2561'
  },
  {
    description: '[#2827-4] an attribute extending the join attribute keeps the filter whole (#2827)',
    aql: `FOR q IN queries FILTER q.x == 1 FOR d IN documents FILTER d.a == 1 AND d._id == q._total RETURN d._id`,
    expectedError: 'nested FOR without a join condition',
    expectedErrorStatus: 400,
    expectedErrorCode: 'aql_unsupported_shape',
    knownIssue: '#2561'
  },
  {
    description: '[#2827-5] a join as a whole call argument is refused, not silently dropped (#2827)',
    // Stripping the join left `f()` — indistinguishable from a legitimate
    // empty call, and the predicate was lost. The join is not a whole
    // conjunct of the filter: refused.
    aql: `FOR q IN queries FILTER q.x == 1 FOR d IN documents FILTER f(d._id == q._to) RETURN d._id`,
    expectedError: 'whole top-level conjunct of the inner FILTER',
    expectedErrorStatus: 400,
    expectedErrorCode: 'aql_unsupported_shape'
  },
  {
    description: '[#2827-8] a join in the middle of a conjunction is stripped with its seam (#2827)',
    aql: `FOR q IN queries FILTER q.x == 1 FOR d IN documents FILTER d.a == 1 AND d._id == q._to AND d.b == 2 RETURN d._id`,
    expectedSql: `SELECT d._id FROM queries AS q JOIN documents AS d ON d._id = q._to WHERE (q.x == 1) AND (d.a == 1 AND d.b == 2)`
  },
  {
    description: '[#2827-9] a SORT-only join text leaves the join-less family (#2827)',
    // The join pattern appears only in the SORT: no FILTER carries it, so
    // the shape is join-less (#2561's family) - the old strip emptied the
    // ORDER BY instead.
    aql: `FOR q IN queries FILTER q.x == 1 FOR d IN documents FILTER d.a == 1 SORT d._id == q._to LIMIT 5 RETURN d._id`,
    expectedError: 'nested FOR without a join condition',
    expectedErrorStatus: 400,
    expectedErrorCode: 'aql_unsupported_shape',
    knownIssue: '#2561'
  },

  // --- #2828 the readability guard ---
  {
    description: '[#2828-1] a strip remainder with a stray closing bracket is refused (#2828)',
    aql: `FOR q IN queries FILTER q.x == 1 FOR d IN documents FILTER d._id == q._to AND (d.a == 1)) RETURN d._id`,
    expectedError: 'unreadable filter',
    expectedErrorStatus: 400,
    expectedErrorCode: 'aql_unsupported_shape'
  },
  {
    description: '[#2828-2] a strip remainder with an unterminated literal is refused (#2828)',
    aql: `FOR q IN queries FILTER q.x == 1 FOR d IN documents FILTER d._id == q._to AND d.a == 'unterminated RETURN d._id`,
    expectedError: 'unreadable filter',
    expectedErrorStatus: 400,
    expectedErrorCode: 'aql_unsupported_shape'
  },
  {
    description: '[#2828-3] a trailing arithmetic operator cannot pass the end check (#2828)',
    // The old scan consumed `+` as operand text, so the end check saw a
    // complete expression and the WHERE carried "d.a +" — invalid SQL.
    aql: `FOR q IN queries FILTER q.x == 1 FOR d IN documents FILTER d._id == q._to AND d.a + RETURN d._id`,
    expectedError: 'unreadable filter',
    expectedErrorStatus: 400,
    expectedErrorCode: 'aql_unsupported_shape'
  },
  {
    description: '[#2828-4] an arithmetic expression between operands stays readable (#2828)',
    aql: `FOR q IN queries FILTER q.x == 1 FOR d IN documents FILTER d._id == q._to AND d.a + d.b - 2 == 1 RETURN d._id`,
    expectedSql: `SELECT d._id FROM queries AS q JOIN documents AS d ON d._id = q._to WHERE (q.x == 1) AND (d.a + d.b - 2 == 1)`
  },
  {
    description: '[#2828-5] an object value emptied by the strip is refused (#2828)',
    // The key colon opened no operand position: the closing brace accepted
    // "{ k:  }" — invalid SQL.
    aql: `FOR q IN queries FILTER q.x == 1 FOR d IN documents FILTER d._id == q._to AND { k: } RETURN d._id`,
    expectedError: 'unreadable filter',
    expectedErrorStatus: 400,
    expectedErrorCode: 'aql_unsupported_shape'
  },
  {
    description: '[#2828-6] a COUNT(*) in a nested-FOR filter stays readable (#2828)',
    // The star argument must not be read as a dangling operator.
    aql: `FOR q IN queries FILTER q.x == 1 FOR d IN documents FILTER d._id == q._to AND COUNT(*) == 1 RETURN d._id`,
    expectedSql: `SELECT d._id FROM queries AS q JOIN documents AS d ON d._id = q._to WHERE (q.x == 1) AND (COUNT(*) == 1)`
  },
  {
    description: '[#2828-7] a unary minus in a nested-FOR filter stays readable (#2828)',
    aql: `FOR q IN queries FILTER q.x == 1 FOR d IN documents FILTER d._id == q._to AND d.at >= -5 RETURN d._id`,
    expectedSql: `SELECT d._id FROM queries AS q JOIN documents AS d ON d._id = q._to WHERE (q.x == 1) AND (d.at >= -5)`
  },

  // --- #2839 the join semantics ---
  {
    description: '[#2839-1] a join inside an OR branch is refused (#2839)',
    // AQL filters the cross product; the INNER JOIN only the joined rows.
    // A q with no matching edge but b == 2 is an AQL row the SQL drops.
    aql: `FOR e IN edges FILTER true FOR q IN queries FILTER (q._id == e._from AND q.a == 1) OR q.b == 2 RETURN q`,
    expectedError: 'top-level OR',
    expectedErrorStatus: 400,
    expectedErrorCode: 'aql_unsupported_shape'
  },
  {
    description: '[#2839-2] a top-level OR sharing scope with the join is refused (#2839)',
    // AND binds tighter in AQL: "join AND a OR b" reads (join AND a) OR b.
    // Moving the join into the ON clause would change the rows.
    aql: `FOR e IN edges FILTER true FOR q IN queries FILTER q._id == e._from AND q.a == 1 OR q.b == 2 RETURN q`,
    expectedError: 'top-level OR',
    expectedErrorStatus: 400,
    expectedErrorCode: 'aql_unsupported_shape'
  },
  {
    description: '[#2839-3] an OR inside one conjunct keeps the INNER JOIN equivalent (#2839)',
    aql: `FOR e IN edges FILTER true FOR q IN queries FILTER q._id == e._from AND (q.a == 1 OR q.b == 2) RETURN q`,
    expectedSql: `SELECT q FROM edges AS e JOIN queries AS q ON q._id = e._from WHERE (true) AND ((q.a == 1 OR q.b == 2))`
  },

  // --- #2840 the remainder clauses ---
  {
    description: '[#2840-1] a LET after the join is hoisted into the WITH clause (#2840)',
    aql: `FOR q IN queries FILTER q.x == 1 FOR d IN documents FILTER d._id == q._to LET z = d.a RETURN z`,
    expectedSql: `WITH z = d.a SELECT z FROM queries AS q JOIN documents AS d ON d._id = q._to WHERE q.x == 1`
  },
  {
    description: '[#2840-3] a COLLECT after the join is refused (#2840)',
    aql: `FOR q IN queries FILTER q.x == 1 FOR d IN documents FILTER d._id == q._to COLLECT c = d.a RETURN c`,
    expectedError: 'COLLECT clause after a nested-FOR join',
    expectedErrorStatus: 400,
    expectedErrorCode: 'aql_unsupported_shape'
  },
  {
    description: '[#2840-4] an OPTIONS after the join is refused (#2840)',
    aql: `FOR q IN queries FILTER q.x == 1 FOR d IN documents FILTER d._id == q._to AND d.y == 2 OPTIONS { indexHint: "x" } RETURN d`,
    expectedError: 'OPTIONS clause after a nested-FOR join',
    expectedErrorStatus: 400,
    expectedErrorCode: 'aql_unsupported_shape'
  },
  {
    description: '[#2840-5] a valid join written in a second FILTER clause translates (#2840)',
    // The strip ran over the raw remainder, so a join in a SECOND FILTER
    // left a dangling "AND" the guard refused. Splitting first recognizes
    // the join's own clause wherever it is written.
    aql: `FOR q IN queries FILTER q.x == 1 FOR d IN documents FILTER d.a == 1 FILTER d._id == q._to AND d.b == 2 RETURN d.a`,
    expectedSql: `SELECT d.a FROM queries AS q JOIN documents AS d ON d._id = q._to WHERE (q.x == 1) AND (d.a == 1) AND (d.b == 2)`
  },

  // --- review round 1: the corrections ---
  {
    description: '[#2828-r1] an AQL array expansion [*] stays readable in a nested-FOR filter',
    // The guard reads the rewritten form the expression translation
    // produces ([*] -> []): the `*` is content, never a dangling operator.
    aql: `FOR q IN queries FILTER q.x == 1 FOR d IN documents FILTER d.tags[*] == 'a' AND d._id == q._to RETURN d._id`,
    expectedSql: `SELECT d._id FROM queries AS q JOIN documents AS d ON d._id = q._to WHERE (q.x == 1) AND (d.tags[] == 'a')`
  },
  {
    description: '[#2828-r1] COUNT( * ) with spaces around the star stays readable',
    aql: `FOR q IN queries FILTER q.x == 1 FOR d IN documents FILTER d._id == q._to AND COUNT( * ) == 1 RETURN d._id`,
    expectedSql: `SELECT d._id FROM queries AS q JOIN documents AS d ON d._id = q._to WHERE (q.x == 1) AND (COUNT(*) == 1)`
  },
  {
    description: '[#2840-r1] a join inside a LET clause is refused, not silently degraded to the fallback',
    // The join-less fallback emitted invalid SQL here (a dangling WHERE);
    // base refused through the old strip's guard - the typed refusal
    // keeps that contract.
    aql: `FOR q IN queries FILTER q.x == 1 FOR d IN documents FILTER LET n = d.a AND d._id == q._to RETURN d._id`,
    expectedError: 'the join must be a FILTER conjunct',
    expectedErrorStatus: 400,
    expectedErrorCode: 'aql_unsupported_shape'
  },
  {
    description: '[#2840-r1] a trailing [0] that belongs to a sub-operand stays put (#2840)',
    // `n = d.a[0] == d.b[0]` ends on a sub-operand's index: hoisting it
    // as the value's own accessor indexed the comparison instead.
    aql: `FOR q IN queries FILTER q.x == 1 FOR d IN documents FILTER d._id == q._to LET n = d.a[0] == d.b[0] RETURN n`,
    expectedSql: `WITH n = d.a[0] == d.b[0] SELECT n FROM queries AS q JOIN documents AS d ON d._id = q._to WHERE q.x == 1`
  },
  {
    description: '[#2840-r1] a LET value ending on a dangling operator is refused, not hoisted (#2840)',
    aql: `FOR q IN queries FILTER q.x == 1 FOR d IN documents FILTER d._id == q._to LET n = d.a + FILTER d.y == 1 RETURN n`,
    expectedError: 'unreadable filter',
    expectedErrorStatus: 400,
    expectedErrorCode: 'aql_unsupported_shape'
  }
];

// =================================================================
// Test Runner Logic with Detailed Failure Analysis
// =================================================================

class TestRunner {
  constructor() {
    this.total = 0;
    this.passed = 0;
    this.failed = 0;
    this.knownDefects = 0;
    this.results = [];
    this.db = null;
  }

  async initializeDbService() {
    if (!RUN_INTEGRATION_TESTS) return;
    console.log('\n--- Initializing DB Service for Integration Tests ---');
    try {
      this.db = await dbService.getConnection('translator-integration-test');
      console.log(`Successfully got DB connection via service for mode: '${process.env.DB_TYPE}'`);
    } catch (error) {
      console.error(
        '\x1b[31m%s\x1b[0m',
        `FATAL: Could not get DB connection from service. Integration tests will be skipped.`
      );
      console.error(error.message);
      this.db = null;
    }
  }

  async run() {
    console.log('--- AQL-to-SQL Translator Test Runner ---');
    await this.initializeDbService();

    for (const test of testSuite) {
      this.total++;
      console.log(`\n[TEST ${this.total}] ${test.description}`);
      console.log(`   AQL: ${test.aql}`);

      try {
        const { sql } = translator.translateQuery(test.aql, {});
        console.log(`-> SQL: ${sql}`);

        // A case that declares expectedError states the translator REFUSES
        // the query: translating it at all is the failure.
        if (test.expectedError) {
          if (test.knownIssue) {
            // The shape must be refused - the refusal's own message is not
            // fixed yet, so any refusal satisfies the case - but the
            // translator still translates it: the known defect the case
            // carries. It is counted, not a failure, and it flips to PASS
            // when the refusal lands.
            this.knownDefects++;
            this.results.push({ name: test.description, failure: null, known: true });
            console.log(
              '\x1b[33m%s\x1b[0m',
              `  ~ KNOWN DEFECT (${test.knownIssue}): the shape should be refused, not translated`
            );
            continue;
          }
          this.results.push({
            name: test.description,
            failure: `Translation should have been refused (expected: ${test.expectedError}) / actual: ${sql}`,
            known: false
          });
          this.fail(`Translation should have been refused!`, `expected error: ${test.expectedError}`, sql);
          continue;
        }

        if (sql.trim().replace(/\s+/g, ' ') !== test.expectedSql.trim().replace(/\s+/g, ' ')) {
          // A case that declares knownIssue states a KNOWN DEFECT: the
          // expectation is the shape the translator SHOULD emit, the
          // translator still emits something else (the defect is filed
          // and linked). The case stays in the suite - it flips to PASS
          // when the defect is fixed - but it does not fail the run.
          if (test.knownIssue) {
            this.knownDefects++;
            this.results.push({ name: test.description, failure: null, known: true });
            console.log('\x1b[33m%s\x1b[0m', `  ~ KNOWN DEFECT (${test.knownIssue}): translation still differs`);
            console.log('\x1b[36m%s\x1b[0m', '   Expected:', test.expectedSql);
            console.log('\x1b[36m%s\x1b[0m', '   Actual  :', sql);
            continue;
          }
          this.results.push({
            name: test.description,
            failure: `Translation mismatch (expected: ${test.expectedSql}) / actual: ${sql}`,
            known: false
          });
          this.fail(`Translation mismatch!`, test.expectedSql, sql);
          continue;
        }

        this.results.push({ name: test.description, failure: null, known: false });
        if (RUN_INTEGRATION_TESTS && this.db && test.integration) {
          await this.runIntegrationTest(test.integration, sql);
        } else {
          this.pass('Translation successful (Unit Test)');
        }
      } catch (error) {
        // A refusal case may also pin the TYPED contract: the caller's
        // middleware forwards `statusCode` and `body` verbatim, so the
        // refusal reaching the client with the limitation named is part
        // of the behavior, not an implementation detail.
        const messageMatches = Boolean(test.expectedError) && error.message.includes(test.expectedError);
        const statusMatches = test.expectedErrorStatus === undefined || error.statusCode === test.expectedErrorStatus;
        const codeMatches =
          test.expectedErrorCode === undefined ||
          (error.body && typeof error.body === 'object' && error.body.error === test.expectedErrorCode);
        // A known defect that states "this shape must be refused" is
        // satisfied by ANY refusal of the right type: the refusal's own
        // message is not fixed yet, so the case does not pin one.
        const refusalSatisfies =
          Boolean(test.knownIssue) && Boolean(test.expectedError) && statusMatches && codeMatches;
        if ((messageMatches && statusMatches && codeMatches) || refusalSatisfies) {
          this.results.push({ name: test.description, failure: null, known: false });
          this.pass('Translation refused with the expected error');
        } else {
          // The failure lines carry a refusal contract, not SQL: the
          // SQL-shape analyzer would run its clause heuristics on them
          // and report the wrong failure mode.
          this.results.push({
            name: test.description,
            failure:
              `Refused with the wrong error (expected: ${test.expectedError || ''} / status ${test.expectedErrorStatus} / code ${test.expectedErrorCode})` +
              ` / actual: ${error.name}: ${error.message} / status ${error.statusCode} / code ${error.body && error.body.error}`,
            known: false
          });
          this.fail(
            `Translation refused with the wrong error.`,
            `expected: ${test.expectedError || ''} / status ${test.expectedErrorStatus} / code ${test.expectedErrorCode}`,
            `${error.name}: ${error.message} / status ${error.statusCode} / code ${error.body && error.body.error}`,
            true
          );
          console.error(error);
        }
      }
    }
    writeJUnitReport('aql-translator-full', this.results);
    this.printSummary();
    if (this.db) {
      console.log('DB Service connection released.');
    }
  }

  async runIntegrationTest(integration, sql) {
    try {
      if (integration.setup) {
        for (const cmd of [].concat(integration.setup)) {
          await this.db.query(cmd);
        }
      }
      await this.db.query(sql);
      this.pass(`Translation and Execution successful (Integration Test)`);
    } catch (error) {
      this.fail(`Integration test execution failed!`);
      console.error('  Error:', error.message);
    } finally {
      if (integration.teardown) {
        try {
          for (const cmd of [].concat(integration.teardown)) {
            await this.db.query(cmd);
          }
        } catch (teardownError) {
          console.error('  WARNING: Teardown failed:', teardownError.message);
        }
      }
    }
  }

  pass(message) {
    console.log('\x1b[32m%s\x1b[0m', `  ✓ PASSED: ${message}`);
    this.passed++;
  }

  fail(message, expected, actual, skipAnalysis) {
    console.log('\x1b[31m%s\x1b[0m', `  ✗ FAILED: ${message}`);
    this.failed++;

    if (expected && actual) {
      console.log('   \x1b[36mExpected:\x1b[0m', expected);
      console.log('   \x1b[36mActual  :\x1b[0m', actual);
      if (!skipAnalysis) {
        this.analyzeFailure(expected, actual);
      }
    }
  }

  analyzeFailure(expected, actual) {
    console.log('   \x1b[33m--- Failure Analysis ---');

    const normExpected = expected.replace(/\s+/g, ' ');
    const normActual = actual.replace(/\s+/g, ' ');

    const checks = [
      { name: 'Missing `GROUP BY` clause', regex: /GROUP BY/, expected: true },
      { name: 'Missing `ORDER BY` clause', regex: /ORDER BY/, expected: true },
      { name: 'Incorrect `LIMIT` translation (should contain OFFSET)', regex: /LIMIT \S+ OFFSET \S+/, expected: true },
      { name: 'Incorrect `SORT` keyword (should be `ORDER BY`)', regex: /\bSORT\b/, expected: false },
      { name: 'Incorrect `COLLECT` keyword (should be `GROUP BY` or similar)', regex: /\bCOLLECT\b/, expected: false },
      { name: 'Missing subquery parentheses `()`', regex: /\(/, expected: true },
      { name: 'Missing `WITH` clause for LET statement', regex: /^WITH/, expected: true },
      { name: 'Missing contextual `LET` clause for FOR loop', regex: /LET \w+ = @this/, expected: true },
      { name: 'Incorrect `REMOVE` translation (should be `DELETE FROM`)', regex: /^DELETE FROM/, expected: true },
      { name: 'Incorrect `UPDATE` translation (should contain `SET`)', regex: /\bSET\b/, expected: true },
      { name: 'Incorrect variable prefixing (e.g., `t.userId` vs `userId`)', regex: /\w+\.userId/, expected: false }
    ];

    let issuesFound = 0;
    for (const check of checks) {
      const expectedMatch = normExpected.match(check.regex);
      const actualMatch = normActual.match(check.regex);

      if (check.expected && expectedMatch && !actualMatch) {
        console.log(`     \x1b[31m- Missing feature:\x1b[0m ${check.name}.`);
        issuesFound++;
      } else if (!check.expected && !expectedMatch && actualMatch) {
        console.log(`     \x1b[31m- Incorrect keyword:\x1b[0m ${check.name}.`);
        issuesFound++;
      }
    }

    if (normActual.includes('t.userId')) {
      console.log(`     \x1b[31m- Incorrect variable prefixing:\x1b[0m Found 't.userId' where 'userId' was expected.`);
      issuesFound++;
    }

    if (issuesFound === 0) {
      console.log(
        '     \x1b[33m- General structure or logic mismatch. Review the query structure and clause order.\x1b[0m'
      );
    }
    console.log('   \x1b[33m--------------------------\x1b[0m');
  }

  printSummary() {
    console.log('\n-----------------------------------------');
    console.log('--- Test Summary ---');
    const color = this.failed > 0 ? '\x1b[31m' : '\x1b[32m';
    console.log(
      `${color}%s\x1b[0m`,
      `Total: ${this.total} | Passed: ${this.passed} | Failed: ${this.failed} | Known defects: ${this.knownDefects}`
    );
    console.log('-----------------------------------------');
    if (this.failed > 0) {
      process.exit(1);
    }
  }
}

// --- Run the tests ---
const runner = new TestRunner();
runner.run();
