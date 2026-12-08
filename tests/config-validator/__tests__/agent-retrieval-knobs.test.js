// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
//
// #2425 — the compose surface's static refusal of the combinations the
// agent lane cannot serve. The chart refuses a non-vector
// RETRIEVER_ARANGO_SEARCH_MODE (and the other three knobs of the
// adapter's refused surface) on an enabled agent tier at render; compose
// has no render step, so the same deployment error otherwise surfaces
// only as the adapter's fail-closed load — the agent-service boots and
// every agentic run is refused with a 503 naming the knob. This gate
// refuses the combinations the way the chart does, from the values the
// compose surface actually resolves: an active row in the env template
// wins, otherwise the compose `${VAR:-default}` default of the
// agent-service block decides. A commented-out row is documentation
// (!1073), not config — it never triggers.

const fs = require('fs');
const path = require('path');
const { withTree } = require('../validators/temp-tree');
const { parseComposeServiceBlock } = require('../validators/parse-compose');
const { validateAgentRetrievalKnobs, REPO_ROOT } = require('../validators/validate-agent-retrieval-knobs');

const COMPOSE_FILE = 'docker-compose.yaml';
const ENV_FILE = 'env';

const compose = () => fs.readFileSync(path.join(REPO_ROOT, COMPOSE_FILE), 'utf8');

/** Rewrite one row INSIDE the agent-service block only: the legacy
 * blocks (retriever, okf-server) carry identical rows, so a global
 * replace would mutate the wrong service and prove the wrong leg. */
function rewriteAgentRow(composeText, row, replacement) {
  const block = parseComposeServiceBlock(composeText, 'agent-service');
  if (block === null) throw new Error('the agent-service compose block was not found');
  if (!block.includes(row)) throw new Error(`the row "${row}" is not in the agent-service compose block`);
  return composeText.replace(block, () => block.replace(row, replacement));
}

/** Run the gate against a temp tree carrying the given env rows and
 * compose content. A row starting with '#' is a COMMENTED row — the
 * documentation of an unset knob, which the gate must never read. */
function check(envRows, composeText = compose()) {
  return withTree(
    'agent-retrieval-knobs-',
    {
      [COMPOSE_FILE]: composeText,
      [ENV_FILE]: [...envRows, ''].join('\n')
    },
    (root) =>
      validateAgentRetrievalKnobs({
        envTemplateFile: path.join(root, ENV_FILE),
        composeFile: path.join(root, COMPOSE_FILE)
      })
  );
}

describe('#2425 — the compose surface refuses the combinations the agent lane cannot serve', () => {
  test('the repository as shipped is clean (agent off by default, every knob at its default)', () => {
    const result = validateAgentRetrievalKnobs({
      envTemplateFile: path.join(REPO_ROOT, ENV_FILE),
      composeFile: path.join(REPO_ROOT, COMPOSE_FILE)
    });
    expect(result.errors).toEqual([]);
  });

  test.each([
    ['RETRIEVER_ARANGO_SEARCH_MODE', 'hybrid'],
    ['RETRIEVER_ARANGO_SEARCH_START', 'node'],
    ['RETRIEVER_ARANGO_DISTANCE_STRATEGY', 'EUCLIDEAN'],
    ['RETRIEVER_ARANGO_FILTER_STRATEGY', 'XOR']
  ])('an active %s=%s beside an enabled agent is refused, naming the knob', (knob, value) => {
    const result = check(['AGENT_ENABLED=1', `${knob}=${value}`]);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain(knob);
    expect(result.errors[0]).toContain(value);
  });

  test('a lowercase filter strategy is served by the adapter (it uppercases it) and must not be refused', () => {
    const result = check(['AGENT_ENABLED=1', 'RETRIEVER_ARANGO_FILTER_STRATEGY=or']);
    expect(result.errors).toEqual([]);
  });

  test('an active-but-EMPTY row is an unset knob (compose `:-` semantics) — it resolves to the default', () => {
    const result = check(['AGENT_ENABLED=1', 'RETRIEVER_ARANGO_SEARCH_MODE=']);
    expect(result.errors).toEqual([]);
  });

  test('a QUOTED row is read the way compose reads it — quotes stripped, then the emptiness test', () => {
    // compose's dotenv parser strips matching surrounding quotes before
    // interpolation: `RETRIEVER_ARANGO_SEARCH_MODE=""` is an empty value
    // (→ the default), `'vector'` is the served value. The gate must not
    // refuse either spelling.
    const result = check(['AGENT_ENABLED=1', 'RETRIEVER_ARANGO_SEARCH_MODE="vector"']);
    expect(result.errors).toEqual([]);
    const empty = check(['AGENT_ENABLED=1', 'RETRIEVER_ARANGO_SEARCH_MODE=""']);
    expect(empty.errors).toEqual([]);
  });

  test('commented-out rows are documentation, not config — they never trigger', () => {
    const result = check(['# AGENT_ENABLED=1', '# RETRIEVER_ARANGO_SEARCH_MODE=hybrid']);
    expect(result.errors).toEqual([]);
  });

  test('an unservable value with the agent tier off is the legacy lane alone — clean', () => {
    const result = check(['RETRIEVER_ARANGO_SEARCH_MODE=hybrid']);
    expect(result.errors).toEqual([]);
  });

  test('the agent tier on with no knob row rides the compose defaults — clean', () => {
    const result = check(['AGENT_ENABLED=1']);
    expect(result.errors).toEqual([]);
  });

  test('a drifted AGENT-SERVICE compose default is refused with no env row at all', () => {
    const drifted = rewriteAgentRow(
      compose(),
      'RETRIEVER_ARANGO_SEARCH_MODE=${RETRIEVER_ARANGO_SEARCH_MODE:-vector}',
      'RETRIEVER_ARANGO_SEARCH_MODE=${RETRIEVER_ARANGO_SEARCH_MODE:-hybrid}'
    );
    const result = check(['AGENT_ENABLED=1'], drifted);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain('RETRIEVER_ARANGO_SEARCH_MODE');
  });

  test("the LEGACY retriever's row is not the agent's default — drifting it alone changes nothing", () => {
    // The gate reads the agent-service block: that block's row is the one
    // the agent pod receives. The legacy row is another service's knob.
    const drifted = compose().replace(
      'RETRIEVER_ARANGO_SEARCH_MODE: ${RETRIEVER_ARANGO_SEARCH_MODE:-vector}',
      'RETRIEVER_ARANGO_SEARCH_MODE: ${RETRIEVER_ARANGO_SEARCH_MODE:-hybrid}'
    );
    expect(drifted).not.toBe(compose());
    const result = check(['AGENT_ENABLED=1'], drifted);
    expect(result.errors).toEqual([]);
  });
});
