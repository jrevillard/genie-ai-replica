// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
//
// #3180 — the backend image used to copy the backend tree wholesale
// (`COPY gov-chat-backend/ ./`), so any file under the component entered a
// layer: operator tooling, tests, fixtures and any secret whose name no
// ignore glob happens to match. The image only serves the API and its static
// assets, so it now copies the runtime sources only: package files,
// shared-lib, src/, services/, the entrypoint and the build-time assets.
//
// This gate pins the COPY surface and the runtime stage so a later edit cannot
// reintroduce the whole-tree copy or drop a runtime source silently (the
// .dockerignore parity gate cannot catch either: it only proves the names it
// knows are ignored).

const fs = require('fs');
const path = require('path');
const { parseDockerfileCopySources } = require('../validators/dockerignore-parity');

const ROOT = path.resolve(__dirname, '../../..');
const DOCKERFILE = path.join(ROOT, 'components/gov-chat-backend/Dockerfile');

describe('the backend image COPY surface (#3180)', () => {
  const content = fs.readFileSync(DOCKERFILE, 'utf8');
  const sources = parseDockerfileCopySources(content).map((entry) => entry.source);
  // The stage Docker ships is the last one, whatever it is called: the tests
  // below read it from its `FROM` line to the end of the file.
  const stages = [...content.matchAll(/^FROM\s.*$/gm)];
  const lastStage = stages[stages.length - 1];
  const runtimeStage = lastStage ? content.slice(lastStage.index) : '';
  const runtimeLines = runtimeStage
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);

  test('there are two stages and the final one is the named runtime stage', () => {
    // The base images are not pinned here: a base-image bump is not a change
    // of this gate's subject. A `--platform` flag and a lower-case `as` are
    // valid Dockerfile syntax and are accepted.
    expect(stages).toHaveLength(2);
    expect(lastStage[0]).toMatch(/^FROM\s+(?:--\S+\s+)*\S+\s+[Aa][Ss]\s+runtime\s*$/);
  });

  test('copies exactly the runtime sources and the build-time assets', () => {
    expect([...sources].sort()).toEqual([
      'gov-chat-backend/docker-entrypoint.sh',
      'gov-chat-backend/package*.json',
      'gov-chat-backend/services',
      'gov-chat-backend/src',
      'shared/lib'
    ]);
  });

  test('never copies the whole backend tree or its non-runtime directories', () => {
    expect(sources).not.toContain('gov-chat-backend');
    for (const source of sources) {
      expect(source).not.toMatch(/^gov-chat-backend\/(scripts|__tests__|tests|test-fixtures|design)(\/|$)/);
    }
  });

  // src/ and services/ come from the build context, not from the builder
  // stage: the shared-lib import contract
  // (components/shared/lib/__tests__/shared-lib-import-contract.test.js)
  // derives the image layout from `COPY gov-chat-backend/<source> ./<dest>`
  // lines in the shipped stage, and fails to run without one.
  test('the runtime stage copies exactly the required artifacts', () => {
    const runtimeCopies = runtimeLines.filter((line) => /^COPY\s/.test(line));
    expect(runtimeCopies).toEqual([
      'COPY --from=builder /app/package*.json ./',
      'COPY --from=builder /app/node_modules ./node_modules',
      'COPY --from=builder /app/shared-lib ./shared-lib',
      'COPY --from=builder /app/Uploads ./Uploads',
      'COPY --from=builder /tmp/geonames/cities500.txt /app/geo-data/cities500.txt',
      'COPY gov-chat-backend/src ./src',
      'COPY gov-chat-backend/services ./services',
      'COPY gov-chat-backend/docker-entrypoint.sh /docker-entrypoint.sh'
    ]);
  });
});
