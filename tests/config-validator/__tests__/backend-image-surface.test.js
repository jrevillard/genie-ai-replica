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
// This gate pins the COPY surface so a later edit cannot reintroduce the
// whole-tree copy silently (the .dockerignore parity gate cannot catch that:
// it only proves the names it knows are ignored).

const fs = require('fs');
const path = require('path');
const { parseDockerfileCopySources } = require('../validators/dockerignore-parity');

const ROOT = path.resolve(__dirname, '../../..');
const DOCKERFILE = path.join(ROOT, 'components/gov-chat-backend/Dockerfile');

describe('the backend image COPY surface (#3180)', () => {
  const sources = parseDockerfileCopySources(fs.readFileSync(DOCKERFILE, 'utf8')).map((entry) => entry.source);

  test('copies the runtime sources and the build-time assets', () => {
    expect(sources).toEqual(
      expect.arrayContaining([
        'gov-chat-backend/package*.json',
        'shared/lib',
        'gov-chat-backend/src',
        'gov-chat-backend/services',
        'gov-chat-backend/docker-entrypoint.sh'
      ])
    );
  });

  test('never copies the whole backend tree or its non-runtime directories', () => {
    expect(sources).not.toContain('gov-chat-backend');
    for (const source of sources) {
      expect(source).not.toMatch(/^gov-chat-backend\/(scripts|__tests__|tests|test-fixtures|design)(\/|$)/);
    }
  });
});
