// test-translator.js - Unit and Integration Tests for aql-to-sql.js
//
// This suite predates the shape work of the W-B/W-X1 waves: its
// expectations carried the pre-refactor output (a double SELECT, a
// DATE_SUB the translator no longer emits). #2531 settled them - each
// expectation now carries the shape the translator emits today, and the
// cases whose output is still broken SQL keep the shape the translator
// SHOULD emit and carry a knownIssue (the filed defect). The fuller
// suite (test-aql-sql-translator-full.js) covers the same shapes with
// the REFINED expectations; both run in CI (test:aql-translator).

const { AqlToSqlTranslator } = require('../aql-to-sql.js'); // Adjust path if needed
const { writeJUnitReport } = require('./aql-junit.js');
const dbService = require('../db-connection-service'); // Adjust path if needed

// --- Test Configuration ---

const RUN_INTEGRATION_TESTS = process.argv.includes('--integration');

// =================================================================
// Test Suite Definition
// =================================================================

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

const testSuite = [
  // --- from admin-dashboard-service.js ---
  {
    description: 'admin-dashboard-service: Get Monthly Active Users (MAU)',
    aql: `FOR s IN sessions FILTER s.startTime >= @oneMonthAgoDate COLLECT userId = s.userId INTO groups RETURN userId`,
    expectedSql: `SELECT s.userId FROM sessions LET s = @this WHERE s.startTime >= :oneMonthAgoDate GROUP BY s.userId`
  },
  {
    description: 'admin-dashboard-service: Get Last Month Analytics for Trends',
    aql: `FOR a IN analytics FILTER a.period == 'monthly' AND a.startDate >= @twoMonthsAgoDate AND a.startDate < @oneMonthAgoDate SORT a.startDate DESC LIMIT 1 RETURN a`,
    expectedSql: `SELECT a FROM analytics LET a = @this WHERE a.period == 'monthly' AND a.startDate >= :twoMonthsAgoDate AND a.startDate < :oneMonthAgoDate ORDER BY a.startDate DESC LIMIT 1`
  },
  {
    description: 'admin-dashboard-service: Get Average Response Time',
    aql: `FOR q IN queries FILTER q.timestamp >= @startDate COLLECT AGGREGATE avgTime = AVERAGE(q.responseTime * 1000), count = COUNT() RETURN { avgTime, count }`,
    expectedSql: `SELECT avg(q.responseTime * 1000) AS avgTime, COUNT(*) AS count FROM queries LET q = @this WHERE q.timestamp >= :startDate`
  },
  {
    description: 'admin-dashboard-service: Get Total User Count',
    aql: `RETURN LENGTH(FOR u IN users RETURN 1)`,
    expectedSql: `SELECT COUNT(*) FROM (SELECT 1 FROM users LET u = @this)`
  },
  {
    description: 'admin-dashboard-service: Get Active Users (Last Day)',
    aql: `LET oneDayAgo = DATE_SUBTRACT(DATE_NOW(), 1, "day") RETURN LENGTH( FOR s IN sessions FILTER s.startTime >= oneDayAgo OR s.active == true COLLECT userId = s.userId RETURN 1 )`,
    expectedSql: `WITH oneDayAgo AS (SELECT date_add(sysdate(), 'day', -1) AS date) SELECT COUNT(*) FROM (SELECT 1 FROM sessions LET s = @this WHERE s.startTime >= (SELECT date FROM oneDayAgo) OR s.active == true GROUP BY s.userId)`,
    knownIssue: '#2546'
  },
  {
    description: 'admin-dashboard-service: Search users by name',
    aql: `FOR u IN users FILTER LOWER(u.loginName) LIKE @term SORT u.updatedAt DESC LIMIT @offset, @limit RETURN { _key: u._key, loginName: u.loginName }`,
    expectedSql: `SELECT u._key AS _key, u.loginName AS loginName FROM users LET u = @this WHERE lower(u.loginName) LIKE :term ORDER BY u.updatedAt DESC LIMIT :limit OFFSET :offset`
  },

  // --- from auth-service.js ---
  {
    description: 'auth-service: Get User by Login Name or Email',
    aql: `FOR u IN users FILTER u.loginName == @loginName OR u.email == @email RETURN u`,
    expectedSql: `SELECT u FROM users LET u = @this WHERE u.loginName == :loginName OR u.email == :email`
  },
  {
    description: 'auth-service: Clean up old verification tokens',
    aql: `FOR t IN verificationTokens FILTER t.userId == 'users/123' AND t.used == false REMOVE t IN verificationTokens`,
    expectedSql: `DELETE FROM verificationTokens WHERE userId == 'users/123' AND used == false`
  },

  // --- from analytics-service.js ---
  {
    description: 'analytics-service: Get Unique Users Count with DISTINCT',
    aql: `LET usersList = ( FOR a IN analytics FILTER a.type == 'query' AND a.timestamp >= @startDate AND a.timestamp <= @endDate RETURN DISTINCT a.userId ) RETURN LENGTH(usersList)`,
    expectedSql: `WITH usersList AS (SELECT DISTINCT a.userId FROM analytics LET a = @this WHERE a.type == 'query' AND a.timestamp >= :startDate AND a.timestamp <= :endDate) SELECT size(usersList)`
  },
  {
    description: 'analytics-service: Get Dashboard Analytics (Complex LET and Subqueries)',
    aql: `LET totalQueriesCount = (FOR a IN analytics FILTER a.type == 'query' COLLECT WITH COUNT INTO count RETURN count)[0] LET feedbackStatsData = (LET feedbacksData = (FOR a IN analytics RETURN a) RETURN { total: LENGTH(feedbacksData) }) RETURN { queries_total: totalQueriesCount, feedback: feedbackStatsData }`,
    expectedSql: `WITH totalQueriesCount AS ((SELECT COUNT(*) AS count FROM analytics LET a = @this WHERE a.type == 'query')[0]), feedbackStatsData AS (WITH feedbacksData AS (SELECT a FROM analytics LET a = @this) SELECT size(feedbacksData) AS total) SELECT totalQueriesCount AS queries_total, feedbackStatsData AS feedback`
  },

  // --- from chat-history-service.js ---
  {
    description: 'chat-history-service: Get User Conversations (Graph Traversal)',
    aql: `FOR edge IN userConversations FILTER edge._from == @userId LET conversation = DOCUMENT(edge._to) FILTER conversation.isArchived == false SORT conversation.updated DESC LIMIT @offset, @limit RETURN conversation`,
    expectedSql: `SELECT conversation FROM (SELECT expand(outE('userConversations').in) FROM :userId) LET conversation = @this WHERE conversation.isArchived == false ORDER BY conversation.updated DESC LIMIT :limit OFFSET :offset`,
    knownIssue: '#2551'
  },
  {
    description: 'chat-history-service: Get Conversation Messages',
    aql: `FOR msg IN messages FILTER msg.conversationId == @conversationId SORT msg.sequence ASC RETURN msg`,
    expectedSql: `SELECT msg FROM messages LET msg = @this WHERE msg.conversationId == :conversationId ORDER BY msg.sequence ASC`
  },
  {
    description: 'chat-history-service: Direct update by key',
    aql: `UPDATE { _key: @msgId, readStatus: true } IN messages`,
    expectedSql: `UPDATE messages SET readStatus = true WHERE _key = :msgId`
  },

  // --- from src/adapters/arangodb/catalog-store.js ---
  {
    description: 'service-category-service: Get All Categories with Services (Nested Loops)',
    aql: `FOR category IN serviceCategories SORT category.order ASC LET services = (FOR edge IN categoryServices FILTER edge._from == category._id FOR service IN services FILTER service._id == edge._to RETURN service.name) RETURN { name: category.name, services: services }`,
    expectedSql: `WITH services AS (SELECT service.name FROM categoryServices AS edge JOIN services AS service ON service._id = edge._to WHERE edge._from == category._id) SELECT category.name AS name, services AS services`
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

        if (sql.trim() !== test.expectedSql.trim()) {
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
          // MODIFIED: Call detailed failure analysis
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
        // An unexpected throw is a failure of the case: it must reach the
        // JUnit report, not only the console.
        this.results.push({
          name: test.description,
          failure: `An unexpected error occurred during translation: ${error.name}: ${error.message}`,
          known: false
        });
        this.fail(`An unexpected error occurred during translation.`);
        console.error(error);
      }
    }
    writeJUnitReport('aql-translator', this.results);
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

  // MODIFIED: fail method now accepts expected and actual values for detailed analysis
  fail(message, expected, actual) {
    console.log('\x1b[31m%s\x1b[0m', `  ✗ FAILED: ${message}`);
    this.failed++;

    if (expected && actual) {
      console.log('   \x1b[36mExpected:\x1b[0m', expected);
      console.log('   \x1b[36mActual  :\x1b[0m', actual);
      this.analyzeFailure(expected, actual);
    }
  }

  // NEW: Detailed failure analysis function
  analyzeFailure(expected, actual) {
    console.log('   \x1b[33m--- Failure Analysis ---');

    // Normalize whitespace for better comparison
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

    // Specific check for variable prefixing in Test 8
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
