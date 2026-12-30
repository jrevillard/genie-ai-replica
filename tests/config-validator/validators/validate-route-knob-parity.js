// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
//
// #2061 phase 1b — the ROUTE KNOB parity pin.
//
// The Testing Lab replays the production routing gate locally, so it scores
// under thresholds that MUST be the ones the deployment is actually
// running. Each side of that contract can drift from the others silently:
//
//   components/okf-server/src/domain/route-knobs.js      the ONE loader and the authority table (the retriever overlay it used to mirror was retired by #3143)
//   docker-compose.yaml                                  the DELIVERY to okf-server (the compose retriever service was retired by #3142)
//   charts/genieai-umbrella/templates/opea/okf-server.yaml + the other chart lanes
//
// The failure this pin exists for is not a wrong number in one file — it is
// a number that is right in one place and never reaches the other: the Lab
// scoring under code defaults while the deployment runs a retuned value,
// both green, neither honest.
//
// The Lab's knob set must stay COMPLETE (a knob dropped from the tables
// would let the Lab certify a gated verdict for a deployment that gates on
// it — ROUTE_ENABLED, ROUTE_HEADS_SUPERSEDE and ROUTE_HEAD_WEIGHT change
// the routing OUTCOME, not a threshold), and every surface that ships a
// knob must ship the SAME value the Lab table declares.
//
// #3144 rewired the chart leg: the legacy retriever template and the
// opea.retriever.* values block are GONE, and the chart lanes render
// Compose's shipped defaults as LITERALS (overrides go through each
// service's env map). The contract is now: every chart lane that renders
// a knob renders the SAME literal, and that literal equals the Lab table
// (route knobs) or the parity manifest's pinned default (the shared
// retrieval/rerank family — its compose forwarding and code defaults are
// gate (a)/(b) of validate-agent-parity-manifest.js, so this file pins
// only the lane agreement).

const fs = require('fs');
const path = require('path');
const { parseComposeServiceContracts } = require('./parse-compose');

const ROUTE_KNOBS_FILE = 'components/okf-server/src/domain/route-knobs.js';
const COMPOSE_FILE = 'docker-compose.yaml';
const CHART_OKF_SERVER_FILE = 'charts/genieai-umbrella/templates/opea/okf-server.yaml';
const CHART_RETRIEVAL_FILE = 'charts/genieai-umbrella/templates/services/retrieval-service.yaml';
const CHART_AGENT_FILE = 'charts/genieai-umbrella/templates/services/agent-service.yaml';
const PARITY_MANIFEST_FILE = 'tests/config-validator/parity-manifest.json';

const OKF_SERVER_COMPOSE_SERVICE = 'okf-server';

/** The Lab's knob table in route-knobs.js: KNOB: numeric literal. */
const JS_DEFAULTS_BLOCK = /ROUTE_KNOB_DEFAULTS\s*=\s*\{([\s\S]*?)\}/;

/** The Lab's env-name table in route-knobs.js: KNOB: 'ENV_NAME'. */
const JS_ENV_BLOCK = /ROUTE_KNOB_ENV\s*=\s*\{([\s\S]*?)\}/;

/** The Lab's declared knob types: KNOB: 'int' | 'float' | 'boolean'. */
const JS_TYPES_BLOCK = /ROUTE_KNOB_TYPES\s*=\s*\{([\s\S]*?)\}/;

/**
 * A compose row that pipes a knob in with its deployment default.
 *
 * Both shapes are in the file: the okf-server block uses the LIST form
 * (`- NAME=${VAR:-default}`) and the retriever block the MAPPING form
 * (`NAME: ${VAR:-default}`), so the list marker is optional.
 */
const COMPOSE_KNOB_ROW = /^[ \t]*(?:-[ \t]*)?(RETRIEVER_ROUTE_[A-Z_]+)\s*[:=]\s*\$\{\1:-([^}\n]*)\}[ \t]*$/gm;

/**
 * Any compose forward-row (`NAME=${VAR:-default}`), for the shared
 * retrieval/rerank family: a name forwarded by several blocks must carry
 * the SAME default in every one of them (the blocks themselves demand it —
 * "keep the interpolation defaults identical to avoid silent drift").
 * A nested interpolation (`${A:-${B:-x}}`) does not match (the capture
 * cannot cross a `}`) and is skipped — only a flat shipped default is
 * comparable here.
 */
const COMPOSE_FORWARD_ROW = /^[ \t]*(?:-[ \t]*)?([A-Z][A-Z0-9_]+)\s*[:=]\s*\$\{\1:-([^}\n]*)\}[ \t]*$/gm;

/**
 * A chart lane's literal env row: (dict "name" "VAR" "value" "lit").
 *
 * The #3144 shape: the shipped default is a literal in the template, and
 * the operator's override rides the service's env map applied after it.
 */
const LANE_LITERAL_ROW = /\(dict "name" "([A-Z][A-Z0-9_]+)" "value" "([^"]*)"\)/g;

/**
 * A chart lane's DERIVED env row: (dict "name" "VAR" "value" (... | default "lit" ...)).
 *
 * The default is the shipped value when no values key names one (the
 * embedding model rows). The segment must not cross a parenthesis or a
 * newline: a helper-form row (`include "genieai-umbrella.numEnvValue"`)
 * nests its own parens and carries NO outer `| default`, so it never
 * matches — only a genuine fallback is comparable.
 */
const LANE_DERIVED_ROW = /\(dict "name" "([A-Z][A-Z0-9_]+)" "value" \([^()\n]*\| default "([^"]*)"/g;

/**
 * Read a repository file.
 *
 * @param {string} root - The repository root
 * @param {string} relative - The path relative to the root
 * @returns {string} The file content
 */
function read(root, relative) {
  const full = path.join(root, relative);
  if (!fs.existsSync(full)) throw new Error(`missing file: ${relative}`);
  return fs.readFileSync(full, 'utf8');
}

/**
 * Parse a JS object literal body into plain key/value pairs.
 *
 * @param {string} body - The text between the braces
 * @param {RegExp} valuePattern - A pattern with the value in group 1
 * @returns {Map<string, string>} The parsed pairs
 */
function parseJsObject(body, valuePattern) {
  const out = new Map();
  for (const line of body.split('\n')) {
    const match = line.match(valuePattern);
    if (match) out.set(match[1], match[2].replace(/^['"]|['"]$/g, ''));
  }
  return out;
}

/**
 * Parse the compose rows that pipe a route knob in.
 *
 * @param {string} content - The docker-compose.yaml content
 * @returns {Map<string, string>} Each knob env name, with its deployment default
 */
function parseComposeKnobs(content) {
  const out = new Map();
  for (const match of content.matchAll(COMPOSE_KNOB_ROW)) {
    out.set(match[1], match[2]);
  }
  return out;
}

/**
 * Parse every compose forward-row into name -> the distinct defaults seen.
 *
 * @param {string} content - The docker-compose.yaml content
 * @returns {Map<string, string[]>} Each env name, with every default it is forwarded under
 */
function parseComposeForwards(content) {
  const out = new Map();
  for (const match of content.matchAll(COMPOSE_FORWARD_ROW)) {
    const defaults = out.get(match[1]) || [];
    if (!defaults.includes(match[2])) defaults.push(match[2]);
    out.set(match[1], defaults);
  }
  return out;
}

/**
 * Parse a chart lane's env rows (literal and derived) into name -> shipped value.
 *
 * @param {string} content - The template content
 * @returns {Map<string, string>} Each env name, with the value the lane ships
 */
function parseLaneKnobs(content) {
  const out = new Map();
  for (const match of content.matchAll(LANE_DERIVED_ROW)) out.set(match[1], match[2]);
  for (const match of content.matchAll(LANE_LITERAL_ROW)) out.set(match[1], match[2]);
  return out;
}

/**
 * Slice one compose service block out of the file.
 *
 * @param {string} content - The docker-compose.yaml content
 * @param {string} service - The service name
 * @returns {string} The block, or '' when the service is absent
 */
function composeServiceBlock(content, service) {
  const lines = content.split('\n');
  const start = lines.findIndex((l) => l === `  ${service}:`);
  if (start < 0) return '';
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^ {2}[A-Za-z0-9][A-Za-z0-9_.-]*:\s*$/.test(lines[i])) return lines.slice(start, i).join('\n');
  }
  return lines.slice(start).join('\n');
}

/**
 * Two defaults are the same when they are the same value.
 *
 * Numbers are compared as NUMBERS ("0.55" and 0.55 are one value spelled
 * two ways, and the Lab's table holds a number while the deployment files
 * hold a string). Booleans are compared as booleans — the loader reads
 * them as `String(raw).trim().toLowerCase()`, so only "true" is true.
 *
 * @param {string} a - One spelling
 * @param {string} b - The other spelling
 * @param {string} type - 'number' | 'boolean' (the knob's declared type)
 * @returns {boolean} True when both denote the same value
 */
function sameValue(a, b, type) {
  if (type === 'boolean') {
    const norm = (v) => {
      if (typeof v === 'boolean') return v;
      const s = String(v).trim().toLowerCase();
      if (s === 'true') return true;
      if (s === 'false') return false;
      return null;
    };
    const na = norm(a);
    const nb = norm(b);
    return na !== null && nb !== null && na === nb;
  }
  const na = Number(a);
  const nb = Number(b);
  return Number.isFinite(na) && Number.isFinite(nb) && na === nb;
}

/**
 * Two shipped literals are the same value without a declared type: as
 * numbers when BOTH spell numbers, else as trimmed strings.
 *
 * @param {string} a - One literal
 * @param {string} b - The other literal
 * @returns {boolean} True when both denote the same value
 */
function sameLiteral(a, b) {
  const na = Number(a);
  const nb = Number(b);
  if (Number.isFinite(na) && Number.isFinite(nb)) return na === nb;
  return String(a).trim() === String(b).trim();
}

/**
 * Check that the Lab's route knobs and every surface that ships them agree.
 *
 * @param {string} root - The repository root
 * @returns {{errors: string[], checked: string[]}} The findings and what was checked
 */
function validateRouteKnobParity(root) {
  const errors = [];
  const checked = [];

  const jsSource = read(root, ROUTE_KNOBS_FILE);
  const jsDefaultsBlock = jsSource.match(JS_DEFAULTS_BLOCK);
  const jsEnvBlock = jsSource.match(JS_ENV_BLOCK);
  if (!jsDefaultsBlock || !jsEnvBlock) {
    return {
      errors: [`${ROUTE_KNOBS_FILE} does not carry the ROUTE_KNOB_DEFAULTS/ROUTE_KNOB_ENV tables`],
      checked
    };
  }
  const jsDefaults = parseJsObject(jsDefaultsBlock[1], /^\s*(ROUTE_[A-Z_]+)\s*:\s*(true|false|[0-9.]+)\s*,?\s*$/);
  const jsEnv = parseJsObject(jsEnvBlock[1], /^\s*(ROUTE_[A-Z_]+)\s*:\s*['"]([A-Z0-9_]+)['"]\s*,?\s*$/);
  const jsTypesBlock = jsSource.match(JS_TYPES_BLOCK);
  const jsTypes = jsTypesBlock
    ? parseJsObject(jsTypesBlock[1], /^\s*(ROUTE_[A-Z_]+)\s*:\s*['"](int|float|boolean)['"]\s*,?\s*$/)
    : new Map();

  // 1. The tables must stay COMPLETE and coherent: every knob a default
  //    also needs an env name and a declared type (a knob without a
  //    declared type would be parsed by guesswork — `1.0` is an integer to
  //    JavaScript, so a float knob would be read with parseInt and "2.5"
  //    would become 2).
  for (const [knob, jsDefault] of jsDefaults) {
    const jsEnvName = jsEnv.get(knob);
    if (!jsEnvName) {
      errors.push(`${knob} has no env name in ROUTE_KNOB_ENV`);
      continue;
    }
    const jsType = jsTypes.get(knob);
    if (!jsType) {
      errors.push(`${knob} has no declared type in ROUTE_KNOB_TYPES — the loader would have to guess how to parse it`);
    }
    checked.push(`${knob}: ${jsEnvName} = ${jsDefault}`);
  }
  for (const knob of jsEnv.keys()) {
    if (!jsDefaults.has(knob)) {
      errors.push(`${knob} has an env name in ROUTE_KNOB_ENV but no default in ROUTE_KNOB_DEFAULTS`);
    }
  }

  // 2. DELIVERY (Compose): the knobs must reach the okf-server container,
  //    which replays the gate. The compose retriever service was retired by
  //    #3142. The okf-server compose default must match the Lab table: a
  //    row that drifts leaves the Lab and the container on different
  //    thresholds.
  const composeContent = read(root, COMPOSE_FILE);
  const contracts = parseComposeServiceContracts(path.join(root, COMPOSE_FILE));
  const okfEnv = contracts.find((c) => c.service === OKF_SERVER_COMPOSE_SERVICE)?.envVars || [];
  const okfComposeKnobs = parseComposeKnobs(composeServiceBlock(composeContent, OKF_SERVER_COMPOSE_SERVICE));
  for (const [knob, jsEnvName] of jsEnv) {
    const declaredType = jsTypes.get(knob) === 'boolean' ? 'boolean' : 'number';
    if (!okfEnv.includes(jsEnvName)) {
      errors.push(
        `${jsEnvName} does not reach the ${OKF_SERVER_COMPOSE_SERVICE} container — the container would score under the code defaults while the chart's okf-server lane uses the deployment's`
      );
    }
    const okfDefault = okfComposeKnobs.get(jsEnvName);
    if (okfDefault === undefined) {
      errors.push(
        `${jsEnvName} is not piped in with a deployment default in the ${OKF_SERVER_COMPOSE_SERVICE} compose block`
      );
    } else if (!sameValue(okfDefault, jsDefaults.get(knob), declaredType)) {
      errors.push(
        `${jsEnvName} defaults to ${okfDefault} in the ${OKF_SERVER_COMPOSE_SERVICE} compose block but ${jsDefaults.get(knob)} in the Lab table`
      );
    }
  }
  checked.push(`compose delivery to ${OKF_SERVER_COMPOSE_SERVICE}`);

  // 3. DELIVERY (Helm lanes): the okf-server lane must export every route
  //    knob as a literal equal to the Lab table (#3144 — the retriever
  //    template and the opea.retriever.* values block are gone; the rows
  //    are compose-default literals and an override rides okf.server.env).
  //    Any OTHER lane that renders the same env name must render the SAME
  //    literal — a lane that drifts from the family runs a different
  //    routing gate than the Lab replays.
  const lanes = new Map([
    [CHART_OKF_SERVER_FILE, parseLaneKnobs(read(root, CHART_OKF_SERVER_FILE))],
    [CHART_RETRIEVAL_FILE, parseLaneKnobs(read(root, CHART_RETRIEVAL_FILE))],
    [CHART_AGENT_FILE, parseLaneKnobs(read(root, CHART_AGENT_FILE))]
  ]);
  for (const [knob, jsEnvName] of jsEnv) {
    const declaredType = jsTypes.get(knob) === 'boolean' ? 'boolean' : 'number';
    const tableValue = jsDefaults.get(knob);
    const okfValue = lanes.get(CHART_OKF_SERVER_FILE).get(jsEnvName);
    if (okfValue === undefined) {
      errors.push(
        `${jsEnvName} is not exported by ${CHART_OKF_SERVER_FILE} — a Helm deployment would score the Lab under the code defaults`
      );
    } else if (!sameValue(okfValue, tableValue, declaredType)) {
      errors.push(
        `${jsEnvName} defaults to ${okfValue} in ${CHART_OKF_SERVER_FILE} but ${tableValue} in the Lab table`
      );
    }
    for (const [laneFile, rows] of lanes) {
      if (laneFile === CHART_OKF_SERVER_FILE) continue;
      const value = rows.get(jsEnvName);
      if (value === undefined) continue;
      const reference = okfValue !== undefined ? okfValue : tableValue;
      if (!sameValue(value, reference, declaredType)) {
        errors.push(
          `${jsEnvName} renders ${value} in ${laneFile} but ${reference} in the okf-server lane — one lane would route under a different gate than the other`
        );
      }
    }
  }
  checked.push('helm delivery: the okf-server lane exports the route gate as literals');

  // 4. The routeGateEnv list must stay LITERAL rows. The values blocks it
  //    used to read were deleted with the legacy family (#3144); a row
  //    that reads a values key again would re-introduce a second copy of
  //    the numbers (or render empty, now that the block is gone).
  const okfRouteBlock = read(root, CHART_OKF_SERVER_FILE).match(/routeGateEnv\s*:=\s*list([\s\S]*?)\n-\}\}/);
  if (okfRouteBlock) {
    const rows = (okfRouteBlock[1].match(/\(dict "name"/g) || []).length;
    const fromValues = (okfRouteBlock[1].match(/\$opeaRetriever\.|\$opea[A-Za-z]*\.|\.Values\./g) || []).length;
    if (fromValues > 0) {
      errors.push(
        `the okf-server routeGateEnv list reads a values key in ${fromValues} of its ${rows} rows — the retriever values block was deleted with the legacy family (#3144); the rows are compose-default literals and an override goes through okf.server.env`
      );
    }
  } else {
    errors.push(`${CHART_OKF_SERVER_FILE} does not carry a routeGateEnv list`);
  }

  // 5. The shared retrieval/rerank family: every chart lane that renders a
  //    manifest-pinned knob renders the manifest's default, and every
  //    compose block that forwards it forwards the same default. (The
  //    manifest's compose forwarding and the agents' code defaults are
  //    gates (a)/(b) of validate-agent-parity-manifest.js; this leg pins
  //    the LANE agreement the static manifest suite cannot see.)
  const manifest = JSON.parse(read(root, PARITY_MANIFEST_FILE));
  const composeForwards = parseComposeForwards(composeContent);
  let familyKnobs = 0;
  for (const row of manifest.variables || []) {
    if (row.class || row.default === undefined) continue;
    familyKnobs += 1;
    for (const [laneFile, rows] of lanes) {
      const value = rows.get(row.name);
      if (value === undefined) continue;
      if (!sameLiteral(value, row.default)) {
        errors.push(
          `${row.name} renders ${value} in ${laneFile} but the parity manifest pins ${row.default} — the lane would tune differently than the recorded query path`
        );
      }
    }
    for (const dflt of composeForwards.get(row.name) || []) {
      if (!sameLiteral(dflt, row.default)) {
        errors.push(
          `${row.name} is forwarded with the default ${dflt} in ${COMPOSE_FILE} but the parity manifest pins ${row.default}`
        );
      }
    }
  }
  checked.push(`family lane literals agree with the parity manifest (${familyKnobs} knobs)`);

  return { errors, checked };
}

module.exports = {
  validateRouteKnobParity,
  ROUTE_KNOBS_FILE,
  COMPOSE_FILE,
  CHART_OKF_SERVER_FILE,
  CHART_RETRIEVAL_FILE,
  CHART_AGENT_FILE,
  PARITY_MANIFEST_FILE
};
