// Import-boundary and domain-purity gate for the okf-server hexagonal layout
// (spec: docs/superpowers/specs/2026-12-14-okf-server-hexagonal-design.md; the
// model and the rules are carried over from the BFF's gate, !1471).
// Ratchet: LEGACY_ALLOWLIST may only shrink. Removing an entry happens in
// the MR that migrates its area; adding one is a visible, reviewable edit.
// okf-server starts as the WHOLE legacy tree, so the allowlist seeds
// non-empty (the BFF's gate was committed with its migration complete —
// its empty lists are the FINAL state, not a template).
//
// The scan is AST-based (acorn): string escapes, ESM static imports,
// re-exports, literal import() and parenthesized/aliased requires are read as
// the runtime reads them. An unparsable file under src/ FAILS the gate loudly
// rather than being skipped. Dynamic loaders (aliased require / module.require
// / destructured or ESM-imported createRequire, Module._load, eval, Function,
// process.getBuiltinModule, computed import()) are reported by
// dynamicRequires(), pinned to KNOWN_DYNAMIC_REQUIRES. Local-variable
// aliasing of purity globals (`const f = fetch; f()`) is out of this static
// gate's scope.
const fs = require('fs');
const os = require('os');
const path = require('path');
const acorn = require('acorn');

const ROOT = path.resolve(__dirname, '..');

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
// removed by the MR that migrates the target. Equality-pinned like C3. Host
// may reach src/{host,domain,ports,adapters} and shared-lib; anything else is
// listed here or fatal.
const KNOWN_HOST_LEGACY_IMPORTS = [
  // The host move's own edges onto the unmigrated services area — the
  // ratchet shrinks as the deferred-leaf wave dissolves them.
  'src/host/http/controllers/authz-resolver-controller.js -> services/authz-resolver-service',
  'src/host/composition.js -> services/authz-resolver-service',
  // The ingest worker's edges onto the interim service shims (the merged
  // tree keeps the shims as the wiring layer the worker's suite mocks —
  // #2711 carry-over). They shrink when the worker composes from the
  // barrel like the rest of the host.
  'src/host/workers/ingestWorker.js -> services/arango-errors',
  'src/host/workers/ingestWorker.js -> services/audit-service',
  'src/host/workers/ingestWorker.js -> services/concept-meta-service',
  'src/host/workers/ingestWorker.js -> services/graph-lifecycle-service',
  'src/host/workers/ingestWorker.js -> services/lifecycle-service',
  'src/host/workers/ingestWorker.js -> services/safe-frontmatter',
  'src/host/workers/ingestWorker.js -> services/service-token'
];
// Non-literal loads (variable/template specifiers, aliased require,
// createRequire, Module._load, computed import()) that exist under src today,
// one file per line. Shrinks only: convert a loader to a static map and
// remove its line. A dynamic loader is invisible to every boundary rule, so
// it must be listed (or removed) instead of passing silently.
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

// Domain purity ratchets (D-* rules). Per-file, sorted unique kinds; set
// EQUALITY is asserted, so each list only shrinks as the debt is paid
// (#3009 / #3010 move DB access behind ports and wire the clock/net seams).
const KNOWN_DOMAIN_ENV = {};
// The forward-port carries the PRD bodies' raw-DB edges (the ragas suite's
// direct collection writes and validation's listEligibleIds read) as pinned
// debt: the PRD gate acknowledged the same edges; re-homing them onto the
// stores is dissolution work, not forward-port scope.
const KNOWN_DOMAIN_DB_ACCESS = {
  'src/domain/head-suite/service.js': ['getDb'],
  // ragas/suite.js: the rescore-refusal lease clear moved onto getDb in the
  // #3072 review (the only raw db.collection use is gone) — the debt shrank.
  'src/domain/ragas/suite.js': ['getDb'],
  'src/domain/validation/service.js': ['db.query', 'getDb']
};
const KNOWN_DOMAIN_NET = {};
const KNOWN_DOMAIN_CLOCK = {
  'src/domain/backing-file/service.js': ['new Date()'],
  'src/domain/concept-dedup/service.js': ['new Date()'],
  'src/domain/crawl-conversion/service.js': ['Date.now', 'new Date()'],
  'src/domain/evaluation-context/service.js': ['new Date()'],
  'src/domain/frontmatter/service.js': ['Date.now', 'new Date()'],
  'src/domain/import/keyed-gate.js': ['Date.now'],
  'src/domain/ingest/service.js': ['Date.now', 'new Date()'],
  'src/domain/lifecycle/service.js': ['Date.now'],
  'src/domain/model-config/adaptive-llm-call.js': ['Date.now'],
  'src/domain/model-config/service.js': ['Date.now', 'new Date()'],
  'src/domain/pii/service.js': ['Date.now', 'new Date()'],
  'src/domain/producer-documents/service.js': ['Date.now', 'new Date()'],
  'src/domain/repository/service.js': ['new Date()'],
  'src/domain/retrieval-config/service.js': ['Date.now'],
  'src/domain/topic-link/service.js': ['Date.now', 'new Date()'],
  'src/domain/validation/service.js': ['new Date()']
};
const KNOWN_DOMAIN_RANDOM = {
  'src/domain/frontmatter/service.js': ['Math.random'],
  'src/domain/head-suite/service.js': ['randomUUID'],
  'src/domain/model-config/service.js': ['randomUUID'],
  'src/domain/pii/service.js': ['randomUUID'],
  'src/domain/ragas/suite.js': ['randomUUID']
};
const KNOWN_DOMAIN_TIMERS = {
  'src/domain/concept-dedup/service.js': ['setImmediate'],
  'src/domain/crawl-conversion/service.js': ['setInterval', 'setTimeout'],
  'src/domain/frontmatter/service.js': ['setTimeout'],
  'src/domain/head-test/service.js': ['setTimeout'],
  'src/domain/import/keyed-gate.js': ['setTimeout'],
  'src/domain/model-config/llm-window-service.js': ['setInterval'],
  'src/domain/model-config/service.js': ['setTimeout'],
  'src/domain/model-config/vllm-model-cache.js': ['setTimeout'],
  'src/domain/pii/service.js': ['setTimeout'],
  'src/domain/ragas/suite.js': ['setTimeout'],
  'src/domain/repository/service.js': ['setTimeout'],
  'src/domain/topic-link/service.js': ['setInterval'],
  'src/domain/validation/service.js': ['setImmediate']
};
const KNOWN_DOMAIN_CONSOLE = {};

const SKIP = new Set(['node_modules', 'coverage', 'coverage-json', 'logs', 'reports']);
const SOURCE_EXT = /\.(js|cjs|mjs)$/;
const R_BENIGN_PROPS = new Set(['main', 'cache', 'resolve', 'extensions']);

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
    return st.isFile() && SOURCE_EXT.test(e.name) ? [full] : [];
  });
}

// Symlinked entries under the audited trees: Node resolves a require inside a
// linked file against its REAL path, so a link can smuggle an out-of-zone
// edge past every lexical rule. The gate forbids them outright.
function findSymlinks(dir) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP.has(e.name)) continue;
    const full = path.join(dir, e.name);
    if (e.isSymbolicLink()) out.push(full);
    else if (e.isDirectory()) out.push(...findSymlinks(full));
  }
  return out;
}

// Pre-order AST walk: fn(node, parent, key). Arrays pass through their parent.
function eachNode(node, fn, parent = null, key = null) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) eachNode(item, fn, parent, key);
    return;
  }
  if (typeof node.type !== 'string') return;
  fn(node, parent, key);
  for (const k of Object.keys(node)) {
    if (k === 'type' || k === 'start' || k === 'end' || k === 'loc' || k === 'range') continue;
    eachNode(node[k], fn, node, k);
  }
}

// Is this Identifier a value reference (not a property name, label, or
// binding name)? Used to tell a real `require` use from the property spelling.
function isReferenceIdentifier(parent, key) {
  if (!parent) return false;
  switch (parent.type) {
    case 'MemberExpression':
      return key !== 'property' || parent.computed;
    case 'Property':
      return key !== 'key' || parent.computed || parent.shorthand;
    case 'MethodDefinition':
    case 'PropertyDefinition':
      return key !== 'key' || parent.computed;
    case 'LabeledStatement':
    case 'BreakStatement':
    case 'ContinueStatement':
      return key !== 'label';
    case 'ImportSpecifier':
    case 'ImportDefaultSpecifier':
    case 'ImportNamespaceSpecifier':
    case 'ExportSpecifier':
      return false;
    case 'VariableDeclarator':
      return key !== 'id';
    case 'FunctionDeclaration':
    case 'FunctionExpression':
    case 'ClassDeclaration':
    case 'ClassExpression':
      return key !== 'id';
    case 'CatchClause':
      return key !== 'param';
    default:
      return true;
  }
}

function memberName(node) {
  if (!node.computed && node.property.type === 'Identifier') return node.property.name;
  if (node.computed && node.property.type === 'Literal') return node.property.value;
  return null;
}

function makeGate(root, allowlist = LEGACY_ALLOWLIST) {
  const src = path.join(root, 'src');
  const portDir = path.join(src, 'ports');
  const sharedLibBase = path.join(root, 'shared-lib');
  const relRoot = (p) => path.relative(root, p).split(path.sep).join('/');
  const relSrc = (p) => path.relative(src, p).split(path.sep).join('/');
  const inZone = (r, z) => r === z || r.startsWith(z + '/');
  const stripJs = (p) => p.replace(/\.js$/, '');
  const stripExt = (p) => p.replace(SOURCE_EXT, '');
  const legacy = allowlist.map((a) => a.replace(/\.js$/, ''));

  function underSharedLib(p) {
    return p === sharedLibBase || p.startsWith(sharedLibBase + path.sep);
  }

  // shared-lib is a LOGICAL module (jest's moduleNameMapper and the
  // Dockerfile's `COPY shared/lib ./shared-lib` both collapse every spelling
  // to it), classified by the RESOLVED path, never by a lexical substring: a
  // spec like `../../shared-lib/../adapters/x` resolves to src/adapters/x and
  // is the in-tree edge it really is.
  function isLogicalSharedLib(dir, spec) {
    if (spec === 'shared-lib') return true;
    if (spec.startsWith('shared-lib/')) {
      // a traversal inside a bare spec is not the logical module.
      return !spec.split('/').includes('..');
    }
    if (spec.startsWith('.')) return underSharedLib(path.resolve(dir, spec));
    if (path.isAbsolute(spec)) return underSharedLib(path.normalize(spec));
    return false;
  }

  function parseFile(file, raw) {
    const tries = file.endsWith('.mjs') ? ['module'] : file.endsWith('.cjs') ? ['script'] : ['script', 'module'];
    let firstErr;
    for (const sourceType of tries) {
      try {
        return acorn.parse(raw, {
          ecmaVersion: 'latest',
          sourceType,
          allowReturnOutsideFunction: true,
          allowAwaitOutsideFunction: true,
          allowHashBang: true
        });
      } catch (err) {
        if (!firstErr) firstErr = err;
      }
    }
    throw new Error(`architecture gate: cannot parse ${relRoot(file)}: ${firstErr.message}`);
  }

  // Every rule reads the same files; one cache per gate instance.
  const scanCache = new Map();

  const MODULE_SPECS = new Set(['module', 'node:module']);
  const MODULE_LOADER_PROPS = new Set(['createRequire', '_load', 'require']);
  const GLOBAL_OBJS = new Set(['globalThis', 'global', 'window']);

  function scan(file) {
    if (scanCache.has(file)) return scanCache.get(file);
    const code = fs.readFileSync(file, 'utf8');
    const ast = parseFile(file, code);
    const dir = path.dirname(file);
    const imports = [];
    const dynamic = new Set();

    function addEdge(spec) {
      if (spec.startsWith('shared-lib/') && spec.split('/').includes('..')) {
        // A traversal inside a bare specifier is neither the logical module
        // nor a real package: make it loud instead of skipping it.
        dynamic.add('bare spec traversal');
        return;
      }
      const sharedLib = isLogicalSharedLib(dir, spec);
      let target = null;
      if (!sharedLib) {
        if (spec.startsWith('.')) target = path.resolve(dir, spec);
        else if (path.isAbsolute(spec)) target = path.normalize(spec);
      }
      imports.push({ spec, target, sharedLib });
    }

    function requireCallee(node) {
      if (node.type === 'Identifier' && node.name === 'require') return node;
      if (node.type === 'MemberExpression') {
        const objMod = node.object.type === 'Identifier' && node.object.name === 'module';
        const prop = memberName(node);
        if (objMod && prop === 'require') return node.object;
      }
      return null;
    }

    const isModuleSpec = (v) => typeof v === 'string' && MODULE_SPECS.has(v);
    const callArgSpec = (node) => {
      if (!node || node.type !== 'CallExpression' || !requireCallee(node.callee)) return null;
      const a = node.arguments[0];
      return a && a.type === 'Literal' && typeof a.value === 'string' ? a.value : null;
    };
    const isModuleCall = (node) => isModuleSpec(callArgSpec(node));

    // Alias sets: a loader reachable through any local binding is still a
    // loader. Fixed point over simple identifier/member aliases (static scan;
    // dynamic scope tricks are out of scope).
    const loaderAliases = new Set(['createRequire', 'eval', 'Function']);
    const moduleAliases = new Set(); // locals bound to require('module') / namespace import
    const processAliases = new Set(['process']);
    const globalAliases = new Set(GLOBAL_OBJS);

    const isModuleLike = (node) => {
      if (!node) return false;
      if (node.type === 'Identifier') return node.name === 'module' || moduleAliases.has(node.name);
      if (isModuleCall(node)) return true;
      if (node.type === 'MemberExpression') {
        const prop = memberName(node);
        if (prop === 'constructor' && isModuleLike(node.object)) return true;
      }
      return false;
    };
    const isGlobalLike = (node) => !!node && node.type === 'Identifier' && globalAliases.has(node.name);
    const isProcessLike = (node) => !!node && node.type === 'Identifier' && processAliases.has(node.name);
    const loaderKind = (name) =>
      name === 'createRequire'
        ? 'createRequire'
        : name === '_load'
          ? 'Module._load'
          : name === 'require'
            ? 'aliased require'
            : name === 'eval' || name === 'Function'
              ? name
              : 'loader alias';

    // Pass 1: module/process/global value bindings.
    eachNode(ast, (node) => {
      if (node.type === 'VariableDeclarator' && node.id.type === 'Identifier' && node.init) {
        if (isModuleCall(node.init)) moduleAliases.add(node.id.name);
        if (node.init.type === 'Identifier' && node.init.name === 'process') processAliases.add(node.id.name);
        if (node.init.type === 'Identifier' && globalAliases.has(node.init.name)) globalAliases.add(node.id.name);
      }
      if (node.type === 'ImportDeclaration' && node.source && node.source.type === 'Literal') {
        if (isModuleSpec(node.source.value)) {
          for (const sp of node.specifiers) {
            if (sp.type === 'ImportNamespaceSpecifier' || sp.type === 'ImportDefaultSpecifier') {
              moduleAliases.add(sp.local.name);
            }
          }
        }
      }
    });

    // Pass 2: loader alias names (fixpoint over aliasing).
    let grew = true;
    while (grew) {
      grew = false;
      const addAlias = (name) => {
        if (name && !loaderAliases.has(name)) {
          loaderAliases.add(name);
          grew = true;
        }
      };
      eachNode(ast, (node) => {
        if (node.type === 'VariableDeclarator' && node.init) {
          const init = node.init;
          if (node.id.type === 'Identifier') {
            const name = node.id.name;
            if (init.type === 'Identifier' && loaderAliases.has(init.name)) addAlias(name);
            if (init.type === 'MemberExpression') {
              const prop = memberName(init);
              if (isModuleLike(init.object) && MODULE_LOADER_PROPS.has(prop)) addAlias(name);
              if (isProcessLike(init.object) && prop === 'getBuiltinModule') addAlias(name);
              if (isGlobalLike(init.object) && (prop === 'eval' || prop === 'Function')) addAlias(name);
            }
            if (
              init.type === 'CallExpression' &&
              init.callee.type === 'MemberExpression' &&
              isModuleLike(init.callee.object) &&
              memberName(init.callee) === 'createRequire'
            ) {
              addAlias(name);
            }
          } else if (node.id.type === 'ObjectPattern') {
            const isProcessDestructure = init.type === 'Identifier' && processAliases.has(init.name);
            if (isModuleLike(init) || isProcessDestructure) {
              for (const p of node.id.properties) {
                if (p.type !== 'Property') continue;
                const keyName = !p.computed
                  ? p.key.type === 'Identifier'
                    ? p.key.name
                    : null
                  : p.key.type === 'Literal'
                    ? String(p.key.value)
                    : null;
                const wanted = isProcessDestructure ? keyName === 'getBuiltinModule' : MODULE_LOADER_PROPS.has(keyName);
                if (!wanted) continue;
                const local = p.value.type === 'AssignmentPattern' ? p.value.left : p.value;
                if (local.type === 'Identifier') addAlias(local.name);
              }
            }
          }
        }
        if (node.type === 'ImportDeclaration' && node.source && node.source.type === 'Literal') {
          if (isModuleSpec(node.source.value)) {
            for (const sp of node.specifiers) {
              if (sp.type !== 'ImportSpecifier') continue;
              const imported = sp.imported && sp.imported.type === 'Identifier' ? sp.imported.name : null;
              if (MODULE_LOADER_PROPS.has(imported)) addAlias(sp.local.name);
            }
          }
        }
      });
    }

    // Pass 3: edges and dynamic-load markers.
    const consumed = new WeakSet();
    eachNode(ast, (node, parent, key) => {
      switch (node.type) {
        case 'CallExpression': {
          const callee = requireCallee(node.callee);
          if (callee) {
            consumed.add(callee);
            const arg = node.arguments[0];
            if (arg && arg.type === 'Literal' && typeof arg.value === 'string') addEdge(arg.value);
            else dynamic.add('non-literal require');
            return;
          }
          if (node.callee.type === 'Identifier') {
            if (loaderAliases.has(node.callee.name)) dynamic.add(loaderKind(node.callee.name));
            break;
          }
          if (node.callee.type === 'MemberExpression') {
            const prop = memberName(node.callee);
            const obj = node.callee.object;
            if (isModuleLike(obj) && MODULE_LOADER_PROPS.has(prop)) {
              dynamic.add(prop === 'require' ? 'aliased require' : loaderKind(prop));
              return;
            }
            if (isProcessLike(obj) && prop === 'getBuiltinModule') {
              dynamic.add('process.getBuiltinModule');
              return;
            }
            if (isGlobalLike(obj) && (prop === 'eval' || prop === 'Function')) {
              dynamic.add(prop);
              return;
            }
          }
          break;
        }
        case 'NewExpression': {
          if (node.callee.type === 'Identifier' && loaderAliases.has(node.callee.name)) {
            dynamic.add(loaderKind(node.callee.name));
          }
          if (node.callee.type === 'MemberExpression' && isGlobalLike(node.callee.object)) {
            const prop = memberName(node.callee);
            if (prop === 'Function' || prop === 'eval') dynamic.add(prop);
          }
          break;
        }
        case 'ImportExpression': {
          if (node.source.type === 'Literal' && typeof node.source.value === 'string') addEdge(node.source.value);
          else dynamic.add('non-literal import()');
          break;
        }
        case 'ImportDeclaration': {
          if (node.source.type === 'Literal' && typeof node.source.value === 'string') addEdge(node.source.value);
          break;
        }
        case 'ExportNamedDeclaration':
        case 'ExportAllDeclaration': {
          if (node.source && node.source.type === 'Literal' && typeof node.source.value === 'string') {
            addEdge(node.source.value);
          }
          break;
        }
        case 'MemberExpression': {
          const prop = memberName(node);
          const obj = node.object;
          const directCall = parent && parent.type === 'CallExpression' && key === 'callee';
          if (isModuleLike(obj) && MODULE_LOADER_PROPS.has(prop) && !(directCall && prop === 'require')) {
            dynamic.add(prop === 'require' ? 'aliased require' : loaderKind(prop));
          }
          if (isProcessLike(obj) && prop === 'getBuiltinModule' && !directCall) dynamic.add('process.getBuiltinModule');
          if (isGlobalLike(obj) && (prop === 'eval' || prop === 'Function') && !directCall) dynamic.add(prop);
          break;
        }
        case 'Identifier': {
          if (!isReferenceIdentifier(parent, key)) break;
          if (node.name === 'require' && !consumed.has(node)) {
            // require.main / require.cache / require.resolve / require.extensions
            // are metadata reads, not a way to load a specifier.
            const benign =
              parent &&
              parent.type === 'MemberExpression' &&
              key === 'object' &&
              R_BENIGN_PROPS.has(memberName(parent));
            const typeofGuard = parent && parent.type === 'UnaryExpression' && parent.operator === 'typeof';
            if (!benign && !typeofGuard) dynamic.add('aliased require');
          }
          if (loaderAliases.has(node.name)) {
            const typeofGuard = parent && parent.type === 'UnaryExpression' && parent.operator === 'typeof';
            if (!typeofGuard) dynamic.add(loaderKind(node.name));
          }
          break;
        }
        default:
          break;
      }
    });

    const result = { ast, imports, dynamic: [...dynamic] };
    scanCache.set(file, result);
    return result;
  }

  // C1: domain imports only domain and ports. Bare specs are R1's.
  function c1() {
    const v = [];
    for (const file of walk(path.join(src, 'domain'))) {
      for (const { target } of scan(file).imports) {
        if (target === null) continue;
        const r = relSrc(target);
        if (inZone(r, 'domain') || inZone(r, 'ports')) continue;
        v.push(`${relRoot(file)} -> ${relRoot(target)}`);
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
    for (const file of walk(portDir)) {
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
      const parts = path.relative(adapters, file).split(path.sep);
      // a root-level adapter file has no tool dir: it rides a synthetic key
      // so its packages are pinned too (it may reach ports/ and nothing else).
      const key = parts.length > 1 ? `adapters/${parts[0]}` : 'adapters/·root';
      const set = new Set(out[key] || []);
      for (const { spec, target, sharedLib } of scan(file).imports) {
        if (sharedLib) set.add('shared-lib');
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
      // Same normalization as the legacy match: the target is extensionless — a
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

  // C4: host reaches only src/{host,domain,ports,adapters} and shared-lib.
  // Everything else (legacy area or any root/lib/scripts path) is reported;
  // the test pins the list to KNOWN_HOST_LEGACY_IMPORTS so it only shrinks.
  function c4() {
    const v = [];
    for (const file of walk(path.join(src, 'host'))) {
      for (const { target } of scan(file).imports) {
        if (target === null) continue;
        const r = relSrc(target);
        if (inZone(r, 'host') || inZone(r, 'domain') || inZone(r, 'ports') || inZone(r, 'adapters')) continue;
        v.push(`${relRoot(file)} -> ${relRoot(target)}`);
      }
    }
    return [...new Set(v)].sort();
  }

  // A non-literal load (variable, template, alias, createRequire, _load,
  // computed import()) is invisible to the rules.
  function dynamicRequires() {
    const v = [];
    for (const file of walk(src)) {
      if (scan(file).dynamic.length) v.push(relRoot(file));
    }
    return v.sort();
  }

  // S1: the services/ -> composition-barrel edges. The barrel assigns
  // module.exports at its END, so a service that loads it while the barrel
  // is still evaluating reads an undefined member. C4 covers the other
  // direction (host -> legacy); this is the reverse one. Equality-pinned by
  // the test: the authz-resolver shim (main's composition-mediated deps —
  // the resolver consumes retrieval-config/scope-authz/acl-gate through the
  // barrel so a suite's factory mocks bind) and the ceiling shim's LAZY
  // delegation, whose members read the barrel lazily — never during the
  // barrel's own evaluation.
  function serviceBarrelEdges() {
    const composition = path.join(src, 'host', 'composition');
    const v = [];
    for (const file of walk(path.join(root, 'services'))) {
      for (const { target } of scan(file).imports) {
        if (target !== null && stripJs(target) === composition) v.push(relRoot(file));
      }
    }
    return [...new Set(v)].sort();
  }

  // Static bindings of one file: which locals alias assertPort / which
  // locals carry a require-bound property / which names are declared.
  function bindingsOf(file, ast) {
    const assertAliases = new Set();
    const aliasPairs = [];
    const memberBindings = new Map(); // local -> { spec, property }
    const declared = new Set();
    const portCheck = path.join(src, 'domain', 'port-check');

    const requireSpecOf = (node) => {
      if (!node) return null;
      if (node.type === 'CallExpression' && requireCalleeOf(node.callee)) {
        const arg = node.arguments[0];
        return arg && arg.type === 'Literal' && typeof arg.value === 'string' ? arg.value : null;
      }
      return null;
    };
    const requireCalleeOf = (callee) => {
      if (callee.type === 'Identifier' && callee.name === 'require') return true;
      if (callee.type === 'MemberExpression') {
        return (
          callee.object.type === 'Identifier' && callee.object.name === 'module' && memberName(callee) === 'require'
        );
      }
      return false;
    };
    const resolveFrom = (spec) => {
      if (spec === null || isLogicalSharedLib(path.dirname(file), spec)) return null;
      if (spec.startsWith('.')) return path.resolve(path.dirname(file), spec);
      if (path.isAbsolute(spec)) return path.normalize(spec);
      return null;
    };
    const addDeclaredPattern = (pattern) => {
      if (!pattern) return;
      if (pattern.type === 'Identifier') declared.add(pattern.name);
      else if (pattern.type === 'ObjectPattern') {
        for (const p of pattern.properties) {
          if (p.type === 'RestElement') addDeclaredPattern(p.argument);
          else addDeclaredPattern(p.value);
        }
      } else if (pattern.type === 'ArrayPattern') {
        for (const el of pattern.elements) addDeclaredPattern(el);
      } else if (pattern.type === 'AssignmentPattern') addDeclaredPattern(pattern.left);
    };

    eachNode(ast, (node) => {
      if (node.type === 'VariableDeclarator') {
        addDeclaredPattern(node.id);
        if (!node.init) return;
        const spec = requireSpecOf(node.init);
        if (node.id.type === 'Identifier') {
          if (spec !== null) {
            // const m = require('x')
            memberBindings.set(node.id.name, { spec, property: null });
          } else if (node.init.type === 'MemberExpression') {
            const objSpec = requireSpecOf(node.init.object);
            const prop = memberName(node.init);
            if (objSpec !== null && prop !== null) memberBindings.set(node.id.name, { spec: objSpec, property: prop });
          } else if (node.init.type === 'Identifier') {
            aliasPairs.push([node.id.name, node.init.name]);
          }
        } else if (node.id.type === 'ObjectPattern' && spec !== null) {
          for (const p of node.id.properties) {
            if (p.type !== 'Property') continue;
            const keyName = !p.computed && p.key.type === 'Identifier' ? p.key.name : null;
            const local = p.value.type === 'AssignmentPattern' ? p.value.left : p.value;
            if (keyName && local.type === 'Identifier') memberBindings.set(local.name, { spec, property: keyName });
          }
        }
      } else if (node.type === 'ImportDeclaration' && node.source && node.source.type === 'Literal') {
        const spec = node.source.value;
        for (const sp of node.specifiers) {
          declared.add(sp.local.name);
          if (sp.type === 'ImportSpecifier') {
            const imported = sp.imported && sp.imported.type === 'Identifier' ? sp.imported.name : null;
            if (imported) memberBindings.set(sp.local.name, { spec, property: imported });
          }
        }
      } else if (
        (node.type === 'FunctionDeclaration' || node.type === 'ClassDeclaration') &&
        node.id &&
        node.id.type === 'Identifier'
      ) {
        declared.add(node.id.name);
      }
    });

    for (const [local, { spec, property }] of memberBindings) {
      const resolved = resolveFrom(spec);
      if (property === 'assertPort' && resolved && stripJs(resolved) === portCheck) assertAliases.add(local);
    }
    let grew = true;
    while (grew) {
      grew = false;
      for (const [local, target] of aliasPairs) {
        if (!assertAliases.has(local) && assertAliases.has(target)) {
          assertAliases.add(local);
          grew = true;
        }
      }
    }
    return { assertAliases, memberBindings, declared, resolveFrom };
  }

  // PORT_MEMBERS single-homing (#2998): every port file owns its member
  // list (declares and exports it), and every assertPort call passes an
  // identifier — the imported PORT_MEMBERS of that exact port for a port
  // label, a declared/imported identifier for any other label (the
  // repository-store-deps mini-contract). An inline array literal is the
  // drift this rule kills, whatever the label.
  function portMembers() {
    const v = [];
    const portNames = new Set();
    const isExportsObject = (obj) =>
      (obj.type === 'Identifier' && obj.name === 'exports') ||
      (obj.type === 'MemberExpression' &&
        obj.object.type === 'Identifier' &&
        obj.object.name === 'module' &&
        memberName(obj) === 'exports');
    const isExportsExpr = (node) =>
      isExportsObject(node) ||
      (node.type === 'MemberExpression' && isExportsObject(node.object) && memberName(node) === 'exports');
    const keyNameOf = (p) => {
      if (p.type !== 'Property') return null;
      if (!p.computed && p.key.type === 'Identifier') return p.key.name;
      if (p.key.type === 'Literal') return String(p.key.value);
      return null;
    };
    for (const file of walk(portDir)) {
      const key = path.relative(portDir, file).split(path.sep).join('/');
      portNames.add(stripExt(key));
      let declared = false;
      let nonEmpty = false;
      let exported = false;
      const noteArrayValue = (expr) => {
        if (expr && expr.type === 'ArrayExpression') {
          declared = true;
          if (expr.elements.length > 0) nonEmpty = true;
        }
      };
      const noteExportedValue = (p) => {
        if (p.shorthand || (p.value && p.value.type === 'Identifier' && p.value.name === 'PORT_MEMBERS')) return true;
        if (p.value && p.value.type === 'ArrayExpression') {
          noteArrayValue(p.value);
          return true;
        }
        return false;
      };
      eachNode(scan(file).ast, (node) => {
        if (node.type === 'VariableDeclarator' && node.id.type === 'Identifier' && node.id.name === 'PORT_MEMBERS') {
          noteArrayValue(node.init);
        }
        if (node.type === 'ExportNamedDeclaration') {
          const decl = node.declaration;
          if (decl && decl.type === 'VariableDeclaration') {
            for (const d of decl.declarations) {
              if (d.id.type === 'Identifier' && d.id.name === 'PORT_MEMBERS') {
                const before = declared;
                noteArrayValue(d.init);
                if (declared || before) exported = true;
              }
            }
          }
          for (const sp of node.specifiers || []) {
            if (
              sp.type === 'ExportSpecifier' &&
              sp.exported &&
              sp.exported.name === 'PORT_MEMBERS' &&
              sp.local &&
              sp.local.name === 'PORT_MEMBERS'
            ) {
              exported = true;
            }
          }
        }
        if (node.type === 'AssignmentExpression' && node.left.type === 'MemberExpression') {
          const l = node.left;
          const prop = memberName(l);
          if (isExportsObject(l.object) && prop === 'PORT_MEMBERS') {
            if (node.right.type === 'Identifier' && node.right.name === 'PORT_MEMBERS') exported = true;
            else if (node.right.type === 'ArrayExpression') {
              noteArrayValue(node.right);
              exported = true;
            }
          }
          if (
            l.object.type === 'Identifier' &&
            l.object.name === 'module' &&
            prop === 'exports' &&
            node.right.type === 'ObjectExpression'
          ) {
            for (const p of node.right.properties) {
              if (keyNameOf(p) !== 'PORT_MEMBERS') continue;
              if (noteExportedValue(p)) exported = true;
            }
          }
        }
        if (
          node.type === 'CallExpression' &&
          node.callee.type === 'MemberExpression' &&
          node.callee.object.type === 'Identifier' &&
          node.callee.object.name === 'Object' &&
          memberName(node.callee) === 'assign' &&
          node.arguments.length >= 2 &&
          isExportsExpr(node.arguments[0]) &&
          node.arguments[1].type === 'ObjectExpression'
        ) {
          for (const p of node.arguments[1].properties) {
            if (keyNameOf(p) !== 'PORT_MEMBERS') continue;
            if (noteExportedValue(p)) exported = true;
          }
        }
      });
      if (!declared || !exported) v.push(`ports/${key} (no exported PORT_MEMBERS)`);
      else if (!nonEmpty) v.push(`ports/${key} (EMPTY PORT_MEMBERS list)`);
    }

    for (const file of walk(src)) {
      const { ast } = scan(file);
      const { assertAliases, memberBindings, declared, resolveFrom } = bindingsOf(file, ast);
      const portCheck = path.join(src, 'domain', 'port-check');
      eachNode(ast, (node) => {
        if (node.type !== 'CallExpression') return;
        let isAssert = false;
        if (node.callee.type === 'Identifier' && assertAliases.has(node.callee.name)) isAssert = true;
        else if (node.callee.type === 'MemberExpression') {
          const prop = memberName(node.callee);
          const obj = node.callee.object;
          if (prop === 'assertPort' && obj.type === 'Identifier' && memberBindings.has(obj.name)) {
            const mb = memberBindings.get(obj.name);
            const resolved = resolveFrom(mb.spec);
            if (mb.property === null && resolved && stripJs(resolved) === portCheck) isAssert = true;
          }
        }
        if (!isAssert) return;
        const label = node.arguments[1];
        if (!label || label.type !== 'Literal' || typeof label.value !== 'string') {
          v.push(`${relRoot(file)} (assertPort with a non-literal port label)`);
          return;
        }
        const name = label.value;
        const members = node.arguments[2];
        if (!members) {
          v.push(`${relRoot(file)} (assertPort '${name}' is missing its member list)`);
          return;
        }
        if (members.type === 'ArrayExpression') {
          v.push(`${relRoot(file)} (assertPort '${name}' carries an inline list)`);
          return;
        }
        if (members.type !== 'Identifier') {
          v.push(`${relRoot(file)} (assertPort '${name}' passes a non-identifier member list)`);
          return;
        }
        if (portNames.has(name)) {
          const mb = memberBindings.get(members.name);
          const resolved = mb ? resolveFrom(mb.spec) : null;
          const expected = path.join(portDir, name);
          const ok = mb && mb.property === 'PORT_MEMBERS' && resolved && stripExt(resolved) === stripExt(expected);
          if (!ok) v.push(`${relRoot(file)} (assertPort '${name}' does not pass the imported PORT_MEMBERS)`);
        } else if (!declared.has(members.name) && !memberBindings.has(members.name)) {
          v.push(`${relRoot(file)} (assertPort '${name}' passes an undeclared member list)`);
        }
      });
    }
    return v.sort();
  }

  // ---- D-*: domain purity ------------------------------------------------
  // domain/ is the pure core: no env, no DB, no network, no ambient clock,
  // no random, no timers, no console. Each rule reports a per-file map of
  // kinds and the test pins it by set equality to its ratchet.

  function domainScan(detect) {
    const out = {};
    for (const file of walk(path.join(src, 'domain'))) {
      const kinds = new Set();
      eachNode(scan(file).ast, (node, parent, key) => {
        const k = detect(node, parent, key);
        if (Array.isArray(k)) for (const x of k) kinds.add(x);
        else if (k) kinds.add(k);
      });
      if (kinds.size) out[relRoot(file)] = [...kinds].sort();
    }
    return out;
  }

  const PROCESS_AMBIENT = new Set(['env', 'argv']);
  function domainEnv() {
    return domainScan((node) => {
      if (node.type === 'MemberExpression' && node.object.type === 'Identifier' && node.object.name === 'process') {
        const prop = memberName(node);
        if (PROCESS_AMBIENT.has(prop)) return `process.${prop}`;
      }
      if (
        node.type === 'VariableDeclarator' &&
        node.id.type === 'ObjectPattern' &&
        node.init &&
        node.init.type === 'Identifier' &&
        node.init.name === 'process'
      ) {
        const found = [];
        for (const p of node.id.properties) {
          if (p.type !== 'Property') continue;
          const keyName = !p.computed && p.key.type === 'Identifier' ? p.key.name : null;
          if (PROCESS_AMBIENT.has(keyName)) found.push(`process.${keyName}`);
          if (p.computed && p.key.type === 'Literal' && PROCESS_AMBIENT.has(p.key.value)) {
            found.push(`process.${p.key.value}`);
          }
        }
        if (found.length) return found;
      }
      return null;
    });
  }

  function domainDb() {
    return domainScan((node) => {
      if (node.type !== 'CallExpression') return null;
      if (node.callee.type === 'Identifier' && node.callee.name === 'getDb') return 'getDb';
      if (node.callee.type === 'MemberExpression' && node.callee.object.type === 'Identifier') {
        const obj = node.callee.object.name;
        const prop = memberName(node.callee);
        if (obj === 'db' && (prop === 'query' || prop === 'collection')) return `db.${prop}`;
      }
      return null;
    });
  }

  const GLOBAL_NAMES = new Set(['globalThis', 'global', 'window']);
  function domainNet() {
    return domainScan((node) => {
      if (node.type === 'CallExpression') {
        if (node.callee.type === 'Identifier' && node.callee.name === 'fetch') return 'fetch';
        if (
          node.callee.type === 'MemberExpression' &&
          node.callee.object.type === 'Identifier' &&
          GLOBAL_NAMES.has(node.callee.object.name) &&
          memberName(node.callee) === 'fetch'
        ) {
          return 'fetch';
        }
      }
      if (
        node.type === 'NewExpression' &&
        node.callee.type === 'Identifier' &&
        (node.callee.name === 'WebSocket' || node.callee.name === 'XMLHttpRequest')
      ) {
        return node.callee.name;
      }
      return null;
    });
  }

  function domainClock() {
    return domainScan((node) => {
      if (
        node.type === 'CallExpression' &&
        node.callee.type === 'MemberExpression' &&
        node.callee.object.type === 'Identifier'
      ) {
        const obj = node.callee.object.name;
        const prop = memberName(node.callee);
        if (obj === 'Date' && prop === 'now') return 'Date.now';
        if (obj === 'performance' && prop === 'now') return 'performance.now';
      }
      if (node.type === 'NewExpression' && node.callee.type === 'Identifier' && node.callee.name === 'Date') {
        if (node.arguments.length === 0) return 'new Date()';
      }
      if (node.type === 'CallExpression' && node.callee.type === 'Identifier' && node.callee.name === 'Date') {
        return 'Date()';
      }
      return null;
    });
  }

  function domainRandom() {
    return domainScan((node) => {
      if (node.type !== 'CallExpression') return null;
      if (node.callee.type === 'Identifier' && node.callee.name === 'randomUUID') return 'randomUUID';
      if (node.callee.type === 'MemberExpression') {
        const prop = memberName(node.callee);
        if (node.callee.object.type === 'Identifier' && node.callee.object.name === 'Math' && prop === 'random') {
          return 'Math.random';
        }
        if (prop === 'randomUUID') return 'randomUUID';
      }
      return null;
    });
  }

  const TIMER_NAMES = new Set(['setTimeout', 'setInterval', 'setImmediate']);
  function domainTimers() {
    return domainScan((node) => {
      if (node.type !== 'CallExpression') return null;
      if (node.callee.type === 'Identifier' && TIMER_NAMES.has(node.callee.name)) return node.callee.name;
      if (
        node.callee.type === 'MemberExpression' &&
        node.callee.object.type === 'Identifier' &&
        GLOBAL_NAMES.has(node.callee.object.name) &&
        TIMER_NAMES.has(memberName(node.callee))
      ) {
        return memberName(node.callee);
      }
      return null;
    });
  }

  function domainConsole() {
    return domainScan((node) => {
      if (node.type === 'MemberExpression' && node.object.type === 'Identifier' && node.object.name === 'console') {
        return 'console';
      }
      return null;
    });
  }

  function symlinks() {
    const out = [];
    for (const r of [path.join(root, 'src'), path.join(root, 'services')]) {
      try {
        if (fs.lstatSync(r).isSymbolicLink()) out.push(r);
      } catch {
        // optional tree
      }
      out.push(...findSymlinks(r));
    }
    return [...new Set(out.map((f) => relRoot(f)))].sort();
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
    domainEnv,
    domainDb,
    domainNet,
    domainClock,
    domainRandom,
    domainTimers,
    domainConsole,
    symlinks,
    scan
  };
}

const gate = makeGate(ROOT);

// A temporary project carrying one planted violation per rule (and a legal
// import per rule that must NOT be flagged).
function fixture(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'okf-gate-'));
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

  test('C4: host reaches legacy only through the ratchet', () => {
    expect([...gate.c4()].sort()).toEqual([...KNOWN_HOST_LEGACY_IMPORTS].sort());
  });

  test('C3-P: adapter packages are exactly the pinned ones', () => {
    expect(gate.adapterPackages()).toEqual(KNOWN_ADAPTER_PACKAGES);
  });

  test('non-literal requires under src are the known ones only', () => {
    expect(gate.dynamicRequires().sort()).toEqual([...KNOWN_DYNAMIC_REQUIRES].sort());
  });

  test('no symlinks under src/ or services/', () => {
    expect(gate.symlinks()).toEqual([]);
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
      // normalized before the legacy match).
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

  test('a NON-literal dynamic import() loader under src is reported', () => {
    // A literal import('./plugin') is now scanned like a require (it is a
    // real edge, judged by the boundary rules). A COMPUTED specifier is
    // invisible to every rule - it must go loud here instead of passing
    // silently (a loader that escapes every rule is the worst outcome this
    // file exists to prevent).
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

  test('static ESM imports, re-exports and escaped specifiers are edges too', () => {
    // An ESM declaration is a real runtime edge whatever the extension; the
    // parser decodes string escapes, so an escaped '../adapters/x' cannot hide.
    const dir = fixture({
      'src/domain/esm.mjs': "import x from '../adapters/a.js';\n",
      'src/domain/reexport.js': "export { y } from '../adapters/a.js';\n",
      'src/domain/esc.js': "const x = require('..\\x2fadapters\\x2fa');\n",
      'src/adapters/a.js': ''
    });
    try {
      const g = makeGate(dir);
      expect(g.c1().sort()).toEqual([
        'src/domain/esc.js -> src/adapters/a',
        'src/domain/esm.mjs -> src/adapters/a.js',
        'src/domain/reexport.js -> src/adapters/a.js'
      ]);
      expect(g.dynamicRequires()).toEqual([]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a shared-lib traversal that resolves into src/ is judged by its target', () => {
    // A1: the lexical shared-lib match used to hide this; the resolved target
    // is the adapter, so the adapter boundary rule sees it.
    const dir = fixture({
      'src/adapters/arangodb/x.js': "require('../../shared-lib/../adapters/markdown/y');\n",
      'src/adapters/markdown/y.js': '',
      'src/domain/d.js': "require('../shared-lib/../adapters/markdown/y');\n"
    });
    try {
      const g = makeGate(dir);
      expect(g.c3()).toEqual(['src/adapters/arangodb/x.js -> src/adapters/markdown/y']);
      expect(g.c1()).toEqual(['src/domain/d.js -> src/adapters/markdown/y']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('aliased loaders are reported; a parenthesized literal and benign require.metadata are not', () => {
    const dir = fixture({
      'src/host/alias.js': "const r = require;\nr('../../services/x');\n",
      'src/host/helper-alias.js': "const r = require('module').createRequire(__filename);\nr('./x');\n",
      'src/host/helper-destructured.js':
        "const { createRequire: cr } = require('module');\nconst r = cr(__filename);\nr('./x');\n",
      'src/host/esm-alias.mjs':
        "import { createRequire as cr } from 'module';\nconst r = cr(import.meta.url);\nr('./x');\n",
      'src/host/module-require-value.js': "const r = module.require;\nr('./x');\n",
      'src/host/load.js': "module.constructor._load('./x');\n",
      'src/host/eval.js': "eval('x');\nnew Function('return 1')();\n",
      'src/host/builtin.js': "process.getBuiltinModule('node:https');\n",
      'src/host/typeof-require.js': "if (typeof require === 'function') {\n}\n",
      'src/host/typeof-eval.js': "if (typeof eval === 'function') {\n}\n",
      'src/host/benign-load.js': "foo._load('x');\nfoo.require('x');\nfoo.eval('x');\nnew foo.Function('return 1');\n",
      'src/host/helper-nodemodule.js':
        "const { createRequire: cr } = require('node:module');\nconst r = cr(__filename);\nr('./x');\n",
      'src/host/esm-nodemodule.mjs':
        "import { createRequire as cr } from 'node:module';\nconst r = cr(import.meta.url);\nr('./x');\n",
      'src/host/helper-member-alias.js': "const cr = require('module').createRequire;\ncr(__filename)('./x');\n",
      'src/host/helper-m-variable.js':
        "const m = require('module');\nconst cr = m.createRequire(__filename);\ncr('./x');\n",
      'src/host/load-value.js': "const l = module._load;\nl('./x');\n",
      'src/host/load-destructured.js': "const { _load } = require('module');\n_load('./x');\n",
      'src/host/module-var.js': "const M = require('module');\nM._load('./x');\n",
      'src/host/require-module-load.js': "require('module')._load('./x');\n",
      'src/host/require-member-alias.js': "const r = require('module').require;\nr('./x');\n",
      'src/host/module-require-member.js': "const m = require('module');\nconst r = m.require;\nr('./x');\n",
      'src/host/ctor-require.js': "const r = module.constructor.require;\nr('./x');\n",
      'src/host/global-eval.js': "const e = globalThis.eval;\ne('x');\n",
      'src/host/global-function.js': "const F = globalThis.Function;\nF('return 1')();\n",
      'src/host/new-global-function.js': "new globalThis.Function('return 1')();\n",
      'src/host/process-alias.js': "const p = process;\np.getBuiltinModule('node:https');\n",
      'src/host/process-destructured.js': "const { getBuiltinModule } = process;\ngetBuiltinModule('node:fs');\n",
      'src/host/helper-destructured-module-ident.js': "const { _load: l } = module;\nl('./x');\n",
      'src/host/global-alias.js': "const g = globalThis;\ng.eval('x');\n",
      'src/domain/paren.js': "(require)('../adapters/x');\n",
      'src/adapters/x.js': ''
    });
    try {
      const g = makeGate(dir);
      expect(g.dynamicRequires()).toEqual(
        [
          'src/host/alias.js',
          'src/host/builtin.js',
          'src/host/ctor-require.js',
          'src/host/esm-alias.mjs',
          'src/host/esm-nodemodule.mjs',
          'src/host/eval.js',
          'src/host/global-eval.js',
          'src/host/global-function.js',
          'src/host/helper-alias.js',
          'src/host/helper-destructured.js',
          'src/host/helper-member-alias.js',
          'src/host/helper-m-variable.js',
          'src/host/helper-nodemodule.js',
          'src/host/load-destructured.js',
          'src/host/load-value.js',
          'src/host/load.js',
          'src/host/module-require-member.js',
          'src/host/module-require-value.js',
          'src/host/module-var.js',
          'src/host/new-global-function.js',
          'src/host/process-alias.js',
          'src/host/process-destructured.js',
          'src/host/global-alias.js',
          'src/host/helper-destructured-module-ident.js',
          'src/host/require-member-alias.js',
          'src/host/require-module-load.js'
        ].sort()
      );
      expect(g.c1()).toEqual(['src/domain/paren.js -> src/adapters/x']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('C4 flags any host target outside src/ and shared-lib', () => {
    const dir = fixture({
      'src/host/h.js': "require('../../lib/helper');\nrequire('../../shared-lib/logger');\nrequire('../domain/a');\n",
      'src/domain/a.js': '',
      'lib/helper.js': ''
    });
    try {
      const g = makeGate(dir);
      expect(g.c4()).toEqual(['src/host/h.js -> lib/helper']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('symlinks under src/ are reported', () => {
    const dir = fixture({ 'src/domain/real.js': '', 'outside.js': '' });
    try {
      const link = path.join(dir, 'src', 'domain', 'link.js');
      try {
        fs.symlinkSync(path.join(dir, 'outside.js'), link);
      } catch {
        return; // platform without symlink permission (Windows non-admin)
      }
      expect(makeGate(dir).symlinks()).toEqual(['src/domain/link.js']);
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
            offenders.push(`${path.relative(root, file).split(path.sep).join('/')} -> ${spec}`);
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
    // #3072 review: the crawl-conversion and service-token shims resolve
    // through the composition barrel — ONE instance per process (the token
    // cache, the conversion registry and the semaphore are process state a
    // second instance would fork). The head-suite/head-test
    // shims join them for their INSTANCE-valued seams (norm, pairing,
    // route knobs, split operation): the domain modules export factories,
    // the composed instance is what the live consumers share. (The
    // ragas-suite shim is deleted with its dead legacy controller — #3133.)
    expect(gate.serviceBarrelEdges()).toEqual([
      'services/authz-resolver-service.js',
      'services/concept-ceiling.js',
      'services/crawl-conversion-service.js',
      'services/head-suite-service.js',
      'services/head-test-service.js',
      'services/service-token.js'
    ]);
    const dir = fixture({
      'services/other.js': "require('../src/host/composition');\n",
      'services/with-ext.js': "require('../src/host/composition.js');\n"
    });
    try {
      expect(makeGate(dir).serviceBarrelEdges()).toEqual(['services/other.js', 'services/with-ext.js']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('PORT_MEMBERS: every port exports its list; every assertPort passes an identifier', () => {
    expect(gate.portMembers()).toEqual([]);
    // planted: a port WITHOUT the export or with an EMPTY list (or a wrong
    // exported value / aliased export), a consumer asserting an INLINE list
    // (port label OR any other label, CJS or ESM), a port label passed a local
    // list instead of the imported PORT_MEMBERS. Legal shapes not flagged:
    // nested port files, `module.exports.PORT_MEMBERS =`, `Object.assign`,
    // ESM imports of both the check and the members.
    const dir = fixture({
      'src/ports/aa-store.js': 'module.exports = {};\n',
      'src/ports/cc-store.js': 'const PORT_MEMBERS = [];\nmodule.exports = { PORT_MEMBERS };\n',
      'src/ports/sub/dd-store.js': "const PORT_MEMBERS = ['x'];\nmodule.exports = { PORT_MEMBERS };\n",
      'src/ports/ee-store.mjs': "export const PORT_MEMBERS = ['a'];\n",
      'src/ports/ff-store.js': "const PORT_MEMBERS = ['a'];\nmodule.exports.PORT_MEMBERS = PORT_MEMBERS;\n",
      'src/ports/gg-store.js': "const PORT_MEMBERS = ['a'];\nObject.assign(module.exports, { PORT_MEMBERS });\n",
      'src/ports/hh-store.js':
        "const PORT_MEMBERS = ['a'];\nconst OTHER = [];\nmodule.exports = { PORT_MEMBERS: OTHER };\n",
      'src/ports/ii-store.mjs': "const OTHER = ['a'];\nexport { OTHER as PORT_MEMBERS };\n",
      'src/ports/jj-store.mjs': "const PORT_MEMBERS = ['a'];\nexport { PORT_MEMBERS };\n",
      'src/ports/kk-store.mjs': "export const PORT_MEMBERS = ['a'];\n",
      'src/domain/aa/service.js': [
        "const { assertPort } = require('../../domain/port-check');",
        "assertPort(x, 'aa-store', ['one', 'two']);",
        "assertPort(y, 'repository-store-deps', ['ensureTreeIndex']);"
      ].join('\n'),
      'src/domain/bb/service.js': [
        "const { assertPort } = require('../../domain/port-check');",
        "const { PORT_MEMBERS } = require('../../ports/bb-store');",
        "assertPort(y, 'bb-store', PORT_MEMBERS);"
      ].join('\n'),
      'src/domain/ee/service.js': [
        "const { assertPort: check } = require('../../domain/port-check');",
        "const PORT_MEMBERS = ['one'];",
        "check(z, 'bb-store', PORT_MEMBERS);"
      ].join('\n'),
      'src/domain/esm/service.mjs': [
        "import { assertPort } from '../../domain/port-check.js';",
        "import { PORT_MEMBERS } from '../../ports/bb-store.js';",
        "assertPort(x, 'bb-store', PORT_MEMBERS);",
        "assertPort(y, 'bb-store', ['a']);"
      ].join('\n'),
      'src/domain/kk/service.mjs': [
        "import { assertPort } from '../../domain/port-check.js';",
        "import { PORT_MEMBERS } from '../../ports/kk-store.mjs';",
        "assertPort(x, 'kk-store', PORT_MEMBERS);"
      ].join('\n'),
      'src/ports/bb-store.js': "const PORT_MEMBERS = ['one', 'two'];\nmodule.exports = { PORT_MEMBERS };\n"
    });
    try {
      expect(makeGate(dir).portMembers().sort()).toEqual([
        'ports/aa-store.js (no exported PORT_MEMBERS)',
        'ports/cc-store.js (EMPTY PORT_MEMBERS list)',
        'ports/hh-store.js (no exported PORT_MEMBERS)',
        'ports/ii-store.mjs (no exported PORT_MEMBERS)',
        "src/domain/aa/service.js (assertPort 'aa-store' carries an inline list)",
        "src/domain/aa/service.js (assertPort 'repository-store-deps' carries an inline list)",
        "src/domain/ee/service.js (assertPort 'bb-store' does not pass the imported PORT_MEMBERS)",
        "src/domain/esm/service.mjs (assertPort 'bb-store' carries an inline list)"
      ]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('architecture: domain purity (D-* ratchets)', () => {
  test('D-ENV: domain reads no ambient environment or argv', () => {
    expect(gate.domainEnv()).toEqual(KNOWN_DOMAIN_ENV);
  });

  test('D-DB: domain DB access is exactly the pinned debt', () => {
    expect(gate.domainDb()).toEqual(KNOWN_DOMAIN_DB_ACCESS);
  });

  test('D-NET: domain network access is exactly the pinned debt', () => {
    expect(gate.domainNet()).toEqual(KNOWN_DOMAIN_NET);
  });

  test('D-CLOCK: domain ambient clock is exactly the pinned debt', () => {
    expect(gate.domainClock()).toEqual(KNOWN_DOMAIN_CLOCK);
  });

  test('D-RANDOM: domain randomness is exactly the pinned debt', () => {
    expect(gate.domainRandom()).toEqual(KNOWN_DOMAIN_RANDOM);
  });

  test('D-TIMER: domain timers are exactly the pinned debt', () => {
    expect(gate.domainTimers()).toEqual(KNOWN_DOMAIN_TIMERS);
  });

  test('D-CONSOLE: domain logs through no console', () => {
    expect(gate.domainConsole()).toEqual(KNOWN_DOMAIN_CONSOLE);
  });

  test('each purity rule detects a planted violation and ignores comments/strings', () => {
    const dir = fixture({
      'src/domain/env.js': 'const v = process.env.FOO;\nconst a = process.argv;\n',
      'src/domain/env-destr.js': 'const { env, argv } = process;\n',
      'src/domain/db.js': "getDb();\ndb.query('x');\ndb.collection('c');\n",
      'src/domain/net.js': "fetch('http://x');\nnew WebSocket('ws://x');\nnew XMLHttpRequest();\n",
      'src/domain/net-global.js': "globalThis.fetch('http://x');\n",
      'src/domain/clock.js': 'Date.now();\nnew Date();\nnew Date(0);\nDate();\nperformance.now();\n',
      'src/domain/random.js': 'Math.random();\ncrypto.randomUUID();\n',
      'src/domain/timers.js': 'setTimeout(f, 1);\nsetInterval(f, 2);\n',
      'src/domain/console.js': "console.log('x');\n",
      'src/domain/legal.js': [
        '// process.env LOG, getDb() call, console.log, Date.now(), fetch() in a comment',
        "const s = 'process.env getDb() console.log Date.now() fetch()';",
        'const when = new Date(0);',
        'const fs = require("path");'
      ].join('\n')
    });
    try {
      const g = makeGate(dir);
      expect(g.domainEnv()).toEqual({
        'src/domain/env-destr.js': ['process.argv', 'process.env'],
        'src/domain/env.js': ['process.argv', 'process.env']
      });
      expect(g.domainDb()).toEqual({ 'src/domain/db.js': ['db.collection', 'db.query', 'getDb'] });
      expect(g.domainNet()).toEqual({
        'src/domain/net-global.js': ['fetch'],
        'src/domain/net.js': ['WebSocket', 'XMLHttpRequest', 'fetch']
      });
      expect(g.domainClock()).toEqual({
        'src/domain/clock.js': ['Date()', 'Date.now', 'new Date()', 'performance.now']
      });
      expect(g.domainRandom()).toEqual({ 'src/domain/random.js': ['Math.random', 'randomUUID'] });
      expect(g.domainTimers()).toEqual({ 'src/domain/timers.js': ['setInterval', 'setTimeout'] });
      expect(g.domainConsole()).toEqual({ 'src/domain/console.js': ['console'] });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
