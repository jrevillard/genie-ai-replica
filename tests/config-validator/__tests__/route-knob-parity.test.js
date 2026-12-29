// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
//
// #2061 phase 1b — the ROUTE KNOB parity pin.
//
// The Lab's ONE loader (components/okf-server/src/domain/route-knobs.js)
// is the authority table for the routing gate. The deployment must
// DELIVER the knobs to the okf-server container on Compose, and the chart
// lanes must render the same numbers as literals (#3144 — the legacy
// retriever template and the opea.retriever.* values block are gone; an
// override rides each service's env map). The shared retrieval/rerank
// family is pinned by the parity manifest: every chart lane that renders
// a manifest knob renders the manifest default. Each of those facts can
// drift silently, and the drift shows up as a Lab that disagrees with
// production while both report green.
//
// The gate asserts the real repository agrees, and — because a pin that
// never fails is worse than no pin — it proves the check CATCHES each
// drift it claims to catch, using the repository's own files as the
// starting point.

const fs = require('fs');
const path = require('path');
const { withTree } = require('../validators/temp-tree');
const {
  validateRouteKnobParity,
  ROUTE_KNOBS_FILE,
  COMPOSE_FILE,
  CHART_OKF_SERVER_FILE,
  CHART_RETRIEVAL_FILE,
  CHART_AGENT_FILE,
  PARITY_MANIFEST_FILE
} = require('../validators/validate-route-knob-parity');

const ROOT = path.resolve(__dirname, '../../..');

/** The files the pin reads, copied verbatim from the repository. */
function repoFiles() {
  const files = {};
  for (const rel of [
    ROUTE_KNOBS_FILE,
    COMPOSE_FILE,
    CHART_OKF_SERVER_FILE,
    CHART_RETRIEVAL_FILE,
    CHART_AGENT_FILE,
    PARITY_MANIFEST_FILE
  ]) {
    files[rel] = fs.readFileSync(path.join(ROOT, rel), 'utf8');
  }
  return files;
}

/**
 * Slice the compose okf-server block out of the file and transform it.
 *
 * The okf-server block is the only compose delivery leg left after #3142
 * retired the retriever service; the fixture scopes the edit to that block
 * so the test cannot accidentally edit another service.
 *
 * @param {string} compose - The docker-compose.yaml content
 * @param {(block: string) => string} transform - The block edit
 * @returns {string} The compose content with the transformed okf-server block
 */
function editOkfServerBlock(compose, transform) {
  const start = compose.indexOf('  okf-server:');
  const end = compose.indexOf('  pii-service:');
  if (start < 0 || end < 0 || end <= start) throw new Error('the okf-server compose block was not found');
  const head = compose.slice(0, start);
  const block = compose.slice(start, end);
  const tail = compose.slice(end);
  const next = transform(block);
  if (next === block) throw new Error('the okf-server compose block edit landed nowhere');
  return head + next + tail;
}

describe("#2061 — the Lab's route knobs and the deployment do not drift", () => {
  let result;

  beforeAll(() => {
    result = validateRouteKnobParity(ROOT);
  });

  test('the sides agree', () => {
    expect(result.errors).toEqual([]);
  });

  test('the pin actually checked something (a vacuous pass would be a lie)', () => {
    // Every knob the Lab scores under, with the env name and the value the
    // surfaces share.
    expect(result.checked).toContain('ROUTE_HEAD_FLOOR: RETRIEVER_ROUTE_HEAD_FLOOR = 0.55');
    expect(result.checked).toContain('ROUTE_FORBIDDEN_TAG_MAX: RETRIEVER_ROUTE_FORBIDDEN_TAG_MAX = 0.55');
    expect(result.checked).toContain('ROUTE_HEAD_MARGIN: RETRIEVER_ROUTE_HEAD_MARGIN = 0.01');
    expect(result.checked).toContain('ROUTE_TOP_K: RETRIEVER_ROUTE_TOP_K = 40');
    expect(result.checked).toContain('ROUTE_MIN_CHUNKS: RETRIEVER_ROUTE_MIN_CHUNKS = 3');
    expect(result.checked).toContain('ROUTE_PROBE_TIMEOUT_MS: RETRIEVER_ROUTE_PROBE_TIMEOUT_MS = 2000');
    expect(result.checked).toContain('ROUTE_RETRY: RETRIEVER_ROUTE_RETRY = 1');
    // The knobs that change the routing OUTCOME — the Lab must model
    // them, or it certifies a gated verdict for a deployment that does
    // not gate.
    expect(result.checked).toContain('ROUTE_ENABLED: RETRIEVER_ROUTE_ENABLED = true');
    expect(result.checked).toContain('ROUTE_HEADS_SUPERSEDE: RETRIEVER_ROUTE_HEADS_SUPERSEDE = true');
    expect(result.checked).toContain('ROUTE_HEAD_WEIGHT: RETRIEVER_ROUTE_HEAD_WEIGHT = 1.0');
    // The DELIVERY legs, not only the value comparison.
    expect(result.checked.some((c) => c.includes('compose delivery'))).toBe(true);
    expect(result.checked.some((c) => c.includes('helm delivery'))).toBe(true);
    expect(result.checked.some((c) => c.includes('family lane literals'))).toBe(true);
  });

  describe('the check on a fixture', () => {
    test('a Lab default that drifts from the deployment is caught', () => {
      const files = repoFiles();
      files[ROUTE_KNOBS_FILE] = files[ROUTE_KNOBS_FILE].replace('ROUTE_HEAD_FLOOR: 0.55', 'ROUTE_HEAD_FLOOR: 0.60');
      withTree('route-knob-drift-', files, (root) => {
        const { errors } = validateRouteKnobParity(root);
        expect(errors.some((e) => e.includes('ROUTE_HEAD_FLOOR') && e.includes('0.6'))).toBe(true);
      });
    });

    test('a knob with an env name but no default is caught (an incomplete table)', () => {
      const files = repoFiles();
      files[ROUTE_KNOBS_FILE] = files[ROUTE_KNOBS_FILE].replace('  ROUTE_HEADS_SUPERSEDE: true\n', '');
      withTree('route-knob-nodefault-', files, (root) => {
        const { errors } = validateRouteKnobParity(root);
        expect(errors.some((e) => e.includes('ROUTE_HEADS_SUPERSEDE') && e.includes('no default'))).toBe(true);
      });
    });

    test("a knob that never reaches the Lab's container is caught", () => {
      const files = repoFiles();
      files[COMPOSE_FILE] = editOkfServerBlock(files[COMPOSE_FILE], (block) =>
        block
          .split('\n')
          .filter((l) => !l.includes('RETRIEVER_ROUTE_HEAD_FLOOR='))
          .join('\n')
      );
      withTree('route-knob-undelivered-', files, (root) => {
        const { errors } = validateRouteKnobParity(root);
        expect(errors.some((e) => e.includes('RETRIEVER_ROUTE_HEAD_FLOOR') && e.includes('okf-server'))).toBe(true);
      });
    });

    test('a compose default that drifts from the Lab table is caught', () => {
      const files = repoFiles();
      files[COMPOSE_FILE] = editOkfServerBlock(files[COMPOSE_FILE], (block) =>
        block.replace(
          'RETRIEVER_ROUTE_HEAD_FLOOR=${RETRIEVER_ROUTE_HEAD_FLOOR:-0.55}',
          'RETRIEVER_ROUTE_HEAD_FLOOR=${RETRIEVER_ROUTE_HEAD_FLOOR:-0.60}'
        )
      );
      withTree('route-knob-compose-drift-', files, (root) => {
        const { errors } = validateRouteKnobParity(root);
        expect(errors.some((e) => e.includes('RETRIEVER_ROUTE_HEAD_FLOOR') && e.includes('0.6'))).toBe(true);
      });
    });

    test('a chart lane literal that drifts from the Lab table is caught', () => {
      // The okf-server lane ships the gate as literals; if one drifts, a
      // Helm deployment would route under a number the Lab never scored.
      const files = repoFiles();
      files[CHART_OKF_SERVER_FILE] = files[CHART_OKF_SERVER_FILE].replace(
        '(dict "name" "RETRIEVER_ROUTE_HEAD_FLOOR" "value" "0.55")',
        '(dict "name" "RETRIEVER_ROUTE_HEAD_FLOOR" "value" "0.60")'
      );
      withTree('route-knob-okf-lane-', files, (root) => {
        const { errors } = validateRouteKnobParity(root);
        expect(errors.some((e) => e.includes('RETRIEVER_ROUTE_HEAD_FLOOR') && e.includes('0.6'))).toBe(true);
      });
    });

    test('a knob the Helm deployment never exports is caught', () => {
      const files = repoFiles();
      files[CHART_OKF_SERVER_FILE] = files[CHART_OKF_SERVER_FILE].split('\n')
        .filter((l) => !l.includes('"RETRIEVER_ROUTE_HEAD_FLOOR"'))
        .join('\n');
      withTree('route-knob-nochart-', files, (root) => {
        const { errors } = validateRouteKnobParity(root);
        expect(errors.some((e) => e.includes('RETRIEVER_ROUTE_HEAD_FLOOR') && e.includes('okf-server.yaml'))).toBe(
          true
        );
      });
    });

    test('another lane rendering a drifted route literal is caught', () => {
      // The route gate replays in the okf-server lane; if any other lane
      // ever renders the same env name, it must render the SAME literal.
      const files = repoFiles();
      files[CHART_AGENT_FILE] = files[CHART_AGENT_FILE].replace(
        '    (dict "name" "RERANKER_SCORE_TEMPERATURE" "value" "1.0")',
        '    (dict "name" "RERANKER_SCORE_TEMPERATURE" "value" "1.0")\n    (dict "name" "RETRIEVER_ROUTE_HEAD_FLOOR" "value" "0.60")'
      );
      withTree('route-knob-cross-lane-', files, (root) => {
        const { errors } = validateRouteKnobParity(root);
        expect(errors.some((e) => e.includes('RETRIEVER_ROUTE_HEAD_FLOOR') && e.includes('agent-service.yaml'))).toBe(
          true
        );
      });
    });

    test('a routeGateEnv row that reads a values key again is caught', () => {
      // The values blocks the rows used to read were deleted with the
      // legacy family (#3144); the rows are literals now, and a values
      // reference would be a second copy of the numbers (or render empty).
      const files = repoFiles();
      files[CHART_OKF_SERVER_FILE] = files[CHART_OKF_SERVER_FILE].replace(
        '(dict "name" "RETRIEVER_ROUTE_HEAD_FLOOR" "value" "0.55")',
        '(dict "name" "RETRIEVER_ROUTE_HEAD_FLOOR" "value" ($opeaRetriever.retrieverRouteHeadFloor | default "0.55"))'
      );
      withTree('route-knob-values-ref-', files, (root) => {
        const { errors } = validateRouteKnobParity(root);
        expect(errors.some((e) => e.includes('routeGateEnv') && e.includes('values key'))).toBe(true);
      });
    });

    test('a lane literal that drifts from the parity manifest is caught', () => {
      const files = repoFiles();
      files[CHART_RETRIEVAL_FILE] = files[CHART_RETRIEVAL_FILE].replace(
        '(dict "name" "RERANKER_TOP_N" "value" "3")',
        '(dict "name" "RERANKER_TOP_N" "value" "4")'
      );
      withTree('route-knob-family-lane-', files, (root) => {
        const { errors } = validateRouteKnobParity(root);
        expect(errors.some((e) => e.includes('RERANKER_TOP_N') && e.includes('pins 3'))).toBe(true);
      });
    });

    test('a compose block that drifts from the parity manifest is caught', () => {
      // The compose blocks demand identical interpolation defaults ("keep
      // the interpolation defaults identical to avoid silent drift"); a
      // block that retunes alone leaves two compose services on different
      // values under one name.
      const files = repoFiles();
      files[COMPOSE_FILE] = files[COMPOSE_FILE].split('- RERANKING_STRATEGY=${RERANKING_STRATEGY:-slice}').join(
        '- RERANKING_STRATEGY=${RERANKING_STRATEGY:-smart}'
      );
      withTree('route-knob-family-compose-', files, (root) => {
        const { errors } = validateRouteKnobParity(root);
        expect(errors.some((e) => e.includes('RERANKING_STRATEGY') && e.includes('pins slice'))).toBe(true);
      });
    });

    test('a derived lane row is parsed (its default is the shipped value)', () => {
      // The embedding model rows derive from a values key with a fallback;
      // the fallback IS the shipped number, so the parse must capture it —
      // if the derived-row pattern regressed, this mutation would land and
      // the pin would stay green over an unparseable row.
      const files = repoFiles();
      files[CHART_RETRIEVAL_FILE] = files[CHART_RETRIEVAL_FILE].replace(
        '(dict "name" "TEI_EMBED_MODEL" "value" ($opeaEmbedding.modelId | default "BAAI/bge-large-en-v1.5" | toString))',
        '(dict "name" "TEI_EMBED_MODEL" "value" ($opeaEmbedding.modelId | default "BAAI/bge-m3" | toString))'
      );
      // The rewrite must have LANDED: if the live row ever drifts from
      // the anchor, replace() no-ops silently and this fixture would
      // prove nothing while staying green.
      expect(files[CHART_RETRIEVAL_FILE]).toContain('| default "BAAI/bge-m3"');
      withTree('route-knob-derived-row-', files, (root) => {
        const { errors } = validateRouteKnobParity(root);
        expect(errors.some((e) => e.includes('TEI_EMBED_MODEL') && e.includes('BAAI/bge-m3'))).toBe(true);
      });
    });
  });
});
