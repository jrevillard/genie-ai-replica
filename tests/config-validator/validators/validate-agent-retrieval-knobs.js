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
// The knob set is the adapter's OWN refused surface — the four knobs the
// agent's env surface reads and refuses a value outside (the chart
// refuses the same four). The acceptance rule mirrors the ADAPTER, not
// the chart: the adapter uppercases the filter strategy, so `or` is
// served and must not be refused here.
//
// The values resolved are the ones a compose deployment actually runs:
// an ACTIVE row in the env template wins, otherwise the compose
// `${VAR:-default}` default of the AGENT-SERVICE block decides (that is
// the row the agent pod receives; the legacy retriever's row is a
// different service's). A commented-out row is the operator-facing
// documentation of an unset knob (!1073), never config.

const fs = require('fs');
const path = require('path');
const { parseEnvTemplate } = require('./parse-env');
const { parseComposeServiceBlock } = require('./parse-compose');

const REPO_ROOT = path.resolve(__dirname, '../../..');
const AGENT_COMPOSE_SERVICE = 'agent-service';

/** The knobs the agent's adapter refuses, with the values it serves.
 * `caseInsensitive` mirrors the adapter's own normalization (the filter
 * strategy is uppercased before it is compared). */
const REFUSED_KNOBS = [
  {
    name: 'RETRIEVER_ARANGO_SEARCH_MODE',
    accepted: ['vector'],
    fallback: 'vector',
    remedy:
      'the agent lane already runs hybrid retrieval by default (while RETRIEVER_HYBRID_RETRIEVAL_ENABLED is on) - ' +
      "the mode row is the legacy lane's own: leave it at 'vector' and no hybrid recall is lost"
  },
  {
    name: 'RETRIEVER_ARANGO_SEARCH_START',
    accepted: ['chunk'],
    fallback: 'chunk',
    remedy: "the agent's recorded retrieval surface starts every search at chunk"
  },
  {
    name: 'RETRIEVER_ARANGO_DISTANCE_STRATEGY',
    accepted: ['COSINE'],
    fallback: 'COSINE',
    remedy: "the agent's recorded retrieval surface measures distance by COSINE"
  },
  {
    name: 'RETRIEVER_ARANGO_FILTER_STRATEGY',
    accepted: ['AND', 'OR'],
    fallback: 'OR',
    caseInsensitive: true,
    remedy: "the agent's recorded retrieval surface accepts AND or OR only"
  }
];

/** The compose interpolation default of a variable in the agent-service
 * block: the `- NAME=${NAME:-default}` row the agent pod receives. */
function agentRowDefault(agentBlock, name) {
  const match = agentBlock.match(new RegExp(`^[ \\t]*- ${name}=\\$\\{[A-Za-z0-9_]+:-([^}\\n]*)\\}[ \\t]*$`, 'm'));
  return match ? match[1].replace(/^["']|["']$/g, '').trim() : undefined;
}

/**
 * Refuse a value the agent lane cannot serve.
 *
 * @param {{ envTemplateFile: string, composeFile: string }} input - The
 *   deployment files whose resolved values decide
 * @returns {{ errors: string[] }} every drift found (empty = clean)
 */
function validateAgentRetrievalKnobs({ envTemplateFile, composeFile }) {
  const errors = [];
  const composeText = fs.readFileSync(composeFile, 'utf8');
  const agentBlock = parseComposeServiceBlock(composeText, AGENT_COMPOSE_SERVICE);
  if (agentBlock === null) {
    return { errors: [`the compose file has no ${AGENT_COMPOSE_SERVICE} service block`] };
  }

  const envRows = new Map();
  for (const { name, value } of parseEnvTemplate(envTemplateFile).variables) {
    envRows.set(name, value);
  }

  // compose `${VAR:-default}` semantics: a QUOTED row is read the way
  // compose reads it (matching surrounding quotes stripped first), and an
  // EMPTY value is an unset one — `:-` treats empty the same as absent, so
  // an active-but-empty env row resolves to the default exactly as the
  // deployment resolves it.
  const resolveValue = (v) => {
    if (v === undefined) return undefined;
    const stripped = v.replace(/^["']/, '').replace(/["']$/, '').trim();
    return stripped === '' ? undefined : stripped;
  };
  const agentEnabled = (resolveValue(envRows.get('AGENT_ENABLED')) ?? '0') === '1';
  if (!agentEnabled) {
    return { errors };
  }

  for (const knob of REFUSED_KNOBS) {
    const composeDefault = agentRowDefault(agentBlock, knob.name);
    const value = resolveValue(envRows.get(knob.name)) ?? resolveValue(composeDefault) ?? knob.fallback;
    const accepted = knob.caseInsensitive ? knob.accepted.map((a) => a.toUpperCase()) : knob.accepted;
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

module.exports = { validateAgentRetrievalKnobs, REFUSED_KNOBS, REPO_ROOT };
