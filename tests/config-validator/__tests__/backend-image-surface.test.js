// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
//
// #3180 — the backend image copies the backend tree wholesale
// (`COPY gov-chat-backend/ ./`), so any file under the component enters a
// layer: operator tooling, tests, fixtures and any secret whose name no
// ignore glob happens to match. The image only serves the API and its static
// assets, so it copies the runtime sources only: package files, shared-lib,
// src/, services/, the entrypoint and the build-time assets.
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
  const runtimeStage = content.slice(content.lastIndexOf('\nFROM '));
  const runtimeLines = runtimeStage
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);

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

  test('the runtime stage gets src and services from the builder and copies nothing else from the context', () => {
    expect(runtimeLines).toContain('COPY --from=builder /app/src ./src');
    expect(runtimeLines).toContain('COPY --from=builder /app/services ./services');
    const contextCopies = runtimeLines.filter((line) => /^COPY\s/.test(line) && !line.startsWith('COPY --from='));
    expect(contextCopies).toEqual(['COPY gov-chat-backend/docker-entrypoint.sh /docker-entrypoint.sh']);
  });
});
