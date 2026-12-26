// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
//
// #3178 — every image CI creates must not have a repository-ignored path in
// its Docker build context. Git and Docker read two separate ignore files
// with different syntax: a slashless git pattern matches a basename at any
// depth, while Docker's moby/patternmatcher matches a slashless pattern
// against the whole path only (`**/` is required for nested names). A rule
// that drifts between the two is silent on the git side (the file stays
// unstaged) while the file still enters the image.
//
// This gate enumerates the build contexts from .gitlab-ci.yml, derives the
// probe paths every tracked .gitignore rule ignores, intersects them with
// each Dockerfile's COPY surface, and checks the effective .dockerignore with
// a port of moby/patternmatcher v0.6.x `MatchesOrParentMatches`. Git decides
// which probes are ignored through `git check-ignore --no-index`, so the two
// sides are evaluated by their real implementations.

const fs = require('fs');
const path = require('path');
const {
  dockerignoreMatches,
  parseDockerignore,
  parseGitlabCiBuildContexts,
  parseDockerfileCopySources,
  findParityGaps
} = require('../validators/dockerignore-parity');

const ROOT = path.resolve(__dirname, '../../..');
const CI_FILE = path.join(ROOT, '.gitlab-ci.yml');
const GITIGNORE_FILE = path.join(ROOT, '.gitignore');

describe('dockerignore matching follows moby/patternmatcher', () => {
  const rules = (text) => parseDockerignore(text);

  test('a slashless pattern matches the context root only, not a nested name', () => {
    const parsed = rules('node_modules\n*.log\n');
    expect(dockerignoreMatches(parsed, 'node_modules')).toBe(true);
    expect(dockerignoreMatches(parsed, 'app.log')).toBe(true);
    expect(dockerignoreMatches(parsed, 'nested/node_modules')).toBe(false);
    expect(dockerignoreMatches(parsed, 'nested/app.log')).toBe(false);
  });

  test('a `**/` pattern matches at any depth, including the root', () => {
    const parsed = rules('**/google-credentials*.json\n');
    expect(dockerignoreMatches(parsed, 'google-credentials.json')).toBe(true);
    expect(dockerignoreMatches(parsed, 'a/google-credentials-dev.json')).toBe(true);
    expect(dockerignoreMatches(parsed, 'a/b/google-credentials.json.example')).toBe(false);
  });

  test('a matched directory also excludes everything below it', () => {
    const parsed = rules('**/logs\n');
    expect(dockerignoreMatches(parsed, 'logs/backend.log')).toBe(true);
    expect(dockerignoreMatches(parsed, 'a/logs/backend.log')).toBe(true);
  });

  test('a later negation re-includes and a later rule re-excludes', () => {
    const parsed = rules('**/*.log\n!keep.log\nkeep.log\n');
    expect(dockerignoreMatches(parsed, 'keep.log')).toBe(true);
    const reIncluded = rules('**/node_modules\n!a/**\n');
    expect(dockerignoreMatches(reIncluded, 'a/node_modules')).toBe(false);
    expect(dockerignoreMatches(reIncluded, 'b/node_modules')).toBe(true);
  });

  test('patterns are cleaned like filepath.Clean (trailing slash, dot segments)', () => {
    const parsed = rules('./logs/\n');
    expect(parsed[0].pattern).toBe('logs');
    expect(dockerignoreMatches(parsed, 'logs/a.txt')).toBe(true);
  });
});

describe('Dockerfile COPY source parsing', () => {
  test('collects context sources and skips --from stage copies', () => {
    const content = [
      'FROM node:22 AS builder',
      'COPY --chmod=755 app.js ./app.js',
      'COPY \\',
      '  src ./src',
      'COPY --from=builder /app/dist ./dist',
      'ADD https://example.invalid/file.txt /tmp/file.txt'
    ].join('\n');
    expect(parseDockerfileCopySources(content)).toEqual([
      { source: 'app.js', hasVariable: false },
      { source: 'src', hasVariable: false }
    ]);
  });

  test('supports the JSON array form and flags any variable source', () => {
    const content = ['COPY ["app.py", "requirements.txt", "./"]', 'COPY src/${FILE} /app/'].join('\n');
    expect(parseDockerfileCopySources(content)).toEqual([
      { source: 'app.py', hasVariable: false },
      { source: 'requirements.txt', hasVariable: false },
      { source: 'src/${FILE}', hasVariable: true }
    ]);
  });
});

describe('CI build context parsing', () => {
  test('derives one entry per job declaring CONTEXT and DOCKERFILE', () => {
    const yaml = [
      '.build_template: &build_template',
      '  stage: build',
      'build:alpha:',
      '  <<: *build_template',
      '  variables:',
      '    IMAGE_NAME: "alpha"',
      '    CONTEXT: "components/alpha/"',
      '    DOCKERFILE: "components/alpha/Dockerfile"',
      '  rules:',
      '    - if: $CI_COMMIT_TAG',
      'build:beta:',
      '  <<: *build_template',
      '  variables:',
      '    IMAGE_NAME: "beta"',
      '    CONTEXT: "."',
      "    DOCKERFILE: 'Dockerfile.beta'",
      'scan:alpha:',
      '  variables:',
      '    IMAGE_NAME: "alpha"'
    ].join('\n');
    expect(parseGitlabCiBuildContexts(yaml)).toEqual([
      {
        name: 'build:alpha',
        imageName: 'alpha',
        context: 'components/alpha/',
        dockerfile: 'components/alpha/Dockerfile'
      },
      {
        name: 'build:beta',
        imageName: 'beta',
        context: '.',
        dockerfile: 'Dockerfile.beta'
      }
    ]);
  });
});

describe('the repository build contexts match the ignore rules', () => {
  const report = findParityGaps(ROOT);

  test('every CI-created image is discovered', () => {
    expect(report.jobs.length).toBeGreaterThanOrEqual(20);
    const contexts = new Set(report.jobs.map((job) => job.context));
    expect(contexts).toContain('components/');
    expect(contexts).toContain('components/gov-chat-frontend/');
    expect(contexts).toContain('.');
  });

  test('no git-ignored path under a Dockerfile COPY source enters a build context', () => {
    expect(report.gaps).toEqual([]);
  });

  test('the parity check is not vacuous', () => {
    expect(report.probes.length).toBeGreaterThan(50);
    expect(report.candidatesChecked).toBeGreaterThan(100);
  });

  test('the repository carries the credentials rule', () => {
    expect(fs.readFileSync(GITIGNORE_FILE, 'utf8')).toContain('**/google-credentials*.json');
  });

  test('config:validate runs when a Dockerfile or an ignore file changes', () => {
    const ci = fs.readFileSync(CI_FILE, 'utf8');
    const start = ci.indexOf('\nconfig:validate:');
    expect(start).toBeGreaterThan(-1);
    const job = ci.slice(start);
    for (const trigger of ['**/Dockerfile*', '**/.dockerignore', '.gitignore', '.gitlab-ci.yml']) {
      expect(job).toContain(`- "${trigger}"`);
    }
  });
});
