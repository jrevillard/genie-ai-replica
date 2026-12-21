// The smoke harness (data/okf/smoke-test) and the Testing Lab scripts
// (scripts/okf-testing-lab) are docker-cp'd into the okf-server container and
// run with `node` from /app — the image root, which is this component's tree
// (`COPY okf-server/ ./`). A static require literal in them therefore names a
// file of this component (or shared-lib, copied to /app/shared-lib): nothing
// resolves those paths at build time, so a dissolution wave that deletes a
// shim silently breaks them (the 2026-12-20 audit found the smoke harness and
// the RAGAS e2e venue seed requiring deleted services/* shims).
//
// This guard resolves every static require/dynamic-import and ESM import/export
// literal of those two directories against the component tree and fails on any
// that cannot resolve.
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..'); // components/okf-server == /app in the image
const REPO = path.resolve(ROOT, '..', '..');
const SHARED_LIB = path.resolve(ROOT, '..', 'shared', 'lib');
const SMOKE_DIR = path.join(REPO, 'data', 'okf', 'smoke-test');
const SCANNED_DIRS = [SMOKE_DIR, path.join(REPO, 'scripts', 'okf-testing-lab')];
// Sibling files a smoke script is docker-cp'd with, next to /app/<script>.
const COPIED_SIBLINGS = new Set(['ragas-venue-seed-docs.js']);
const LITERAL_RE = /(?:require|import)\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
// Static ESM imports (single-line, or a multi-line `{ ... }` clause) and
// re-exports (`export ... from '...'`); `export const X = '...'` is not an import.
const STATIC_ESM_IMPORT_RE = /(?:^|\n)\s*import\s+(?:\{[^}]*\}\s*from\s+|(?:[^\n'"]*\s+from\s+)?)['"]([^'"]+)['"]/g;
const STATIC_ESM_EXPORT_RE = /(?:^|\n)\s*export\s+(?:\*|\{[^}]*\})\s+from\s+['"]([^'"]+)['"]/g;
const COMPOSITION_GETTER_RE =
  /require\s*\(\s*['"](?:\.\/|\/app\/)?src\/host\/composition(?:\.js)?['"]\s*\)\s*\.\s*([A-Za-z_$][\w$]*)/g;
const COMPOSITION_DESTRUCTURE_RE =
  /(?:const|let|var)\s*\{([^}]*)\}\s*=\s*require\s*\(\s*['"](?:\.\/|\/app\/)?src\/host\/composition(?:\.js)?['"]\s*\)(?!\s*\.)/g;
const COMPOSITION_ALIAS_RE =
  /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*require\s*\(\s*['"](?:\.\/|\/app\/)?src\/host\/composition(?:\.js)?['"]\s*\)(?!\s*\.)/g;

function walk(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full));
    else if (entry.isFile() && /\.(c|m)?js$/.test(entry.name)) out.push(full);
  }
  return out;
}

function existsAsModule(base, tail) {
  const p = path.resolve(base, tail);
  if (fs.statSync(p, { throwIfNoEntry: false })?.isFile()) return true;
  return ['.js', '.json', '.cjs', '.mjs', '/index.js'].some((s) => fs.existsSync(p + s));
}

function appRootResolves(tail) {
  if (tail === 'shared-lib') return existsAsModule(SHARED_LIB, 'index');
  if (tail.startsWith('shared-lib/')) return existsAsModule(SHARED_LIB, tail.slice('shared-lib/'.length));
  return existsAsModule(ROOT, tail);
}

function resolves(spec, file) {
  if (spec.startsWith('/app/')) return appRootResolves(spec.slice('/app/'.length));
  // Testing Lab scripts docker-cp a sibling into the container's /tmp.
  if (spec.startsWith('/tmp/')) return existsAsModule(path.dirname(file), path.basename(spec));
  if (spec.startsWith('/')) return false; // absolute path outside /app does not exist in the image
  if (!spec.startsWith('.')) return true; // bare package: resolved by node_modules, not this tree
  if (path.dirname(file) === SMOKE_DIR) {
    // Copied to /app/<name>: ./x resolves against the image root (the
    // component tree) plus the declared sibling copies — never against the
    // repo directory, which does not exist in the image.
    const tail = spec.replace(/^\.\//, '');
    if (appRootResolves(tail)) return true;
    const sibling = tail.split('/')[0].replace(/\.(c|m)?js$/, '') + '.js';
    return COPIED_SIBLINGS.has(sibling) && existsAsModule(path.dirname(file), spec);
  }
  return existsAsModule(path.dirname(file), spec);
}

function literalSpecs(text) {
  return [LITERAL_RE, STATIC_ESM_IMPORT_RE, STATIC_ESM_EXPORT_RE].flatMap((re) =>
    [...text.matchAll(re)].map((m) => m[1])
  );
}

function destructuredNames(body) {
  return body
    .split(',')
    .map((part) => part.trim().split(/[:=]/)[0].trim())
    .filter(Boolean);
}

function compositionRefs(text) {
  const names = [...text.matchAll(COMPOSITION_GETTER_RE)].map((m) => m[1]);
  for (const m of text.matchAll(COMPOSITION_DESTRUCTURE_RE)) names.push(...destructuredNames(m[1]));
  for (const m of text.matchAll(COMPOSITION_ALIAS_RE)) {
    const alias = m[1];
    const memberRe = new RegExp(`\\b${alias}\\s*\\.\\s*([A-Za-z_$][\\w$]*)`, 'g');
    for (const hit of text.matchAll(memberRe)) names.push(hit[1]);
    const destructureRe = new RegExp(`(?:const|let|var)\\s*\\{([^}]*)\\}\\s*=\\s*${alias}\\b(?!\\s*\\.)`, 'g');
    for (const hit of text.matchAll(destructureRe)) names.push(...destructuredNames(hit[1]));
  }
  return names;
}

// Top-level property names of the composition barrel (module.exports = {...}).
function compositionExportNames() {
  const code = fs.readFileSync(path.join(ROOT, 'src', 'host', 'composition.js'), 'utf8');
  const block = code.slice(code.lastIndexOf('\nmodule.exports = {'));
  const names = new Set();
  const re = /^ {2}(?:get\s+)?([A-Za-z_$][\w$]*)\s*(?:[:(,]|$)/gm;
  let m;
  while ((m = re.exec(block))) names.add(m[1]);
  return names;
}

describe('in-container scripts: static require/import literals resolve against the component tree', () => {
  const files = SCANNED_DIRS.flatMap(walk);
  const checked = [];
  const unresolved = [];
  const missingGetters = [];
  const exports = compositionExportNames();

  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    const rel = path.relative(REPO, file);
    for (const spec of literalSpecs(text)) {
      if (spec.startsWith('.') || spec.startsWith('/app/')) checked.push(rel + ' -> ' + spec);
      if (!resolves(spec, file)) unresolved.push(rel + ' -> ' + spec);
    }
    for (const name of compositionRefs(text)) {
      if (!exports.has(name)) missingGetters.push(rel + ' -> composition.' + name);
    }
  }

  it('scans the real script set (non-vacuous)', () => {
    expect(files.length).toBeGreaterThan(20);
    expect(checked.length).toBeGreaterThan(20);
    expect(checked).toContain('data/okf/smoke-test/run-smoke.js -> ./src/host/composition');
    expect(exports.size).toBeGreaterThan(40);
  });

  it('every literal resolves', () => {
    expect(unresolved).toEqual([]);
  });

  it('every composition getter those scripts read is exported', () => {
    expect(missingGetters).toEqual([]);
  });

  it('rejects a literal naming nothing in the component tree (self-test against a fake script path)', () => {
    // The forward-port keeps the PRD shim set alive, so the legacy services/*
    // paths RESOLVE again; the guard's rejection case is a name no module
    // answers, not a dissolved shim.
    expect(resolves('./services/query-service', path.join(SMOKE_DIR, 'x.js'))).toBe(false);
    expect(resolves('/app/services/never-a-module', path.join(ROOT, 'scripts', 'x.js'))).toBe(false);
  });

  it('extracts ESM static imports and alias/destructured composition getters', () => {
    const esm = literalSpecs("import x from './services/query-service';\n");
    expect(esm).toEqual(['./services/query-service']);
    expect(resolves(esm[0], path.join(SMOKE_DIR, 'x.mjs'))).toBe(false);
    expect(literalSpecs("import {\n  a,\n  b\n} from './services/x';\n")).toEqual(['./services/x']);
    expect(literalSpecs("export { a } from './services/y';\n")).toEqual(['./services/y']);
    expect(literalSpecs("export const PATH = './services/pii-service';\n")).toEqual([]);
    expect(compositionRefs("const { piiService, gone } = require('./src/host/composition');")).toEqual([
      'piiService',
      'gone'
    ]);
    expect(compositionRefs("let { x } = require('./src/host/composition').piiService;")).toEqual(['piiService']);
    expect(
      compositionRefs(
        "const composition = require('./src/host/composition'); composition.piiService; const { stale } = composition;"
      )
    ).toEqual(['piiService', 'stale']);
  });

  it('resolves a smoke-script sibling only when it is a declared copy', () => {
    expect(resolves('./ragas-venue-seed-docs', path.join(SMOKE_DIR, 'seed-ragas-venue-docs.js'))).toBe(true);
    expect(resolves('./run-smoke-happy', path.join(SMOKE_DIR, 'run-smoke.js'))).toBe(false);
    expect(resolves('./shared-lib', path.join(SMOKE_DIR, 'x.js'))).toBe(true);
    expect(resolves('/app/shared-lib', path.join(ROOT, 'scripts', 'x.js'))).toBe(true);
    const testingLab = path.join(REPO, 'scripts', 'okf-testing-lab', 'a.js');
    expect(resolves('/tmp/ragas-regenerate-reference.js', testingLab)).toBe(true);
    expect(resolves('/tmp/missing.js', testingLab)).toBe(false);
    expect(resolves('/etc/foo', testingLab)).toBe(false);
  });
});
