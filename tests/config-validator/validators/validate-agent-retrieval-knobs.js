// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
//
// #2425 — refuse, on the compose surface, the combinations the agent
// lane cannot serve. The chart refuses them at render (the agent
// template's value sweep); compose has no render step, so the same
// deployment error otherwise surfaces only as the agent adapter's
// fail-closed load: the agent-service boots and every agentic run is
// refused with a 503 naming the knob. This gate states it the way the
// chart does, at repository-config time.
//
// The ACCEPTED SETS are not restated here: they are parsed from the
// adapter's own source (capabilities/adapters/env/env_config.py — the
// authority the parity manifest names as these knobs' `source`), the
// same parse-the-constant discipline the parity validator's gate (b)
// applies to the same file. When the adapter widens a set, this gate
// follows it; when the adapter file stops carrying a knob this gate
// expects, the gate refuses with a drift error instead of guessing.
//
// The values resolved are the ones a compose deployment actually runs:
// an ACTIVE row in the env template wins, otherwise the compose
// `${VAR:-default}` default of the AGENT-SERVICE block decides (that is
// the row the agent pod receives; the legacy retriever's row is a
// different service's). A commented-out row is the operator-facing
// documentation of an unset knob (!1073), never config. Values are read
// the way compose reads them: one matching pair of surrounding quotes
// stripped, an empty value an unset one.

const fs = require('fs');
const path = require('path');
const { parseEnvTemplate } = require('./parse-env');
const { parseComposeServiceBlock, composeAgentRow, stripQuotes } = require('./parse-compose');

const REPO_ROOT = path.resolve(__dirname, '../../..');
// The rows the four refused knobs ride: the agent used to read them from
// its own block; since the corpus split (ADR agentic-018 T5) they are
// retrieval-service's deployment configuration, and that block is where
// the compose surface resolves them.
const AGENT_COMPOSE_SERVICE = 'retrieval-service';
const ENV_CONFIG_FILE = 'components/retrieval-service/retrieval_service/config.py';

/** The knobs this gate refuses, with WHERE the accepted set lives in the
 * adapter source: `acceptedFrom` names the module constant holding the
 * set (a tuple); null means the knob is exact-compared against its own
 * default (accepted = [default]). `caseInsensitive` mirrors the
 * adapter's own normalization (the filter strategy is uppercased before
 * it is compared). */
const REFUSED_KNOBS = [
  {
    name: 'RETRIEVER_ARANGO_SEARCH_MODE',
    acceptedFrom: null,
    remedy:
      'the agent lane already runs hybrid retrieval by default (while RETRIEVER_HYBRID_RETRIEVAL_ENABLED is on) - ' +
      "the mode row is the legacy lane's own: leave it at 'vector' and no hybrid recall is lost"
  },
  {
    name: 'RETRIEVER_ARANGO_SEARCH_START',
    acceptedFrom: null,
    remedy: "the agent's recorded retrieval surface starts every search at chunk"
  },
  {
    name: 'RETRIEVER_ARANGO_DISTANCE_STRATEGY',
    acceptedFrom: 'DISTANCE_STRATEGIES',
    remedy: "the agent's recorded retrieval surface measures distance by COSINE"
  },
  {
    name: 'RETRIEVER_ARANGO_FILTER_STRATEGY',
    acceptedFrom: 'FILTER_STRATEGIES',
    caseInsensitive: true,
    remedy: "the agent's recorded retrieval surface accepts AND or OR only"
  }
];

/** The default a knob read carries in the adapter's load():
 * `source.get("NAME", <expr>)` — the raw expression, resolved against
 * the module constants by the caller. */
const pyReadDefault = (name) => new RegExp(`source\\.get\\(\\s*["']${name}["']\\s*,\\s*([^()]+?)\\s*\\)`);
const pyStringConst = /^([A-Z][A-Z0-9_]+) = "([^"]*)"$/gm;
const pyTupleConst = /^([A-Z][A-Z0-9_]+) = \(([^)]*)\)$/gm;

/**
 * Parse the adapter's refused surface out of its own source.
 *
 * @param {string} source - The env_config.py content
 * @returns {{ surface: Map<string, { accepted: string[], fallback: string }>, errors: string[] }}
 *   every knob both surfaces agree on, and every drift (empty = clean)
 */
function parseAdapterSurface(source) {
  const errors = [];
  const strings = new Map();
  const tuples = new Map();
  let m;
  pyStringConst.lastIndex = 0;
  while ((m = pyStringConst.exec(source)) !== null) strings.set(m[1], m[2]);
  pyTupleConst.lastIndex = 0;
  while ((m = pyTupleConst.exec(source)) !== null) {
    tuples.set(
      m[1],
      m[2]
        .split(',')
        .map((item) => stripQuotes(item.trim()))
        .filter((item) => item !== '')
    );
  }

  const surface = new Map();
  for (const knob of REFUSED_KNOBS) {
    const read = source.match(pyReadDefault(knob.name));
    if (!read) {
      errors.push(
        `gate drift: ${knob.name} is not read in ${ENV_CONFIG_FILE} the way this gate parses it ` +
          '(source.get("NAME", <default>)) - the adapter and the gate must move together; ' +
          'extend the parser, never weaken it'
      );
      continue;
    }
    const expr = read[1].trim();
    let fallback = strings.get(expr);
    if (fallback === undefined) {
      if (!/^["']/.test(expr)) {
        errors.push(
          `gate drift: the default of ${knob.name} (${expr}) is neither a quoted literal nor a module ` +
            `constant this parser resolved from ${ENV_CONFIG_FILE} - extend the parser, never weaken it`
        );
        continue;
      }
      fallback = stripQuotes(expr);
    }
    const accepted = knob.acceptedFrom === null ? [fallback] : tuples.get(knob.acceptedFrom);
    if (!accepted || accepted.length === 0) {
      errors.push(
        `gate drift: the accepted set of ${knob.name} (${knob.acceptedFrom ?? '[its default]'}) could not be ` +
          `parsed from ${ENV_CONFIG_FILE} - the gate derives it from the adapter, never restates it`
      );
      continue;
    }
    surface.set(knob.name, { accepted, fallback });
  }
  return { surface, errors };
}

/** The compose interpolation default of a variable in the agent-service
 * block: the `- NAME=${NAME:-default}` row the agent pod receives,
 * verbatim (quote and emptiness handling is resolveValue's). */
function agentRowDefault(agentBlock, name) {
  const match = agentBlock.match(composeAgentRow(name));
  return match ? match[1] : undefined;
}

/** Read a value the way compose resolves it: one matching pair of
 * surrounding quotes stripped, then trimmed; an EMPTY value is an unset
 * one (`:-` treats empty the same as absent). */
function resolveValue(v) {
  if (v === undefined) return undefined;
  const stripped = stripQuotes(v).trim();
  return stripped === '' ? undefined : stripped;
}

/**
 * Refuse a value the agent lane cannot serve.
 *
 * @param {{ envTemplateFile: string, composeFile: string, envConfigFile?: string }} input -
 *   The deployment files whose resolved values decide, and the adapter
 *   source the accepted sets are derived from
 * @returns {{ errors: string[] }} every drift found (empty = clean)
 */
function validateAgentRetrievalKnobs({
  envTemplateFile,
  composeFile,
  envConfigFile = path.join(REPO_ROOT, ENV_CONFIG_FILE)
}) {
  const errors = [];
  const composeText = fs.readFileSync(composeFile, 'utf8');
  const agentBlock = parseComposeServiceBlock(composeText, AGENT_COMPOSE_SERVICE);
  if (agentBlock === null) {
    return { errors: [`the compose file has no ${AGENT_COMPOSE_SERVICE} service block`] };
  }

  const { surface, errors: surfaceErrors } = parseAdapterSurface(fs.readFileSync(envConfigFile, 'utf8'));
  errors.push(...surfaceErrors);

  const envRows = new Map();
  for (const { name, value } of parseEnvTemplate(envTemplateFile).variables) {
    envRows.set(name, value);
  }

  // The tier's state is the deployment's, and it is read from the SURFACE
  // that ships it: the env template declares AGENT_ENABLED only when the
  // deployment declares it, and the compose row carries the shipped default
  // otherwise. (The env template's AGENT_ENABLED row is a COMMENT — it
  // documents the default the compose row ships — so the template alone said
  // "0" while the deployment ran the agent tier, and this gate judged
  // nothing at all: the retired posture.)
  const composeDefaultTierState = () => {
    for (const service of ['agent-service', 'backend']) {
      const block = parseComposeServiceBlock(composeText, service);
      if (block === null) continue;
      const row = agentRowDefault(block, 'AGENT_ENABLED');
      const resolved = resolveValue(row);
      if (resolved !== undefined) return resolved;
    }
    return undefined;
  };

  const agentEnabled = (resolveValue(envRows.get('AGENT_ENABLED')) ?? composeDefaultTierState() ?? '0') === '1';
  if (!agentEnabled) {
    return { errors };
  }

  for (const knob of REFUSED_KNOBS) {
    const parsed = surface.get(knob.name);
    if (!parsed) {
      continue; // the drift error above already names it
    }
    const composeDefault = agentRowDefault(agentBlock, knob.name);
    if (composeDefault === undefined) {
      // A row this gate cannot read is not a row to fall back past: the
      // parity gate (a) would also refuse a missing forward, but the
      // silence here would let a reshaped row (mapping form, re-indent,
      // inline comment) swap the enforced default for the adapter's
      // without a word. Name it, the way the adapter-parse misses do.
      errors.push(
        `gate drift: the agent-service compose block carries no readable row for ${knob.name} ` +
          '(- NAME=${NAME:-default}, the list form) - the gate resolves its default from that row; ' +
          'reshape the row or extend the parser, never weaken it'
      );
      continue;
    }
    const value = resolveValue(envRows.get(knob.name)) ?? resolveValue(composeDefault) ?? parsed.fallback;
    const accepted = knob.caseInsensitive ? parsed.accepted.map((a) => a.toUpperCase()) : parsed.accepted;
    const candidate = knob.caseInsensitive ? value.toUpperCase() : value;
    if (!accepted.includes(candidate)) {
      errors.push(
        `the shipped compose deployment would serve the agent-service ${knob.name}='${value}', but ` +
          `${knob.remedy} (the adapter refuses every other value at load: the agent-service boots and every ` +
          'agentic run is refused with a 503 naming the knob). Fix the value (the shipped env template row, ' +
          'or the compose default), or switch the agent tier off (AGENT_ENABLED=0).'
      );
    }
  }

  return { errors };
}

module.exports = { validateAgentRetrievalKnobs, parseAdapterSurface, REFUSED_KNOBS, REPO_ROOT, ENV_CONFIG_FILE };
