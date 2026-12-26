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
// path, so the component that boots tracing.js installs the SDK, and shared/lib's
// own `npm ci` must not install a second copy.

const fs = require('fs');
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

const { files, packages, unresolved, dynamic } = barrelGraph;
const manifest = JSON.parse(fs.readFileSync(path.join(SHARED_LIB, 'package.json'), 'utf8'));
const declared = new Set([
  ...Object.keys(manifest.dependencies || {}),
  ...Object.keys(manifest.optionalDependencies || {}),
  ...Object.keys(manifest.peerDependencies || {})
]);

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

    const requiredFiles = (name) => packages.get(name).map((where) => where.split(':')[0]);
    expect(requiredFiles('express-rate-limit')).toEqual(['security-middleware.js']);
    expect(requiredFiles('geoip-lite')).toEqual(['security-middleware.js']);
    expect(requiredFiles('validator')).toEqual(['security-middleware.js']);
  });

  it('declares every bare package required by a module reachable from the barrel', () => {
    const undeclared = [...packages.entries()]
      .filter(([name]) => !declared.has(name))
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, requiredBy]) => ({ package: name, requiredBy }));

    expect(undeclared).toEqual([]);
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

    const requiredFiles = (name) => deepGraph.packages.get(name).map((where) => where.split(':')[0]);
    expect(requiredFiles('@opentelemetry/sdk-node')).toEqual(['tracing.js']);
    expect(requiredFiles('@opentelemetry/auto-instrumentations-node')).toEqual(['tracing.js']);
  });

  it('declares every bare package required by a deep-import entrypoint', () => {
    const undeclared = [...deepGraph.packages.entries()]
      .filter(([name]) => !declared.has(name))
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, requiredBy]) => ({ package: name, requiredBy }));

    expect(undeclared).toEqual([]);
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

const requiredByTracing = new Set(
  [barrelGraph, deepGraph]
    .flatMap((graph) => [...graph.packages.entries()])
    .filter(([, where]) => where.some((at) => at.startsWith('tracing.js:')))
    .map(([name]) => name)
);
const requiredOtelByTracing = [...requiredByTracing].filter((name) => name.startsWith('@opentelemetry/')).sort();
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
      [...CONSUMER_PROVIDED_OTEL].sort()
    );
  });

  it('declares them as optional peerDependencies, not dependencies', () => {
    // A consumer-provided package in `dependencies` or `optionalDependencies`
    // would be installed by shared/lib's own npm ci — a second SDK copy that also
    // drags npm audit findings into shared/lib. A non-optional peer would install
    // the same way.
    const declarations = CONSUMER_PROVIDED_OTEL.map((name) => ({
      package: name,
      peer: Object.hasOwn(manifest.peerDependencies || {}, name),
      optionalPeer: manifest.peerDependenciesMeta?.[name]?.optional === true,
      dependency: Object.hasOwn(manifest.dependencies || {}, name),
      optionalDependency: Object.hasOwn(manifest.optionalDependencies || {}, name)
    }));

    expect(declarations).toEqual(
      CONSUMER_PROVIDED_OTEL.map((name) => ({
        package: name,
        peer: true,
        optionalPeer: true,
        dependency: false,
        optionalDependency: false
      }))
    );
  });
});
