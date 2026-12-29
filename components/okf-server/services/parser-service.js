'use strict';

// Lazy Proxy shim at the LEGACY path (giant wave L20, #2711) — the parser's
// DOMAIN factory lives in src/domain/repository/parser.js (which carries the
// legacy header as a digest + origin citation); the markdown-it instance is
// composed in src/adapters/markdown/markdown-it.js (R1: packages out of the
// domain). The pre-move module's function docblocks travel with the functions.
//
// Doctrine (29 prior slices): lazy then-guard, write-through MUTABLE
// STATIC_VALUES, ownKeys dedupe, gOPD VALUE descriptors, NO bind in the get
// trap — ONE composed instance per process. The MELT counter is created ONCE
// here (a per-touch rebuild would double-register); its recordOp seam keeps
// the legacy swallow-on-error contract. NOT a one-line facade: the facade
// would eagerly load markdown-it + the meter at require time, defeating the
// documented lazy-require rationale (concept-split-operation pulls this
// module call-time BECAUSE of the heavy package requires).

const STATIC_VALUES = {};
let cached = null;
function build() {
  if (cached) return cached;
  const { logger } = require('../shared-lib/logger');
  const { withSpan } = require('../shared-lib/tracing');
  const { getMeter } = require('../shared-lib/metrics');
  const { DateTime } = require('luxon');
  const { safeMatter } = require('../src/adapters/frontmatter/safe-frontmatter');
  const { createMarkdownIt } = require('../src/adapters/markdown/markdown-it');
  const domainParser = require('../src/domain/repository/parser');

  // MELT — OKF parse operations counter (no-op when observability is off).
  const meter = getMeter();
  const opsCounter = meter.createCounter('okf_parse_operations_total', {
    description: 'OKF concept parsing operations'
  });
  const recordOp = (status) => {
    try {
      opsCounter.add(1, { operation: 'parse', status });
    } catch {
      /* meter is a no-op when observability is disabled — ignore */
    }
  };

  // The dep-free pure surface re-exports the SAME objects (identity rule).
  // extractConceptLinks is NOT here: it calls the md-backed extractLinks, so
  // it is factory scope (the shim serves it from svc; spyOn still works via
  // the write-through set trap).
  Object.assign(STATIC_VALUES, {
    ParseError: domainParser.ParseError,
    deriveTrustTier: domainParser.deriveTrustTier,
    conceptIdFromPath: domainParser.conceptIdFromPath,
    extractCitationsFromBody: domainParser.extractCitationsFromBody,
    extractWikiLinks: domainParser.extractWikiLinks,
    // W4.1 (#3288): the §6 helper surface — the SAME names the composition
    // shim carries. A name missing here resolves to undefined on THIS
    // surface while the unit suite stays green (the W3 live-smoke lesson).
    resolvePathField: domainParser.resolvePathField,
    classifyPathValue: domainParser.classifyPathValue,
    versionAllowsRootRetry: domainParser.versionAllowsRootRetry,
    dirnamePosix: domainParser.dirnamePosix
  });

  const svc = domainParser.createOkfParser({
    md: createMarkdownIt(),
    safeMatter,
    DateTime,
    withSpan,
    logger,
    recordOp
  });
  cached = { svc };
  return cached;
}

module.exports = new Proxy(
  {},
  {
    get(target, prop) {
      if (prop === 'util.inspect.custom' || prop === '__esModule') return undefined;
      build();
      if (prop in STATIC_VALUES) return STATIC_VALUES[prop];
      const { svc } = cached;
      if (prop in svc) return svc[prop];
      return undefined;
    },
    set(target, prop, value) {
      // write-through: jest.spyOn / manual rewrites land in STATIC_VALUES so
      // later reads see them.
      build();
      STATIC_VALUES[prop] = value;
      return true;
    },
    has(target, prop) {
      build();
      if (prop in STATIC_VALUES) return true;
      return prop in cached.svc;
    },
    ownKeys() {
      build();
      return [...new Set([...Reflect.ownKeys(STATIC_VALUES), ...Reflect.ownKeys(cached.svc)])];
    },
    getOwnPropertyDescriptor(target, prop) {
      build();
      if (prop in STATIC_VALUES) {
        return { value: STATIC_VALUES[prop], writable: true, enumerable: true, configurable: true };
      }
      if (cached && prop in cached.svc) {
        return { value: cached.svc[prop], writable: true, enumerable: true, configurable: true };
      }
      return undefined;
    }
  }
);
