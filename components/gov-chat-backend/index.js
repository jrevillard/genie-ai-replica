// The historical entry point, kept for the container command, the tests and
// any out-of-tree consumer. The implementation: src/host/main.js.
const main = require('./src/host/main');
module.exports = main;

// Preserve the entry-point semantics: the shim is what node runs.
if (require.main === module) main.start();
