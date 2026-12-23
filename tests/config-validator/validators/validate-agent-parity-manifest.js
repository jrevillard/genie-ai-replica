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
//       because the agent must not appear to honor it). The retriever
//       lane is ratcheted too: every non-waived row whose consumers
//       include "retriever" must also reach the compose
//       retriever-arango-service block (#2429), so the forwarding
//       cannot be dropped from both surfaces silently.
//   (b) agent-code defaults — every default the swept surfaces
//       parse (retrieval_service/config.py,
//       retrieval_service/adapters/tei/query_instruction.py,
//       agent-service/capabilities/score_calibration.py and
//       agent-service/capabilities/adapters/env/env_config.py) equals
//       the manifest default, in BOTH directions: a manifest row the code
//       does not read, and a knob the code reads without a manifest
//       row, are both drifts. The sweep is INVERTED (#2428): EVERY env
//       read in the swept surface files — two-argument and
//       single-argument alike — must map to a manifest row OR to a
//       declared class row (the manifest carries the class's names in
//       its `pattern` array); a read that maps to neither fails the
//       gate. The class rows ARE the family definition — there is no
//       second copy of it beside the manifest.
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
const { parseComposeServiceBlock, stripQuotes } = require('./parse-compose');
const { escapeRegExp } = require('./js-files');

const MANIFEST_FILE = 'tests/config-validator/parity-manifest.json';
const ENV_CONFIG_FILE = 'components/retrieval-service/retrieval_service/config.py';
const QUERY_INSTRUCTION_FILE = 'components/retrieval-service/retrieval_service/adapters/tei/query_instruction.py';
// The two calibration rows the agent still reads.
const AGENT_CALIBRATION_FILE = 'components/agent-service/capabilities/score_calibration.py';
// The agent's env-knob surface (the manifest description names it): the
// store, model-transport and retrieval-client configs the agent parses.
const AGENT_ADAPTERS_ENV_FILE = 'components/agent-service/capabilities/adapters/env/env_config.py';
const COMPOSE_FILE = 'docker-compose.yaml';
const AGENT_COMPOSE_SERVICE = 'agent-service';
const BACKEND_COMPOSE_SERVICE = 'backend';
const RETRIEVER_COMPOSE_SERVICE = 'retriever-arango-service';
const RETRIEVAL_COMPOSE_SERVICE = 'retrieval-service';

/** The env-read receiver grammar, ONE vocabulary every read regex is
 * built from: `source.get`, `os.getenv`, `os.environ.get`. The receiver
 * is anchored (`(?<![\w.])`) so `env_source.get` is NOT silently judged
 * as `source.get` mid-string; a renamed receiver is its own refusal
 * below. Whitespace between the receiver's parts is tolerated
 * (formatting drift must never make a read invisible). */
const PY_ENV_READ = '(?<![\\w.])(?:source\\s*\\.\\s*get|os\\.getenv|os\\.environ\\s*\\.\\s*get)';

/** `source.get("NAME", default)`, `os.getenv("NAME", default)` and
 * `os.environ.get("NAME", default)` — the read shapes the agent's env
 * surface uses. The default capture is the raw Python expression (a
 * literal, or a module constant name). */
const PY_READ = new RegExp(PY_ENV_READ + '\\s*\\(\\s*["\']([A-Za-z0-9_]+)["\']\\s*,\\s*([^()]+?)\\s*\\)', 'g');

/** `source.get("NAME")` / `os.getenv("NAME")` — the single-argument
 * read: the knob is spelled with NO default. The inverted sweep judges
 * it like any other read — a declared class may claim it (a connection
 * fact carries no default to share), but a manifest ROW pins a
 * default, and the code must read it: a row knob read bare is drift. */
const PY_READ_NO_DEFAULT = new RegExp(PY_ENV_READ + '\\s*\\(\\s*["\']([A-Za-z0-9_]+)["\']\\s*\\)', 'g');

/** ANY env read the surface files spell, whatever its argument shape
 * (call forms, and the `os.environ["NAME"]` subscript spelling): every
 * name this matches must be resolved by PY_READ or PY_READ_NO_DEFAULT
 * or be reported — a read that slips past all three (a nested-paren
 * default, a keyword-arg form) would escape the sweep unjudged, which
 * is exactly the drift gate (b)'s completeness direction exists to
 * refuse. */
const PY_ANY_READ = new RegExp(PY_ENV_READ + '\\s*\\(\\s*["\']([A-Za-z0-9_]+)["\']', 'g');
const PY_ANY_SUBSCRIPT = /(?<![\w.])os\.environ\[\s*["']([A-Za-z0-9_]+)["']\s*\]/g;

/** The shapes no read parser can judge, refused on sight: a call whose
 * FIRST ARGUMENT is not a string literal (an f-string, a variable —
 * the knob's name itself is dynamic; a literal broken across lines is
 * formatting, not dynamics, so the check demands a visible non-quote
 * character), a non-literal `os.environ[<name>]` subscript, and a
 * `.get(` call on a RECEIVER the sweep does not know (the `source`
 * alias, `os.environ`) with ANY argument shape — the renamed receiver
 * plus a non-literal name must not reopen the escape either tripwire
 * closes alone. Each would let a knob escape the sweep silently, which
 * is exactly what the inverted sweep exists to refuse. */
const PY_NON_LITERAL_ARG = new RegExp(PY_ENV_READ + '\\s*\\(\\s*[^"\'\\s]', 'g');
const PY_NON_LITERAL_SUBSCRIPT = /(?<![\w.])os\.environ\[\s*[^"'\s]/g;
const PY_UNKNOWN_GET = /(?<![\w.])([A-Za-z_][\w.]*)\s*\.\s*get\s*\(\s*(?:["']([A-Za-z0-9_]+)["'])?/g;

/** A module constant assignment: `NAME = "value"` / `NAME = 4`. */
const PY_CONST = /^([A-Z][A-Z0-9_]+)\s*=\s*(.+?)\s*$/gm;

/** The shared tail of every "no row for it" error: the remedy is one
 * decision with two spellings. */
const NO_ROW_TAIL =
  'add the row, or declare the class that covers it (a new knob joins the family deliberately, never silently)';

/** A compose forward-row that pipes `name` in with its deployment
 * default: the LIST form the agent block uses (`- NAME=${...:-default}`)
 * or the MAP form the retriever block uses (`NAME: ${...:-default}`).
 * The env NAME the container receives is the contract; the HOST
 * variable piped in may be the deployment's own name for the same fact
 * (TEI_EMBED_MODEL rides EMBEDDING_MODEL_ID), so the interpolation
 * target is not pinned — the resolved default is. */
const composeForwardRow = (name, mapForm) =>
  new RegExp(`^[ \\t]*${mapForm ? '' : '- '}${name}[=:][ \\t]*\\$\\{[A-Za-z0-9_]+:-([^}\\n]*)\\}[ \\t]*$`, 'm');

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

/** Every env read in the file: `reads` = {name: resolvedDefault} for
 * the two-argument reads, `noDefault` = the names spelled bare (a
 * single-argument read), plus `refusals` — the message fragments for
 * every read the file spells in a shape no read parser can judge or
 * resolve (never silently skipped: the caller reports them). */
function parseReads(source, constants) {
  const reads = {};
  const noDefault = new Set();
  const refusals = [];
  let m;
  // Per read SITE, not per name: one resolvable site must not launder a
  // second unresolvable site of the same knob (the sweep's promise is
  // that no read slips past unjudged, not that each name appears once).
  const sites = new Map();
  PY_ANY_READ.lastIndex = 0;
  while ((m = PY_ANY_READ.exec(source)) !== null) {
    sites.set(m[1], (sites.get(m[1]) || 0) + 1);
  }
  PY_ANY_SUBSCRIPT.lastIndex = 0;
  while ((m = PY_ANY_SUBSCRIPT.exec(source)) !== null) {
    sites.set(m[1], (sites.get(m[1]) || 0) + 1);
  }
  PY_READ.lastIndex = 0;
  while ((m = PY_READ.exec(source)) !== null) {
    const value = pyLiteral(m[2], constants);
    if (value === undefined) {
      throw new Error(
        `${m[1]}: the agent env surface reads a default this parser cannot resolve ` +
          `(${m[2].trim()}) — extend the parser, never weaken it`
      );
    }
    if (m[1] in reads && !sameDefault(String(reads[m[1]]), String(value))) {
      throw new Error(
        `${m[1]}: the agent env surface reads TWO different defaults (${reads[m[1]]} and ${value}) — ` +
          'the manifest pins one default; reconcile the reads'
      );
    }
    sites.set(m[1], (sites.get(m[1]) || 1) - 1);
    reads[m[1]] = value;
  }
  PY_READ_NO_DEFAULT.lastIndex = 0;
  while ((m = PY_READ_NO_DEFAULT.exec(source)) !== null) {
    sites.set(m[1], (sites.get(m[1]) || 1) - 1);
    noDefault.add(m[1]);
  }
  for (const [name, unjudged] of sites) {
    if (unjudged > 0) {
      refusals.push(
        `a ${name} read in a shape this parser cannot resolve — a knob must never join the ` +
          'family past the parser; rewrite the read (a plain `source.get("NAME", <literal>)`) ' +
          'or extend the parser, never weaken it'
      );
    }
  }
  // The shapes no read parser can judge — refused, never skipped.
  PY_NON_LITERAL_ARG.lastIndex = 0;
  while (PY_NON_LITERAL_ARG.exec(source) !== null) {
    refusals.push(
      'a `<env read>` with a non-literal NAME argument — the sweep cannot judge a ' +
        'dynamic knob name, so it is refused (spell the knob name literally)'
    );
  }
  PY_NON_LITERAL_SUBSCRIPT.lastIndex = 0;
  while (PY_NON_LITERAL_SUBSCRIPT.exec(source) !== null) {
    refusals.push(
      'a non-literal `os.environ[<name>]` subscript — the sweep cannot judge a ' +
        'dynamic knob name, so it is refused (spell the knob name literally)'
    );
  }
  PY_UNKNOWN_GET.lastIndex = 0;
  while ((m = PY_UNKNOWN_GET.exec(source)) !== null) {
    if (m[1] === 'source' || m[1] === 'os.environ') continue;
    refusals.push(
      `a \`${m[1]}.get(${m[2] ? `"${m[2]}"` : '…'})\` call — the sweep reads the env surface through ` +
        'source/os.environ/os.getenv only; a renamed receiver escapes it, so it is refused ' +
        '(spell it as `source.get(...)`)'
    );
  }
  return { reads, noDefault, refusals };
}

/** The class row that claims `name`, or undefined. An exact pattern
 * entry beats a glob (OPENAI_API_KEY is the addressing class's exact
 * member even though the secrets class carries `*_API_KEY`); among
 * globs, the first matching class row in manifest order claims the
 * name. */
function classFor(name, classRows) {
  let globRow;
  for (const row of classRows) {
    for (const pattern of row.pattern || []) {
      if (!pattern.includes('*')) {
        if (pattern === name) return row;
      } else if (!globRow) {
        const escaped = pattern
          .split('*')
          .map((part) => escapeRegExp(part))
          .join('.*');
        if (new RegExp(`^${escaped}$`).test(name)) globRow = row;
      }
    }
  }
  return globRow;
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
      // A class row closes a whole class; the per-row gates below do
      // not apply to it. It must declare the names it covers — the
      // pattern array IS the class definition the inverted sweep
      // matches reads against.
      if (!row.waived || !row.waiver) {
        errors.push(`manifest: class row ${row.name} must be waived with a written reason`);
      }
      if (
        !Array.isArray(row.pattern) ||
        row.pattern.length === 0 ||
        row.pattern.some((p) => typeof p !== 'string' || !p)
      ) {
        errors.push(`manifest: class row ${row.name} must declare the names it covers (a non-empty "pattern" array)`);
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

  // Gate (b) — both directions, per source file. The sweep is INVERTED
  // (#2428): every read the two files spell — with a default or bare —
  // must map to a row or to a declared class row.
  const codeReads = {};
  const bareReads = {};
  const refusalReads = {};
  for (const rel of [ENV_CONFIG_FILE, QUERY_INSTRUCTION_FILE, AGENT_CALIBRATION_FILE, AGENT_ADAPTERS_ENV_FILE]) {
    const source = read(rel);
    const parsed = parseReads(source, parseConstants(source));
    codeReads[rel] = parsed.reads;
    bareReads[rel] = Array.from(parsed.noDefault);
    refusalReads[rel] = parsed.refusals;
  }
  const allCodeReads = Object.assign({}, ...Object.values(codeReads));
  const classRows = variables.filter((r) => r && r.class);
  const manifestAgentReadNames = new Set(
    variables.filter((r) => r && Array.isArray(r.consumers) && r.consumers.includes('agent')).map((r) => r.name)
  );
  for (const [rel, msgs] of Object.entries(refusalReads)) {
    for (const msg of msgs) {
      errors.push(`gate(b): ${rel} spells ${msg}`);
    }
  }
  for (const [rel, reads] of Object.entries(codeReads)) {
    for (const [name, value] of Object.entries(reads)) {
      const row = byName.get(name);
      if (!row) {
        // Not a row: a declared class may claim it (a connection fact
        // or posture flag rides its class, not a tuning row).
        if (classFor(name, classRows)) continue;
        errors.push(
          `gate(b): ${rel} reads ${name} (default ${value}) and the manifest has no row for it — ${NO_ROW_TAIL}`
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
  for (const [rel, names] of Object.entries(bareReads)) {
    for (const name of names) {
      const row = byName.get(name);
      if (row) {
        errors.push(
          `gate(b): ${rel} reads ${name} without a default (a single-argument read) — the manifest row pins the ` +
            `deployed default (${row.default}); read it as source.get("${name}", <the manifest default>)`
        );
      } else if (!classFor(name, classRows)) {
        errors.push(
          `gate(b): ${rel} reads ${name} (single-argument) and the manifest has no row for it — ${NO_ROW_TAIL}`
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
      if (!Array.isArray(row.consumers) || !row.consumers.includes('agent')) continue;
      const match = agentBlock.match(composeForwardRow(row.name, false));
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

  // Gate (a), retriever-consumer halves. A non-waived row whose consumers
  // include "retriever" must reach BOTH compose blocks that read it: the
  // legacy retriever lane (#2429's forwarding is ratcheted: deleting the
  // row from both surfaces would otherwise stay green everywhere, the
  // config-parity-check floor only noticing single-surface loss) and the
  // retrieval service the corpus split moved the family to. Waived
  // retriever-consumer rows (FETCH_K, the traversal family…) are the
  // legacy lane's OWN knobs and legitimately ride its block: the
  // no-green-wash prohibition is about the AGENT surface a waiver
  // protects, not these.
  const forwardHalf = (service, mapForm) => {
    const block = parseComposeServiceBlock(composeText, service);
    if (block === null) {
      errors.push(`gate(a): the compose file has no ${service} service block`);
      return;
    }
    for (const row of variables) {
      if (!row || typeof row.name !== 'string' || row.waived) continue;
      // Class rows carry `consumers: []` and land in the skip above.
      if (!Array.isArray(row.consumers) || !row.consumers.includes('retriever')) continue;
      const match = block.match(composeForwardRow(row.name, mapForm));
      if (!match) {
        const shape = `${mapForm ? '' : '- '}${row.name}=\${${row.name}:-<default>}`;
        errors.push(
          `gate(a): ${row.name} (the retriever reads it) but the compose ${service} ` +
            `block does not forward it as ${shape}`
        );
      } else if (!sameDefault(String(row.default), stripQuotes(match[1]))) {
        errors.push(
          `gate(a): ${row.name} — the compose ${service} default ${match[1]} != the manifest default ${row.default}`
        );
      }
    }
  };
  forwardHalf(RETRIEVER_COMPOSE_SERVICE, true);
  forwardHalf(RETRIEVAL_COMPOSE_SERVICE, false);

  // Gate (a), the backend-consumer half. A row whose consumers include
  // "backend" is read by the BFF, so the compose backend block must
  // forward it with the manifest's default. The waiver's meaning is "the
  // agent service does not read it" - it does NOT exempt the backend
  // surface, and the manifest's contract is that its defaults are the
  // DEPLOYED values. Without this half a backend-consumer row's default
  // was a claim no gate compared: the manifest could disagree with the
  // deployment it documents, silently.
  const backendBlock = parseComposeServiceBlock(composeText, BACKEND_COMPOSE_SERVICE);
  if (backendBlock === null) {
    errors.push(`gate(a): the compose file has no ${BACKEND_COMPOSE_SERVICE} service block`);
  } else {
    for (const row of variables) {
      if (!row || row.class || typeof row.name !== 'string') continue;
      if (!Array.isArray(row.consumers) || !row.consumers.includes('backend')) continue;
      const match = backendBlock.match(composeForwardRow(row.name, false));
      if (!match) {
        errors.push(
          `gate(a): ${row.name} (the backend reads it) but the compose backend block does not forward it as ` +
            `- ${row.name}=\${${row.name}:-<default>}`
        );
      } else if (!sameDefault(String(row.default), stripQuotes(match[1]))) {
        errors.push(
          `gate(a): ${row.name} - the compose backend default ${match[1]} != the manifest default ${row.default}`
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
  AGENT_CALIBRATION_FILE,
  AGENT_ADAPTERS_ENV_FILE,
  COMPOSE_FILE,
  REPO_ROOT
};
