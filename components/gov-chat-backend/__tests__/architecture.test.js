// Import-boundary gate for the BFF hexagonal layout (spec:
// docs/superpowers/specs/2026-12-07-bff-hexagonal-refactor-design.md).
// Ratchet: LEGACY_ALLOWLIST may only shrink. Removing an entry happens in
// the MR that migrates its area; adding one is a visible, reviewable edit.
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

// Legacy areas not yet migrated into src/. One line per area; each line is
// removed by the MR that migrates it (final state: empty).
const LEGACY_ALLOWLIST = [
  'config.js',
  'controllers',
  'index.js',
  'metrics.js',
  'middleware',
  'routes',
  'scripts',
  'services',
  'test-fixtures',
  'tests',
  'tracing.js',
  'tracing-db.js',
  'swagger-definition.js',
  'swagger-oauth2-base.js',
  'swagger-schemas.js'
];

// C3 ratchet: adapter -> legacy helper edges that exist today, one per line,
// each removed by the MR that migrates the helper. The test asserts SET
// EQUALITY with what the tree actually imports, so the list can neither miss a
// new edge nor keep a stale one. Empty is the goal. (Inspired by agent-service
// test_architecture.py, whose ratchet pins a module-level importer set by
// equality; here it is the legacy targets a connector reaches.)
const KNOWN_ADAPTER_IMPORTERS = [
  'src/adapters/cpu-translation/translation.js -> services/translation/language-log',
  'src/adapters/cpu-translation/translation.js -> services/translation/language-map-lookup',
  'src/adapters/cpu-translation/translation.js -> services/translation/language-maps/nllb-200-map.js',
  'src/adapters/vllm/translation.js -> services/translation/language-log',
  'src/adapters/vllm/translation.js -> services/translation/language-map-lookup',
  'src/adapters/vllm/translation.js -> services/translation/language-maps/gemma-3-map.js',
  'src/adapters/vllm/translation.js -> services/translation/language-maps/translategemma-map.js',
  'src/adapters/arangodb/tracing.js -> tracing'
];
// C4 ratchet: host -> legacy edges that exist today, one per line, each
// removed by the MR that migrates the target. Equality-pinned like C3.
const KNOWN_HOST_LEGACY_IMPORTS = [
  'src/host/main.js -> middleware/keycloak-auth-middleware',
  'src/host/main.js -> services/admin-dashboard-service',
  'src/host/main.js -> services/analytics-service',
  'src/host/main.js -> services/chat-history-service',
  'src/host/main.js -> services/database-operations-service',
  'src/host/main.js -> services/logs-service',
  'src/host/main.js -> services/query-service',
  'src/host/main.js -> services/security-scan-service',
  'src/host/main.js -> services/service-category-service',
  'src/host/main.js -> services/translation-service',
  'src/host/main.js -> services/user-profile-service',
  'src/host/main.js -> services/user-provisioning-service',
  'src/host/main.js -> services/weather-service',
  'src/host/main.js -> swagger-definition',
  'src/host/http/controllers/adminController.js -> services/admin-dashboard-service',
  'src/host/http/controllers/adminController.js -> services/database-operations-service',
  'src/host/http/controllers/adminController.js -> services/logs-service',
  'src/host/http/controllers/authController.js -> services/session-service',
  'src/host/http/routers/admin-routes.js -> middleware/keycloak-auth-middleware',
  'src/host/http/routers/admin-routes.js -> services/query-service',
  'src/host/http/routers/admin-routes.js -> services/security-scan-service',
  'src/host/http/routers/analytics-routes.js -> middleware/keycloak-auth-middleware',
  'src/host/http/routers/auth-routes.js -> middleware/keycloak-auth-middleware',
  'src/host/http/routers/chat-history-routes.js -> middleware/keycloak-auth-middleware',
  'src/host/http/routers/database-operations-routes.js -> middleware/keycloak-auth-middleware',
  'src/host/http/routers/query-routes.js -> middleware/keycloak-auth-middleware',
  'src/host/http/routers/query-routes.js -> services/translation/language-log',
  'src/host/http/routers/query-routes.js -> services/translation/language-request',
  'src/host/http/routers/query-routes.js -> services/translation-service',
  'src/host/http/routers/query-routes.js -> services/translation/stream-boundary',
  'src/host/http/routers/query-routes.js -> services/translation/unsupported-language',
  'src/host/http/routers/service-category-routes.js -> middleware/errors',
  'src/host/http/routers/service-category-routes.js -> middleware/keycloak-auth-middleware',
  'src/host/http/routers/service-routes.js -> middleware/keycloak-auth-middleware',
  'src/host/http/routers/translation-routes.js -> middleware/keycloak-auth-middleware',
  'src/host/http/routers/translation-routes.js -> services/translation/unsupported-language',
  'src/host/http/routers/user-routes.js -> middleware/errors',
  'src/host/http/routers/user-routes.js -> middleware/keycloak-auth-middleware',
  'src/host/http/routers/user-routes.js -> services/keycloak-proxy-service',
  'src/host/http/routers/weather-routes.js -> middleware/keycloak-auth-middleware'
];
// Non-literal requires (deliberate plugin-style loading of routes and
// services by name) that exist under src today, one file per line. Shrinks
// only: convert a loader to a static map and remove its line.
const KNOWN_DYNAMIC_REQUIRES = [];

const SKIP = new Set(['node_modules', 'coverage', 'coverage-json', 'logs', 'reports']);

// ancestors: the realpath chain of the directories being descended, so a
// symlink loop (revisiting an ancestor) stops while a diamond (two links to
// the same directory) still walks the second branch.
function walk(dir, ancestors = new Set()) {
  if (!fs.existsSync(dir)) return [];
  const real = fs.realpathSync(dir);
  if (ancestors.has(real)) return [];
  const chain = new Set(ancestors).add(real);
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    let st;
    try {
      st = fs.statSync(full); // follows symlinks: a linked file is still a file
    } catch {
      return [];
    }
    if (st.isDirectory()) return SKIP.has(e.name) ? [] : walk(full, chain);
    return st.isFile() && e.name.endsWith('.js') ? [full] : [];
  });
}

// Conservative comment stripper: whole-line and block comments that START a
// line. Only those are removed: a `/*` inside a string literal ('SELECT /*
// note') is not a comment opener, and stripping from it would swallow every
// following line, a real require included (the silent-pass class). A require
// left inside a comment then counts as an import: a false violation, never
// a silent pass.
function stripComments(code) {
  return code.replace(/^\s*\/\*[\s\S]*?\*\//gm, '').replace(/^\s*\/\/.*$/gm, '');
}

function makeGate(root) {
  const src = path.join(root, 'src');
  const relRoot = (p) => path.relative(root, p).split(path.sep).join('/');
  const relSrc = (p) => path.relative(src, p).split(path.sep).join('/');
  const inZone = (r, z) => r === z || r.startsWith(z + '/');
  const legacy = LEGACY_ALLOWLIST.map((a) => a.replace(/\.js$/, ''));

  function isLegacy(p) {
    const r = relRoot(p).replace(/\.js$/, '');
    return legacy.some((a) => r === a || r.startsWith(a + '/'));
  }

  // Every rule reads the same files; one cache per gate instance.
  const scanCache = new Map();

  function scan(file) {
    if (scanCache.has(file)) return scanCache.get(file);
    const code = stripComments(fs.readFileSync(file, 'utf8'));
    const re = /require\(\s*['"]([^'"]+)['"]\s*\)/g;
    const imports = [];
    let m;
    while ((m = re.exec(code))) {
      const spec = m[1];
      // shared-lib is a LOGICAL spec (jest moduleNameMapper; the Dockerfile
      // copies shared/lib there), never a filesystem path, whatever the
      // relative prefix resolves to: treat it as a library target (target
      // null), so R1 catches it in domain/ and the path rules never see it.
      // The regex deliberately matches any directory named shared/lib.
      const logical = /(^|\/)shared(-lib|\/lib)(\/|$)/.test(spec);
      const target = logical
        ? null
        : spec.startsWith('.')
          ? path.resolve(path.dirname(file), spec)
          : path.isAbsolute(spec)
            ? spec
            : null; // null: a bare package spec
      imports.push({ spec, target });
    }
    const result = { code, imports };
    scanCache.set(file, result);
    return result;
  }

  // C1: domain imports only domain and ports. Bare specs are R1's.
  function c1() {
    const v = [];
    for (const file of walk(path.join(src, 'domain'))) {
      for (const { spec, target } of scan(file).imports) {
        if (target === null) continue;
        const r = relSrc(target);
        if (inZone(r, 'domain') || inZone(r, 'ports')) continue;
        v.push(`${relRoot(file)} -> ${spec.startsWith('.') ? relRoot(target) : spec}`);
      }
    }
    return v;
  }

  // R1: domain imports no package. Allowlist, not blocklist: a pure library
  // added here is a visible edit; anything else (I/O, shared-lib, node:fs)
  // is caught.
  const PURE_LIBS = [];
  function r1() {
    const v = [];
    for (const file of walk(path.join(src, 'domain'))) {
      for (const { spec } of scan(file).imports) {
        if (spec.startsWith('.') || path.isAbsolute(spec)) continue;
        if (PURE_LIBS.includes(spec)) continue;
        v.push(`${relRoot(file)} -> ${spec}`);
      }
    }
    return v;
  }

  // C2: ports import nothing concrete: no package, no file outside ports/.
  function c2() {
    const v = [];
    for (const file of walk(path.join(src, 'ports'))) {
      for (const { spec, target } of scan(file).imports) {
        if (target === null) {
          v.push(`${relRoot(file)} -> ${spec}`);
          continue;
        }
        if (inZone(relSrc(target), 'ports')) continue;
        v.push(`${relRoot(file)} -> ${relRoot(target)}`);
      }
    }
    return v;
  }

  // C3: an adapter imports only ports/ and its own tool directory.
  function c3() {
    const v = [];
    const adapters = path.join(src, 'adapters');
    for (const file of walk(adapters)) {
      const parts = path.relative(adapters, file).split(path.sep);
      // A file directly under adapters/ has no tool directory of its own:
      // only ports/ is legal for it.
      const tool = parts.length > 1 ? `adapters/${parts[0]}` : null;
      for (const { target } of scan(file).imports) {
        if (target === null) continue; // its tool libraries are the adapter's job
        const r = relSrc(target);
        if (inZone(r, 'ports')) continue;
        if (tool && inZone(r, tool)) continue;
        v.push(`${relRoot(file)} -> ${relRoot(target)}`);
      }
    }
    return v;
  }

  // The legacy edges a connector still needs today. c3() reports every
  // non-ports/non-own-tool edge; this set separates the legacy ones (the
  // ratchet) from the rest (real violations, always fatal).
  function adapterLegacyEdges() {
    const out = new Set();
    for (const edge of c3()) {
      const target = edge.split(' -> ')[1];
      // Same normalization as isLegacy: the target is extensionless.
      if (legacy.some((a) => target === a || target.startsWith(a + '/'))) {
        out.add(edge);
      }
    }
    return out;
  }

  // C4: host reaches legacy only through the listed edges (the ratchet
  // shrinks only; equality is asserted by the test).
  function c4() {
    const v = [];
    for (const file of walk(path.join(src, 'host'))) {
      for (const { target } of scan(file).imports) {
        if (target !== null && isLegacy(target)) {
          v.push(`${relRoot(file)} -> ${relRoot(target)}`);
        }
      }
    }
    return v;
  }

  // A non-literal require (variable or template) is invisible to the rules.
  function dynamicRequires() {
    const v = [];
    for (const file of walk(src)) {
      const { code, imports } = scan(file);
      const calls = (code.match(/require\s*\(/g) || []).length;
      if (calls !== imports.length) v.push(relRoot(file));
    }
    return v;
  }

  return { c1, r1, c2, c3, c4, dynamicRequires, adapterLegacyEdges };
}

const gate = makeGate(ROOT);

// A temporary project carrying one planted violation per rule (and a legal
// import per rule that must NOT be flagged).
function fixture(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bff-gate-'));
  for (const [p, content] of Object.entries(files)) {
    const full = path.join(dir, p);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  return dir;
}

describe('architecture: import boundaries', () => {
  test('the gate actually inspects files', () => {
    // A gate that matches nothing passes forever. The tree always carries
    // files, so an empty scan means the walker broke.
    expect(walk(path.join(ROOT, 'src')).length).toBeGreaterThan(0);
    expect(walk(ROOT).length).toBeGreaterThan(0);
  });

  test('every zone directory exists', () => {
    for (const z of ['domain', 'ports', 'adapters', 'host']) {
      expect(fs.existsSync(path.join(ROOT, 'src', z))).toBe(true);
    }
  });

  test('C1: domain imports only domain and ports', () => {
    expect(gate.c1()).toEqual([]);
  });

  test('R1: domain imports no package', () => {
    expect(gate.r1()).toEqual([]);
  });

  test('C2: ports import nothing concrete', () => {
    expect(gate.c2()).toEqual([]);
  });

  test('C3: an adapter imports only ports and its own tool directory', () => {
    // Equality, both ways: a new legacy edge goes red (not in the list) and a
    // stale entry goes red too (listed, no longer imported) - that is what
    // makes the ratchet shrink-only. Non-legacy edges are fatal regardless.
    const edges = gate.adapterLegacyEdges();
    const nonLegacy = gate.c3().filter((e) => !edges.has(e));
    expect(nonLegacy).toEqual([]);
    expect([...edges].sort()).toEqual([...KNOWN_ADAPTER_IMPORTERS].sort());
  });

  test('C4: host reaches legacy only through the ratchet', () => {
    expect([...gate.c4()].sort()).toEqual([...KNOWN_HOST_LEGACY_IMPORTS].sort());
  });

  test('non-literal requires under src are the known ones only', () => {
    expect(gate.dynamicRequires().sort()).toEqual([...KNOWN_DYNAMIC_REQUIRES].sort());
  });

  test('each rule detects a planted violation', () => {
    const dir = fixture({
      'src/domain/a.js': "require('../adapters/arangodb/x');\nrequire('express');\nrequire('node:fs');\n",
      'src/adapters/arangodb/x.js': "require('../../vllm/y');\nrequire('../../../config');\n",
      'src/adapters/vllm/y.js': '',
      'src/ports/p.js': "require('../host/h');\nrequire('arangojs');\n",
      'src/host/h.js': "require('../../services/query-service');\nrequire('../../index');\nrequire('../ports/p');\n"
    });
    try {
      const g = makeGate(dir);
      expect(g.c1().length).toBeGreaterThan(0);
      expect(g.r1().length).toBeGreaterThan(0);
      expect(g.c2().length).toBeGreaterThan(0);
      expect(g.c3().length).toBeGreaterThan(0);
      // A legacy target is classified legacy even when it is a root *.js file
      // required extensionlessly (config.js -> '../../config').
      expect(g.adapterLegacyEdges().has('src/adapters/arangodb/x.js -> config')).toBe(true);
      // services/ is allowlisted, index (extensionless for index.js) must be too.
      expect(g.c4().length).toBe(2);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('legal imports are not flagged', () => {
    const dir = fixture({
      'src/domain/a.js': "require('../ports');\nrequire('./b');\n",
      'src/domain/b.js': '',
      'src/ports/index.js': '',
      'src/adapters/arangodb/x.js': "require('../../ports');\nrequire('./helper');\nrequire('arangojs');\n",
      'src/adapters/arangodb/helper.js': '',
      'src/host/h.js': "require('../domain/a');\nrequire('./http');\n",
      'src/host/http/server.js': ''
    });
    try {
      const g = makeGate(dir);
      expect(g.c1()).toEqual([]);
      expect(g.r1()).toEqual([]);
      expect(g.c2()).toEqual([]);
      expect(g.c3()).toEqual([]);
      expect(g.c4()).toEqual([]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a non-literal require is reported', () => {
    const dir = fixture({
      'src/host/h.js': "const p = './x';\nrequire(p);\nrequire(`./y`);\n"
    });
    try {
      const g = makeGate(dir);
      expect(g.dynamicRequires()).toEqual(['src/host/h.js']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
