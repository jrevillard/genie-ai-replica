'use strict';

// shared/lib is consumed through its barrel (`require('../shared-lib')`) and
// through deep module imports. A module that requires a package shared/lib's
// own package.json does not declare only resolves while every consuming
// component happens to declare that package itself; a consumer that does not
// (or a standalone install of shared/lib) dies with MODULE_NOT_FOUND at
// require time, inside the request-path middleware (#3175).
//
// The contract: every bare package required by a module reachable from the
// barrel is declared in components/shared/lib/package.json (dependencies,
// optionalDependencies or peerDependencies).

const fs = require('fs');
const path = require('path');
const { builtinModules } = require('module');

const SHARED_LIB = path.resolve(__dirname, '..');
const BARREL = path.join(SHARED_LIB, 'index.js');

// A require statement is matched only at the start of a line (optional
// indentation) so prose in comments that quotes `require('...')` is not
// mistaken for code. The optional declaration prefix covers both the plain
// binding and the destructuring form.
const REQUIRE_CALL = /^\s*(?:(?:const|let|var)\s+[^=]+=\s*)?require\(\s*['"]([^'"]+)['"]\s*\)/gm;

function packageName(specifier) {
  const parts = specifier.split('/');
  return specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
}

function isBuiltin(specifier) {
  if (specifier.startsWith('node:')) return true;
  const bare = specifier.replace(/^node:/, '');
  return builtinModules.includes(bare) || builtinModules.includes(bare.split('/')[0]);
}

function resolveRelative(fromFile, specifier) {
  const base = path.resolve(path.dirname(fromFile), specifier);
  const candidates = [base, `${base}.js`, `${base}.json`, path.join(base, 'index.js'), path.join(base, 'index.json')];
  return candidates.find((candidate) => fs.existsSync(candidate) && fs.statSync(candidate).isFile());
}

function lineOf(source, index) {
  return source.slice(0, index).split('\n').length;
}

// Walk the barrel's require graph: every local module it reaches, every bare
// package they require, and every local require that failed to resolve (a
// silently unresolved edge would stop the scan early and leave its packages
// unchecked).
function scanBarrelGraph() {
  const files = new Set();
  const packages = new Map();
  const unresolved = [];
  const queue = [BARREL];
  while (queue.length) {
    const file = queue.shift();
    if (files.has(file)) continue;
    files.add(file);
    const source = fs.readFileSync(file, 'utf8');
    for (const match of source.matchAll(REQUIRE_CALL)) {
      const specifier = match[1];
      if (specifier.startsWith('.')) {
        const resolved = resolveRelative(file, specifier);
        if (resolved) {
          queue.push(resolved);
        } else {
          unresolved.push(`${path.relative(SHARED_LIB, file)}:${lineOf(source, match.index)} -> ${specifier}`);
        }
        continue;
      }
      if (isBuiltin(specifier)) continue;
      const name = packageName(specifier);
      if (!packages.has(name)) packages.set(name, []);
      packages.get(name).push(`${path.relative(SHARED_LIB, file)}:${lineOf(source, match.index)}`);
    }
  }
  return { files, packages, unresolved };
}

const { files, packages, unresolved } = scanBarrelGraph();
const manifest = JSON.parse(fs.readFileSync(path.join(SHARED_LIB, 'package.json'), 'utf8'));
const declared = new Set([
  ...Object.keys(manifest.dependencies || {}),
  ...Object.keys(manifest.optionalDependencies || {}),
  ...Object.keys(manifest.peerDependencies || {})
]);

describe('shared/lib declares the packages its barrel requires', () => {
  it('discovers the barrel graph, including security-middleware', () => {
    // A silently empty or truncated scan would pass the contract test below.
    expect(unresolved).toEqual([]);
    expect(files.size).toBeGreaterThan(15);
    expect(files.has(path.join(SHARED_LIB, 'security-middleware.js'))).toBe(true);
    expect(files.has(path.join(SHARED_LIB, 'melt', 'victorialogs-client.js'))).toBe(true);
    expect([...packages.keys()]).toEqual(expect.arrayContaining(['express-rate-limit', 'geoip-lite', 'validator']));
  });

  it('declares every bare package required by a module reachable from the barrel', () => {
    const undeclared = [...packages.entries()]
      .filter(([name]) => !declared.has(name))
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, requiredBy]) => ({ package: name, requiredBy }));

    expect(undeclared).toEqual([]);
  });
});
