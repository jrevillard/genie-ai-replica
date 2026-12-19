'use strict';

// The two import paths into `shared/lib` do not expose the same shape:
//
//   require('<component>/shared-lib')            -> { tracingBaggage: {…} }
//   require('<component>/shared-lib/tracing-baggage') -> { createGeniePropagator, withBaggage }
//
// Reaching for a barrel key on the deep path binds `undefined`, and the call
// throws at whatever point it is first reached — which for `tracing.js` meant
// the process exited at startup. A source-text assertion could not catch it:
// the call site held the right text while the value it was called on was
// undefined, and the branch it lives in never runs under `NODE_ENV=test`.
//
// This checks the binding against what the module really exports, for every
// deep import in shipped code, resolved from disk rather than from a hardcoded
// table — so a module nobody listed cannot silently pass as "not checked".

const fs = require('fs');
const path = require('path');

// The shared verifier (keycloak-auth-service) requires `jose` — an ESM-only
// package the jest runtime cannot require. The scan below LOADS every shared
// module it checks (to inspect real exported member names), so stub `jose`
// here; the stub never executes verifier logic, it only lets the module load.
jest.mock('jose', () => ({
  jwtVerify: jest.fn(),
  createRemoteJWKSet: jest.fn(),
  // The verifier also destructures jose's decoder at module load, so the
  // stub carries it: the destructure must not be silently incomplete.
  // This suite never verifies a token, so the stub is never called.
  decodeProtectedHeader: jest.fn()
}));

const COMPONENTS = path.resolve(__dirname, '..', '..', '..');
const SHARED_LIB = path.join(COMPONENTS, 'shared', 'lib');
const SCANNED = ['gov-chat-backend', 'document-repository'];
const SKIP_DIRS = new Set(['node_modules', '__tests__', 'coverage', 'reports', 'dist', '.git']);

// `const { a, b: c } = require('…/shared-lib/<mod>')` — `[^{}]*` keeps the
// match inside one object literal instead of running past a stray brace.
const DESTRUCTURED = /const\s*\{([^{}]*)\}\s*=\s*require\(['"][^'"]*shared-lib\/([\w-]+)['"]\)/g;
// `const mod = require('…/shared-lib/<mod>')` — the destructure form starts
// with `{`, so this cannot match it.
const WHOLE_MODULE = /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*require\(['"][^'"]*shared-lib\/([\w-]+)['"]\)/g;

function shippedJsFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) out.push(...shippedJsFiles(path.join(dir, entry.name)));
    } else if (entry.name.endsWith('.js')) {
      out.push(path.join(dir, entry.name));
    }
  }
  return out;
}

function resolveModule(moduleName) {
  // A shared helper is either a single file or a directory with an index
  // (`melt` is the latter), matching what Node resolves for a bare specifier.
  const candidates = [path.join(SHARED_LIB, `${moduleName}.js`), path.join(SHARED_LIB, moduleName)];
  return candidates.find((candidate) => fs.existsSync(candidate));
}

function loadModule(file, moduleName) {
  const resolved = resolveModule(moduleName);
  expect(resolved).toBeDefined();
  return require(resolved);
}

function lineOf(source, index) {
  return source.slice(0, index).split('\n').length;
}

const files = SCANNED.flatMap((c) => shippedJsFiles(path.join(COMPONENTS, c)));

describe('deep shared-lib imports bind to real exports', () => {
  it('finds the shipped components it is meant to scan', () => {
    // A silently empty scan would pass every other test in this file.
    expect(files.length).toBeGreaterThan(50);
    expect(files.some((f) => f.endsWith(path.join('gov-chat-backend', 'src', 'host', 'tracing.js')))).toBe(true);
    expect(files.some((f) => f.endsWith(path.join('document-repository', 'src', 'tracing.js')))).toBe(true);
  });

  it.each(files)('%s', (file) => {
    const source = fs.readFileSync(file, 'utf8');

    for (const match of source.matchAll(DESTRUCTURED)) {
      const [, rawNames, moduleName] = match;
      const exported = loadModule(file, moduleName);
      const names = rawNames
        .split(',')
        .map((n) => n.trim().split(':')[0].trim())
        .filter(Boolean);

      for (const name of names) {
        expect({
          file: path.relative(COMPONENTS, file),
          line: lineOf(source, match.index),
          member: `${moduleName}.${name}`,
          exported: Object.hasOwn(exported, name)
        }).toEqual({
          file: path.relative(COMPONENTS, file),
          line: lineOf(source, match.index),
          member: `${moduleName}.${name}`,
          exported: true
        });
      }
    }

    for (const match of source.matchAll(WHOLE_MODULE)) {
      const [, binding, moduleName] = match;
      const exported = loadModule(file, moduleName);

      // Every `binding.member` use in the file is a claim about the module's
      // shape, and a misspelled one is undefined until it is called.
      for (const use of source.matchAll(new RegExp(`\\b${binding}\\.([A-Za-z_$][\\w$]*)`, 'g'))) {
        expect({
          file: path.relative(COMPONENTS, file),
          line: lineOf(source, use.index),
          member: `${moduleName}.${use[1]}`,
          exported: Object.hasOwn(exported, use[1])
        }).toEqual({
          file: path.relative(COMPONENTS, file),
          line: lineOf(source, use.index),
          member: `${moduleName}.${use[1]}`,
          exported: true
        });
      }
    }
  });
});

// The IMAGE layout is what the runtime resolves — and it is the ONE thing the
// gate above cannot see. Each image copies shared/lib to /app/shared-lib and
// the component's sources into their own sub-tree; the image then DROPS the
// component's node_modules/shared-lib (the dev-time resolution path). A deep
// import spelled at the WRONG depth still resolves under Jest (this suite's
// mapper rewrites the specifier) and under a dev server (node_modules is on
// the resolution path) — and answers MODULE_NOT_FOUND in the image, where
// the container crash-loops at boot with the whole pipeline green.
//
// So: resolve every deep shared-lib specifier against the IMAGE layout and
// fail unless it lands exactly on /app/shared-lib/<module>.
// DISCOVERED, not transcribed (#2891): a component's image carries
// shared/lib when its SHIPPED stage copies shared/lib to ./shared-lib. The
// list used to be a literal map, so a fourth image carrying shared/lib was
// not scanned at all — the guard for a class covered only its members of the
// day. The per-component source prefix and its image destination are derived
// from the same Dockerfile, so the model cannot drift from the Dockerfiles:
// there is no transcription left to check.

/** The stage Docker ships: the LAST one (no --target is used for these
 * components). */
function shippedStage(dockerfileText) {
  const stages = dockerfileText.split(/^FROM\s+/m).slice(1);
  return stages.length ? stages[stages.length - 1] : null;
}

function escapeRegex(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// A stage's COPY of the shared library to the image root. The source token
// differs by context: the build context spells `shared/lib`, the image path
// `shared-lib`.
const sharedLibCopy = (source) => new RegExp(`^\\s*COPY\\s+(?:--\\S+\\s+)?\\S*${source}\\s+\\./shared-lib\\s*$`, 'm');
// The image carries shared/lib at its ROOT, or it is not a shared-lib image.
const SHIPPED_SHARED_LIB = sharedLibCopy('shared-lib');
// A builder-stage copy, whatever the stage does with it later.
const ANY_STAGE_SHARED_LIB = sharedLibCopy('shared/lib');

/** The component's own COPY lines in one stage: 'COPY <component>/<source>
 * ./<dest>' (or an absolute /app/<dest>). Longest source prefix first, so the
 * most specific COPY wins ('src/' over ''). */
function sourceCopies(stageText, component) {
  return [
    ...stageText.matchAll(
      new RegExp(`^\\s*COPY\\s+(?:--\\S+\\s+)?${escapeRegex(component)}/(\\S*)\\s+(?:\\./|/app/)(\\S*)\\s*$`, 'gm')
    )
  ]
    .map((m) => ({ source: m[1], dest: m[2] }))
    .sort((a, b) => b.source.length - a.source.length);
}

function componentImageModel() {
  const model = {};
  for (const entry of fs.readdirSync(COMPONENTS, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const component = entry.name;
    const dockerfilePath = path.join(COMPONENTS, component, 'Dockerfile');
    if (!fs.existsSync(dockerfilePath)) continue;
    const dockerfile = fs.readFileSync(dockerfilePath, 'utf8');
    const shipped = shippedStage(dockerfile);
    if (!shipped || !SHIPPED_SHARED_LIB.test(shipped)) {
      // A builder that copied shared/lib into a shipped-less stage is the
      // crash-loop image: every consumer answers MODULE_NOT_FOUND at boot.
      // It must be a failure, never a silent drop out of the scan.
      if (shipped && ANY_STAGE_SHARED_LIB.test(dockerfile)) {
        throw new Error(`${component}: a stage copies shared/lib but the SHIPPED stage does not carry ./shared-lib`);
      }
      continue;
    }
    // The component's own sources, with the destination the image gives them.
    const copies = sourceCopies(shipped, component);
    if (!copies.length) {
      throw new Error(
        `${component}: its shipped stage carries shared/lib but no 'COPY ${component}/… .' line to derive the layout from`
      );
    }
    model[component] = { copies };
  }
  return model;
}

const IMAGE_MODEL = componentImageModel();

// A deep shared-lib import: a RELATIVE specifier naming shared-lib as a path
// SEGMENT. The module segment is optional — the bare barrel ('../shared-lib')
// is a shipped import too, and a wrong depth on it crashes the image exactly
// like a wrong depth on a module import.
const DEEP_SPECIFIER = /require\(['"](\.\.?\/(?:[^'"]+\/)*shared-lib(?:\/[^'"]*)?)['"]\)/g;

function imageRelativePath(component, file) {
  const rel = path.relative(path.join(COMPONENTS, component), file).split(path.sep).join('/');
  const copy = IMAGE_MODEL[component].copies.find((c) => rel.startsWith(c.source));
  if (!copy) return null; // not in the runtime image
  return copy.dest + rel.slice(copy.source.length);
}

const imageFiles = Object.keys(IMAGE_MODEL).flatMap((component) =>
  shippedJsFiles(path.join(COMPONENTS, component)).map((file) => ({ component, file }))
);

describe('deep shared-lib imports resolve under the IMAGE layout', () => {
  it('scans the components whose images carry shared/lib', () => {
    // A silently empty scan would pass every other test in this file.
    expect(imageFiles.length).toBeGreaterThan(50);
    expect(
      imageFiles.some((f) =>
        f.file.endsWith(path.join('document-repository', 'src', 'controllers', 'fileController.js'))
      )
    ).toBe(true);
    expect(
      imageFiles.some((f) => f.file.endsWith(path.join('okf-server', 'src', 'host', 'workers', 'ingestWorker.js')))
    ).toBe(true);
  });

  it('the specifier pattern still MATCHES the shipped imports', () => {
    // The scan's own discovery is a regex — and a regex that matches nothing
    // leaves the whole gate green while it scans nothing. So the match count
    // is pinned: today 228 specifiers (62 bare barrel, 166 deep) across the
    // three components, and every component must contribute. A formatting
    // change that hides the specifiers (spaces inside the call) would
    // otherwise silently un-scan them.
    const perComponent = {};
    let total = 0;
    for (const { component, file } of imageFiles) {
      const source = fs.readFileSync(file, 'utf8');
      const matches = [...source.matchAll(DEEP_SPECIFIER)].length;
      perComponent[component] = (perComponent[component] || 0) + matches;
      total += matches;
    }
    // The component set is the DERIVED model: a fourth image carrying
    // shared/lib joins the scan without this test being edited (#2891).
    expect(Object.keys(perComponent).sort()).toEqual(Object.keys(IMAGE_MODEL).sort());
    // The floor: the shipped tree carries 228 specifiers; a drop of more
    // than a handful means the pattern stopped matching something.
    expect(total).toBeGreaterThanOrEqual(200);
    for (const component of Object.keys(IMAGE_MODEL)) {
      expect(perComponent[component]).toBeGreaterThan(0);
    }
  });

  // The images DROP node_modules/shared-lib, so the bare package specifier
  // (which jest.moduleNameMapper happily resolves in every component) can
  // never resolve at runtime. Zero occurrences in the shipped tree today:
  // this pins that, so the next one is a red gate instead of a boot-time
  // MODULE_NOT_FOUND (#2891).
  const BARE_SPECIFIER = /require\(['"]shared-lib(?:\/[^'"]*)?['"]\)/g;
  it('no shipped file imports shared-lib as a bare package specifier', () => {
    const offenders = [];
    for (const { file } of imageFiles) {
      const source = fs.readFileSync(file, 'utf8');
      for (const match of source.matchAll(BARE_SPECIFIER)) {
        offenders.push({ file: path.relative(COMPONENTS, file), line: lineOf(source, match.index) });
      }
    }
    expect(offenders).toEqual([]);
  });

  it('every component that imports shared-lib is in the derived model', () => {
    // The model is derived from Dockerfile spellings; a valid COPY written
    // differently (trailing slash, an extra flag) would drop a component
    // silently. Its own source is the independent witness: a component whose
    // shipped code imports shared-lib must be in the model.
    const missing = fs
      .readdirSync(COMPONENTS, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .filter((component) => !(component in IMAGE_MODEL))
      .filter((component) =>
        shippedJsFiles(path.join(COMPONENTS, component)).some(
          (file) => [...fs.readFileSync(file, 'utf8').matchAll(DEEP_SPECIFIER)].length > 0
        )
      );
    expect(missing).toEqual([]);
  });

  it('the COPY model reads relative and absolute destinations, most specific first', () => {
    // No shipped Dockerfile uses an absolute destination today, so the
    // /app/ branch needs its own fixture or it is untested code.
    const stage = [
      'COPY demo/src/ /app/src/',
      'COPY demo/ ./',
      'COPY demo/package.json ./',
      'COPY shared/lib ./shared-lib'
    ].join('\n');
    expect(sourceCopies(stage, 'demo')).toEqual([
      { source: 'package.json', dest: '' },
      { source: 'src/', dest: 'src/' },
      { source: '', dest: '' }
    ]);
  });

  it('the shared-lib barrel resolves: Node resolves a directory require to its index.js', () => {
    // The bare barrel ('../shared-lib') is imported 62 times across the three
    // components; shared/lib's package.json declares no "main", so the INDEX
    // is what every one of them resolves to. One fact, one assertion.
    expect(fs.existsSync(path.join(SHARED_LIB, 'index.js'))).toBe(true);
  });

  it.each(imageFiles)('$component/$file', ({ component, file }) => {
    const source = fs.readFileSync(file, 'utf8');
    const imageRel = imageRelativePath(component, file);
    if (!imageRel) {
      // Not placed in the image by the derived model. That must be an
      // EXEMPTION only for files that do not import shared-lib: a file with a
      // deep import that the model cannot place is a coverage hole (a moved
      // COPY line, a glob the model does not understand) and skipping it is
      // exactly how the gate goes green over zero coverage (#2891 review).
      // The it.each title names the file.
      expect([...source.matchAll(DEEP_SPECIFIER)]).toEqual([]);
      return;
    }
    const imageDir = path.posix.dirname(imageRel);

    for (const match of source.matchAll(DEEP_SPECIFIER)) {
      const specifier = match[1];
      const resolved = path.posix.normalize(path.posix.join(imageDir, specifier));
      // The image carries shared/lib at its ROOT: any other landing (a level
      // deeper, a level shallower) is a MODULE_NOT_FOUND at container start.
      expect({
        file: path.relative(COMPONENTS, file),
        specifier,
        resolved
      }).toEqual({
        file: path.relative(COMPONENTS, file),
        specifier,
        resolved: resolved === 'shared-lib' || resolved.startsWith('shared-lib/') ? resolved : 'shared-lib/<module>'
      });
      if (resolved === 'shared-lib') {
        // The bare barrel — its index is asserted once, above.
        continue;
      }
      const moduleName = resolved.slice('shared-lib/'.length);
      // A shared helper is either a single file or a directory with an index
      // (`melt` is the latter) — same shape Node resolves for a bare specifier.
      const exists =
        fs.existsSync(path.join(SHARED_LIB, `${moduleName}.js`)) ||
        fs.existsSync(path.join(SHARED_LIB, moduleName, 'index.js'));
      expect({
        file: path.relative(COMPONENTS, file),
        module: moduleName,
        exists
      }).toEqual({
        file: path.relative(COMPONENTS, file),
        module: moduleName,
        exists: true
      });
    }
  });
});
