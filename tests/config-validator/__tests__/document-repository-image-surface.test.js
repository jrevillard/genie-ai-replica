// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
//
// #3308 — the document-repository image copies src/ wholesale
// (`COPY document-repository/src/ ./src/`), so after #3294 removed the
// devDependencies (jest itself) the src/__tests__/ tree still shipped:
// 48 files, ~466 KB of file content of dead weight nothing in the
// container can execute.
// The same defect class rode `COPY shared/lib ./shared-lib` into this
// image and the backend and okf-server ones (shared/lib/__tests__/).
//
// The fix is the `**/__tests__` rule in the name-rule parity block of
// every tracked .dockerignore. Two existing gates cannot catch its
// regression: the block-identity gate asserts the 13 files are identical
// (a wholesale deletion of the line everywhere stays identical) plus a
// >40-rules vacuity count, and the #3295 reverse parity check only fires
// when a COPY source is emptied COMPLETELY. This gate pins the doc-repo
// image surface — the third and last of the components-context images,
// after backend (#3180) and okf-server (#3251) got the same guard for
// the same defect — and adds what the siblings do not have: the
// context-filtered COPY selection must carry no test artifacts, so the
// **/__tests__ rule cannot be silently dropped and a colocated test
// tree under a new name cannot ship either.
//
// Deliberately NOT asserted: a `/tests/` directory. shared/lib/tests/
// (a standalone stress harness, tracked) still ships by the same
// shared-lib COPY — out of #3308's __tests__ scope; the day it moves or
// is deleted, tightening this gate to `/tests/` is a one-line change.

const fs = require('fs');
const path = require('path');
const {
  parseDockerfileCopySources,
  runtimeStageLines,
  parseDockerignore,
  dockerignoreMatches,
  resolveCopySourceSelection
} = require('../validators/dockerignore-parity');
const { trackedFiles } = require('../validators/tracked-files');

const ROOT = path.resolve(__dirname, '../../..');
const DOCKERFILE = path.join(ROOT, 'components/document-repository/Dockerfile');
const CONTEXT_DOCKERIGNORE = path.join(ROOT, 'components/.dockerignore');

// A shipped path that is a test artifact: a __tests__ directory anywhere
// in its path, or a colocated *.test.* / *.spec.* file.
const TEST_ARTIFACT = /(^|\/)__tests__\/|\.(test|spec)\.[cm]?[jt]sx?$/;

describe('the document-repository image COPY surface (#3308)', () => {
  const content = fs.readFileSync(DOCKERFILE, 'utf8');
  const sources = parseDockerfileCopySources(content);
  const { stages, lastStage, lines: runtimeLines } = runtimeStageLines(content);

  test('there are two stages and the final one is the bare slim base', () => {
    // The base images are not pinned here: a base-image bump is not a change
    // of this gate's subject. The shipped base is the slim one — the full
    // node:22 builder stage keeps the native-module toolchain, and the
    // runtime drops it (see the Dockerfile's clamav/CVE comment). The
    // runtime stage carries NO `AS` name (unlike the backend's), so the
    // shape mirrors the okf-server gate's bare-FROM pattern.
    expect(stages).toHaveLength(2);
    expect(lastStage[0]).toMatch(/^FROM\s+(?:--\S+\s+)*\S+\s*$/);
  });

  test('copies exactly the runtime sources, never the whole tree', () => {
    // An allow-list, so a whole-tree copy or a non-runtime directory cannot
    // be added without writing it here. Same doctrine as #3180/#3251.
    expect([...sources].sort()).toEqual([
      'document-repository/package*.json',
      'document-repository/scripts/clamav-node.sh',
      'document-repository/src',
      'shared/lib'
    ]);
  });

  test('the runtime stage copies exactly the required artifacts', () => {
    const runtimeCopies = runtimeLines.filter((line) => /^COPY\s/.test(line));
    expect(runtimeCopies).toEqual([
      'COPY --from=builder /app/package*.json ./',
      'COPY --from=builder /app/node_modules ./node_modules',
      'COPY --from=builder /app/shared-lib ./shared-lib',
      'COPY document-repository/src/ ./src/',
      'COPY document-repository/scripts/clamav-node.sh ./'
    ]);
  });

  test('no shipped source resolves to a test artifact (#3308)', () => {
    // Judge what the CONTEXT actually serves, not the Dockerfile lines:
    // the sources are resolved over the tracked tree and filtered through
    // the components/.dockerignore with the gate suite's own moby
    // patternmatcher port — the same arithmetic the real build runs.
    const rules = parseDockerignore(fs.readFileSync(CONTEXT_DOCKERIGNORE, 'utf8'));
    const files = trackedFiles('components').map((file) => file.replace(/^components\//, ''));
    // Derived from the parsed COPY sources, never restated: a runtime
    // source added to the Dockerfile (and to the allow-list above) is
    // judged by this assertion the day it lands, not never. All the
    // tokens ship in the final image (the package files and shared-lib
    // via the --from=builder copies, src/ and clamav-node.sh from the
    // context).
    const shipped = [...new Set(sources)].sort();
    for (const source of shipped) {
      const selected = resolveCopySourceSelection(source, files);
      const kept = selected.filter((file) => !dockerignoreMatches(rules, file));
      // Vacuity on both ends: the source must still resolve to tracked
      // files (a source that stopped existing would make every assertion
      // below pass over nothing), and something must survive the ignore
      // rules (the #3295 reverse check is repo-wide; this pins it for the
      // doc-repo sources specifically).
      expect(selected.length).toBeGreaterThan(0);
      expect(kept.length).toBeGreaterThan(0);
      const testArtifacts = kept.filter((file) => TEST_ARTIFACT.test(file));
      expect(testArtifacts).toEqual([]);
    }
    // The regression this gate exists for: the context must still CARRY
    // __tests__ trees for the exclusion to mean anything — if the test
    // trees are deleted from the tree AND the **/__tests__ rule is
    // dropped, the two assertions above stay green over an empty premise.
    // With the trees tracked, deleting the **/__tests__ rule fails the
    // testArtifacts assertion above (measured: 48 files under
    // document-repository/src/__tests__ and 17 under
    // shared/lib/__tests__ re-enter the kept set).
    const carriedTests = files.filter((file) => /(^|\/)__tests__\//.test(file));
    expect(carriedTests.length).toBeGreaterThan(0);
    for (const file of carriedTests) {
      expect(dockerignoreMatches(rules, file)).toBe(true);
    }
  });
});
