// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
//
// ADR agentic-017 decision D18 — the parity manifest's static gates.
//
// The manifest (parity-manifest.json) is the written contract between
// the legacy query path and the agent service: one row per shared
// retrieval/rerank/generation knob, plus the written waivers. The gate
// asserts the real repository agrees, and — because a pin that never
// fails is worse than no pin — it proves the check CATCHES each drift
// it claims to catch, using the repository's own files as the starting
// point (the same discipline the route-knob pin follows).
//
// Gate (c), the chart RENDER carrying every non-waived agent-read
// name, renders the chart and therefore lives in chart CI
// (scripts/ci/agent-knob-parity.py); this static suite cannot run it.

const fs = require('fs');
const path = require('path');
const { withTree } = require('../validators/temp-tree');
const {
  validateAgentParityManifest,
  MANIFEST_FILE,
  ENV_CONFIG_FILE,
  QUERY_INSTRUCTION_FILE,
  COMPOSE_FILE,
  REPO_ROOT
} = require('../validators/validate-agent-parity-manifest');

/** The files the pin reads, copied verbatim from the repository. */
function repoFiles() {
  const files = {};
  for (const rel of [MANIFEST_FILE, ENV_CONFIG_FILE, QUERY_INSTRUCTION_FILE, COMPOSE_FILE]) {
    files[rel] = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
  }
  return files;
}

/**
 * Rewrite a row in the compose agent-service block ONLY.
 *
 * The legacy blocks (okf-server, retriever, chatqna) carry identical
 * rows, so a global first-occurrence replace would mutate the wrong
 * service and prove the wrong leg.
 *
 * @param {string} compose - The docker-compose.yaml content
 * @param {string} row - The exact row line (indented) to replace
 * @param {string} replacement - What replaces it ('' drops the row)
 * @returns {string} The compose content with that one row rewritten
 */
function rewriteAgentBlockRow(compose, row, replacement) {
  const start = compose.indexOf('  agent-service:');
  if (start < 0) throw new Error('the agent-service compose block was not found');
  const rest = compose.slice(start + '  agent-service:'.length);
  const nextService = rest.match(/\n {2}[A-Za-z0-9_-]+:/);
  const end = nextService ? start + '  agent-service:'.length + nextService.index + 1 : compose.length;
  const head = compose.slice(0, start);
  const block = compose.slice(start, end);
  const tail = compose.slice(end);
  if (!block.includes(row)) throw new Error(`the row "${row}" is not in the agent-service compose block`);
  return head + block.replace(row, replacement) + tail;
}

function validateTree(root) {
  return validateAgentParityManifest(root);
}

describe('D18 — the parity manifest and the two deployment surfaces agree', () => {
  let result;

  beforeAll(() => {
    result = validateAgentParityManifest();
  });

  test('gates (a) and (b) are clean against the repository', () => {
    expect(result.errors).toEqual([]);
  });

  test('the manifest actually covers the family (a vacuous pass would be a lie)', () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, MANIFEST_FILE), 'utf8'));
    const names = manifest.variables.filter((r) => !r.class).map((r) => r.name);
    // The knobs the two divergent defaults named by the slice turn on.
    expect(names).toContain('RETRIEVER_ARANGO_K');
    expect(names).toContain('RETRIEVER_ARANGO_SCORE_THRESHOLD');
    // A sample of each sub-family, and every waived name the ADR lists.
    expect(names).toContain('RETRIEVER_ARANGO_SEARCH_MODE');
    expect(names).toContain('RETRIEVER_HYBRID_RRF_K');
    expect(names).toContain('RERANKING_STRATEGY');
    expect(names).toContain('NOVELTY_SIGMOID_A');
    expect(names).toContain('MODEL_HUB_EMBED_TIMEOUT_SECONDS');
    expect(names).toContain('TEI_EMBED_MODEL');
    for (const waived of [
      'RETRIEVER_ARANGO_USE_APPROX_SEARCH',
      'RETRIEVER_ARANGO_NUM_CENTROIDS',
      'RETRIEVER_ARANGO_FETCH_K',
      'RETRIEVER_ARANGO_DISTANCE_THRESHOLD',
      'RETRIEVER_ARANGO_LAMBDA_MULT',
      'RETRIEVER_ARANGO_TRAVERSAL_ENABLED',
      'AGENT_TRANSLATION_MAX_TOKENS',
      'CHATQNA_TYPE'
    ]) {
      expect(names).toContain(waived);
    }
    // The two class-closing rows.
    expect(manifest.variables.some((r) => r.class === 'secrets')).toBe(true);
    expect(manifest.variables.some((r) => r.class === 'client-surface')).toBe(true);
  });

  describe('the check on a fixture (each drift it claims to catch)', () => {
    test('gate(a): a knob dropped from the compose agent block is caught', () => {
      const files = repoFiles();
      files[COMPOSE_FILE] = rewriteAgentBlockRow(
        files[COMPOSE_FILE],
        '      - RERANKER_TOP_N=${RERANKER_TOP_N:-3}\n',
        ''
      );
      withTree('agent-parity-a1-', files, (root) => {
        const { errors } = validateTree(root);
        expect(errors.some((e) => e.includes('gate(a)') && e.includes('RERANKER_TOP_N'))).toBe(true);
      });
    });

    test('gate(a): a compose agent default that drifts from the manifest is caught', () => {
      const files = repoFiles();
      files[COMPOSE_FILE] = rewriteAgentBlockRow(
        files[COMPOSE_FILE],
        '      - RETRIEVER_ARANGO_K=${RETRIEVER_ARANGO_K:-20}\n',
        '      - RETRIEVER_ARANGO_K=${RETRIEVER_ARANGO_K:-5}\n'
      );
      withTree('agent-parity-a2-', files, (root) => {
        const { errors } = validateTree(root);
        expect(errors.some((e) => e.includes('gate(a)') && e.includes('RETRIEVER_ARANGO_K') && e.includes('5'))).toBe(
          true
        );
      });
    });

    test('gate(a): forwarding a waived knob (the green-wash) is caught', () => {
      const files = repoFiles();
      files[COMPOSE_FILE] = rewriteAgentBlockRow(
        files[COMPOSE_FILE],
        '      - RETRIEVER_ARANGO_K=${RETRIEVER_ARANGO_K:-20}\n',
        '      - RETRIEVER_ARANGO_K=${RETRIEVER_ARANGO_K:-20}\n' +
          '      - RETRIEVER_ARANGO_USE_APPROX_SEARCH=${RETRIEVER_ARANGO_USE_APPROX_SEARCH:-false}\n'
      );
      withTree('agent-parity-a3-', files, (root) => {
        const { errors } = validateTree(root);
        expect(errors.some((e) => e.includes('gate(a)') && e.includes('RETRIEVER_ARANGO_USE_APPROX_SEARCH'))).toBe(
          true
        );
      });
    });

    test('gate(b): an agent code default that drifts from the manifest is caught', () => {
      const files = repoFiles();
      expect(files[ENV_CONFIG_FILE]).toContain('int(source.get("RETRIEVER_ARANGO_K", 20))');
      files[ENV_CONFIG_FILE] = files[ENV_CONFIG_FILE].replace(
        'int(source.get("RETRIEVER_ARANGO_K", 20))',
        'int(source.get("RETRIEVER_ARANGO_K", 4))'
      );
      withTree('agent-parity-b1-', files, (root) => {
        const { errors } = validateTree(root);
        expect(errors.some((e) => e.includes('gate(b)') && e.includes('RETRIEVER_ARANGO_K'))).toBe(true);
      });
    });

    test('gate(b): a knob the code reads without a manifest row is caught', () => {
      const files = repoFiles();
      const manifest = JSON.parse(files[MANIFEST_FILE]);
      manifest.variables = manifest.variables.filter((r) => r.name !== 'MODEL_HUB_EMBED_TIMEOUT_SECONDS');
      files[MANIFEST_FILE] = JSON.stringify(manifest, null, 2) + '\n';
      withTree('agent-parity-b2-', files, (root) => {
        const { errors } = validateTree(root);
        expect(
          errors.some(
            (e) => e.includes('gate(b)') && e.includes('MODEL_HUB_EMBED_TIMEOUT_SECONDS') && e.includes('no row')
          )
        ).toBe(true);
      });
    });

    test('gate(b): a manifest row the code does not read is caught', () => {
      const files = repoFiles();
      files[QUERY_INSTRUCTION_FILE] = files[QUERY_INSTRUCTION_FILE].replace(
        'return os.getenv("TEI_EMBED_MODEL", DEFAULT_EMBED_MODEL)',
        'return DEFAULT_EMBED_MODEL'
      );
      withTree('agent-parity-b3-', files, (root) => {
        const { errors } = validateTree(root);
        expect(errors.some((e) => e.includes('gate(b)') && e.includes('TEI_EMBED_MODEL'))).toBe(true);
      });
    });

    test('a waived row without its written reason is caught', () => {
      const files = repoFiles();
      const manifest = JSON.parse(files[MANIFEST_FILE]);
      const row = manifest.variables.find((r) => r.name === 'RETRIEVER_ARANGO_USE_APPROX_SEARCH');
      delete row.waiver;
      files[MANIFEST_FILE] = JSON.stringify(manifest, null, 2) + '\n';
      withTree('agent-parity-w1-', files, (root) => {
        const { errors } = validateTree(root);
        expect(errors.some((e) => e.includes('manifest') && e.includes('RETRIEVER_ARANGO_USE_APPROX_SEARCH'))).toBe(
          true
        );
      });
    });
  });
});
