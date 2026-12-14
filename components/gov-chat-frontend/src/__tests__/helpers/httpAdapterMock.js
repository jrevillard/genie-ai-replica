'use strict';

// One factory for the '@/adapters/http' module mock.
//
// Its shape follows the api-client port (src/ports/api-client.js): every
// capability exists once, so a spec overrides only the members it asserts on
// and no spec hand-rolls a partial object that drifts from the port.
function createHttpAdapterMock(overrides = {}) {
  const client = {
    read: jest.fn(),
    create: jest.fn(),
    replace: jest.fn(),
    amend: jest.fn(),
    remove: jest.fn(),
    urlFor: (path) => '/api' + path,
    ...overrides
  };

  // Both import styles are in use: most services import the default
  // connector, some modules import named capabilities.
  return { __esModule: true, default: client, ...client };
}

module.exports = { createHttpAdapterMock };
