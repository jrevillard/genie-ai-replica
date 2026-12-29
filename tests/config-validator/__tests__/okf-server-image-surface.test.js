// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
//
// #3251 — the okf-server image used to copy the whole component tree twice
// (`COPY okf-server/ ./` in the builder stage and again in the shipped
// stage), so the 232-file __tests__/ tree and the agent instruction files
// entered a layer — and any secret whose name no ignore glob happens to
// match would have too. The image now copies the runtime sources only:
// src/ and services/ (src/ requires services/ — the
// ../../../../services/*-service imports) plus scripts/, which ships
// deliberately: its operator tools resolve shared-lib through the
// in-container '../shared-lib' spelling, so they are written to run inside
// this image (a dev checkout takes the ../../shared/lib fallback).
//
// Same gate shape as the backend image surface test (#3180): it pins the
// COPY surface and the shipped stage so a later edit cannot reintroduce the
// whole-tree copy or drop a runtime source silently (the .dockerignore
// parity gate cannot catch either: it only proves the names it knows are
// ignored).

const fs = require('fs');
const path = require('path');
const { parseDockerfileCopySources } = require('../validators/dockerignore-parity');

const ROOT = path.resolve(__dirname, '../../..');
const DOCKERFILE = path.join(ROOT, 'components/okf-server/Dockerfile');

describe('the okf-server image COPY surface (#3251)', () => {
  const content = fs.readFileSync(DOCKERFILE, 'utf8');
  const sources = parseDockerfileCopySources(content);
  // The stage Docker ships is the last one, whatever it is called: the tests
  // below read it from its `FROM` line to the end of the file.
  const stages = [...content.matchAll(/^FROM\s.*$/gm)];
  const lastStage = stages[stages.length - 1];
  const runtimeStage = lastStage ? content.slice(lastStage.index) : '';
  const runtimeLines = runtimeStage
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);

  test('there are two stages and the final one is the slim base', () => {
    // The base images are not pinned here: a base-image bump is not a change
    // of this gate's subject. The shipped base is the slim one — the full
    // node:22 base shipped the build toolchain and none of it is used at
    // runtime (measured 2506 container findings against 237, 2026-11-18).
    expect(stages).toHaveLength(2);
    expect(lastStage[0]).toMatch(/^FROM\s+(?:--\S+\s+)*\S+\s*$/);
  });

  test('copies exactly the runtime sources, never the whole tree', () => {
    // An allow-list, so a whole-tree copy or a non-runtime directory (the
    // 232-file __tests__/ tree, the agent instruction files) cannot be added
    // without writing it here.
    expect([...sources].sort()).toEqual([
      'okf-server/package*.json',
      'okf-server/scripts',
      'okf-server/services',
      'okf-server/src',
      'shared/lib'
    ]);
  });

  test('the runtime stage copies exactly the required artifacts', () => {
    const runtimeCopies = runtimeLines.filter((line) => /^COPY\s/.test(line));
    expect(runtimeCopies).toEqual([
      'COPY --from=builder /app/package*.json ./',
      'COPY --from=builder /app/node_modules ./node_modules',
      'COPY --from=builder /app/shared-lib ./shared-lib',
      'COPY okf-server/src ./src',
      'COPY okf-server/services ./services',
      'COPY okf-server/scripts ./scripts'
    ]);
  });
});
