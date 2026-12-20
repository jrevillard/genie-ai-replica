// The smoke harness (data/okf/smoke-test) and the Testing Lab scripts
// (scripts/okf-testing-lab) are docker-cp'd into the okf-server container and
// run with `node` from /app — the image root, which is this component's tree
// (`COPY okf-server/ ./`). A static require literal in them therefore names a
// file of this component (or shared-lib, copied to /app/shared-lib): nothing
// checks those paths at build time, so a dissolution wave that deletes a shim
// silently breaks them (the 2026-12-20 audit found seven scripts requiring
// services/* that no longer exist, including the RAGAS e2e venue seed).
//
// This guard resolves every static require/import literal of those two
// directories against the component tree and fails on any that cannot resolve.
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..'); // components/okf-server == /app in the image
const REPO = path.resolve(ROOT, '..', '..');
const SHARED_LIB = path.resolve(ROOT, '..', 'shared', 'lib');
const SCANNED_DIRS = [path.join(REPO, 'data', 'okf', 'smoke-test'), path.join(REPO, 'scripts', 'okf-testing-lab')];
const SCRIPTS_COPIED_TO_APP_ROOT = path.join(REPO, 'data', 'okf', 'smoke-test');
const LITERAL_RE = /(?:require\s*\(\s*|from\s+|import\s+)['"]([^'"]+)['"]/g;
// Optional member access on a composition require: the getter must exist too.
const COMPOSITION_GETTER_RE =
  /require\s*\(\s*['"](?:\.\/|\/app\/)?src\/host\/composition(?:\.js)?['"]\s*\)\s*\.\s*([A-Za-z_$][\w$]*)/g;
// Sibling files a smoke script is docker-cp'd with, next to `/app/<script>`:
// only these exist beside it in the image (everything else lives under the
// component tree itself, which IS /app).
const COPIED_SIBLINGS = new Set(['ragas-venue-seed-docs.js']);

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
  if (fs.existsSync(p) && fs.statSync(p).isFile()) return true;
  return ['.js', '.json', '.cjs', '.mjs', '/index.js'].some((s) => fs.existsSync(p + s));
}

function isSharedLibTail(tail) {
  return tail === 'shared-lib' || tail.startsWith('shared-lib/');
}

function resolves(spec, file) {
  if (spec.startsWith('/app/')) {
    const tail = spec.slice('/app/'.length);
    if (isSharedLibTail(tail)) return existsAsModule(SHARED_LIB, tail.slice('shared-lib'.length).replace(/^\//, ''));
    return existsAsModule(ROOT, tail);
  }
  if (spec.startsWith('/tmp/')) {
    // Testing Lab scripts docker-cp a sibling into the container's /tmp.
    return existsAsModule(path.dirname(file), path.basename(spec));
  }
  if (spec.startsWith('/')) return false; // absolute path outside /app does not exist in the image
  if (!spec.startsWith('.')) return true; // bare package: resolved by node_modules, not this tree
  if (path.dirname(file) === SCRIPTS_COPIED_TO_APP_ROOT) {
    // Copied to /app/<name>: ./x resolves against the image root (/app = the
    // component tree) plus the explicit sibling copies — NEVER against the
    // repo directory, which does not exist in the image.
    const tail = spec.replace(/^\.\//, '');
    if (isSharedLibTail(tail)) return existsAsModule(SHARED_LIB, tail.slice('shared-lib'.length).replace(/^\//, ''));
    if (existsAsModule(ROOT, spec)) return true;
    const sibling = tail.split('/')[0].replace(/\.(c|m)?js$/, '') + '.js';
    return COPIED_SIBLINGS.has(sibling) && existsAsModule(path.dirname(file), spec);
  }
  return existsAsModule(path.dirname(file), spec);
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
  const localChecked = [];
  const unresolved = [];
  const missingGetters = [];
  const exports = compositionExportNames();

  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    const rel = path.relative(REPO, file);
    for (const m of text.matchAll(LITERAL_RE)) {
      const spec = m[1];
      checked.push(rel + ' -> ' + spec);
      if (spec.startsWith('.') || spec.startsWith('/app/')) localChecked.push(rel + ' -> ' + spec);
      if (!resolves(spec, file)) unresolved.push(rel + ' -> ' + spec);
    }
    for (const m of text.matchAll(COMPOSITION_GETTER_RE)) {
      if (!exports.has(m[1])) missingGetters.push(rel + ' -> composition.' + m[1]);
    }
  }

  it('scans the real script set (non-vacuous)', () => {
    expect(files.length).toBeGreaterThan(20);
    expect(checked.length).toBeGreaterThan(20);
    expect(localChecked.length).toBeGreaterThan(20);
    expect(localChecked).toContain('data/okf/smoke-test/run-smoke.js -> ./src/host/composition');
    expect(exports.size).toBeGreaterThan(40);
  });

  it('every literal resolves', () => {
    expect(unresolved).toEqual([]);
  });

  it('every composition getter those scripts read is exported', () => {
    expect(missingGetters).toEqual([]);
  });

  it('rejects a literal naming a dissolved shim (self-test against a fake script root)', () => {
    expect(resolves('./services/pii-service', path.join(SCRIPTS_COPIED_TO_APP_ROOT, 'x.js'))).toBe(false);
    expect(resolves('/app/services/ragas-suite-service', path.join(ROOT, 'scripts', 'x.js'))).toBe(false);
  });

  it('resolves a smoke-script sibling only when it is a declared copy', () => {
    // ragas-venue-seed-docs.js IS copied beside seed-ragas-venue-docs.js ...
    expect(resolves('./ragas-venue-seed-docs', path.join(SCRIPTS_COPIED_TO_APP_ROOT, 'seed-ragas-venue-docs.js'))).toBe(
      true
    );
    // ... any other repo-dir sibling that is not copied must NOT resolve.
    expect(resolves('./run-smoke-happy', path.join(SCRIPTS_COPIED_TO_APP_ROOT, 'run-smoke.js'))).toBe(false);
    // The shared-lib barrel is a valid spelling too.
    expect(resolves('./shared-lib', path.join(SCRIPTS_COPIED_TO_APP_ROOT, 'x.js'))).toBe(true);
    expect(resolves('/app/shared-lib', path.join(ROOT, 'scripts', 'x.js'))).toBe(true);
    // docker-cp'd /tmp sibling resolves only when the source file exists beside the script.
    expect(resolves('/tmp/ragas-regenerate-reference.js', path.join(REPO, 'scripts', 'okf-testing-lab', 'a.js'))).toBe(
      true
    );
    expect(resolves('/tmp/missing.js', path.join(REPO, 'scripts', 'okf-testing-lab', 'a.js'))).toBe(false);
  });
});
