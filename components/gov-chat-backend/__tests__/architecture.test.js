// Import-boundary gate for the BFF hexagonal layout (spec:
// docs/superpowers/specs/2026-12-07-bff-hexagonal-refactor-design.md).
// Ratchet: LEGACY_ALLOWLIST may only shrink. Removing an entry happens in
// the MR that migrates its area; adding one is a visible, reviewable edit.
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const SRC = path.join(ROOT, 'src');

const ZONES = {
  domain: (p) => p.startsWith('src/domain/'),
  ports: (p) => p.startsWith('src/ports/'),
  adapters: (p) => p.startsWith('src/adapters/'),
  host: (p) => p.startsWith('src/host/')
};

// Legacy areas not yet migrated into src/. One line per area; each line is
// removed by the MR that migrates it (final state: empty).
const LEGACY_ALLOWLIST = [
  'config.js',
  'constants',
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

function rel(p) {
  return path.relative(ROOT, p).split(path.sep).join('/');
}

const SKIP = new Set(['node_modules', 'coverage', 'coverage-json', 'logs', 'reports']);

function walk(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) return SKIP.has(e.name) ? [] : walk(full);
    return e.isFile() && e.name.endsWith('.js') ? [full] : [];
  });
}

function importsOf(file) {
  const code = fs.readFileSync(file, 'utf8');
  const re = /require\(\s*['"]([^'"]+)['"]\s*\)/g;
  const out = [];
  let m;
  while ((m = re.exec(code))) {
    const spec = m[1];
    if (!spec.startsWith('.')) continue; // package imports are checked by R1
    out.push(path.resolve(path.dirname(file), spec));
  }
  return out;
}

function isLegacy(p) {
  const r = rel(p);
  return LEGACY_ALLOWLIST.some((a) => r === a || r.startsWith(a + '/'));
}

describe('architecture: import boundaries', () => {
  test('the gate actually inspects files', () => {
    // A gate that matches nothing passes forever. The legacy tree always
    // carries files, so an empty scan means the walker broke.
    expect(walk(ROOT).length).toBeGreaterThan(0);
  });

  test('C1: domain imports only domain and ports', () => {
    const violations = [];
    for (const file of walk(path.join(SRC, 'domain'))) {
      for (const target of importsOf(file)) {
        if (ZONES.domain(rel(target)) || ZONES.ports(rel(target))) continue;
        violations.push(`${rel(file)} -> ${rel(target)}`);
      }
    }
    expect(violations).toEqual([]);
  });

  test('R1: domain imports no I/O library', () => {
    const IO = [
      'express',
      'arangojs',
      'axios',
      'ioredis',
      'redis',
      'pg',
      'keycloak-connect',
      'nodemailer',
      'fs',
      'child_process',
      'http',
      'https',
      'net',
      'shared-lib',
      'shared/lib'
    ];
    const violations = [];
    for (const file of walk(path.join(SRC, 'domain'))) {
      const code = fs.readFileSync(file, 'utf8');
      for (const lib of IO) {
        // node:fs and node:child_process are the same libraries under the prefix.
        if (new RegExp(`require\\(\\s*['"](node:)?${lib}(/[^'"]*)?['"]\\s*\\)`).test(code)) {
          violations.push(`${rel(file)} -> ${lib}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  test('C2: ports import nothing concrete', () => {
    const violations = [];
    for (const file of walk(path.join(SRC, 'ports'))) {
      for (const target of importsOf(file)) {
        if (!ZONES.ports(rel(target))) violations.push(`${rel(file)} -> ${rel(target)}`);
      }
    }
    expect(violations).toEqual([]);
  });

  test('C3: an adapter imports only ports and its own tool directory', () => {
    const violations = [];
    for (const file of walk(path.join(SRC, 'adapters'))) {
      const ownTool = rel(file).split('/').slice(0, 3).join('/'); // src/adapters/<tool>
      for (const target of importsOf(file)) {
        if (ZONES.ports(rel(target))) continue;
        if (rel(target).startsWith(ownTool + '/')) continue;
        violations.push(`${rel(file)} -> ${rel(target)}`);
      }
    }
    expect(violations).toEqual([]);
  });

  test('C4: host imports nothing legacy (allowlist shrinks only)', () => {
    const violations = [];
    for (const file of walk(path.join(SRC, 'host'))) {
      for (const target of importsOf(file)) {
        if (isLegacy(target)) violations.push(`${rel(file)} -> ${rel(target)}`);
      }
    }
    expect(violations).toEqual([]);
  });
});

module.exports = { ZONES, LEGACY_ALLOWLIST, importsOf };
