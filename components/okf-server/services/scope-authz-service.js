// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// SHIM — the authority's logic moved into the hexagon
// (src/domain/access/scope-grammar.js + src/domain/access/scope-authz.js).
// This module keeps the require path stable for its callers (require-scope,
// authz-resolver, retrieval-config, evaluation-context,
// the controllers) and wires the two effects the factory injects: the
// shared-lib logger and the LIVE process.env (injected as the object itself,
// so per-call env reads keep working for tests and operator recreates).

const { createScopeAuthz } = require('../src/domain/access/scope-authz');
const { logger } = require('../shared-lib/logger');

let instance;
function build() {
  return instance ?? (instance = createScopeAuthz({ logger, env: process.env }));
}

module.exports = new Proxy(
  {},
  {
    get(_t, prop) {
      if (prop === 'then') return undefined; // never a thenable
      return build()[prop];
    },
    ownKeys() {
      return Reflect.ownKeys(build());
    },
    getOwnPropertyDescriptor(_t, prop) {
      return Reflect.getOwnPropertyDescriptor(build(), prop);
    }
  }
);
