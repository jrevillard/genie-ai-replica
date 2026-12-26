// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
//
// #3134 — the Google Cloud credentials key file must be excluded from
// THREE surfaces, and the three exclusions are hand-written copies of one
// glob:
//
//   - .gitignore                  — the key file must never be committed;
//   - components/.dockerignore   — the backend, okf-server and
//                                   document-repository images build from
//                                   components/; a key file left in the tree
//                                   enters those build contexts (the backend
//                                   image copies a narrow surface since
//                                   #3180, the others still build from the
//                                   shared context) and would be baked into a
//                                   layer and pushed to the registry;
//   - .dockerignore (root)       — the root-context images exclude
//                                   components/ but RE-INCLUDE a few
//                                   subtrees (Dockerfile.migrations,
//                                   scripts/migrations, scripts/run-store,
//                                   scripts/provision), so a key file left
//                                   in one of those would reach those images.
//
// A copy that drifts is silent: the name set is the whole protection, and
// nothing in CI compares the three. This gate makes the drift loud.
//
// The gate also pins the two properties the copies depend on:
//   - the glob carries the `**/` prefix Docker needs (a slashless pattern
//     matches the whole path only, so it never reaches a nested file);
//   - the glob excludes the operator's key file and does NOT exclude the
//     tracked template — the gate would otherwise make the template
//     unstageable. That pair is decided by a real matcher against the glob
//     each file carries, so a glob that swallows the template turns the
//     gate red.

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '../../..');

// The one glob, spelled once here. Each of the three files must carry it.
const GLOB = '**/google-credentials*.json';

// The two paths the glob separates: the operator's key file, which the rule
// must exclude, and the tracked template, which it must NOT exclude — the
// template stays stageable under the same rule.
const KEY_FILE = 'components/gov-chat-backend/scripts/new-schema-scripts/google-credentials.json';

// Each copy is read through its OWN literal path.join(ROOT, '...'): the
// repo's own gate (tests/config-validator/__tests__/config-validation.test.js)
// derives the files the gate reads from the suite's source by that exact
// shape, and a read it cannot see is a read no CI trigger covers — the
// hole this suite exists to close would reopen the moment the gate's
// derivation lost sight of it.
const FILES = [
  {
    label: 'the git rule',
    context: '',
    read: () => fs.readFileSync(path.join(ROOT, '.gitignore'), 'utf8')
  },
  {
    label: 'the backend build context',
    context: 'components/',
    read: () => fs.readFileSync(path.join(ROOT, 'components/.dockerignore'), 'utf8')
  },
  {
    label: 'the root build contexts',
    context: '',
    read: () => fs.readFileSync(path.join(ROOT, '.dockerignore'), 'utf8')
  }
];

// The tracked template is an INPUT to the gate: the gate asserts that the
// template keeps a name the rule does not exclude, so a rename of the
// template must run the gate. Its path is spelled ONCE, as a literal
// path.join(ROOT, '...') - the shape the repo's own trigger-derivation
// gate reads the suite's source by - and every use goes through it, so
// the two spellings a duplicate would leave (one for the derivation, one
// for the assertions) cannot drift apart: a rename that moved one but not
// the other would leave the gate asserting a name no file carries.
const TEMPLATE_PATH = path.join(
  ROOT,
  'components/gov-chat-backend/scripts/new-schema-scripts/google-credentials.json.example'
);
const TEMPLATE = path.relative(ROOT, TEMPLATE_PATH);

// A rule is read against a CONTEXT: a .gitignore against the repository's
// root, a .dockerignore against the build context's root — `components/`
// for the backend image, the repository's root for the root-context
// images. Docker resolves its patterns against that root, so the candidate
// path has to be expressed relative to it.
const relativeTo = (context, repoPath) =>
  context && repoPath.startsWith(context) ? repoPath.slice(context.length) : repoPath;

const readGlobLines = (file) =>
  file
    .read()
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'));

describe('the credentials exclusion', () => {
  test.each(FILES)('$label carries the credentials glob', (file) => {
    const lines = readGlobLines(file);

    expect(lines).toContain(GLOB);
  });

  test.each(FILES)('$label carries the glob exactly once', (file) => {
    const lines = readGlobLines(file);

    expect(lines.filter((line) => line === GLOB)).toHaveLength(1);
  });

  test.each(FILES)('$label has no other credentials exclusion', (file) => {
    const credentialLines = readGlobLines(file).filter((line) => line.includes('google-credentials'));

    expect(credentialLines).toEqual([GLOB]);
  });

  test.each(FILES)('$label excludes the key file and keeps the template stageable', (file) => {
    const { context } = file;
    // The two paths the rule must separate. The matcher is a REAL one —
    // `path.matchesGlob` (Node ≥ 22.5, which the CI node image floats past)
    // — and the pattern is the one the FILE carries, so the pair is decided
    // by the rule under test, not by a constant in this suite: a glob
    // widened to `**/google-credentials*` swallows the tracked template,
    // and a glob narrowed to `**/credentials*.json` stops covering the key
    // file. Both turn these assertions red.
    //
    // The matcher is not gitignore or dockerignore semantics per se (no
    // negation, no per-directory anchoring); for a `**/`-prefixed NAME glob
    // the three surfaces agree — gitignore matches the name at any depth,
    // Docker's `**/` is a suffix match — so the pair is decided the same
    // way on all of them.
    const glob = readGlobLines(file).find((line) => line.includes('google-credentials'));

    expect(path.matchesGlob(relativeTo(context, KEY_FILE), glob)).toBe(true);
    expect(path.matchesGlob(relativeTo(context, TEMPLATE), glob)).toBe(false);
  });

  test('the tracked template is where the copies expect it', () => {
    expect(fs.existsSync(TEMPLATE_PATH)).toBe(true);
  });
});
