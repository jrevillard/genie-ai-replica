# BFF hexagonal refactor — MR 1 (skeleton + architecture gate) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Lay the `src/{domain,ports,adapters,host}` skeleton in the BFF, install a custom import-boundary gate that fails CI on any future forbidden import, and commit the documented legacy allowlist.

**Architecture:** Plain JS (CommonJS) + Jest 30. The gate is a Jest test that parses each file's `require()` calls with a regex and compares resolved paths against zone rules (domain / ports / adapters / host). No new runtime dependency: ArchUnitTS 2.5.5 was probed on this machine and cannot follow `require()` edges between CommonJS files (it reports only self-edges), so it is not adopted. The gate is a ratchet: the existing legacy tree is listed explicitly in the test file and the list can only shrink.

**Tech Stack:** Node.js, CommonJS, Jest 30, `path`/`fs` built-ins only.

**Spec:** `docs/superpowers/specs/2026-12-07-bff-hexagonal-refactor-design.md`

## Global Constraints

- Component: `components/gov-chat-backend` (the BFF).
- Branch: `refactor/bff-hexagonal` (long-lived). MR 1 is the first stacked MR.
- English only: code, comments, test names, commit messages, MR text.
- No behaviour change in MR 1: no existing file is moved or edited.
- Jest testMatch is `**/__tests__/**/*.test.js`; the gate lives at `components/gov-chat-backend/__tests__/architecture.test.js`.
- The gate must run in the existing CI Jest job (`npm test`) and fail the pipeline when red.
- Ratchet rule: `LEGACY_ALLOWLIST` entries are removed only by the MR that migrates their area; adding an entry requires a visible review-able edit of the test file.
- The legacy directories are `config.js constants controllers middleware routes services scripts tests tracing.js tracing-db.js metrics.js swagger-*.js index.js` and the loose root files; the shared library is reached as `./shared-lib` (a symlink to `../shared/lib`).

---

### Task 1: Install the import-boundary gate

**Files:**
- Create: `components/gov-chat-backend/__tests__/architecture.test.js`

**Interfaces:**
- Consumes: nothing from earlier tasks.
- Produces: the exported constants `ZONES`, `LEGACY_ALLOWLIST` and the helper `importsOf(file)` used by later slices' tests; the rule names `C1`, `R1`, `C2`, `C3`, `C4`.

- [ ] **Step 1: Write the failing test**

```js
// components/gov-chat-backend/__tests__/architecture.test.js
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
  host: (p) => p.startsWith('src/host/'),
};

// Legacy areas not yet migrated into src/. One line per area; each line is
// removed by the MR that migrates it (final state: empty).
const LEGACY_ALLOWLIST = [
  'config.js', 'constants', 'controllers', 'index.js', 'metrics.js',
  'middleware', 'routes', 'scripts', 'services', 'tests',
  'tracing.js', 'tracing-db.js', 'swagger-definition.js',
  'swagger-oauth2-base.js', 'swagger-schemas.js',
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
        const r = rel(target);
        if (ZONES.domain(target) || ZONES.ports(target)) continue;
        violations.push(`${rel(file)} -> ${r}`);
      }
    }
    expect(violations).toEqual([]);
  });

  test('R1: domain imports no I/O library', () => {
    const IO = ['express', 'arangojs', 'axios', 'ioredis', 'redis', 'pg',
      'keycloak-connect', 'nodemailer', 'fs', 'child_process', 'http', 'https', 'net'];
    const violations = [];
    for (const file of walk(path.join(SRC, 'domain'))) {
      const code = fs.readFileSync(file, 'utf8');
      for (const lib of IO) {
        if (new RegExp(`require\\(\\s*['"]${lib}(/[^'"]*)?['"]\\s*\\)`).test(code)) {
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
        if (!ZONES.ports(target)) violations.push(`${rel(file)} -> ${rel(target)}`);
      }
    }
    expect(violations).toEqual([]);
  });

  test('C3: an adapter imports only ports and its own tool directory', () => {
    const violations = [];
    for (const file of walk(path.join(SRC, 'adapters'))) {
      const ownTool = rel(file).split('/').slice(0, 3).join('/'); // src/adapters/<tool>
      for (const target of importsOf(file)) {
        if (ZONES.ports(target)) continue;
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
```

- [ ] **Step 2: Run the test to verify it fails**

Run:
```bash
cd components/gov-chat-backend && npx jest __tests__/architecture.test.js
```
Expected: the first test (`the gate actually inspects files`) PASSES (the legacy tree has files) and the four zone tests PASS vacuously (`src/` does not exist yet, C1's walker returns `[]`). The suite is green but proves nothing yet about the zones; Step 3 creates the skeleton so the zone tests exercise real paths.

- [ ] **Step 3: Create the skeleton directories**

```bash
cd components/gov-chat-backend
mkdir -p src/domain src/ports src/adapters src/host/http
printf '# src/domain/: pure core. No I/O, no adapter, no host import (C1, R1).\n' > src/domain/README.md
printf '# src/ports/: interfaces per business need. Import nothing concrete (C2).\n' > src/ports/README.md
printf '# src/adapters/: one directory per tool. Import only ports/ and itself (C3).\n' > src/adapters/README.md
printf '# src/host/: composition root and HTTP driving adapters.\n' > src/host/README.md
```

- [ ] **Step 4: Plant a forbidden import and verify C1 catches it**

```bash
cd components/gov-chat-backend
printf "const x = require('../adapters/probe');\nmodule.exports = x;\n" > src/domain/probe.js
npx jest __tests__/architecture.test.js -t "C1"
```
Expected: FAIL with `src/domain/probe.js -> src/adapters/probe`.

- [ ] **Step 5: Remove the probe and verify the suite is green**

```bash
cd components/gov-chat-backend
rm src/domain/probe.js
npm test
```
Expected: full Jest suite PASS (86 existing suites + the new architecture suite).

- [ ] **Step 6: Commit**

```bash
git add components/gov-chat-backend/__tests__/architecture.test.js components/gov-chat-backend/src
git commit -m "test(bff): import-boundary gate and hexagonal skeleton"
```

## Self-review

- Spec § Target structure: `src/{domain,ports,adapters,host}` created (Task 1 Step 3).
- Spec § Dependency rule: C1, R1, C2, C3 encoded; host is the root (C4 only forbids legacy imports from host).
- Spec § Architecture test and ratchet: allowlist lives in the test file, shrink-only.
- Spec § CI: runs inside `npm test`, no new job.
- Deviation from the design doc: ArchUnitTS was replaced by the custom gate after it was probed and could not follow CommonJS `require()` edges (only self-edges reported). The design doc is amended in the same MR.
- Placeholder scan: none; every step carries its commands and code.
