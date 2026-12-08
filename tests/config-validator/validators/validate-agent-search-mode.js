// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
//
// #2425 — refuse, on the compose surface, the one combination the agent
// lane cannot serve: a non-vector RETRIEVER_ARANGO_SEARCH_MODE on an
// enabled agent tier. The chart refuses it at render (the agent template's
// value sweep); compose has no render step, so the same deployment error
// otherwise surfaces only as the adapter's ValueError at boot — a crash
// loop the operator meets after the stack is up. This gate states it the
// way the chart does, at repository-config time.
//
// The values resolved are the ones a compose deployment actually runs:
// an ACTIVE row in the env template wins, otherwise the compose
// `${VAR:-default}` default decides. A commented-out row is the
// operator-facing documentation of an unset knob (!1073), never config.

const fs = require('fs');
const path = require('path');
const { parseEnvTemplate } = require('./parse-env');

const REPO_ROOT = path.resolve(__dirname, '../../..');

/** The compose interpolation default of a variable: the first
 * `- default` spelled in a `${VAR:-default}` row. */
function composeDefault(composeText, name, fallback) {
  const match = composeText.match(new RegExp(`\\$\\{${name}:-([^}]*)\\}`));
  if (!match) return fallback;
  return match[1].replace(/^["']|["']$/g, '').trim();
}

/**
 * Refuse a non-vector search mode on an enabled agent tier.
 *
 * @param {{ envTemplateFile: string, composeFile: string }} input - The
 *   deployment files whose resolved values decide
 * @returns {{ errors: string[] }} every drift found (empty = clean)
 */
function validateAgentSearchMode({ envTemplateFile, composeFile }) {
  const errors = [];
  const composeText = fs.readFileSync(composeFile, 'utf8');

  const resolved = {
    AGENT_ENABLED: composeDefault(composeText, 'AGENT_ENABLED', '0'),
    RETRIEVER_ARANGO_SEARCH_MODE: composeDefault(composeText, 'RETRIEVER_ARANGO_SEARCH_MODE', 'vector')
  };
  for (const { name, value } of parseEnvTemplate(envTemplateFile).variables) {
    if (name in resolved) resolved[name] = value;
  }

  const agentEnabled = resolved.AGENT_ENABLED.trim() === '1';
  const searchMode = resolved.RETRIEVER_ARANGO_SEARCH_MODE.trim();
  if (agentEnabled && searchMode !== 'vector') {
    errors.push(
      `the compose deployment would serve the agent-service RETRIEVER_ARANGO_SEARCH_MODE='${searchMode}', ` +
        "but the agent's recorded retrieval surface serves vector only (the adapter refuses every other mode " +
        'at load, and compose has no render step - the refusal surfaces as a boot crash loop). ' +
        'Fix the value (the env template row, or the deployment .env), or switch the agent tier off ' +
        '(AGENT_ENABLED=0). The agent lane already runs hybrid retrieval by default ' +
        "(RETRIEVER_HYBRID_RETRIEVAL_ENABLED=true) - the mode row is the legacy lane's own."
    );
  }

  return { errors };
}

module.exports = { validateAgentSearchMode, REPO_ROOT };
