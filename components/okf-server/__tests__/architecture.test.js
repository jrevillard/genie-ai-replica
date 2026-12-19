// Import-boundary gate for the okf-server hexagonal layout (spec:
// docs/superpowers/specs/2026-12-14-okf-server-hexagonal-design.md; the
// model and the rules are carried over from the BFF's gate, !1471).
// Ratchet: LEGACY_ALLOWLIST may only shrink. Removing an entry happens in
// the MR that migrates its area; adding one is a visible, reviewable edit.
// okf-server starts as the WHOLE legacy tree, so the allowlist seeds
// non-empty (the BFF's gate was committed with its migration complete —
// its empty lists are the FINAL state, not a template).
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

// Legacy areas not yet migrated into src/. One line per area; each line is
// removed by the MR that migrates it. Empty is the final state.
const LEGACY_ALLOWLIST = [
<<<<<<< HEAD
  'config.js',
  'controllers',
  'db',
  'index.js',
  'lib',
  'middleware',
  'routes',
  'services',
  'validators',
  'workers'
=======
  // The deferred-leaf dissolution (okf-vocabulary, arango-errors, slug,
  // job-registry, llm-url, vllm-model-cache, the converters, and the ~20
  // composition shims) is its own wave — #2612's consolidator scope. Every
  // other area moved under src/host in the cleanup MR.
  'services'
>>>>>>> origin/main
];

// C3 ratchet: adapter -> legacy helper edges that exist today, one per line,
// each removed by the MR that migrates the helper. The test asserts SET
// EQUALITY with what the tree actually imports, so the list can neither miss a
// new edge nor keep a stale one. Empty is the goal. (Inspired by agent-service
// test_architecture.py, whose ratchet pins a module-level importer set by
// equality; here it is the legacy targets a connector reaches.)
const KNOWN_ADAPTER_IMPORTERS = [];
// C4 ratchet: host -> legacy edges that exist today, one per line, each
// removed by the MR that migrates the target. Equality-pinned like C3.
<<<<<<< HEAD
const KNOWN_HOST_LEGACY_IMPORTS = [];
=======
const KNOWN_HOST_LEGACY_IMPORTS = [
  // The host move's own edges onto the unmigrated services area — the
  // ratchet shrinks as the deferred-leaf wave dissolves them.
  'src/host/http/controllers/authz-resolver-controller.js -> services/authz-resolver-service',
  'src/host/composition.js -> services/access-control-service',
  'src/host/composition.js -> services/audit-service',
  'src/host/composition.js -> services/scope-authz-service',
  'src/host/composition.js -> services/vllm-model-cache',
  'src/host/composition.js -> services/repository-service',
  'src/host/composition.js -> services/concept-meta-service',
  'src/host/composition.js -> services/pii-service',
  'src/host/composition.js -> services/ingest-service',
  'src/host/composition.js -> services/lifecycle-service',
  'src/host/composition.js -> services/bundle-export-service',
  'src/host/composition.js -> services/conformance-service',
  'src/host/composition.js -> services/doc-repo-client',
  'src/host/composition.js -> services/type-inference-service',
  'src/host/composition.js -> services/crawl-conversion-service',
  'src/host/composition.js -> services/llm-curation-service',
  'src/host/composition.js -> services/parser-service',
  'src/host/composition.js -> services/version-service',
  'src/host/composition.js -> services/graph-lifecycle-service',
  'src/host/composition.js -> services/arango-errors',
  'src/host/composition.js -> services/authz-resolver-service',
  'src/host/composition.js -> services/retrieval-config-service',
  'src/host/composition.js -> services/frontmatter-service',
  'src/host/composition.js -> services/model-config-service',
  'src/host/composition.js -> services/service-token',
  'src/host/composition.js -> services/adaptive-llm-call',
  'src/host/composition.js -> services/converters/xlsxSheetConverter',
  'src/host/composition.js -> services/converters/csvSheetConverter',
  'src/host/http/controllers/internal-controller.js -> services/concept-meta-service',
  'src/host/http/controllers/internal-controller.js -> services/edge-service',
  'src/host/http/controllers/internal-controller.js -> services/service-token',
  'src/host/http/controllers/model-config-controller.js -> services/model-config-service',
  'src/host/http/controllers/retrieval-config-controller.js -> services/retrieval-config-service',
  'src/host/http/middleware/require-scope.js -> services/audit-service',
  'src/host/http/middleware/require-scope.js -> services/scope-authz-service',
  'src/host/http/routers/okf-routes.js -> services/frontmatter-service',
  'src/host/main.js -> services/crawl-conversion-service',
  'src/host/main.js -> services/pii-service',
  'src/host/workers/ingestWorker.js -> services/arango-errors',
  'src/host/workers/ingestWorker.js -> services/audit-service',
  'src/host/workers/ingestWorker.js -> services/safe-frontmatter',
  'src/host/workers/ingestWorker.js -> services/concept-meta-service',
  'src/host/workers/ingestWorker.js -> services/graph-lifecycle-service',
  'src/host/workers/ingestWorker.js -> services/lifecycle-service',
  'src/host/workers/ingestWorker.js -> services/service-token'
];
>>>>>>> origin/main
// Non-literal requires (deliberate plugin-style loading of routes and
// services by name) that exist under src today, one file per line. Shrinks
// only: convert a loader to a static map and remove its line.
const KNOWN_DYNAMIC_REQUIRES = [];
<<<<<<< HEAD

const SKIP = new Set(['node_modules', 'coverage', 'coverage-json', 'logs', 'reports']);
=======
// C3-P ratchet: the packages each adapter tool directory imports today,
// equality-pinned like KNOWN_ADAPTER_IMPORTERS. Every shared-lib spelling
// (barrel or deep) collapses to one token. A new package is one visible MR
// edit here; a removed package must be edited out too. This closes the one
// silent lane C3 leaves: bare specs are skipped there by directory rule.
const KNOWN_ADAPTER_PACKAGES = {
  'adapters/arangodb': ['arangojs', 'shared-lib'],
  'adapters/crawl': ['fs', 'os', 'path', 'readline'],
  'adapters/doc-repo': [],
  'adapters/documents': ['mammoth', 'pdf-parse', 'turndown'],
  'adapters/frontmatter': ['gray-matter'],
  'adapters/http': ['shared-lib'],
  'adapters/markdown': ['markdown-it'],
  'adapters/zip': ['adm-zip']
};

const SKIP = new Set(['node_modules', 'coverage', 'coverage-json', 'logs', 'reports']);
const SOURCE_EXT = /\.(js|cjs|mjs)$/;
// the shared-lib spec spelling, wherever it appears (the Dockerfile's shared-lib
// is a logical module, not a filesystem path)
const SHARED_LIB_RE = /(^|\/)shared(-lib|\/lib)(\/|$)/;
>>>>>>> origin/main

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
<<<<<<< HEAD
    return st.isFile() && e.name.endsWith('.js') ? [full] : [];
=======
    return st.isFile() && SOURCE_EXT.test(e.name) ? [full] : [];
>>>>>>> origin/main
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

function makeGate(root, allowlist = LEGACY_ALLOWLIST) {
  const src = path.join(root, 'src');
  const relRoot = (p) => path.relative(root, p).split(path.sep).join('/');
  const relSrc = (p) => path.relative(src, p).split(path.sep).join('/');
  const inZone = (r, z) => r === z || r.startsWith(z + '/');
  const legacy = allowlist.map((a) => a.replace(/\.js$/, ''));

  function isLegacy(p) {
    const r = relRoot(p).replace(/\.js$/, '');
    return legacy.some((a) => r === a || r.startsWith(a + '/'));
  }

  // Every rule reads the same files; one cache per gate instance.
  const scanCache = new Map();

  function scan(file) {
    if (scanCache.has(file)) return scanCache.get(file);
    const code = stripComments(fs.readFileSync(file, 'utf8'));
<<<<<<< HEAD
    const re = /require\(\s*['"]([^'"]+)['"]\s*\)/g;
=======
    // require() AND the literal import() - a dynamic import is a loading
    // shape every boundary rule must see, not only the dynamicRequires count.
    const re = /(?:require|import)\(\s*['"]([^'"]+)['"]\s*\)/g;
>>>>>>> origin/main
    const imports = [];
    let m;
    while ((m = re.exec(code))) {
      const spec = m[1];
      // shared-lib is a LOGICAL spec (jest moduleNameMapper; the Dockerfile
      // copies shared/lib there), never a filesystem path, whatever the
      // relative prefix resolves to: treat it as a library target (target
      // null), so R1 catches it in domain/ and the path rules never see it.
      // The regex deliberately matches any directory named shared/lib.
<<<<<<< HEAD
      const logical = /(^|\/)shared(-lib|\/lib)(\/|$)/.test(spec);
=======
      const logical = SHARED_LIB_RE.test(spec);
>>>>>>> origin/main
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

  // R1: domain imports no package except the pure ones listed here. Builtins
  // are allowed only when they do no I/O (agent-service's CORE_ALLOWED_STDLIB
  // is the model); fs/http/net/child_process and shared-lib are never listed.
  const PURE_LIBS = ['path', 'node:path'];
  function r1() {
    const v = [];
    for (const file of walk(path.join(src, 'domain'))) {
      for (const { spec, target } of scan(file).imports) {
        // scan() leaves a package or a shared-lib spec (any spelling) with
        // no in-tree target; domain/ may depend on neither.
        if (target !== null) continue;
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
<<<<<<< HEAD
        if (target === null) continue; // its tool libraries are the adapter's job
=======
        if (target === null) continue; // packages: pinned by C3-P instead
>>>>>>> origin/main
        const r = relSrc(target);
        if (inZone(r, 'ports') || inZone(r, 'domain')) continue;
        if (tool && inZone(r, tool)) continue;
        v.push(`${relRoot(file)} -> ${relRoot(target)}`);
      }
    }
    return v;
  }

<<<<<<< HEAD
=======
  // C3-P: the packages each adapter tool directory imports. The same lane
  // C3 skips (target null) - shared-lib collapses to one logical token.
  function adapterPackages() {
    const out = {};
    const adapters = path.join(src, 'adapters');
    for (const file of walk(adapters)) {
      const parts = path.relative(adapters, file).split(path.sep);
      // a root-level adapter file has no tool dir: it rides a synthetic key
      // so its packages are pinned too (it may reach ports/ and nothing else).
      const key = parts.length > 1 ? `adapters/${parts[0]}` : 'adapters/·root';
      const set = new Set(out[key] || []);
      for (const { spec, target } of scan(file).imports) {
        if (SHARED_LIB_RE.test(spec)) set.add('shared-lib');
        else if (target === null && !spec.startsWith('.')) set.add(spec);
      }
      out[key] = [...set].sort();
    }
    return out;
  }

>>>>>>> origin/main
  // The legacy edges a connector still needs today. c3() reports every
  // non-ports/non-own-tool edge; this set separates the legacy ones (the
  // ratchet) from the rest (real violations, always fatal).
  function adapterLegacyEdges() {
    const out = new Set();
    for (const edge of c3()) {
      // Same normalization as isLegacy: the target is extensionless — a
      // require spelled WITH .js resolves to a target carrying the
      // extension, and without this strip it matched no allowlist line
      // (the ratchet was a dead end for that spelling).
      const target = edge.split(' -> ')[1].replace(/\.js$/, '');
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
    return [...new Set(v)];
  }

  // A non-literal require (variable or template) is invisible to the rules.
  function dynamicRequires() {
    const v = [];
    for (const file of walk(src)) {
      const { code, imports } = scan(file);
      // import( is a loading shape the literal-spec scan cannot see (it
      // only reads require('...')); counting it here keeps any loader
      // under src/ loud instead of invisible to every rule.
      const calls = (code.match(/(?:require|import)\s*\(/g) || []).length;
      if (calls !== imports.length) v.push(relRoot(file));
    }
    return v;
  }

<<<<<<< HEAD
  return { c1, r1, c2, c3, c4, dynamicRequires, adapterLegacyEdges };
=======
  // S1: the services/ -> composition-barrel edges. The barrel assigns
  // module.exports at its END, so a service that loads it while the barrel
  // is still evaluating reads an undefined member. C4 covers the other
  // direction (host -> legacy); this is the reverse one. Equality-pinned by
  // the test: the ceiling shim's LAZY delegation is the only edge today.
  function serviceBarrelEdges() {
    const v = [];
    for (const file of walk(path.join(root, 'services'))) {
      for (const { spec } of scan(file).imports) {
        if (/(?:^|\/)src\/host\/composition$/.test(spec)) v.push(relRoot(file));
      }
    }
    return [...new Set(v)];
  }

  return { c1, r1, c2, c3, c4, dynamicRequires, adapterLegacyEdges, adapterPackages, serviceBarrelEdges, scan };
>>>>>>> origin/main
}

const gate = makeGate(ROOT);

// A temporary project carrying one planted violation per rule (and a legal
// import per rule that must NOT be flagged).
function fixture(files) {
<<<<<<< HEAD
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bff-gate-'));
  for (const [p, content] of Object.entries(files)) {
    const full = path.join(dir, p);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
=======
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'okf-gate-'));
  for (const [p, content] of Object.entries(files)) {
    const full = path.join(dir, p);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    // A function content receives the fixture root: a planted ABSOLUTE
    // specifier needs the path of a file inside the fixture itself.
    fs.writeFileSync(full, typeof content === 'function' ? content(dir) : content);
>>>>>>> origin/main
  }
  return dir;
}

describe('architecture: import boundaries', () => {
  test('the gate actually inspects files', () => {
    // A gate that matches nothing passes forever. The legacy tree always
<<<<<<< HEAD
    // carries files, so an empty scan means the walker broke. (The BFF's
    // final-state form also asserted walk(src) > 0.)
    expect(walk(ROOT).length).toBeGreaterThan(0);
    // src/ carries modules now — the BFF's final-state half of the
    // assertion is restored (#2902): an emptied src/ (a bad move or a
    // filter regression) is a red gate, not a silent pass.
    expect(walk(path.join(ROOT, 'src')).length).toBeGreaterThan(0);
=======
    // carries files, so an empty scan means the walker broke. src/ is
    // populated since the first slice, so its share is asserted too (the
    // BFF's final-state form), and the hexagon's two cores cannot be one
    // stray file - one walk, filtered.
    const all = walk(ROOT);
    const under = (prefix) => all.filter((f) => f.startsWith(prefix + path.sep)).length;
    expect(all.length).toBeGreaterThan(0);
    expect(under(path.join(ROOT, 'src'))).toBeGreaterThan(0);
    expect(under(path.join(ROOT, 'src', 'domain'))).toBeGreaterThan(20);
    expect(under(path.join(ROOT, 'src', 'adapters'))).toBeGreaterThan(20);
>>>>>>> origin/main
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

  test('C3: an adapter imports only ports, domain and its own tool directory', () => {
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

<<<<<<< HEAD
=======
  test('C3-P: adapter packages are exactly the pinned ones', () => {
    expect(gate.adapterPackages()).toEqual(KNOWN_ADAPTER_PACKAGES);
  });

>>>>>>> origin/main
  test('non-literal requires under src are the known ones only', () => {
    expect(gate.dynamicRequires().sort()).toEqual([...KNOWN_DYNAMIC_REQUIRES].sort());
  });

  test('R1 flags shared-lib in domain under a relative spelling', () => {
    // scan() classifies shared-lib as a logical spec (target null) whatever
    // the prefix resolves to; C1 skips it, so R1 must not.
    const dir = fixture({ 'src/domain/a.js': "require('../../shared-lib');\n" });
    try {
      const g = makeGate(dir);
      expect(g.r1()).toEqual(['src/domain/a.js -> ../../shared-lib']);
      expect(g.c1()).toEqual([]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('each rule detects a planted violation', () => {
    const dir = fixture({
      'src/domain/a.js':
        "require('../adapters/arangodb/x');\nrequire('express');\nrequire('node:fs');\nrequire('../../shared-lib');\n",
      'src/adapters/arangodb/x.js':
        "require('../../vllm/y');\nrequire('../../../config');\nrequire('../../../config.js');\n",
      'src/adapters/vllm/y.js': '',
      'src/ports/p.js': "require('../host/h');\nrequire('arangojs');\n",
      'src/host/h.js': "require('../../services/query-service');\nrequire('../../index');\nrequire('../ports/p');\n"
    });
    try {
<<<<<<< HEAD
      // The real allowlist is empty (the migration is complete), so this
      // fixture states its own to keep the legacy-classification branch
=======
      // The real allowlist carries only 'services' (the deferred leaves), so
      // this fixture states its own to keep the legacy-classification branch
>>>>>>> origin/main
      // exercised: a legacy target is a root area (config.js, index.js,
      // services/) reached from the tree.
      const g = makeGate(dir, ['config.js', 'index.js', 'services']);
      expect(g.c1().length).toBeGreaterThan(0);
      expect(g.r1().length).toBeGreaterThan(0);
      expect(g.c2().length).toBeGreaterThan(0);
      expect(g.c3().length).toBeGreaterThan(0);
      // A legacy target is classified legacy even when it is a root *.js file
      // required extensionlessly (config.js -> '../../config').
      expect(g.adapterLegacyEdges().has('src/adapters/arangodb/x.js -> config')).toBe(true);
      // ...and when it is spelled WITH the extension — the ratchet absorbs
      // both spellings or it is a dead end for the .js form (the target is
      // normalized before the legacy match, exactly like isLegacy()).
      expect(g.adapterLegacyEdges().has('src/adapters/arangodb/x.js -> config.js')).toBe(true);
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

<<<<<<< HEAD
  test('a dynamic import() loader under src is reported too', () => {
    // scan() only reads require('...') literals; an import( call is a
    // loading shape the boundary rules cannot see — it must go loud here
    // instead of passing silently (a loader that escapes every rule is the
    // worst outcome this file exists to prevent).
    const dir = fixture({
      'src/host/h.js': "async function load() { return import('./plugin'); }\n"
=======
  test('a NON-literal dynamic import() loader under src is reported', () => {
    // A literal import('./plugin') is now scanned like a require (it is a
    // real edge, judged by the boundary rules). A COMPUTED specifier is
    // invisible to every rule - it must go loud here instead of passing
    // silently (a loader that escapes every rule is the worst outcome this
    // file exists to prevent).
    const dir = fixture({
      'src/host/h.js': "async function load(name) { return import('./' + name); }\n"
>>>>>>> origin/main
    });
    try {
      const g = makeGate(dir);
      expect(g.dynamicRequires()).toEqual(['src/host/h.js']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

<<<<<<< HEAD
  test('H1: only the composition root (main.js) requires src/adapters', () => {
    // The composition root is the ONE place that builds connectors. A host
    // module that requires an adapter directly bypasses it (and, before this
    // rule, nothing over the use-case services said so).
    const host = path.join(ROOT, 'src', 'host');
    const adapters = path.join(ROOT, 'src', 'adapters');
    const compositionRoot = path.join(host, 'main.js');
    const offenders = [];
    for (const file of walk(host)) {
      if (file === compositionRoot) continue;
      const code = stripComments(fs.readFileSync(file, 'utf8'));
      const re = /require\(\s*['"]([^'"]+)['"]\s*\)/g;
      let m;
      while ((m = re.exec(code))) {
        const spec = m[1];
        if (!spec.startsWith('.')) continue;
        const target = path.resolve(path.dirname(file), spec);
        if (target === adapters || target.startsWith(adapters + path.sep)) {
          offenders.push(`${path.relative(ROOT, file)} -> ${spec}`);
        }
      }
    }
    expect(offenders).toEqual([]);
=======
  test('a LITERAL dynamic import() is an edge the boundary rules judge', () => {
    const dir = fixture({
      'src/host/h.js': "async function load() { return import('../../services/plugin'); }\n",
      'services/plugin.js': ''
    });
    try {
      const g = makeGate(dir, ['services']);
      expect(g.c4()).toEqual(['src/host/h.js -> services/plugin']);
      expect(g.dynamicRequires()).toEqual([]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('H1: only the composition roots (main.js + the D1 barrel) require src/adapters', () => {
    // The composition root is the ONE place that builds connectors. A host
    // module that requires an adapter directly bypasses it (and, before this
    // rule, nothing over the use-case services said so).
    const offendersIn = (g, root) => {
      const host = path.join(root, 'src', 'host');
      const adapters = path.join(root, 'src', 'adapters');
      // D4: composition.js is the per-service composition root — the barrel
      // composes the dissolved dedup/rename stores itself. main.js stays the
      // app-boot root. Anything else under src/host is an offender.
      const compositionRoots = [path.join(host, 'main.js'), path.join(host, 'composition.js')];
      const offenders = [];
      for (const file of walk(host)) {
        if (compositionRoots.includes(file)) continue;
        // the gate's OWN scan (cached, and it reads require() AND import()):
        // a private regex here would drift from it. Every spec with an
        // in-tree target is an edge: a relative one AND an absolute one (a
        // bare package spec has no target and is never an adapter).
        for (const { spec, target } of g.scan(file).imports) {
          if (target === null) continue;
          if (target === adapters || target.startsWith(adapters + path.sep)) {
            offenders.push(`${path.relative(root, file)} -> ${spec}`);
          }
        }
      }
      return offenders;
    };
    expect(offendersIn(gate, ROOT)).toEqual([]);
    // A gate that matches nothing passes forever: an ABSOLUTE specifier is a
    // real edge too, and must be reported like a relative one.
    const dir = fixture({
      'src/host/h.js': (d) => `require(${JSON.stringify(path.join(d, 'src', 'adapters', 'x.js'))});\n`,
      'src/adapters/x.js': ''
    });
    try {
      const absolute = path.join(dir, 'src', 'adapters', 'x.js');
      expect(offendersIn(makeGate(dir), dir)).toEqual([`src/host/h.js -> ${absolute}`]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('S1: only the ceiling shim reaches the composition barrel from services/', () => {
    expect(gate.serviceBarrelEdges()).toEqual(['services/concept-ceiling.js']);
    const dir = fixture({ 'services/other.js': "require('../src/host/composition');\n" });
    try {
      expect(makeGate(dir).serviceBarrelEdges()).toEqual(['services/other.js']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
>>>>>>> origin/main
  });
});
