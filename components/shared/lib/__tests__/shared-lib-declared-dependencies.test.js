'use strict';

// shared/lib is consumed through its barrel (`require('../shared-lib')`) and
// through deep module imports. A module that requires a package shared/lib's
// own package.json does not declare only resolves while every consuming
// component happens to declare that package itself; a consumer that does not
// (or a standalone install of shared/lib) dies with MODULE_NOT_FOUND at
// require time, inside the request-path middleware (#3175).
//
// The contract: every bare package required by a module reachable from the
// barrel, or by a deep-import entrypoint, is declared in
// components/shared/lib/package.json (dependencies, optionalDependencies or
// peerDependencies). The OTel SDK packages tracing.js requires are
// consumer-provided optional peers (#3205): shared/lib is consumed by relative
// path, so the component that boots tracing.js owns the SDK installation, and
// shared/lib's own `npm ci` does not install the SDK tree.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createRequire, isBuiltin } = require('module');
const acorn = require('acorn');

const SHARED_LIB = path.resolve(__dirname, '..');
const BARREL = path.join(SHARED_LIB, 'index.js');

// Static scan of the parsed AST: `require('pkg')` and `require.resolve('pkg')`
// calls with a string literal argument, in any expression position, are
// dependencies. Comments, strings and regex literals are not code and never
// match. A call whose argument is not a string literal cannot be classified
// statically, so it is reported as dynamic and fails the discovery test instead
// of being silently skipped.
function extractRequires(source, file = '<source>') {
  let ast;
  try {
    ast = acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'script', locations: true });
  } catch (error) {
    throw new Error(`${file}: cannot parse for dependency scan: ${error.message}`, { cause: error });
  }
  const requires = [];
  const dynamic = [];
  const visit = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      node.forEach(visit);
      return;
    }
    if (node.type === 'CallExpression') {
      const { callee } = node;
      const isRequire = callee.type === 'Identifier' && callee.name === 'require';
      const isRequireResolve =
        callee.type === 'MemberExpression' &&
        callee.object.type === 'Identifier' &&
        callee.object.name === 'require' &&
        callee.property.type === 'Identifier' &&
        callee.property.name === 'resolve';
      if (isRequire || isRequireResolve) {
        const argument = node.arguments[0];
        if (argument && argument.type === 'Literal' && typeof argument.value === 'string') {
          requires.push({ specifier: argument.value, line: node.loc.start.line });
        } else {
          dynamic.push(node.loc.start.line);
        }
      }
    }
    for (const [key, value] of Object.entries(node)) {
      if (key === 'loc' || key === 'start' || key === 'end') continue;
      if (value && typeof value === 'object') visit(value);
    }
  };
  visit(ast);
  return { requires, dynamic };
}

function packageName(specifier) {
  const parts = specifier.split('/');
  return specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
}

function resolveRelative(fromFile, specifier) {
  try {
    return createRequire(fromFile).resolve(specifier);
  } catch {
    return null;
  }
}

// Walk a require graph from its entry files: every local module they reach,
// every bare package they require, every local require that failed to resolve
// and every dynamic require (a silently unresolved edge would stop the scan
// early and leave its packages unchecked).
function scanGraph(roots) {
  const files = new Set();
  const packages = new Map();
  const unresolved = [];
  const dynamic = [];
  const queue = [...roots];
  while (queue.length) {
    const file = queue.shift();
    if (files.has(file)) continue;
    files.add(file);
    const relativeFile = path.relative(SHARED_LIB, file);
    const source = fs.readFileSync(file, 'utf8');
    const { requires, dynamic: dynamicRequires } = extractRequires(source, relativeFile);
    for (const line of dynamicRequires) {
      dynamic.push(`${relativeFile}:${line}`);
    }
    for (const { specifier, line } of requires) {
      const where = `${relativeFile}:${line}`;
      if (specifier.startsWith('.')) {
        const resolved = resolveRelative(file, specifier);
        if (resolved) {
          queue.push(resolved);
        } else {
          unresolved.push(`${where} -> ${specifier}`);
        }
        continue;
      }
      if (isBuiltin(specifier)) continue;
      const name = packageName(specifier);
      if (!packages.has(name)) packages.set(name, []);
      packages.get(name).push(where);
    }
  }
  return { files, packages, unresolved, dynamic };
}

// Every runtime module shared/lib ships. The barrel's graph covers what
// `require('../shared-lib')` reaches; components also deep-import modules by
// path (e.g. okf-server/src/host/main.js -> shared-lib/tracing), so the scan
// must cover those entrypoints too (#3205). Test trees and the linter's config
// are not runtime modules. Discovered from disk so a new module requiring a
// package is covered without editing this test.
function shippedRuntimeFiles() {
  const skippedDirs = new Set(['node_modules', '__tests__', 'tests', 'coverage', 'dist', 'reports', '.git']);
  const eslintConfig = path.join(SHARED_LIB, 'eslint.config.js');
  const out = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!skippedDirs.has(entry.name)) walk(full);
      } else if (entry.name.endsWith('.js') && full !== eslintConfig) {
        out.push(full);
      }
    }
  };
  walk(SHARED_LIB);
  return out.sort();
}

const barrelGraph = scanGraph([BARREL]);
const deepImportRoots = shippedRuntimeFiles().filter((file) => !barrelGraph.files.has(file));
const deepGraph = scanGraph(deepImportRoots);

const { files, unresolved, dynamic } = barrelGraph;
const manifest = JSON.parse(fs.readFileSync(path.join(SHARED_LIB, 'package.json'), 'utf8'));
const declared = new Set([
  ...Object.keys(manifest.dependencies || {}),
  ...Object.keys(manifest.optionalDependencies || {}),
  ...Object.keys(manifest.peerDependencies || {})
]);

function undeclaredIn(graph) {
  return [...graph.packages.entries()]
    .filter(([name]) => !declared.has(name))
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, requiredBy]) => ({ package: name, requiredBy }));
}

const requiredFilesIn = (graph, name) => graph.packages.get(name).map((where) => where.split(':')[0]);

describe('shared/lib declares the packages its barrel requires', () => {
  it('extractRequires reads every require expression and ignores comments and strings', () => {
    const source = [
      '// require("line-comment")',
      '/* require("block-comment") */',
      'const a = require("pkg-const");',
      'const text = "require(\\"inside-a-string\\")";',
      'module.exports = require("pkg-exported");',
      'if (condition) require("pkg-conditional");',
      'const resolved = require.resolve("pkg-resolved");',
      'const load = (name) => require(name);'
    ].join('\n');

    const { requires, dynamic: dynamicRequires } = extractRequires(source);

    expect(requires).toEqual([
      { specifier: 'pkg-const', line: 3 },
      { specifier: 'pkg-exported', line: 5 },
      { specifier: 'pkg-conditional', line: 6 },
      { specifier: 'pkg-resolved', line: 7 }
    ]);
    expect(dynamicRequires).toEqual([8]);
  });

  it('discovers the barrel graph, including security-middleware', () => {
    // A silently empty or truncated scan would pass the contract test below.
    expect(unresolved).toEqual([]);
    expect(dynamic).toEqual([]);
    expect(files.has(path.join(SHARED_LIB, 'index.js'))).toBe(true);
    expect(files.has(path.join(SHARED_LIB, 'security-middleware.js'))).toBe(true);
    expect(files.has(path.join(SHARED_LIB, 'melt', 'victorialogs-client.js'))).toBe(true);
    expect(files.has(path.join(SHARED_LIB, 'db-connection-service.js'))).toBe(true);

    const requiredFiles = (name) => requiredFilesIn(barrelGraph, name);
    expect(requiredFiles('express-rate-limit')).toEqual(['security-middleware.js']);
    expect(requiredFiles('geoip-lite')).toEqual(['security-middleware.js']);
    expect(requiredFiles('validator')).toEqual(['security-middleware.js']);
  });

  it('declares every bare package required by a module reachable from the barrel', () => {
    expect(undeclaredIn(barrelGraph)).toEqual([]);
  });
});

describe('shared/lib declares the packages its deep-import entrypoints require', () => {
  it('discovers the deep-import entrypoints, including tracing.js', () => {
    // A silently empty scan would pass the contract test below.
    expect(deepGraph.unresolved).toEqual([]);
    expect(deepGraph.dynamic).toEqual([]);
    expect(deepImportRoots).toContain(path.join(SHARED_LIB, 'tracing.js'));
    expect(deepImportRoots).toContain(path.join(SHARED_LIB, 'metrics.js'));
    expect(deepImportRoots).toContain(path.join(SHARED_LIB, 'keycloak-auth-service.js'));

    const requiredFiles = (name) => requiredFilesIn(deepGraph, name);
    expect(requiredFiles('@opentelemetry/sdk-node')).toEqual(['tracing.js']);
    expect(requiredFiles('@opentelemetry/auto-instrumentations-node')).toEqual(['tracing.js']);
  });

  it('declares every bare package required by a deep-import entrypoint', () => {
    expect(undeclaredIn(deepGraph)).toEqual([]);
  });
});

// The OTel SDK packages tracing.js requires are consumer-provided: shared/lib is
// consumed by relative path (Docker COPY shared-lib + npm ci at the component
// root), so the component that boots tracing.js owns the SDK installation.
// Declaring them as optional peerDependencies states the contract without making
// shared/lib's own `npm ci` install the SDK tree (#3205).
const CONSUMER_PROVIDED_OTEL = [
  '@opentelemetry/auto-instrumentations-node',
  '@opentelemetry/exporter-metrics-otlp-http',
  '@opentelemetry/exporter-trace-otlp-http',
  '@opentelemetry/resources',
  '@opentelemetry/sdk-metrics',
  '@opentelemetry/sdk-node',
  '@opentelemetry/sdk-trace-base',
  '@opentelemetry/semantic-conventions'
];

const tracingGraph = scanGraph([path.join(SHARED_LIB, 'tracing.js')]);
const requiredOtelByTracing = [...tracingGraph.packages.keys()]
  .filter((name) => name.startsWith('@opentelemetry/'))
  .sort();
const sortedConsumerProvidedOtel = [...CONSUMER_PROVIDED_OTEL].sort();
const directDependencies = Object.keys(manifest.dependencies || {});

describe('the OTel packages tracing.js requires are declared consumer-provided peers', () => {
  it('classifies every OTel package tracing.js requires as a direct dependency or a consumer-provided peer', () => {
    // Both directions: a listed peer that tracing.js stopped requiring must
    // leave the list, and a new OTel require cannot slip into `dependencies`
    // (or an undeclared list) unnoticed.
    expect(requiredOtelByTracing.filter((name) => directDependencies.includes(name))).toEqual([
      '@opentelemetry/api',
      '@opentelemetry/core'
    ]);
    expect(requiredOtelByTracing.filter((name) => !directDependencies.includes(name))).toEqual(
      sortedConsumerProvidedOtel
    );
  });

  it('declares them as optional peerDependencies, not dependencies', () => {
    // A consumer-provided package in `dependencies` or `optionalDependencies`
    // would be installed by shared/lib's own npm ci — a second SDK copy that also
    // drags npm audit findings into shared/lib. A non-optional peer would install
    // the same way.
    const expected = {
      peer: true,
      optionalPeer: true,
      dependency: false,
      optionalDependency: false
    };
    const misdeclared = CONSUMER_PROVIDED_OTEL.flatMap((name) => {
      const actual = {
        peer: Object.hasOwn(manifest.peerDependencies || {}, name),
        optionalPeer: manifest.peerDependenciesMeta?.[name]?.optional === true,
        dependency: Object.hasOwn(manifest.dependencies || {}, name),
        optionalDependency: Object.hasOwn(manifest.optionalDependencies || {}, name)
      };
      return Object.keys(expected)
        .filter((field) => actual[field] !== expected[field])
        .map((field) => ({ package: name, field, expected: expected[field], actual: actual[field] }));
    });

    expect(misdeclared).toEqual([]);
  });
});

// shared/lib is consumed by relative path in the repo and through the
// `shared-lib/` alias in the image (components/CLAUDE.md). The component that boots
// tracing owns the OTel SDK installation: every package required by its tracing
// code, or by shared/lib/tracing.js on its behalf, must be a direct dependency of
// that component. A package that resolves only through a transitive hoist dies
// with MODULE_NOT_FOUND at startup when a dependency refresh drops it, while every
// unit suite stays green (#3206).
const COMPONENTS_DIR = path.resolve(SHARED_LIB, '..', '..');
const REPO_ROOT = path.resolve(COMPONENTS_DIR, '..');
const NON_RUNTIME_DIRS = new Set([
  'node_modules',
  '__tests__',
  'tests',
  'test',
  'test-fixtures',
  'coverage',
  'dist',
  'reports',
  '.git',
  'scripts',
  'design',
  'docs',
  'public',
  'build'
]);
const RUNTIME_EXTENSIONS = new Set(['.js', '.cjs', '.mjs']);
const COMPONENT_SOURCE_PREFILTER = /@opentelemetry|shared-lib|shared\/lib/;

// `shared-lib/...` (the Docker/Jest alias) or a relative path made only of
// leading `./`/`../` segments followed by `shared-lib`/`shared/lib`. Anchored so
// `./legacy/shared/lib/x` and `@scope/shared-lib` are not mistaken for it.
function sharedLibTarget(specifier) {
  const match = specifier.match(/^(?:\.\.?\/)*(?:shared-lib|shared\/lib)(?:\/(.*))?$/);
  return match ? match[1] || 'index' : null;
}

function runtimeFiles(dir) {
  const out = [];
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (!NON_RUNTIME_DIRS.has(entry.name)) walk(full);
      } else if (RUNTIME_EXTENSIONS.has(path.extname(entry.name))) {
        out.push(full);
      }
    }
  };
  walk(dir);
  return out;
}

// Like extractRequires, but also accepts ESM sources and collects import/re-export
// specifiers. The component trees mix CommonJS and ESM, and a comment mentioning
// @opentelemetry must not become a scan root (#3206 review).
function extractModuleReferences(source, file = '<source>') {
  let ast;
  try {
    ast = acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'script', locations: true });
  } catch {
    try {
      ast = acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'module', locations: true });
    } catch (error) {
      throw new Error(`${file}: cannot parse for dependency scan: ${error.message}`, { cause: error });
    }
  }
  const requireNames = new Set(['require']);
  const declarators = [];
  const collectDeclarators = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      node.forEach(collectDeclarators);
      return;
    }
    if (node.type === 'VariableDeclarator' && node.init) declarators.push(node);
    for (const [key, value] of Object.entries(node)) {
      if (key === 'loc' || key === 'start' || key === 'end') continue;
      if (value && typeof value === 'object') collectDeclarators(value);
    }
  };
  collectDeclarators(ast);

  const isRequireRef = (node) => {
    if (!node) return false;
    if (node.type === 'Identifier') return requireNames.has(node.name);
    if (node.type === 'MemberExpression') {
      if (node.object.type !== 'Identifier' || node.property.type !== 'Identifier') return false;
      if (node.object.name === 'module' && node.property.name === 'require') return true;
      return requireNames.has(node.object.name) && (node.property.name === 'resolve' || node.property.name === 'bind');
    }
    if (node.type === 'CallExpression') {
      return (
        node.callee.type === 'MemberExpression' &&
        node.callee.property.type === 'Identifier' &&
        node.callee.property.name === 'bind' &&
        isRequireRef(node.callee.object)
      );
    }
    return false;
  };
  const isModuleRef = (node) =>
    !!node &&
    ((node.type === 'Identifier' && node.name === 'module') ||
      (node.type === 'CallExpression' &&
        node.callee.type === 'Identifier' &&
        requireNames.has(node.callee.name) &&
        node.arguments[0]?.type === 'Literal' &&
        node.arguments[0].value === 'module'));

  for (let changed = true; changed; ) {
    changed = false;
    for (const node of declarators) {
      if (node.id.type === 'Identifier') {
        if (!requireNames.has(node.id.name) && isRequireRef(node.init)) {
          requireNames.add(node.id.name);
          changed = true;
        }
      } else if (node.id.type === 'ObjectPattern' && isModuleRef(node.init)) {
        for (const property of node.id.properties) {
          const isRequireKey =
            property.type === 'Property' &&
            ((property.key.type === 'Identifier' && property.key.name === 'require') ||
              (property.key.type === 'Literal' && property.key.value === 'require'));
          if (isRequireKey && property.value.type === 'Identifier' && !requireNames.has(property.value.name)) {
            requireNames.add(property.value.name);
            changed = true;
          }
        }
      }
    }
  }

  const references = [];
  const dynamic = [];
  const visit = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      node.forEach(visit);
      return;
    }
    if (node.type === 'CallExpression') {
      const { callee } = node;
      let isRequire = false;
      let argumentIndex = 0;
      if (callee.type === 'Identifier' && requireNames.has(callee.name)) {
        isRequire = true;
      } else if (
        callee.type === 'MemberExpression' &&
        callee.object.type === 'Identifier' &&
        callee.property.type === 'Identifier'
      ) {
        if (callee.object.name === 'module' && callee.property.name === 'require') {
          isRequire = true;
        } else if (requireNames.has(callee.object.name) && callee.property.name === 'resolve') {
          isRequire = true;
        } else if (requireNames.has(callee.object.name) && callee.property.name === 'call') {
          isRequire = true;
          argumentIndex = 1;
        }
      }
      if (isRequire) {
        const argument = node.arguments[argumentIndex];
        if (argument && argument.type === 'Literal' && typeof argument.value === 'string') {
          references.push({ specifier: argument.value, line: node.loc.start.line });
        } else {
          dynamic.push(node.loc.start.line);
        }
      }
    }
    if (node.type === 'ImportExpression') {
      if (node.source && node.source.type === 'Literal' && typeof node.source.value === 'string') {
        references.push({ specifier: node.source.value, line: node.loc.start.line });
      } else {
        dynamic.push(node.loc.start.line);
      }
    }
    if (node.type === 'ImportDeclaration') {
      references.push({ specifier: node.source.value, line: node.loc.start.line });
    }
    if ((node.type === 'ExportNamedDeclaration' || node.type === 'ExportAllDeclaration') && node.source) {
      references.push({ specifier: node.source.value, line: node.loc.start.line });
    }
    for (const [key, value] of Object.entries(node)) {
      if (key === 'loc' || key === 'start' || key === 'end') continue;
      if (value && typeof value === 'object') visit(value);
    }
  };
  visit(ast);
  return { references, dynamic };
}

function resolveComponentRequire(file, specifier) {
  if (specifier.startsWith('.')) {
    const direct = resolveRelative(file, specifier);
    if (direct) return direct;
  }
  const target = sharedLibTarget(specifier);
  if (!target) return null;
  return resolveRelative(path.join(SHARED_LIB, 'index.js'), `./${target}`);
}

function isTracingRelevant(specifier) {
  return specifier.startsWith('@opentelemetry/') || sharedLibTarget(specifier) !== null;
}

function componentTracingReferences(componentDir) {
  const visited = new Set();
  const queue = [];
  const packages = new Map();
  const dynamic = new Set();
  const unresolved = new Set();

  const enqueue = (file, parsed) => {
    if (visited.has(file)) return;
    visited.add(file);
    const relativeFile = path.relative(REPO_ROOT, file);
    const { references, dynamic: dynamicLines } =
      parsed || extractModuleReferences(fs.readFileSync(file, 'utf8'), relativeFile);
    for (const line of dynamicLines) dynamic.add(`${relativeFile}:${line}`);
    queue.push({ file, references });
  };

  for (const file of runtimeFiles(componentDir)) {
    const source = fs.readFileSync(file, 'utf8');
    if (!COMPONENT_SOURCE_PREFILTER.test(source)) continue;
    const parsed = extractModuleReferences(source, path.relative(REPO_ROOT, file));
    if (parsed.references.some(({ specifier }) => isTracingRelevant(specifier)) || parsed.dynamic.length > 0) {
      enqueue(file, parsed);
    }
  }

  while (queue.length) {
    const { file, references } = queue.shift();
    const relativeFile = path.relative(REPO_ROOT, file);
    for (const { specifier, line } of references) {
      if (specifier.startsWith('@opentelemetry/')) {
        const name = packageName(specifier);
        if (!packages.has(name)) packages.set(name, []);
        packages.get(name).push(`${relativeFile}:${line}`);
        continue;
      }
      const resolved = resolveComponentRequire(file, specifier);
      if (!resolved) {
        if (specifier.startsWith('.') || sharedLibTarget(specifier) !== null) {
          unresolved.add(`${relativeFile} -> ${specifier}`);
        }
        continue;
      }
      if (RUNTIME_EXTENSIONS.has(path.extname(resolved)) && !visited.has(resolved)) {
        enqueue(resolved);
      }
    }
  }

  return { packages, dynamic: [...dynamic].sort(), unresolved: [...unresolved].sort() };
}

const componentOtelManifests = fs
  .readdirSync(COMPONENTS_DIR, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => path.join(COMPONENTS_DIR, entry.name))
  .filter((dir) => fs.existsSync(path.join(dir, 'package.json')))
  .map((dir) => {
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    const { packages, dynamic, unresolved } = componentTracingReferences(dir);
    const declared = new Set(Object.keys(pkg.dependencies || {}));
    const expected = [...packages.keys()].sort();
    const missing = expected.filter((name) => !declared.has(name));
    return { dir, name: pkg.name, required: packages, expected, missing, dynamic, unresolved };
  });

function readComponentLockfile(component) {
  const lockPath = path.join(component.dir, 'package-lock.json');
  if (!fs.existsSync(lockPath)) {
    throw new Error(`${component.name}: missing package-lock.json`);
  }
  const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  if (lock.lockfileVersion !== 3 || !lock.packages) {
    throw new Error(`${component.name}: expected a lockfile v3 with a packages map (got v${lock.lockfileVersion})`);
  }
  return lock;
}

describe('components declare the OTel packages their runtime tracing code requires', () => {
  it('extractModuleReferences reads ESM imports and reports dynamic specifiers', () => {
    const source = [
      "import { trace } from '@opentelemetry/api';",
      "export * from '@opentelemetry/core';",
      "const lazy = import('@opentelemetry/sdk-node');",
      'const computed = import(name);',
      'const dyn = require(name);',
      'const dynResolved = require.resolve(name);'
    ].join('\n');

    const { references, dynamic } = extractModuleReferences(source);

    expect(references).toEqual([
      { specifier: '@opentelemetry/api', line: 1 },
      { specifier: '@opentelemetry/core', line: 2 },
      { specifier: '@opentelemetry/sdk-node', line: 3 }
    ]);
    expect(dynamic).toEqual([4, 5, 6]);
  });

  it('extractModuleReferences follows aliased and destructured require loaders', () => {
    const source = [
      'const load = require;',
      "const viaAlias = load('@opentelemetry/api');",
      "const viaModule = module.require('@opentelemetry/core');",
      "const viaCall = require.call(null, '@opentelemetry/sdk-node');",
      'const { require: destructured } = module;',
      "const viaDestructured = destructured('@opentelemetry/resources');",
      'const bound = require.bind(null);',
      "const viaBind = bound('@opentelemetry/sdk-metrics');",
      'const resolveAlias = require.resolve;',
      "const viaResolveAlias = resolveAlias('@opentelemetry/semantic-conventions');",
      'const boundModule = module.require.bind(null);',
      "const viaBoundModule = boundModule('@opentelemetry/api-logs');",
      "const { require: fromCall } = require('module');",
      "const viaFromCall = fromCall('@opentelemetry/context-async-hooks');",
      'const chained = require.bind(null).bind(null);',
      "const viaChained = chained('@opentelemetry/sdk-logs');",
      "const { 'require': literalKey } = module;",
      "const viaLiteralKey = literalKey('@opentelemetry/sdk-trace-node');",
      'const dynamicAlias = load(name);'
    ].join('\n');

    const { references, dynamic } = extractModuleReferences(source);

    expect(references).toEqual([
      { specifier: '@opentelemetry/api', line: 2 },
      { specifier: '@opentelemetry/core', line: 3 },
      { specifier: '@opentelemetry/sdk-node', line: 4 },
      { specifier: '@opentelemetry/resources', line: 6 },
      { specifier: '@opentelemetry/sdk-metrics', line: 8 },
      { specifier: '@opentelemetry/semantic-conventions', line: 10 },
      { specifier: '@opentelemetry/api-logs', line: 12 },
      { specifier: 'module', line: 13 },
      { specifier: '@opentelemetry/context-async-hooks', line: 14 },
      { specifier: '@opentelemetry/sdk-logs', line: 16 },
      { specifier: '@opentelemetry/sdk-trace-node', line: 18 }
    ]);
    expect(dynamic).toEqual([19]);
  });

  it('sharedLibTarget matches only anchored shared-lib specifiers', () => {
    expect(sharedLibTarget('shared-lib/tracing')).toBe('tracing');
    expect(sharedLibTarget('../../shared/lib/tracing')).toBe('tracing');
    expect(sharedLibTarget('../../shared-lib')).toBe('index');
    expect(sharedLibTarget('./legacy/shared/lib/helper')).toBeNull();
    expect(sharedLibTarget('@scope/shared-lib')).toBeNull();
  });

  it('componentTracingReferences includes prefilter-matched files with a dynamic loader', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'genie-otel-guard-'));
    try {
      const file = path.join(dir, 'dynamic-only.js');
      fs.writeFileSync(file, "const name = '@opentelemetry/sdk-node';\nrequire(name);\n");
      const result = componentTracingReferences(dir);
      expect(result.packages.size).toBe(0);
      expect(result.dynamic).toEqual([`${path.relative(REPO_ROOT, file)}:2`]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('discovers the tracing consumers and their OTel requirements', () => {
    // A silently empty scan would pass the contract test below.
    const okf = componentOtelManifests.find((component) => path.basename(component.dir) === 'okf-server');
    expect(okf).toBeDefined();
    expect(okf.expected).toEqual(expect.arrayContaining(requiredOtelByTracing));
    const okfSdkTraceBase = okf.required.get('@opentelemetry/sdk-trace-base') || [];
    expect(okfSdkTraceBase.length).toBeGreaterThan(0);
    expect(okfSdkTraceBase.every((where) => where.startsWith('components/shared/lib/tracing.js:'))).toBe(true);

    const backend = componentOtelManifests.find((component) => path.basename(component.dir) === 'gov-chat-backend');
    expect(backend).toBeDefined();
    expect(backend.expected).toContain('@opentelemetry/exporter-metrics-otlp-http');
    expect(backend.expected).toContain('@opentelemetry/sdk-trace-base');
    expect(backend.expected).toContain('@opentelemetry/core');
    expect(backend.expected).toContain('@opentelemetry/api');
  });

  it('finds no dynamic or unexpectedly unresolved local require in the scanned graphs', () => {
    const dynamic = componentOtelManifests.flatMap((component) =>
      component.dynamic.map((where) => `${component.name}:${where}`)
    );
    expect(dynamic).toEqual([]);

    const unresolved = componentOtelManifests.flatMap((component) =>
      component.unresolved.map((where) => `${component.name}:${where}`)
    );
    // Known pre-existing dead shim: okf-server's producer service still requires
    // a module that was removed. Any other unresolved local require is a dropped
    // scan edge that could hide an OTel package.
    expect(unresolved).toEqual([
      'genie-okf-server:components/okf-server/services/producer-service.js -> ./topic-link-authoring-service'
    ]);
  });

  it('declares every required @opentelemetry/* package in dependencies', () => {
    const undeclared = componentOtelManifests
      .filter((component) => component.missing.length > 0)
      .map((component) => ({ component: component.name, missing: component.missing }));
    expect(undeclared).toEqual([]);
  });

  it('resolves a single version of each @opentelemetry/* package per component lockfile', () => {
    const duplicates = componentOtelManifests.flatMap((component) => {
      const { packages } = readComponentLockfile(component);
      const versions = new Map();
      for (const [key, entry] of Object.entries(packages)) {
        const match = key.match(/(?:^|\/)node_modules\/(@opentelemetry\/[^/]+)$/);
        if (!match) continue;
        if (!versions.has(match[1])) versions.set(match[1], new Set());
        versions.get(match[1]).add(entry.version);
      }
      return [...versions.entries()]
        .filter(([, resolved]) => resolved.size > 1)
        .map(([name, resolved]) => ({ component: component.name, package: name, versions: [...resolved].sort() }));
    });
    expect(duplicates).toEqual([]);
  });

  it('the lockfile guard fails on a component without package-lock.json', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'genie-otel-lock-'));
    try {
      expect(() => readComponentLockfile({ name: 'temp-component', dir })).toThrow(
        'temp-component: missing package-lock.json'
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('the lockfile guard fails on an unsupported lockfile version', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'genie-otel-lock-'));
    try {
      fs.writeFileSync(path.join(dir, 'package-lock.json'), JSON.stringify({ lockfileVersion: 2, packages: {} }));
      expect(() => readComponentLockfile({ name: 'temp-component', dir })).toThrow(
        'temp-component: expected a lockfile v3 with a packages map (got v2)'
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
