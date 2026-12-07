// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
//
// ADR agentic-017 decision D18 — the parity contract becomes a ratchet.
//
// The manifest (tests/config-validator/parity-manifest.json) is the
// written contract: one row per retrieval/rerank/generation knob the
// legacy lane and the agent service share, plus the written waivers.
// This validator runs the manifest's two STATIC gates:
//
//   (a) compose forward parity — every non-waived row with a legacy
//       consumer is forwarded to the compose agent-service block under
//       the SAME name, with the manifest's default as the row's
//       compose default; and no waived row is forwarded (forwarding a
//       waived knob would green-wash it — the waiver exists precisely
//       because the agent must not appear to honor it).
//   (b) agent-code defaults — every default the agent's env surface
//       parses (capabilities/adapters/env_config.py and
//       capabilities/adapters/query_instruction.py) equals the
//       manifest default, in BOTH directions: a manifest row the code
//       does not read, and a knob the code reads without a manifest
//       row, are both drifts.
//
// Gate (c) — the chart RENDER carrying every non-waived agent-read
// name — renders the chart, which this static suite cannot do; it
// lives in chart CI (scripts/ci/agent-knob-parity.py, run by the
// chart:parity job) reading this same manifest.
//
// The Python side is parsed, not imported: the manifest pins the
// LITERAL defaults in the source files, so a default change is a
// visible diff against the manifest, not a silent re-derivation.

const fs = require('fs');
const path = require('path');

const MANIFEST_FILE = 'tests/config-validator/parity-manifest.json';
const ENV_CONFIG_FILE = 'components/agent-service/capabilities/adapters/env_config.py';
const QUERY_INSTRUCTION_FILE = 'components/agent-service/capabilities/adapters/query_instruction.py';
const COMPOSE_FILE = 'docker-compose.yaml';
const AGENT_COMPOSE_SERVICE = 'agent-service';

/** The knob-name prefixes the manifest family is defined by. The
 * completeness direction of gate (b) sweeps these prefixes in the
 * agent's env-surface files; a knob read outside them (a connection
 * fact, a posture flag) is addressing, not tuning, and stays out. */
const KNOB_NAME =
  /^(RETRIEVER_|RERANKING_|RERANKER_|MODEL_RERANK_|MODEL_CONNECT_TIMEOUT_SECONDS|MODEL_HUB_EMBED_TIMEOUT_SECONDS|NOVELTY_|CONTEXT_DECAY_FACTOR|MIN_VALUE_THRESHOLD|TEI_EMBED_MODEL|EMBEDDING_QUERY_INSTRUCTIONS)/;

/** `source.get("NAME", default)` and `os.getenv("NAME", default)` —
 * the two read shapes the agent's env surface uses. The default
 * capture is the raw Python expression (a literal, or a module
 * constant name). */
const PY_READ = /(?:source\.get|os\.getenv)\(\s*["']([A-Za-z0-9_]+)["']\s*,\s*([^()]+?)\s*\)/g;

/** A module constant assignment: `NAME = "value"` / `NAME = 4`. */
const PY_CONST = /^([A-Z][A-Z0-9_]+)\s*=\s*(.+?)\s*$/gm;

/** A compose agent-service row that pipes a knob in with its
 * deployment default, the list form the block uses:
 * `- NAME=${...:-default}`. The env NAME the container receives is the
 * contract; the HOST variable piped in may be the deployment's own
 * name for the same fact (TEI_EMBED_MODEL rides EMBEDDING_MODEL_ID),
 * so the interpolation target is not pinned — the resolved default is. */
const composeAgentRow = (name) => new RegExp(`^[ \\t]*- ${name}=\\$\\{[A-Za-z0-9_]+:-([^}\\n]*)\\}[ \\t]*$`, 'm');

function stripQuotes(text) {
  const t = text.trim();
  if (
    (t.startsWith('"') && t.endsWith('"') && t.length >= 2) ||
    (t.startsWith("'") && t.endsWith("'") && t.length >= 2)
  ) {
    return t.slice(1, -1);
  }
  return t;
}

/** Python literal or module constant -> the value it denotes.
 * Returns undefined when the expression is neither. */
function pyLiteral(text, constants) {
  const t = text.trim();
  if (Object.prototype.hasOwnProperty.call(constants, t)) return constants[t];
  if (!t) return undefined;
  if (/^["'].*["']$/.test(t)) return stripQuotes(t);
  if (/^-?\d+$/.test(t)) return t;
  if (/^-?\d+\.\d+$/.test(t)) return t;
  return undefined;
}

/** Numeric-aware equality: "20" and "20.0" are the same default,
 * "20" and "21" are not. Non-numeric defaults compare as strings. */
function sameDefault(a, b) {
  const an = Number(a);
  const bn = Number(b);
  if (!Number.isNaN(an) && !Number.isNaN(bn) && a.trim() !== '' && b.trim() !== '') {
    return an === bn;
  }
  return a === b;
}

function parseConstants(source) {
  const constants = {};
  let m;
  PY_CONST.lastIndex = 0;
  while ((m = PY_CONST.exec(source)) !== null) {
    const value = pyLiteral(m[2], constants);
    if (value !== undefined) constants[m[1]] = value;
  }
  return constants;
}

/** Every knob-name read in the file: {name: resolvedDefault}. */
function parseReads(source, constants) {
  const reads = {};
  let m;
  PY_READ.lastIndex = 0;
  while ((m = PY_READ.exec(source)) !== null) {
    if (!KNOB_NAME.test(m[1])) continue;
    const value = pyLiteral(m[2], constants);
    if (value === undefined) {
      throw new Error(
        `${m[1]}: the agent env surface reads a default this parser cannot resolve ` +
          `(${m[2].trim()}) — extend the parser, never weaken it`
      );
    }
    reads[m[1]] = value;
  }
  return reads;
}

/** The agent-service service block from the compose file text (the
 * rows between this service's key and the next top-level service
 * key). A per-service slice keeps a row added to a sibling service
 * from satisfying the agent's parity. */
function composeAgentBlock(composeText) {
  const lines = composeText.split('\n');
  const start = lines.findIndex((l) => l === `  ${AGENT_COMPOSE_SERVICE}:`);
  if (start === -1) return null;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^ {2}[A-Za-z0-9_-]+:$/.test(lines[i])) {
      end = i;
      break;
    }
  }
  return lines.slice(start, end).join('\n');
}

/** The repository root, as seen from this file. */
const REPO_ROOT = path.resolve(__dirname, '../../..');

/**
 * Validate the manifest against the repository files.
 * @param {string} root repository root (a temp tree in the tests)
 * @param {object} inputs file texts overriding the tree's files
 * @returns {{errors: string[]}} every drift found (empty = clean)
 */
function validateAgentParityManifest(root = REPO_ROOT, inputs = {}) {
  const read = (rel, key) => {
    if (inputs[key] !== undefined) return inputs[key];
    return fs.readFileSync(path.resolve(root, rel), 'utf8');
  };
  const manifest = JSON.parse(read(MANIFEST_FILE, 'manifestText'));
  const composeText = read(COMPOSE_FILE, 'composeText');

  const errors = [];
  const variables = Array.isArray(manifest.variables) ? manifest.variables : [];
  const byName = new Map();
  for (const row of variables) {
    if (!row || typeof row.name !== 'string' || !row.name) {
      errors.push('manifest: a row carries no name');
      continue;
    }
    if (byName.has(row.name)) errors.push(`manifest: duplicate row ${row.name}`);
    byName.set(row.name, row);
    if (row.class) {
      // A class row closes a whole class; the gates below do not
      // apply to it.
      if (!row.waived || !row.waiver) {
        errors.push(`manifest: class row ${row.name} must be waived with a written reason`);
      }
      continue;
    }
    if (typeof row.default !== 'string') {
      errors.push(`manifest: ${row.name} carries no string default`);
      continue;
    }
    if (!Array.isArray(row.consumers) || row.consumers.length === 0) {
      errors.push(`manifest: ${row.name} names no consumers`);
    }
    if (row.waived && !row.waiver) {
      errors.push(`manifest: waived row ${row.name} carries no written waiver`);
    }
    if (!row.waived && row.waiver) {
      errors.push(`manifest: ${row.name} carries a waiver without waived: true`);
    }
    if (row.consumers && row.consumers.includes('agent') && !row.source) {
      errors.push(`manifest: agent-read row ${row.name} names no source file`);
    }
  }

  // Gate (b) — both directions, per source file.
  const codeReads = {};
  for (const [rel, textKey] of [
    [ENV_CONFIG_FILE, 'envConfigText'],
    [QUERY_INSTRUCTION_FILE, 'queryInstructionText']
  ]) {
    const source = read(rel, textKey);
    codeReads[rel] = parseReads(source, parseConstants(source));
  }
  const allCodeReads = Object.assign({}, ...Object.values(codeReads));
  const manifestAgentReadNames = new Set(
    variables.filter((r) => r && Array.isArray(r.consumers) && r.consumers.includes('agent')).map((r) => r.name)
  );
  for (const [rel, reads] of Object.entries(codeReads)) {
    for (const [name, value] of Object.entries(reads)) {
      const row = byName.get(name);
      if (!row) {
        errors.push(
          `gate(b): ${rel} reads ${name} (default ${value}) and the manifest has no row for it — ` +
            'add the row (a new knob joins the family deliberately, never silently)'
        );
        continue;
      }
      if (row.source !== rel) {
        errors.push(`gate(b): ${name} is read in ${rel} but its manifest row names source ${row.source}`);
        continue;
      }
      if (!sameDefault(String(row.default), String(value))) {
        errors.push(
          `gate(b): ${name} — the manifest default ${row.default} != the code default ${value} in ${rel}; ` +
            'the two defaults must move together (the manifest documents the deployed value)'
        );
      }
    }
  }
  for (const name of manifestAgentReadNames) {
    if (!(name in allCodeReads)) {
      errors.push(
        `gate(b): manifest row ${name} says the agent reads it, but neither env surface file does — ` +
          'the row lies about the surface; correct the consumers or the source'
      );
    }
  }

  // Gate (a) — compose forward parity + the no-green-wash refusal.
  const agentBlock = composeAgentBlock(composeText);
  if (agentBlock === null) {
    errors.push(`gate(a): the compose file has no ${AGENT_COMPOSE_SERVICE} service block`);
  } else {
    for (const row of variables) {
      if (!row || row.class || typeof row.name !== 'string') continue;
      const hasLegacyConsumer = Array.isArray(row.consumers) && row.consumers.some((c) => c !== 'agent');
      const match = agentBlock.match(composeAgentRow(row.name));
      if (row.waived) {
        if (match) {
          errors.push(
            `gate(a): ${row.name} is waived (${row.waiver ? String(row.waiver).slice(0, 60) + '…' : 'no reason'}) ` +
              'but the compose agent-service block forwards it — a waived knob must not ride the agent surface'
          );
        }
        continue;
      }
      if (!hasLegacyConsumer) continue;
      if (!match) {
        errors.push(
          `gate(a): ${row.name} has legacy consumers (${row.consumers.filter((c) => c !== 'agent').join(', ')}) ` +
            `but the compose agent-service block does not forward it as - ${row.name}=\${${row.name}:-<default>}`
        );
      } else if (!sameDefault(String(row.default), stripQuotes(match[1]))) {
        errors.push(
          `gate(a): ${row.name} — the compose agent default ${match[1]} != the manifest default ${row.default}`
        );
      }
    }
  }

  return { errors };
}

module.exports = {
  validateAgentParityManifest,
  MANIFEST_FILE,
  ENV_CONFIG_FILE,
  QUERY_INSTRUCTION_FILE,
  COMPOSE_FILE,
  AGENT_COMPOSE_SERVICE,
  REPO_ROOT
};
