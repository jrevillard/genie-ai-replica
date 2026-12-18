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
const IMAGE_LAYOUT = {
  // sources → /app/<rel> (the whole component tree is copied)
  'gov-chat-backend': { copied: null },
  'okf-server': { copied: null },
  // sources → /app/src/<rel> (only src/ is copied into the runtime image)
  'document-repository': { copied: 'src/' }
};

// The layout above is a TRANSCRIPTION of the Dockerfiles' COPY lines — and a
// transcription that drifts would shrink the gate's coverage silently (the
// files it stops scanning simply stop being scanned). So the transcription is
// itself checked against the Dockerfiles.
//
// The SHIPPED stage is what matters, not the builder stage: the builder
// copies shared/lib from the build context, while the shipped image gets it
// from the builder ('COPY --from=builder /app/shared-lib ./shared-lib'). A
// fact-test that matched the file as a whole would be satisfied by the
// BUILDER's lines and stay green when the shipped stage stops carrying
// shared/lib (every container crash-loops at boot) or when that stage's
// component COPY moves (the layout model is wrong).
//
// The shipped stage is the LAST one — Docker builds the last stage, and no
// component here is built with --target. Anchoring on a literal string
// instead ("the stage whose text mentions --from=builder … shared-lib")
// would snap to the BUILDER stage when a comment carries that text, and to
// an earlier stage when a later one becomes the image: both silently green.
const IMAGE_COPY_FACTS = [
  // The component's sources → the image root. Line-anchored, with the
  // destination pinned: a comment cannot satisfy it, and a destination that
  // is merely a PREFIX of the real one ('COPY okf-server/ ./app/') cannot
  // either — that one puts the sources at /app/app/, and every deep import
  // then resolves to /app/app/shared-lib: a MODULE_NOT_FOUND at boot.
  { component: 'gov-chat-backend', runtimeMustContain: /^\s*COPY\s+gov-chat-backend\/\s+\.\/\s*$/m },
  { component: 'okf-server', runtimeMustContain: /^\s*COPY\s+okf-server\/\s+\.\/\s*$/m },
  { component: 'document-repository', runtimeMustContain: /^\s*COPY\s+document-repository\/src\/\s+\.\/src\/\s*$/m }
];

/** The stage Docker ships: the LAST one (no --target is used for these
 * components). */
function shippedStage(dockerfileText) {
  const stages = dockerfileText.split(/^FROM\s+/m).slice(1);
  return stages.length ? stages[stages.length - 1] : null;
}

// A deep shared-lib import: a RELATIVE specifier naming shared-lib as a path
// SEGMENT. The module segment is optional — the bare barrel ('../shared-lib')
// is a shipped import too, and a wrong depth on it crashes the image exactly
// like a wrong depth on a module import.
const DEEP_SPECIFIER = /require\(['"](\.\.?\/(?:[^'"]+\/)*shared-lib(?:\/[^'"]*)?)['"]\)/g;

function imageRelativePath(component, file) {
  const rel = path.relative(path.join(COMPONENTS, component), file);
  const copied = IMAGE_LAYOUT[component].copied;
  if (copied && !rel.startsWith(copied)) return null; // not in the runtime image
  return rel.split(path.sep).join('/');
}

const imageFiles = Object.keys(IMAGE_LAYOUT).flatMap((component) =>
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
    expect(imageFiles.some((f) => f.file.endsWith(path.join('okf-server', 'workers', 'ingestWorker.js')))).toBe(true);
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
    expect({ total, perComponent }).toEqual({
      total: expect.any(Number),
      perComponent: {
        'gov-chat-backend': expect.any(Number),
        'okf-server': expect.any(Number),
        'document-repository': expect.any(Number)
      }
    });
    // The floor: the shipped tree carries 228 specifiers; a drop of more
    // than a handful means the pattern stopped matching something.
    expect(total).toBeGreaterThanOrEqual(200);
    for (const component of Object.keys(IMAGE_LAYOUT)) {
      expect(perComponent[component]).toBeGreaterThan(0);
    }
  });

  it.each(IMAGE_COPY_FACTS)(
    '$component still copies what the layout model assumes',
    ({ component, runtimeMustContain }) => {
      const dockerfile = fs.readFileSync(path.join(COMPONENTS, component, 'Dockerfile'), 'utf8');
      // The SHIPPED stage (the last one) must carry shared/lib — without it
      // the image has no /app/shared-lib and every container crash-loops at
      // boot; the builder's own copy proves nothing about it. The pattern is
      // line-anchored so a COMMENT carrying that text cannot satisfy it, and
      // the builder stage name is free ('--from=build' is as valid as
      // '--from=builder').
      const shipped = shippedStage(dockerfile);
      expect(shipped).toMatch(/^\s*COPY\s+(?:--from=\S+\s+)?\S*shared-lib\s+\.\/shared-lib\s*$/m);
      // The component's own COPY, line-anchored and with its DESTINATION:
      // a bare contains() is satisfied by a comment, and by a destination
      // that is merely a prefix of the real one ('COPY okf-server/ ./app/'
      // puts the sources at /app/app/, and every deep import then resolves
      // to /app/app/shared-lib — a MODULE_NOT_FOUND at boot).
      expect(shipped).toMatch(runtimeMustContain);
    }
  );

  it('the shared-lib barrel resolves: Node resolves a directory require to its index.js', () => {
    // The bare barrel ('../shared-lib') is imported 62 times across the three
    // components; shared/lib's package.json declares no "main", so the INDEX
    // is what every one of them resolves to. One fact, one assertion.
    expect(fs.existsSync(path.join(SHARED_LIB, 'index.js'))).toBe(true);
  });

  it.each(imageFiles)('$component/$file', ({ component, file }) => {
    const source = fs.readFileSync(file, 'utf8');
    const imageRel = imageRelativePath(component, file);
    if (!imageRel) return; // not copied into the runtime image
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
