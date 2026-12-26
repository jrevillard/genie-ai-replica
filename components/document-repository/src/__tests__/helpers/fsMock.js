'use strict';

// Partial stand-in for the `fs` module in the suites that load compression's
// middleware. compression 1.8.2 depends on destroy@1.2.0, whose response-close
// path (`isFsReadStream`) checks `stream instanceof fs.ReadStream`; a mock
// without the class throws "Right-hand side of 'instanceof' is not an object".
// The real class is spread in so every partial fs mock stays faithful without
// repeating the definition.
module.exports = function makeFsMock(overrides = {}) {
  return {
    ReadStream: jest.requireActual('fs').ReadStream,
    ...overrides
  };
};
