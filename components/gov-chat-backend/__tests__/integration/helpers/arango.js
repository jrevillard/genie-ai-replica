'use strict';

/**
 * A one-line re-export of the repository's shared integration scaffolding
 * (tests/integration-helpers/arango.js, #2909) so every component's suites
 * share ONE implementation. The suites keep importing
 * `./helpers/arango`; the logic lives at the repo root once.
 */
module.exports = require('../../../../../tests/integration-helpers/arango.js');
