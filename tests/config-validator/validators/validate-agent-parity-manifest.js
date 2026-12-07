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
const { parseComposeServiceBlock } = require('./parse-compose');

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

/** `source.get("NAME", default)`, `os.getenv("NAME", default)` and
 * `os.environ.get("NAME", default)` — the read shapes the agent's env
 * surface uses. The default capture is the raw Python expression (a
 * literal, or a module constant name). */
const PY_READ = /(?:source\.get|os\.getenv|os\.environ\.get)\(\s*["']([A-Za-z0-9_]+)["']\s*,\s*([^()]+?)\s*\)/g;

/** ANY env read the surface files spell, whatever its argument shape
 * (call forms, and the `os.environ["NAME"]` subscript spelling): every
 * name this matches must be resolved by PY_READ or be reported — a read
 * that slips past both (a nested-paren default, a keyword-arg form)
 * would join the family without a manifest row, which is exactly the
 * drift gate (b)'s completeness direction exists to refuse. */
const PY_ANY_READ = /(?:source\.get|os\.getenv|os\.environ\.get)\(\s*["']([A-Za-z0-9_]+)["']/g;
const PY_ANY_SUBSCRIPT = /os\.environ\[\s*["']([A-Za-z0-9_]+)["']\s*\]/g;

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
  if (/^-?\d+(\.\d+)?$/.test(t)) return t;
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

/** Every knob-name read in the file: {name: resolvedDefault}, plus the
 * list of knob names the file spells in a shape PY_READ cannot resolve
 * (never silently skipped: the caller reports them). */
function parseReads(source, constants) {
  const reads = {};
  const unresolved = [];
  let m;
  // Per read SITE, not per name: one resolvable site must not launder a
  // second unresolvable site of the same knob (the sweep's promise is
  // that no read slips past unjudged, not that each name appears once).
  const sites = new Map();
  PY_ANY_READ.lastIndex = 0;
  while ((m = PY_ANY_READ.exec(source)) !== null) {
    if (KNOB_NAME.test(m[1])) sites.set(m[1], (sites.get(m[1]) || 0) + 1);
  }
  PY_ANY_SUBSCRIPT.lastIndex = 0;
  while ((m = PY_ANY_SUBSCRIPT.exec(source)) !== null) {
    if (KNOB_NAME.test(m[1])) sites.set(m[1], (sites.get(m[1]) || 0) + 1);
  }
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
    sites.set(m[1], (sites.get(m[1]) || 1) - 1);
    reads[m[1]] = value;
  }
  for (const [name, unjudged] of sites) {
    if (unjudged > 0) unresolved.push(name);
  }
  return { reads, unresolved };
}

/** The repository root, as seen from this file. */
const REPO_ROOT = path.resolve(__dirname, '../../..');

/**
 * Validate the manifest against the repository files.
 * @param {string} root repository root (a temp tree in the tests)
 * @returns {{errors: string[]}} every drift found (empty = clean)
 */
function validateAgentParityManifest(root = REPO_ROOT) {
  const read = (rel) => fs.readFileSync(path.resolve(root, rel), 'utf8');
  const manifest = JSON.parse(read(MANIFEST_FILE));
  const composeText = read(COMPOSE_FILE);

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
  const unresolvedReads = {};
  for (const rel of [ENV_CONFIG_FILE, QUERY_INSTRUCTION_FILE]) {
    const source = read(rel);
    const parsed = parseReads(source, parseConstants(source));
    codeReads[rel] = parsed.reads;
    unresolvedReads[rel] = parsed.unresolved;
  }
  const allCodeReads = Object.assign({}, ...Object.values(codeReads));
  const manifestAgentReadNames = new Set(
    variables.filter((r) => r && Array.isArray(r.consumers) && r.consumers.includes('agent')).map((r) => r.name)
  );
  for (const [rel, names] of Object.entries(unresolvedReads)) {
    for (const name of names) {
      errors.push(
        `gate(b): ${rel} spells a ${name} read in a shape this parser cannot resolve — ` +
          'a knob must never join the family past the parser; rewrite the read ' +
          '(a plain `source.get("NAME", <literal>)`) or extend the parser, never weaken it'
      );
    }
  }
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
  const agentBlock = parseComposeServiceBlock(composeText, AGENT_COMPOSE_SERVICE);
  if (agentBlock === null) {
    errors.push(`gate(a): the compose file has no ${AGENT_COMPOSE_SERVICE} service block`);
  } else {
    for (const row of variables) {
      if (!row || row.class || typeof row.name !== 'string') continue;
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
      // EVERY non-waived row must reach the agent block — the family is
      // shared by definition, so no consumer list exempts a row (an
      // agent-only list is not an exemption: a row that rides the chart
      // alone while the compose agent never receives it is the
      // one-surface drift).
      if (!match) {
        const others = (row.consumers || []).filter((c) => c !== 'agent');
        errors.push(
          `gate(a): ${row.name} (the agent reads it${others.length ? `, alongside ${others.join(', ')}` : ''}) ` +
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
  REPO_ROOT
};
