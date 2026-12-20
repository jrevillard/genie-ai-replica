// Import-boundary gate for the okf-server hexagonal layout (spec:
// docs/superpowers/specs/2026-12-14-okf-server-hexagonal-design.md; the
// model and the rules are carried over from the BFF's gate, !1471).
// Ratchet: LEGACY_ALLOWLIST may only shrink. Removing an entry happens in
// the MR that migrates its area; adding one is a visible, reviewable edit.
// okf-server starts as the WHOLE legacy tree, so the allowlist seeds
// non-empty (the BFF's gate was committed with its migration complete —
// its empty lists are the FINAL state, not a template).
//
// Every load shape is read from the AST (espree, declared as a
// devDependency and also reached through eslint), never from a regex over
// raw text: static `import`/`export
// from`, dynamic `import()`, aliased `require`, parenthesized callees and
// escaped specifiers are all the same edge to the rules below. A specifier
// the parser cannot read as a literal is not guessed at: it is reported by
// dynamicRequires().
const fs = require('fs');
const os = require('os');
const path = require('path');
const espree = require('espree');

const ROOT = fs.realpathSync(path.resolve(__dirname, '..'));

// Legacy areas not yet migrated into src/. One line per area; each line is
// removed by the MR that migrates it. Empty is the final state.
const LEGACY_ALLOWLIST = [
  // The deferred-leaf dissolution (okf-vocabulary, arango-errors, slug,
  // job-registry, llm-url, vllm-model-cache, the converters, and the ~20
  // composition shims) is its own wave — #2612's consolidator scope. Every
  // other area moved under src/host in the cleanup MR.
  'services'
];

// C3 ratchet: adapter -> legacy helper edges that exist today, one per line,
// each removed by the MR that migrates the helper. The test asserts SET
// EQUALITY with what the tree actually imports, so the list can neither miss a
// new edge nor keep a stale one. Empty is the goal. (Inspired by agent-service
// test_architecture.py, whose ratchet pins a module-level importer set by
// equality; here it is the legacy targets a connector reaches.)
const KNOWN_ADAPTER_IMPORTERS = [];
// C4 ratchet: host -> out-of-src edges that exist today, one per line, each
// removed by the MR that migrates the target. Equality-pinned like C3. The
// rule reports EVERY in-tree target outside src/ (not only allowlisted legacy
// areas): a host module reaching a new root directory is a violation, not a
// silent pass.
const KNOWN_HOST_LEGACY_IMPORTS = [
  // The host move's own edges onto the unmigrated services area — the
  // ratchet shrinks as the deferred-leaf wave dissolves them.
  'src/host/http/controllers/authz-resolver-controller.js -> services/authz-resolver-service',
  'src/host/composition.js -> services/authz-resolver-service'
];
// Non-literal requires (deliberate plugin-style loading of routes and
// services by name) that exist under src today, one file per line. Shrinks
// only: convert a loader to a static map and remove its line. Also carries a
// file that loads through a shape the rules cannot follow (createRequire,
// Module._load) and a src/ entry whose real path escapes src/.
const KNOWN_DYNAMIC_REQUIRES = [];
// C3-P ratchet: the packages each adapter tool directory imports today,
// equality-pinned like KNOWN_ADAPTER_IMPORTERS. Every shared-lib spelling
// (barrel or deep) collapses to one token. A new package is one visible MR
// edit here; a removed package must be edited out too. This closes the one
// silent lane C3 leaves: bare specs are skipped there by directory rule.
const KNOWN_ADAPTER_PACKAGES = {
  'adapters/arangodb': ['arangojs', 'shared-lib'],
  'adapters/crawl': ['fs', 'os', 'path', 'readline'],
  'adapters/csv': ['shared-lib', 'xlsx'],
  'adapters/doc-repo': [],
  'adapters/documents': ['mammoth', 'pdf-parse', 'turndown'],
  'adapters/frontmatter': ['gray-matter'],
  'adapters/http': ['shared-lib'],
  'adapters/markdown': ['markdown-it'],
  'adapters/pii': ['axios', 'shared-lib'],
  'adapters/xlsx': ['xlsx'],
  'adapters/zip': ['adm-zip']
};

// Domain purity: a domain never touches the process environment, the
// database, the network, the ambient clock/random/timers, or the console.
// These are RATCHETS, equality-pinned per file and shrunk by the work that
// removes each use (the store-port work for D-DB, injected clocks for
// D-CLOCK): a new hit in a listed file, or any hit in a file not listed,
// goes red. An empty map is the final state.
const PURITY_RULES = ['D-ENV', 'D-DB', 'D-NET', 'D-CLOCK', 'D-CONSOLE'];
const DOMAIN_PURITY_RATCHET = {
  'D-ENV': {},
  'D-DB': {
    'src/domain/head-suite/service.js': 67,
    'src/domain/head-test/service.js': 6,
    'src/domain/lifecycle/service.js': 18,
    'src/domain/llm-curation/service.js': 12,
    'src/domain/producer-documents/service.js': 4,
    'src/domain/ragas/attribution.js': 2,
    'src/domain/ragas/suite.js': 59,
    'src/domain/validation/service.js': 4
  },
  'D-NET': {
    'src/domain/model-config/service.js': 1,
    'src/domain/ragas/suite.js': 1
  },
  'D-CLOCK': {
    'src/domain/access/holders.js': 1,
    'src/domain/backing-file/service.js': 1,
    'src/domain/bundle-export/service.js': 2,
    'src/domain/concept-dedup/service.js': 2,
    'src/domain/crawl-conversion/service.js': 8,
    'src/domain/edge/service.js': 1,
    'src/domain/evaluation-context/service.js': 3,
    'src/domain/frontmatter/service.js': 10,
    'src/domain/head-suite/service.js': 10,
    'src/domain/head-test/service.js': 1,
    'src/domain/import/job-registry.js': 2,
    'src/domain/import/keyed-gate.js': 3,
    'src/domain/ingest/service.js': 5,
    'src/domain/keycloak-access/service.js': 1,
    'src/domain/lifecycle/service.js': 1,
    'src/domain/model-config/adaptive-llm-call.js': 2,
    'src/domain/model-config/llm-window-service.js': 1,
    'src/domain/model-config/service.js': 11,
    'src/domain/model-config/vllm-model-cache.js': 1,
    'src/domain/pii/service.js': 28,
    'src/domain/producer-documents/service.js': 8,
    'src/domain/ragas/suite.js': 8,
    'src/domain/repository/service.js': 5,
    'src/domain/retrieval-config/service.js': 1,
    'src/domain/studio-draft/service.js': 2,
    'src/domain/topic-link/service.js': 13,
    'src/domain/validation/service.js': 1,
    'src/domain/version/service.js': 5
  },
  'D-CONSOLE': {}
};

const SKIP = new Set(['node_modules', 'coverage', 'coverage-json', 'logs', 'reports']);
const SOURCE_EXT = /\.(js|cjs|mjs)$/;

// ancestors: the realpath chain of the directories being descended, so a
// symlink loop (revisiting an ancestor) stops while a diamond (two links to
// the same directory) still walks the second branch. Entries are reported by
// their REAL path: a symlink is a spelling of a location, never a zone of its
// own, so a file linked into domain/ from adapters/ is judged as an adapter.
function walk(dir, ancestors = new Set()) {
  if (!fs.existsSync(dir)) return [];
  const real = fs.realpathSync(dir);
  if (ancestors.has(real)) return [];
  const chain = new Set(ancestors).add(real);
  return fs.readdirSync(real, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(real, e.name);
    let st;
    try {
      st = fs.statSync(full); // follows symlinks: a linked file is still a file
    } catch {
      return [];
    }
    if (st.isDirectory()) return SKIP.has(e.name) ? [] : walk(full, chain);
    return st.isFile() && SOURCE_EXT.test(e.name) ? [fs.realpathSync(full)] : [];
  });
}

// Parse one source file. .mjs is a module, .cjs a script, and a plain .js is
// tried as a script first (CommonJS, top-level return) then as a module
// (static import/export). A file that parses as neither fails the gate loudly:
// an unreadable file is exactly the silent pass this gate exists to prevent.
function parse(file, code) {
  const body = code.replace(/^#!.*/, '');
  const modes = file.endsWith('.mjs') ? ['module'] : file.endsWith('.cjs') ? ['script'] : ['script', 'module'];
  let lastError;
  for (const sourceType of modes) {
    try {
      return espree.parse(body, { ecmaVersion: 'latest', sourceType, loc: true, range: true });
    } catch (e) {
      lastError = e;
    }
  }
  throw new Error(`architecture gate cannot parse ${file}: ${lastError.message}`);
}

// Generic ESTree traversal: every node with a string `type`, children found by
// walking the object's own fields (loc/range excluded).
function walkAst(node, visit) {
  if (!node || typeof node.type !== 'string') return;
  visit(node);
  for (const [key, value] of Object.entries(node)) {
    if (key === 'loc' || key === 'range') continue;
    if (Array.isArray(value)) value.forEach((child) => walkAst(child, visit));
    else if (value && typeof value.type === 'string') walkAst(value, visit);
  }
}

// The string value of a literal specifier: a plain string literal, or a
// template literal with no interpolation (`require(`./x`)`).
function literalString(node) {
  if (!node) return null;
  if (node.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (node.type === 'TemplateLiteral' && node.expressions.length === 0) return node.quasis[0].value.cooked;
  return null;
}

// the shared-lib spec spelling, wherever it appears (the Dockerfile's shared-lib
// is a logical module, not a filesystem path). Matched on the NORMALIZED
// specifier: `shared-lib/../adapters/x` is a path to adapters/x, not a
// shared-lib import, and must not hide behind the segment.
const SHARED_LIB_RE = /(^|\/)shared(-lib|\/lib)(\/|$)/;
function isSharedLibSpec(spec) {
  return SHARED_LIB_RE.test(path.posix.normalize(spec.replace(/\\/g, '/')));
}

// Resolve a specifier to an in-tree path, or null for a package / shared-lib.
// Absolute specifiers are edges too (a host module can name an adapter by
// absolute path); path.resolve normalizes `a/../b` and the platform's
// separators away.
function resolveSpec(file, spec) {
  if (isSharedLibSpec(spec)) return null;
  if (spec.startsWith('.')) return path.resolve(path.dirname(file), spec);
  if (path.isAbsolute(spec)) return path.resolve(spec);
  return null;
}

// Domain purity counters: one increment per syntactic hit of a rule.
function countPurity(node, inc) {
  if (node.type === 'MemberExpression' && !node.computed && node.object.type === 'Identifier') {
    const obj = node.object.name;
    const prop = node.property.name;
    if (obj === 'process' && (prop === 'env' || prop === 'argv')) inc('D-ENV');
    if (obj === 'console') inc('D-CONSOLE');
    if (obj === 'Date' && prop === 'now') inc('D-CLOCK');
    if (obj === 'Math' && prop === 'random') inc('D-CLOCK');
    if (obj === 'crypto' && prop === 'randomUUID') inc('D-CLOCK');
  }
  if (node.type === 'CallExpression') {
    const callee = node.callee;
    if (callee.type === 'Identifier') {
      if (callee.name === 'getDb') inc('D-DB');
      if (callee.name === 'fetch') inc('D-NET');
      if (callee.name === 'setTimeout' || callee.name === 'setInterval' || callee.name === 'setImmediate')
        inc('D-CLOCK');
    }
    if (callee.type === 'MemberExpression' && !callee.computed) {
      const prop = callee.property.name;
      const obj = callee.object;
      // `db.query(...)` and `this.db.query(...)`: the ambient handle only.
      // `deps.db.query(...)` is a legal injected call and is NOT counted.
      // Accepted blind spots: a computed member (`db['query']`), a chained
      // call (`db.collection('x').query(...)`, whose callee object is a call),
      // an aliased timer (`const t = setTimeout`), and axios (only fetch and
      // XMLHttpRequest are the ruled network shapes) are not counted.
      if (
        (prop === 'query' || prop === 'collection') &&
        ((obj.type === 'Identifier' && obj.name === 'db') ||
          (obj.type === 'MemberExpression' &&
            obj.object.type === 'ThisExpression' &&
            !obj.computed &&
            obj.property.name === 'db'))
      ) {
        inc('D-DB');
      }
      if (
        (prop === 'setTimeout' || prop === 'setInterval' || prop === 'setImmediate') &&
        obj.type === 'Identifier' &&
        (obj.name === 'global' || obj.name === 'window' || obj.name === 'globalThis')
      ) {
        inc('D-CLOCK');
      }
    }
  }
  if (node.type === 'NewExpression' && node.callee.type === 'Identifier') {
    if (node.callee.name === 'Date') inc('D-CLOCK');
    if (node.callee.name === 'XMLHttpRequest') inc('D-NET');
  }
}

function makeGate(root, allowlist = LEGACY_ALLOWLIST) {
  const realRoot = fs.realpathSync(root);
  const src = fs.realpathSync(path.join(realRoot, 'src'));
  const relRoot = (p) => path.relative(realRoot, p).split(path.sep).join('/');
  const relSrc = (p) => path.relative(src, p).split(path.sep).join('/');
  const inZone = (r, z) => r === z || r.startsWith(z + '/');
  const legacy = allowlist.map((a) => a.replace(/\.js$/, ''));

  // Every rule reads the same files; one cache per gate instance.
  const scanCache = new Map();

  function scan(file) {
    if (scanCache.has(file)) return scanCache.get(file);
    const code = fs.readFileSync(file, 'utf8');
    const ast = parse(file, code);

    // Aliases of require: `const r = require`, `const r = module.require`,
    // `const r = require.bind(null)`, and aliases of aliases. A call through
    // any of them is the same load as a direct require().
    const requireAliases = new Set(['require']);
    const declarators = [];
    walkAst(ast, (n) => {
      if (n.type === 'VariableDeclarator' && n.init) declarators.push(n);
    });
    const isRequireRef = (n) => {
      if (n.type === 'Identifier') return requireAliases.has(n.name);
      // require.bind(null): the bound function is the same loader.
      if (n.type === 'CallExpression') {
        return (
          n.callee.type === 'MemberExpression' &&
          (n.callee.computed ? literalString(n.callee.property) : n.callee.property.name) === 'bind' &&
          isRequireRef(n.callee.object)
        );
      }
      if (n.type === 'MemberExpression') {
        const prop = n.computed ? literalString(n.property) : n.property.name;
        if (prop === 'require' && n.object.type === 'Identifier' && n.object.name === 'module') return true;
      }
      return false;
    };
    for (let changed = true; changed;) {
      changed = false;
      for (const d of declarators) {
        if (d.id.type === 'Identifier') {
          if (requireAliases.has(d.id.name)) continue;
          if (isRequireRef(d.init)) {
            requireAliases.add(d.id.name);
            changed = true;
          }
        } else if (d.id.type === 'ObjectPattern') {
          // `const { require: r } = module` mints the same loader under a new name.
          if (!(isRequireRef(d.init) || (d.init.type === 'Identifier' && d.init.name === 'module'))) continue;
          for (const p of d.id.properties) {
            if (
              p.type === 'Property' &&
              p.value.type === 'Identifier' &&
              (p.key.name || p.key.value) === 'require' &&
              !requireAliases.has(p.value.name)
            ) {
              requireAliases.add(p.value.name);
              changed = true;
            }
          }
        }
      }
    }

    const imports = [];
    const dynamic = [];
    const purity = {};
    const inc = (rule) => {
      purity[rule] = (purity[rule] || 0) + 1;
    };
    const addEdge = (spec, kind) => imports.push({ spec, kind, target: resolveSpec(file, spec) });
    const addLoad = (arg, kind) => {
      const spec = literalString(arg);
      if (spec === null) dynamic.push(`${kind} with a non-literal specifier`);
      else addEdge(spec, kind);
    };

    walkAst(ast, (n) => {
      countPurity(n, inc);
      switch (n.type) {
        case 'ImportDeclaration':
          addEdge(n.source.value, 'static-import');
          break;
        case 'ExportNamedDeclaration':
        case 'ExportAllDeclaration':
          if (n.source) addEdge(n.source.value, 'export-from');
          break;
        case 'ImportExpression':
          addLoad(n.source, 'import()');
          break;
        case 'CallExpression': {
          const c = n.callee;
          if (c.type === 'Identifier' && requireAliases.has(c.name)) addLoad(n.arguments[0], 'require()');
          else if (c.type === 'Import') addLoad(n.arguments[0], 'import()');
          else if (c.type === 'MemberExpression') {
            const prop = c.computed ? literalString(c.property) : c.property.name;
            if (prop === 'require' && isRequireRef(c)) {
              addLoad(n.arguments[0], 'module.require()');
            } else if (prop === 'call' && isRequireRef(c.object)) {
              // require.call(null, './x') - the specifier is the second argument.
              addLoad(n.arguments[1], 'require.call()');
            } else if (
              !c.computed &&
              c.property.name === '_load' &&
              ((c.object.type === 'Identifier' && c.object.name === 'Module') ||
                (c.object.type === 'MemberExpression' &&
                  c.object.object.type === 'Identifier' &&
                  c.object.object.name === 'module' &&
                  c.object.property.name === 'constructor'))
            ) {
              dynamic.push('Module._load');
            }
          }
          break;
        }
        case 'Identifier':
          // createRequire() mints a require the rules cannot follow.
          if (n.name === 'createRequire') dynamic.push('createRequire');
          break;
      }
    });

    const result = { code, ast, imports, dynamic: [...new Set(dynamic)], purity };
    scanCache.set(file, result);
    return result;
  }

  // C1: domain imports only domain and ports. Bare specs are R1's.
  function c1() {
    const v = [];
    for (const file of walk(path.join(src, 'domain'))) {
      if (!inZone(relSrc(file), 'domain')) continue; // a symlink is judged where it really lives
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
      if (!inZone(relSrc(file), 'domain')) continue;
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
      if (!inZone(relSrc(file), 'ports')) continue;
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

  // C3: an adapter imports only ports/, domain/ and its own tool directory.
  function c3() {
    const v = [];
    const adapters = path.join(src, 'adapters');
    for (const file of walk(adapters)) {
      if (!inZone(relSrc(file), 'adapters')) continue;
      const parts = path.relative(adapters, file).split(path.sep);
      // A file directly under adapters/ has no tool directory of its own:
      // only ports/ is legal for it.
      const tool = parts.length > 1 ? `adapters/${parts[0]}` : null;
      for (const { target } of scan(file).imports) {
        if (target === null) continue; // packages: pinned by C3-P instead
        const r = relSrc(target);
        if (inZone(r, 'ports') || inZone(r, 'domain')) continue;
        if (tool && inZone(r, tool)) continue;
        v.push(`${relRoot(file)} -> ${relRoot(target)}`);
      }
    }
    return v;
  }

  // C3-P: the packages each adapter tool directory imports. The same lane
  // C3 skips (target null) - shared-lib collapses to one logical token.
  function adapterPackages() {
    const out = {};
    const adapters = path.join(src, 'adapters');
    for (const file of walk(adapters)) {
      if (!inZone(relSrc(file), 'adapters')) continue;
      const parts = path.relative(adapters, file).split(path.sep);
      // a root-level adapter file has no tool dir: it rides a synthetic key
      // so its packages are pinned too (it may reach ports/ and nothing else).
      const key = parts.length > 1 ? `adapters/${parts[0]}` : 'adapters/·root';
      const set = new Set(out[key] || []);
      for (const { spec, target } of scan(file).imports) {
        if (isSharedLibSpec(spec)) set.add('shared-lib');
        else if (target === null && !spec.startsWith('.')) set.add(spec);
      }
      out[key] = [...set].sort();
    }
    return out;
  }

  // The legacy edges a connector still needs today. c3() reports every
  // non-ports/non-own-tool edge; this set separates the legacy ones (the
  // ratchet) from the rest (real violations, always fatal).
  function adapterLegacyEdges() {
    const out = new Set();
    for (const edge of c3()) {
      // The target is normalized like the allowlist entries: extensionless — a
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

  // C4: host reaches anything outside src/ only through the listed edges.
  // Every in-tree target outside src/ is reported (a new root area is a
  // violation, not a silent pass); the ratchet decides which are known.
  function c4() {
    const v = [];
    const srcPrefix = src + path.sep;
    for (const file of walk(path.join(src, 'host'))) {
      if (!inZone(relSrc(file), 'host')) continue;
      for (const { target } of scan(file).imports) {
        if (target === null) continue;
        const rel = path.relative(realRoot, target);
        if (rel.startsWith('..') || path.isAbsolute(rel)) continue; // outside the component
        if (target === src || target.startsWith(srcPrefix)) continue; // inside src/
        v.push(`${relRoot(file)} -> ${relRoot(target)}`);
      }
    }
    return [...new Set(v)].sort();
  }

  // A load shape the literal-only rules cannot see: a non-literal specifier,
  // createRequire/Module._load, or a src/ file whose real location escapes
  // src/ (a symlink smuggling a file into a zone).
  function dynamicRequires() {
    const v = [];
    for (const file of walk(src)) {
      if (relSrc(file).startsWith('..')) {
        v.push(relRoot(file));
        continue;
      }
      if (scan(file).dynamic.length) v.push(relRoot(file));
    }
    return v;
  }

  // S1: the services/ -> composition-barrel edges. The barrel assigns
  // module.exports at its END, so a service that loads it while the barrel
  // is still evaluating reads an undefined member. C4 covers the other
  // direction (host -> legacy); this is the reverse one. Equality-pinned by
  // the test: the ceiling shim's LAZY delegation is the only edge today.
  // Specifiers are compared RESOLVED: `./`, a `.js` suffix and `a/../b`
  // spellings are the same edge.
  function serviceBarrelEdges() {
    const v = [];
    const barrel = path.join(src, 'host', 'composition');
    for (const file of walk(path.join(realRoot, 'services'))) {
      for (const { target } of scan(file).imports) {
        if (target !== null && target.replace(/\.(js|cjs|mjs)$/, '') === barrel) v.push(relRoot(file));
      }
    }
    return [...new Set(v)].sort();
  }

  // PORT_MEMBERS single-homing (#2998): every port file owns its member
  // list (exports it), and every port-labeled assertPort passes the
  // imported identifier — an inline array literal is the drift this rule
  // kills. The deps mini-contracts assert a DIFFERENT object and label
  // themselves <port>-deps; they are exempt by their label.
  function portMembers() {
    const v = [];
    const portDir = path.join(src, 'ports');
    const portFiles = walk(portDir);
    const portNames = new Set();
    for (const file of portFiles) {
      const name = path
        .relative(portDir, file)
        .split(path.sep)
        .join('/')
        .replace(/\.(js|cjs|mjs)$/, '');
      portNames.add(name);
      const { ast } = scan(file);
      let declared = false;
      let empty = false;
      let exported = false;
      walkAst(ast, (n) => {
        if (n.type === 'VariableDeclarator' && n.id.type === 'Identifier' && n.id.name === 'PORT_MEMBERS') {
          // `[...]` or `Object.freeze([...])` - either spelling owns the list.
          const frozen =
            n.init &&
            n.init.type === 'CallExpression' &&
            n.init.callee.type === 'MemberExpression' &&
            n.init.callee.object.name === 'Object' &&
            n.init.callee.property.name === 'freeze' &&
            n.init.arguments[0] &&
            n.init.arguments[0].type === 'ArrayExpression';
          const list = n.init && n.init.type === 'ArrayExpression' ? n.init : frozen ? n.init.arguments[0] : null;
          if (list) {
            declared = true;
            if (list.elements.length === 0) empty = true;
          }
        }
        if (n.type === 'AssignmentExpression') {
          const left = n.left;
          const right = n.right;
          const isExportsObject =
            left.type === 'MemberExpression' &&
            left.object.type === 'Identifier' &&
            left.object.name === 'module' &&
            left.property.name === 'exports';
          if (isExportsObject) {
            if (right.type === 'Identifier' && right.name === 'PORT_MEMBERS') exported = true;
            if (right.type === 'ObjectExpression') {
              for (const p of right.properties) {
                if (
                  p.type === 'SpreadElement' &&
                  p.argument.type === 'Identifier' &&
                  p.argument.name === 'PORT_MEMBERS'
                )
                  exported = true;
                if (
                  p.type === 'Property' &&
                  !p.computed &&
                  (p.key.name === 'PORT_MEMBERS' || p.key.value === 'PORT_MEMBERS')
                )
                  exported = true;
              }
            }
          }
          const isExportsMember =
            left.type === 'MemberExpression' &&
            left.property.name === 'PORT_MEMBERS' &&
            ((left.object.type === 'Identifier' && left.object.name === 'exports') ||
              (left.object.type === 'MemberExpression' &&
                left.object.object.type === 'Identifier' &&
                left.object.object.name === 'module' &&
                left.object.property.name === 'exports'));
          if (isExportsMember) exported = true;
        }
        if (n.type === 'ExportNamedDeclaration') {
          if (
            n.declaration &&
            n.declaration.declarations &&
            n.declaration.declarations.some((d) => d.id.name === 'PORT_MEMBERS')
          )
            exported = true;
          if (n.specifiers && n.specifiers.some((s) => s.exported.name === 'PORT_MEMBERS')) exported = true;
        }
      });
      const label = 'ports/' + name + '.js';
      if (!declared || !exported) v.push(`${label} (no exported PORT_MEMBERS)`);
      else if (empty) v.push(`${label} (EMPTY PORT_MEMBERS list)`);
    }

    for (const file of walk(src)) {
      if (relSrc(file).startsWith('..')) continue;
      const { ast } = scan(file);
      const assertNames = new Set(['assertPort']);
      const portBindings = new Map(); // local identifier -> port name it was imported from
      const declarators = [];
      walkAst(ast, (n) => {
        if (n.type === 'VariableDeclarator' && n.init) declarators.push(n);
      });
      const portNameOf = (requireCall) => {
        if (
          !requireCall ||
          requireCall.type !== 'CallExpression' ||
          requireCall.callee.type !== 'Identifier' ||
          requireCall.callee.name !== 'require'
        ) {
          return null;
        }
        const spec = literalString(requireCall.arguments[0]);
        if (spec === null) return null;
        const target = resolveSpec(file, spec);
        if (target === null) return null;
        const rel = path.relative(portDir, target);
        if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
        return rel
          .split(path.sep)
          .join('/')
          .replace(/\.(js|cjs|mjs)$/, '');
      };
      for (let changed = true; changed;) {
        changed = false;
        for (const d of declarators) {
          if (d.id.type === 'Identifier') {
            const init = d.init;
            const isAssert =
              (init.type === 'Identifier' && assertNames.has(init.name)) ||
              (init.type === 'MemberExpression' && !init.computed && init.property.name === 'assertPort');
            if (isAssert && !assertNames.has(d.id.name)) {
              assertNames.add(d.id.name);
              changed = true;
            }
          }
          if (d.id.type === 'ObjectPattern') {
            for (const p of d.id.properties) {
              if (p.type !== 'Property' || !p.value || p.value.type !== 'Identifier') continue;
              const key = p.key.name || p.key.value;
              if (key === 'assertPort') assertNames.add(p.value.name);
              if (key === 'PORT_MEMBERS') {
                const port = portNameOf(d.init);
                if (port) portBindings.set(p.value.name, port);
              }
            }
          }
        }
      }
      for (const d of declarators) {
        if (
          d.id.type === 'Identifier' &&
          d.init.type === 'MemberExpression' &&
          !d.init.computed &&
          d.init.property.name === 'PORT_MEMBERS'
        ) {
          const port = portNameOf(d.init.object);
          if (port) portBindings.set(d.id.name, port);
        }
      }
      walkAst(ast, (n) => {
        if (n.type !== 'CallExpression') return;
        const c = n.callee;
        const isAssert =
          (c.type === 'Identifier' && assertNames.has(c.name)) ||
          (c.type === 'MemberExpression' && !c.computed && c.property.name === 'assertPort');
        if (!isAssert || n.arguments.length < 3) return;
        const label = literalString(n.arguments[1]);
        const arg = n.arguments[2];
        // An inline list is drift whatever the label says: a misspelled port
        // name must not switch the rule off. The ONE exemption is the deps
        // mini-contract (<port>-deps), which asserts a different object on
        // purpose.
        if (arg.type === 'ArrayExpression' && !(label && label.endsWith('-deps'))) {
          v.push(
            `${relRoot(file)} (assertPort ${label ? `'${label}'` : 'with a non-literal name'} carries an inline list)`
          );
          return;
        }
        if (!label || !portNames.has(label)) return;
        if (arg.type !== 'Identifier') {
          v.push(`${relRoot(file)} (assertPort '${label}' carries an inline list)`);
        } else if (portBindings.get(arg.name) !== label) {
          v.push(`${relRoot(file)} (assertPort '${label}' passes '${arg.name}', not that port's PORT_MEMBERS)`);
        }
      });
    }
    return [...new Set(v)].sort();
  }

  // Domain purity ratchet: per rule, per file counts, equality-pinned.
  function domainPurity() {
    const out = {};
    for (const rule of PURITY_RULES) out[rule] = {};
    for (const file of walk(path.join(src, 'domain'))) {
      if (!inZone(relSrc(file), 'domain')) continue;
      const counts = scan(file).purity;
      for (const rule of PURITY_RULES) {
        if (counts[rule]) out[rule][relRoot(file)] = counts[rule];
      }
    }
    return out;
  }

  return {
    c1,
    r1,
    c2,
    c3,
    c4,
    dynamicRequires,
    adapterLegacyEdges,
    adapterPackages,
    serviceBarrelEdges,
    portMembers,
    domainPurity,
    scan
  };
}

const gate = makeGate(ROOT);

// A temporary project carrying one planted violation per rule (and a legal
// import per rule that must NOT be flagged).
function fixture(files) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'okf-gate-')));
  for (const [p, content] of Object.entries(files)) {
    const full = path.join(dir, p);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    // A function content receives the fixture root: a planted ABSOLUTE
    // specifier needs the path of a file inside the fixture itself.
    fs.writeFileSync(full, typeof content === 'function' ? content(dir) : content);
  }
  return dir;
}

describe('architecture: import boundaries', () => {
  test('the gate actually inspects files', () => {
    // A gate that matches nothing passes forever. The legacy tree always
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

  test('C4: host reaches out-of-src only through the ratchet', () => {
    expect([...gate.c4()].sort()).toEqual([...KNOWN_HOST_LEGACY_IMPORTS].sort());
  });

  test('C3-P: adapter packages are exactly the pinned ones', () => {
    expect(gate.adapterPackages()).toEqual(KNOWN_ADAPTER_PACKAGES);
  });

  test('non-literal requires under src are the known ones only', () => {
    expect(gate.dynamicRequires().sort()).toEqual([...KNOWN_DYNAMIC_REQUIRES].sort());
  });

  test('D-*: domain purity ratchet', () => {
    expect(gate.domainPurity()).toEqual(DOMAIN_PURITY_RATCHET);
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

  test('a shared-lib segment cannot hide a real path (normalized before classification)', () => {
    // `shared-lib/../adapters/x` IS adapters/x: the segment is normalized away
    // before the logical-spec test, so C1 judges the real target.
    const dir = fixture({
      'src/domain/a.js': "require('../shared-lib/../adapters/x');\n",
      'src/adapters/x.js': ''
    });
    try {
      const g = makeGate(dir);
      expect(g.c1()).toEqual(['src/domain/a.js -> src/adapters/x']);
      expect(g.r1()).toEqual([]);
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
      // The real allowlist carries only 'services' (the deferred leaves), so
      // this fixture states its own to keep the legacy-classification branch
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

  test('C4 reports an out-of-src target outside the legacy allowlist', () => {
    // A host module reaching a new root area (scripts/) is an edge the old
    // allowlist-only rule never saw.
    const dir = fixture({
      'src/host/h.js': "require('../../scripts/tool');\nrequire('../../services/legacy');\n",
      'scripts/tool.js': '',
      'services/legacy.js': ''
    });
    try {
      const g = makeGate(dir, ['services']);
      expect(g.c4()).toEqual(['src/host/h.js -> scripts/tool', 'src/host/h.js -> services/legacy']);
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

  test('a NON-literal dynamic import() loader under src is reported', () => {
    // A literal import('./plugin') is scanned like a require (it is a real
    // edge, judged by the boundary rules). A COMPUTED specifier is invisible
    // to every rule - it must go loud here instead of passing silently (a
    // loader that escapes every rule is the worst outcome this file exists to
    // prevent).
    const dir = fixture({
      'src/host/h.js': "async function load(name) { return import('./' + name); }\n"
    });
    try {
      const g = makeGate(dir);
      expect(g.dynamicRequires()).toEqual(['src/host/h.js']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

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

  test('static ESM import and export-from are edges too', () => {
    const dir = fixture({
      'src/domain/a.js': "import x from '../adapters/x';\nexport * from '../host/h';\nimport y from 'lodash';\n",
      'src/adapters/x.js': '',
      'src/host/h.js': ''
    });
    try {
      const g = makeGate(dir);
      expect(g.c1().sort()).toEqual(['src/domain/a.js -> src/adapters/x', 'src/domain/a.js -> src/host/h']);
      expect(g.r1()).toEqual(['src/domain/a.js -> lodash']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('aliased, parenthesized and escaped require spellings are the same edge', () => {
    const dir = fixture({
      'src/host/h.js': [
        'const r = require;',
        'const s = r;',
        'const b = require.bind(null);',
        "s('../../services/one');",
        "(require)('../../services/two');",
        "require /* note */ ('../../services/three');",
        "require('../\\x70orts/p');",
        "module.require('../../services/four');",
        "module['require']('../../services/computed');",
        "require.call(null, '../../services/call');",
        "b('../../services/bind');",
        // declared before its source on purpose: only the fixpoint (not one pass) resolves it
        'const e = d;',
        'const { require: d } = module;',
        "e('../../services/chained');",
        "d('../../services/destructured');"
      ].join('\n'),
      'services/one.js': '',
      'services/two.js': '',
      'services/three.js': '',
      'services/four.js': '',
      'src/ports/p.js': ''
    });
    try {
      const g = makeGate(dir, ['services']);
      expect(g.c4().sort()).toEqual([
        'src/host/h.js -> services/bind',
        'src/host/h.js -> services/call',
        'src/host/h.js -> services/chained',
        'src/host/h.js -> services/computed',
        'src/host/h.js -> services/destructured',
        'src/host/h.js -> services/four',
        'src/host/h.js -> services/one',
        'src/host/h.js -> services/three',
        'src/host/h.js -> services/two'
      ]);
      expect(g.dynamicRequires()).toEqual([]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('createRequire and Module._load are loud, not invisible', () => {
    const dir = fixture({
      'src/host/a.js': "const { createRequire } = require('module');\nconst r = createRequire(__filename);\n",
      'src/host/b.js': "Module._load('./x');\n",
      'src/host/c.js': "module.constructor._load('./x');\n"
    });
    try {
      expect(makeGate(dir).dynamicRequires().sort()).toEqual(['src/host/a.js', 'src/host/b.js', 'src/host/c.js']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a symlinked file is judged where it really lives', () => {
    const dir = fixture({
      'src/adapters/real.js': "require('../adapters/sibling');\n",
      'src/adapters/sibling.js': ''
    });
    try {
      fs.mkdirSync(path.join(dir, 'src', 'domain'), { recursive: true });
      fs.symlinkSync(path.join(dir, 'src', 'adapters', 'real.js'), path.join(dir, 'src', 'domain', 'linked.js'));
      const g = makeGate(dir);
      // Legal for an adapter (its own tool dir), illegal for a domain file: an
      // empty C1 proves the link is judged at its real location.
      expect(g.c1()).toEqual([]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('H1: only the composition roots (main.js + the D1 barrel) require src/adapters', () => {
    // The composition root is the ONE place that builds connectors. A host
    // module that requires an adapter directly bypasses it (and, before this
    // rule, nothing over the use-case services said so).
    const offendersIn = (g, root) => {
      const real = fs.realpathSync(root);
      const host = path.join(real, 'src', 'host');
      const adapters = path.join(real, 'src', 'adapters');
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
            // Forward slashes on every platform: the message is compared to an
            // expectation, and path.relative yields backslashes on Windows.
            offenders.push(`${path.relative(real, file).split(path.sep).join('/')} -> ${spec}`);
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

  test('S1: the services/ barrel edges are exactly the wired shim set', () => {
    expect(gate.serviceBarrelEdges()).toEqual(['services/authz-resolver-service.js']);
    const dir = fixture({
      'src/host/composition.js': '',
      'services/other.js': "require('../src/host/composition');\n",
      'services/third.js': "require('../src/host/./composition.js');\n",
      'services/fourth.js': "require('../src/host/x/../composition');\n"
    });
    try {
      expect(makeGate(dir).serviceBarrelEdges()).toEqual([
        'services/fourth.js',
        'services/other.js',
        'services/third.js'
      ]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('PORT_MEMBERS: every port exports its list; no inline assertPort lists', () => {
    expect(gate.portMembers()).toEqual([]);
    // planted: a port WITHOUT the export, an EMPTY list, a commented-out list,
    // a nested port directory, and consumers passing an inline list / a
    // non-literal expression / an aliased call / an identifier from elsewhere.
    // The legal import+identifier shape must not be flagged.
    const dir = fixture({
      'src/ports/aa-store.js': 'module.exports = {};\n',
      'src/ports/cc-store.js': 'const PORT_MEMBERS = [];\nmodule.exports = { PORT_MEMBERS };\n',
      'src/ports/dd-store.js': "// const PORT_MEMBERS = ['one'];\nmodule.exports = {};\n",
      'src/ports/ff-store.js': "const PORT_MEMBERS = ['one'];\n",
      'src/ports/sub/ee-store.js': 'module.exports = {};\n',
      'src/ports/bb-store.js': 'const PORT_MEMBERS = ["one", \'two\'];\nmodule.exports = { PORT_MEMBERS };\n',
      'src/domain/aa/service.js': [
        "const { assertPort } = require('../../domain/port-check');",
        "assertPort(x, 'aa-store', ['one', 'two']);",
        "assertPort(x, 'cc-store', ['one'].concat(['two']));",
        'const ap = assertPort;',
        "ap(x, 'bb-store', ['one']);",
        "const localList = ['one'];",
        "assertPort(x, 'bb-store', localList);",
        "assertPort(x, 'typo-store', ['one']);",
        "assertPort(x, 'aa-store-deps', ['one'])"
      ].join('\n'),
      'src/domain/bb/service.js': [
        "const { assertPort } = require('../../domain/port-check');",
        "const { PORT_MEMBERS } = require('../../ports/bb-store');",
        "assertPort(y, 'bb-store', PORT_MEMBERS);"
      ].join('\n')
    });
    try {
      expect(makeGate(dir).portMembers().sort()).toEqual([
        'ports/aa-store.js (no exported PORT_MEMBERS)',
        'ports/cc-store.js (EMPTY PORT_MEMBERS list)',
        'ports/dd-store.js (no exported PORT_MEMBERS)',
        'ports/ff-store.js (no exported PORT_MEMBERS)',
        'ports/sub/ee-store.js (no exported PORT_MEMBERS)',
        "src/domain/aa/service.js (assertPort 'aa-store' carries an inline list)",
        "src/domain/aa/service.js (assertPort 'bb-store' carries an inline list)",
        "src/domain/aa/service.js (assertPort 'bb-store' passes 'localList', not that port's PORT_MEMBERS)",
        "src/domain/aa/service.js (assertPort 'cc-store' carries an inline list)",
        "src/domain/aa/service.js (assertPort 'typo-store' carries an inline list)"
      ]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('D-* rules detect planted violations and leave legal shapes alone', () => {
    const dir = fixture({
      'src/domain/a.js': [
        'const mode = process.env.MODE;',
        'const db = getDb();',
        'db.query("SELECT 1");',
        'db.collection("x");',
        'const t = Date.now();',
        'const d = new Date();',
        'const r = Math.random();',
        'const u = crypto.randomUUID();',
        'setTimeout(() => {}, 1);',
        'setInterval(() => {}, 1);',
        'setImmediate(() => {});',
        'fetch("http://x");',
        'const req = new XMLHttpRequest();',
        'this.db.query("x");',
        'this.db.collection("y");',
        'global.setTimeout(() => {}, 1);',
        'window.setInterval(() => {}, 1);',
        'globalThis.setImmediate(() => {});',
        'console.log("x");'
      ].join('\n'),
      'src/domain/b.js': [
        '// deps are injected: the domain reads no ambient source',
        'function use(deps) { return deps.env.MODE + deps.clock.now() + deps.db.find() + deps.db.query("z"); }'
      ].join('\n')
    });
    try {
      expect(makeGate(dir).domainPurity()).toEqual({
        'D-ENV': { 'src/domain/a.js': 1 },
        'D-DB': { 'src/domain/a.js': 5 },
        'D-NET': { 'src/domain/a.js': 2 },
        'D-CLOCK': { 'src/domain/a.js': 10 },
        'D-CONSOLE': { 'src/domain/a.js': 1 }
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
