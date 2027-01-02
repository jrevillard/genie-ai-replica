// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// parse-ansible — extract the env vars deploy/ansible/templates/env.j2
// emits, with their defaults. Story 1-8 (David 2026-10-08): "the ansible
// deployment must be kept in step with the local deployment with the right
// env vars AND defaults" — this parser feeds the parity test that enforces
// it. env.j2 has no generic passthrough: every var is an explicit line,
// either unconditional `KEY={{ var | default('x') }}` or guarded by a
// `{% if %}` block (marked conditional — a guarded var still REACHES the
// rendered .env whenever the guard's group_var is set).

'use strict';

// The boolean second arg (`default('x', true)` — fire on empty too) is not
// part of the captured default.
const DEFAULT_RE = /\|\s*default\('([^']*)'(?:\s*,\s*true\s*)?\)/;
// The empty-string-only guard form (#3359): `{{ var if var is defined and
// var is not none and var | string != '' else 'x' }}` — a row where a
// falsy YAML 0 is a meaningful value, so it cannot carry default(_, true).
// The guard's else literal IS the documented default.
const GUARD_RE = /\bis defined\b.*\belse\s+'([^']*)'/;
// A default expression that is itself Jinja (inline conditionals, macro calls
// like `{{ flag01(...) }}`, etc.) — parity checks skip these; presence is
// still enforced. Anchored to `^{{ <ident>(` so filter calls like
// `{{ foo | default(helper('0')) }}` stay literal defaults.
const JINJA_EXPR_RE = /[~?]|gpu_node_host|is defined|is not|^\{\{\s*[a-z_][a-z0-9_]*\(/;

/**
 * @param {string} j2Text raw env.j2 content
 * @returns {Record<string, {count: number, default: string|null, defaultIsJinja: boolean, conditional: boolean}>}
 */
function parseAnsibleEnvVars(j2Text) {
  const lines = j2Text.split(/\r?\n/);
  const out = {};
  let conditional = false;
  let depth = 0;
  for (const line of lines) {
    const trimmed = line.trim();
    // Track guard context coarsely: a var emitted between {% if ... %} and
    // its {% endif %} is conditional. Nested ifs counted by depth.
    const opens = (trimmed.match(/{%\s*if /g) || []).length;
    const ends = (trimmed.match(/{%\s*endif/g) || []).length;
    // Guarded emissions put the key AFTER {% %} tags on the same line
    // (e.g. `{% endif %}{% if x %}KEY={{ x }}`) — allow any run of them.
    const m = trimmed.match(/^(?:\{%[^%]*%\}\s*)*([A-Z][A-Z0-9_]+)=(.*)$/);
    if (m) {
      const entry = out[m[1]] || { count: 0, default: null, defaultIsJinja: false, conditional: false };
      entry.count += 1;
      entry.conditional = entry.conditional || conditional || trimmed.startsWith('{% if');
      // The Jinja check is INDEPENDENT of the literal capture: a default
      // that is one inline conditional (`default('a' if c else b)`) may
      // contain no closable `default('…')` at all, yet it is Jinja-derived
      // and the parity checks must skip it exactly like the other kind.
      const isJinja = JINJA_EXPR_RE.test(m[2]);
      const dm = m[2].match(DEFAULT_RE);
      const gm = isJinja ? m[2].match(GUARD_RE) : null;
      if (dm || isJinja) {
        entry.defaultIsJinja = entry.defaultIsJinja || isJinja;
        if (dm && entry.default === null && !isJinja) entry.default = dm[1];
        // The guard form reports its else literal as the documented
        // default — the parity checks compare it like a literal.
        if (gm && entry.default === null) entry.default = gm[1];
      }
      out[m[1]] = entry;
    }
    depth += opens - ends;
    conditional = depth > 0;
  }
  return out;
}

module.exports = { parseAnsibleEnvVars };
