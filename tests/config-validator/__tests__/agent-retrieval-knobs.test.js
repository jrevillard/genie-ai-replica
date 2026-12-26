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
// retrieval-service block decides. The agent lane is always-on since
// #3142 (no AGENT_ENABLED switch). A commented-out row is documentation
// (!1073), not config — it never triggers.

const fs = require('fs');
const path = require('path');
const { withTree } = require('../validators/temp-tree');
const { parseComposeServiceBlock } = require('../validators/parse-compose');
const {
  validateAgentRetrievalKnobs,
  ENV_CONFIG_FILE,
  REPO_ROOT
} = require('../validators/validate-agent-retrieval-knobs');

const COMPOSE_FILE = 'docker-compose.yaml';
const ENV_FILE = 'env';

const compose = () => fs.readFileSync(path.join(REPO_ROOT, COMPOSE_FILE), 'utf8');
const adapterSource = () => fs.readFileSync(path.join(REPO_ROOT, ENV_CONFIG_FILE), 'utf8');

/** Rewrite one row INSIDE the retrieval-service block only: other blocks
 * may carry identical rows, so a global replace would mutate the wrong
 * service and prove the wrong leg. */
function rewriteAgentRow(composeText, row, replacement) {
  // The knob rows are retrieval-service's since the corpus split (#3127 Phase 2a).
  const block = parseComposeServiceBlock(composeText, 'retrieval-service');
  if (block === null) throw new Error('the retrieval-service compose block was not found');
  if (!block.includes(row)) throw new Error(`the row "${row}" is not in the retrieval-service compose block`);
  return composeText.replace(block, () => block.replace(row, replacement));
}

/** Run the gate against a temp tree carrying the given env rows, the
 * compose content and the adapter source the accepted sets derive from.
 * A row starting with '#' is a COMMENTED row — the documentation of an
 * unset knob, which the gate must never read. */
function check(envRows, composeText = compose(), adapterText = adapterSource()) {
  return withTree(
    'agent-retrieval-knobs-',
    {
      [COMPOSE_FILE]: composeText,
      [ENV_FILE]: [...envRows, ''].join('\n'),
      [ENV_CONFIG_FILE]: adapterText
    },
    (root) =>
      validateAgentRetrievalKnobs({
        envTemplateFile: path.join(root, ENV_FILE),
        composeFile: path.join(root, COMPOSE_FILE),
        envConfigFile: path.join(root, ENV_CONFIG_FILE)
      })
  );
}

describe('#2425 — the compose surface refuses the combinations the agent lane cannot serve', () => {
  test('the repository as shipped is clean (every knob at its default)', () => {
    const result = validateAgentRetrievalKnobs({
      envTemplateFile: path.join(REPO_ROOT, ENV_FILE),
      composeFile: path.join(REPO_ROOT, COMPOSE_FILE),
      envConfigFile: path.join(REPO_ROOT, ENV_CONFIG_FILE)
    });
    expect(result.errors).toEqual([]);
  });

  test("the accepted sets are the ADAPTER's own: widening the adapter widens the gate", () => {
    // The gate derives the sets from env_config.py, it does not restate
    // them: an adapter that starts serving a second distance strategy is
    // served by the gate too, with no gate edit. (The reverse drift — the
    // adapter dropping a knob the gate expects — refuses with a named
    // drift error, exercised by the missing-read case below.)
    const widened = adapterSource().replace(
      /DISTANCE_STRATEGIES = \("COSINE"(, "EUCLIDEAN_DISTANCE")?\)/,
      'DISTANCE_STRATEGIES = ("COSINE", "EUCLIDEAN_DISTANCE", "EUCLIDEAN")'
    );
    expect(widened).not.toBe(adapterSource());
    const result = check(['RETRIEVER_ARANGO_DISTANCE_STRATEGY=EUCLIDEAN'], compose(), widened);
    expect(result.errors).toEqual([]);
  });

  test('an adapter that no longer carries a knob the gate expects is a named drift, not a guess', () => {
    const drifted = adapterSource().replace(/^.*source\.get\("RETRIEVER_ARANGO_SEARCH_MODE".*\n/m, '');
    expect(drifted).not.toBe(adapterSource());
    const result = check(['RETRIEVER_ARANGO_SEARCH_START=chunk'], compose(), drifted);
    expect(
      result.errors.some((error) => error.includes('gate drift') && error.includes('RETRIEVER_ARANGO_SEARCH_MODE'))
    ).toBe(true);
  });

  test.each([
    ['RETRIEVER_ARANGO_SEARCH_MODE', 'hybrid'],
    ['RETRIEVER_ARANGO_SEARCH_START', 'node'],
    ['RETRIEVER_ARANGO_DISTANCE_STRATEGY', 'EUCLIDEAN'],
    ['RETRIEVER_ARANGO_FILTER_STRATEGY', 'XOR']
  ])('an active %s=%s beside an enabled agent is refused, naming the knob', (knob, value) => {
    const result = check([`${knob}=${value}`]);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain(knob);
    expect(result.errors[0]).toContain(value);
  });

  test('a lowercase filter strategy is served by the adapter (it uppercases it) and must not be refused', () => {
    const result = check(['RETRIEVER_ARANGO_FILTER_STRATEGY=or']);
    expect(result.errors).toEqual([]);
  });

  test('an active-but-EMPTY row is an unset knob (compose `:-` semantics) — it resolves to the default', () => {
    const result = check(['RETRIEVER_ARANGO_SEARCH_MODE=']);
    expect(result.errors).toEqual([]);
  });

  test('a QUOTED row is read the way compose reads it — quotes stripped, then the emptiness test', () => {
    // compose's dotenv parser strips matching surrounding quotes before
    // interpolation: `RETRIEVER_ARANGO_SEARCH_MODE=""` is an empty value
    // (→ the default), `'vector'` is the served value. The gate must not
    // refuse either spelling.
    const result = check(['RETRIEVER_ARANGO_SEARCH_MODE="vector"']);
    expect(result.errors).toEqual([]);
    const empty = check(['RETRIEVER_ARANGO_SEARCH_MODE=""']);
    expect(empty.errors).toEqual([]);
  });

  test.each(['"vector\'', 'vector"'])(
    'a non-matching quote spelling %s is refused as written, not cleaned into an accepted value',
    (spelling) => {
      // compose strips only a MATCHING quote pair, and the gate cannot
      // replay its config-time parse — so both spellings must pass
      // through verbatim. An any-pair strip would read `vector` out of
      // either — the false negative this gate exists to catch earlier
      // (#2469).
      const result = check([`RETRIEVER_ARANGO_SEARCH_MODE=${spelling}`]);
      expect(result.errors).toHaveLength(1);
      expect(result.errors[0]).toContain('RETRIEVER_ARANGO_SEARCH_MODE');
      expect(result.errors[0]).toContain(spelling);
    }
  );

  test('commented-out rows are documentation, not config — they never trigger', () => {
    const result = check(['# RETRIEVER_ARANGO_SEARCH_MODE=hybrid']);
    expect(result.errors).toEqual([]);
  });

  test('no knob row rides the compose defaults — clean', () => {
    const result = check([]);
    expect(result.errors).toEqual([]);
  });

  test('the compose default comes from the retrieval-service row when the env template declares none', () => {
    // The env template carries no active knob row: the compose row's
    // default decides, and an unservable knob is refused.
    const drifted = rewriteAgentRow(
      compose(),
      'RETRIEVER_ARANGO_SEARCH_MODE=${RETRIEVER_ARANGO_SEARCH_MODE:-vector}',
      'RETRIEVER_ARANGO_SEARCH_MODE=${RETRIEVER_ARANGO_SEARCH_MODE:-hybrid}'
    );
    const result = check([], drifted);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain('RETRIEVER_ARANGO_SEARCH_MODE');
  });

  test('a drifted retrieval-service compose default is refused with no env row at all', () => {
    const drifted = rewriteAgentRow(
      compose(),
      'RETRIEVER_ARANGO_SEARCH_MODE=${RETRIEVER_ARANGO_SEARCH_MODE:-vector}',
      'RETRIEVER_ARANGO_SEARCH_MODE=${RETRIEVER_ARANGO_SEARCH_MODE:-hybrid}'
    );
    const result = check([], drifted);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain('RETRIEVER_ARANGO_SEARCH_MODE');
  });

  test('an unreadable retrieval-service row is a named drift, not a silent fallback to the adapter default', () => {
    // A row reshaped past the parser (mapping form, re-indent, inline
    // comment) must not swap the enforced default for the adapter's
    // without a word: the drift is named, the way the adapter-parse
    // misses are.
    const reshaped = rewriteAgentRow(
      compose(),
      'RETRIEVER_ARANGO_SEARCH_MODE=${RETRIEVER_ARANGO_SEARCH_MODE:-vector}',
      'RETRIEVER_ARANGO_SEARCH_MODE: ${RETRIEVER_ARANGO_SEARCH_MODE:-hybrid} # reshaped'
    );
    const result = check([], reshaped);
    expect(
      result.errors.some((error) => error.includes('gate drift') && error.includes('RETRIEVER_ARANGO_SEARCH_MODE'))
    ).toBe(true);
  });
});
