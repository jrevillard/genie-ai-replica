// aql-junit.js - JUnit report writer for the standalone AQL translator
// suites.
//
// The suites are standalone node scripts: they have no jest reporter, and
// the repo's convention is that every test runner produces a JUnit report
// as a CI artifact (TESTING.md). This writer gives them one.

const fs = require('fs');
const path = require('path');

const REPORTS_DIR = path.join(__dirname, '..', 'reports');

function escapeXml(value) {
  return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/**
 * Write the JUnit report of one suite run.
 *
 * @param {string} suiteName - the suite's name (the report's file name)
 * @param {{name: string, failure: string|null, known: boolean}[]} results - one entry per case
 * @returns {string} the report's path
 */
function writeJUnitReport(suiteName, results) {
  fs.mkdirSync(REPORTS_DIR, { recursive: true });
  const cases = results
    .map((result) => {
      const name = escapeXml(result.name);
      if (result.failure) {
        return `    <testcase classname="${escapeXml(suiteName)}" name="${name}">\n      <failure message="${escapeXml(result.failure)}"/>\n    </testcase>`;
      }
      if (result.known) {
        return `    <testcase classname="${escapeXml(suiteName)}" name="${name}">\n      <skipped message="known defect"/>\n    </testcase>`;
      }
      return `    <testcase classname="${escapeXml(suiteName)}" name="${name}"/>`;
    })
    .join('\n');
  const failures = results.filter((result) => result.failure).length;
  const skipped = results.filter((result) => result.known && !result.failure).length;
  const xml =
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<testsuite name="${escapeXml(suiteName)}" tests="${results.length}" failures="${failures}" skipped="${skipped}">\n` +
    `${cases}\n` +
    `</testsuite>\n`;
  const file = path.join(REPORTS_DIR, `${suiteName}.xml`);
  fs.writeFileSync(file, xml);
  return file;
}

module.exports = { writeJUnitReport };
